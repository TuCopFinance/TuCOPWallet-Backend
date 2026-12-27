// Catch-up for pay operations still open after the ramp would have moved them:
// applies the operation.updated notices we missed, read from the event feed.
// The ramp's notice is the only source of a status here; nothing is cancelled
// or released locally. Logs carry counts only.
import type { Pool, PoolClient } from 'pg'
import { isTransientDbError } from '../lib/db-errors'
import { createLogger } from '../lib/logger'
import { Sentry } from '../lib/sentry'
import { describeError, recordDeadLetter, reportSanitized } from './dead-letters'
import { date, str, type Data } from './direct-accounting'
import { checkout, updateOperationStatus, withTransaction } from './engine'
import { eventFeed } from './feed'
import type { FeedEvent, FetchPage } from './replay'

const log = createLogger('tucopramp-pay-sweep')

export const PAY_SWEEP_INTERVAL_MS = 15 * 60_000
export const STUCK_AFTER_MS = 45 * 60_000
export const MAX_EVENT_AGE_MS = 48 * 3_600_000
const MAX_PAGES = 50
const CURSOR = 'pay_sweep'
const LOCK = 'tucopramp_pay_sweep'
const OPEN_STATUSES = ['creating', 'awaiting_funds']
const TYPE = 'operation.updated'
const ALERT_EVERY_MS = 3_600_000

type Db = Pick<Pool, 'query' | 'connect'>

export interface PaySweepReport {
  stuck_before: number
  stuck_older_than_max_age: number
  pages: number
  events_read: number
  too_old: number
  not_ours: number
  applied: number
  parked: number
  duplicates: number
  failed: number
  stopped_early: boolean
  stuck_after: number
}

function emptyReport(): PaySweepReport {
  return {
    stuck_before: 0,
    stuck_older_than_max_age: 0,
    pages: 0,
    events_read: 0,
    too_old: 0,
    not_ours: 0,
    applied: 0,
    parked: 0,
    duplicates: 0,
    failed: 0,
    stopped_early: false,
    stuck_after: 0,
  }
}

async function countStuck(db: Pick<Pool, 'query'>, now: Date): Promise<{ stuck: number; old: number }> {
  const { rows } = await db.query<{ stuck: string; old: string }>(
    `SELECT count(*)::text AS stuck,
            count(*) FILTER (WHERE created_at < $3)::text AS old
       FROM ramp_client_operations
      WHERE service = 'pay' AND status = ANY($1) AND created_at < $2
        AND operation_id NOT LIKE 'pending:%'`,
    [OPEN_STATUSES, new Date(now.getTime() - STUCK_AFTER_MS), new Date(now.getTime() - MAX_EVENT_AGE_MS)],
  )
  return { stuck: Number(rows[0]?.stuck ?? 0), old: Number(rows[0]?.old ?? 0) }
}

async function readCursor(db: Pick<Pool, 'query'>): Promise<number> {
  const { rows } = await db.query<{ seq: string }>('SELECT seq::text AS seq FROM tucopramp_event_cursors WHERE name = $1', [
    CURSOR,
  ])
  return rows[0] ? Number(rows[0].seq) : 0
}

async function saveCursor(db: Pick<Pool, 'query'>, seq: number): Promise<void> {
  await db.query(
    `INSERT INTO tucopramp_event_cursors (name, seq) VALUES ($1, $2)
     ON CONFLICT (name) DO UPDATE SET seq = greatest(tucopramp_event_cursors.seq, EXCLUDED.seq), updated_at = now()`,
    [CURSOR, seq],
  )
}

// 'unknown' covers a pay operation whose row still holds our pending id: the
// status is parked, as the webhook does, and applied when the id is confirmed.
async function operationKind(db: Pick<Pool, 'query'>, operationId: string): Promise<'pay' | 'other' | 'unknown'> {
  const { rows } = await db.query<{ service: string }>(
    'SELECT service FROM ramp_client_operations WHERE operation_id = $1',
    [operationId],
  )
  if (!rows[0]) return 'unknown'
  return rows[0].service === 'pay' ? 'pay' : 'other'
}

// Same receipt as the webhook, in the same transaction as the status and the
// cursor: whichever of the two stores the event id first applies it.
async function applyEvent(tx: PoolClient, event: FeedEvent, operationId: string): Promise<boolean> {
  const stored = await tx.query(
    `INSERT INTO tucopramp_direct_webhook_events (event_id, type)
     VALUES ($1, $2)
     ON CONFLICT (event_id) DO NOTHING`,
    [event.id, TYPE],
  )
  const inserted = (stored.rowCount ?? 0) > 0
  if (inserted) {
    const data = event.data as Data
    const status = str(data, 'status')
    const at = date(str(data, 'updated_at'))
    if (status && at) await updateOperationStatus(tx, operationId, status, at)
  }
  await saveCursor(tx, event.seq)
  return inserted
}

export async function sweepPayOperations(db: Db, fetchPage: FetchPage, now: Date): Promise<PaySweepReport> {
  const report = emptyReport()
  const before = await countStuck(db, now)
  report.stuck_before = before.stuck
  report.stuck_older_than_max_age = before.old
  if (before.stuck === 0) return report

  const oldest = now.getTime() - MAX_EVENT_AGE_MS
  let after = await readCursor(db)
  pages: while (report.pages < MAX_PAGES) {
    const page = await fetchPage(after)
    report.pages += 1
    let last = after
    for (const event of page.data) {
      if (!Number.isSafeInteger(event.seq) || event.seq <= last) continue
      let kind: 'pay' | 'other' | 'unknown' = 'other'
      report.events_read += 1
      const ts = Date.parse(event.timestamp)
      const operationId =
        event.type === TYPE && typeof event.id === 'string' && event.id.length > 0 &&
        typeof event.data === 'object' && event.data !== null
          ? str(event.data as Data, 'operation_id')
          : null
      if (Number.isNaN(ts) || ts < oldest) {
        report.too_old += 1
      } else if (!operationId || (kind = await operationKind(db, operationId)) === 'other') {
        report.not_ours += 1
      } else {
        try {
          const inserted = await withTransaction(db, (tx) => applyEvent(tx, event, operationId))
          if (!inserted) report.duplicates += 1
          else if (kind === 'pay') report.applied += 1
          else report.parked += 1
        } catch (err) {
          if (isTransientDbError(err)) {
            report.stopped_early = true
            reportSanitized('tucopramp_pay_sweep_failed', err, { transient: 'true' })
            break pages
          }
          report.failed += 1
          reportSanitized('tucopramp_pay_sweep_failed', err, { transient: 'false' })
          log.warn(`pay sweep could not apply one event: ${describeError(err)}`)
          await recordDeadLetter(db, { source: 'direct', eventId: event.id, type: TYPE, err })
        }
      }
      last = event.seq
    }
    const next = Math.max(last, Number.isSafeInteger(page.next_after) ? page.next_after : last)
    if (next > after) await saveCursor(db, next)
    if (!page.has_more || page.data.length === 0 || next <= after) break
    after = next
  }

  report.stuck_after = (await countStuck(db, now)).stuck
  return report
}

let lastAlertAt = 0

function reportRun(report: PaySweepReport, now: Date): void {
  if (report.stuck_before === 0) return
  log.warn(JSON.stringify({ event: 'tucopramp_pay_sweep', ...report }))
  if (report.stuck_after > 0 && now.getTime() - lastAlertAt >= ALERT_EVERY_MS) {
    lastAlertAt = now.getTime()
    Sentry.captureMessage('tucopramp_pay_sweep_still_open', {
      level: 'warning',
      tags: { event: 'tucopramp_pay_sweep_still_open' },
      extra: { still_open: report.stuck_after, older_than_max_age: report.stuck_older_than_max_age },
    })
  }
}

// Several processes may share the database; one sweeps at a time.
export async function runPaySweepOnce(db: Db, fetchPage: FetchPage, now: Date): Promise<PaySweepReport | null> {
  const { conn, done } = await checkout(db)
  let failed: unknown
  try {
    const { rows } = await conn.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [LOCK])
    if (!rows[0]?.locked) return null
    try {
      const report = await sweepPayOperations(db, fetchPage, now)
      reportRun(report, now)
      return report
    } finally {
      await conn.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK]).catch((err: unknown) => {
        failed = err
      })
    }
  } finally {
    done(failed)
  }
}

export function paySweepEnabled(): boolean {
  return process.env.TUCOPRAMP_PAY_SWEEP_ENABLED === 'true'
}

export function startPaySweep(opts: {
  db: Db
  upstream: string
  key: string
  signal: AbortSignal
  intervalMs?: number
}): void {
  const fetchPage = eventFeed(opts.upstream, opts.key)
  let running = false
  const tick = (): void => {
    if (running || opts.signal.aborted || !paySweepEnabled()) return
    running = true
    runPaySweepOnce(opts.db, fetchPage, new Date())
      .catch((err: unknown) => {
        reportSanitized('tucopramp_pay_sweep_failed', err)
        log.warn(`pay sweep run failed: ${describeError(err)}`)
      })
      .finally(() => {
        running = false
      })
  }
  const timer = setInterval(tick, opts.intervalMs ?? PAY_SWEEP_INTERVAL_MS)
  timer.unref()
  opts.signal.addEventListener('abort', () => clearInterval(timer), { once: true })
  setTimeout(tick, 60_000).unref()
}
