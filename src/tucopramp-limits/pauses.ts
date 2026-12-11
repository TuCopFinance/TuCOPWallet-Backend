import { createHash } from 'crypto'
import type { Pool } from 'pg'
import { createLogger } from '../lib/logger'
import { Sentry } from '../lib/sentry'
import { fromUnits, toUnits, type ServiceLimits } from './config'
import {
  checkout,
  limitsFor,
  loadContext,
  loadUsage,
  periodStarts,
  type ActivePause,
  type PausableService,
  type Usage,
} from './engine'
import { convertPendingFiat, fiatPerUsdc } from './rates'
import { reportLimitsFailure } from './report'

// Deposit accounts and withdrawal addresses stay open upstream once made:
// TuCOPRamp turns them off only for the party's own session, and we never act
// for a person without them asking. A pause therefore only stops the proxy
// from opening or re-enabling one; what still comes in is counted and keeps
// the pause going.

const log = createLogger('tucopramp-limits:pauses')

type Queryable = Pick<Pool, 'query'>
type Db = Pick<Pool, 'query' | 'connect'>

export const SWEEP_INTERVAL_MS = 5 * 60 * 1000

// Client keys carry a party id or a document hash; reports carry neither.
export function clientKeyHash(clientKey: string): string {
  return createHash('sha256').update(clientKey).digest('hex').slice(0, 16)
}

export interface ExhaustedWindow {
  period: 'day' | 'month'
  until: Date
  excess: bigint
}

// The month wins: a client out of both is paused until the month resets.
export function exhaustedWindow(
  limits: ServiceLimits,
  usage: Usage,
  service: PausableService,
  now: Date,
): ExhaustedWindow | null {
  const periods = periodStarts(now)
  const month = toUnits(limits.month, service)
  const day = toUnits(limits.day, service)
  if (usage.month >= month) return { period: 'month', until: periods.nextMonth, excess: usage.month - month }
  if (usage.day >= day) return { period: 'day', until: periods.nextDay, excess: usage.day - day }
  return null
}

export interface PauseDecision {
  pause: ActivePause
  // True when this call opened the pause or moved it later.
  opened: boolean
  excess: bigint
}

export async function evaluatePause(
  db: Queryable,
  clientKey: string,
  service: PausableService,
  now: Date,
): Promise<PauseDecision | null> {
  const ctx = await loadContext(db, clientKey, now)
  // A blocked client is refused everything already.
  if (ctx.client?.blocked) return null
  const limits = limitsFor(ctx.client, ctx.level.level, service)
  if (!limits) return null
  const usage = await loadUsage(db, clientKey, service, now)
  const window = exhaustedWindow(limits, usage, service, now)
  if (!window) return null
  const { rowCount } = await db.query(
    `INSERT INTO ramp_client_pauses (client_key, service, period, paused_until, created_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (client_key, service) DO UPDATE
       SET period = EXCLUDED.period, paused_until = EXCLUDED.paused_until,
           created_at = EXCLUDED.created_at, lifted_at = NULL
       WHERE ramp_client_pauses.lifted_at IS NOT NULL
          OR ramp_client_pauses.paused_until < EXCLUDED.paused_until`,
    [clientKey, service, window.period, window.until, now],
  )
  return {
    pause: { period: window.period, pausedUntil: window.until },
    opened: (rowCount ?? 0) > 0,
    excess: window.excess,
  }
}

function reportPause(clientKey: string, service: PausableService, decision: PauseDecision): void {
  const payload = {
    event: 'tucopramp_client_paused',
    service,
    period: decision.pause.period,
    paused_until: decision.pause.pausedUntil.toISOString(),
    client: clientKeyHash(clientKey),
    // What went past the limit through accounts or addresses already open.
    ...(decision.excess > 0n ? { excess: fromUnits(decision.excess, service), currency: 'USDC' } : {}),
  }
  log.warn(JSON.stringify(payload))
  if (decision.opened) {
    Sentry.captureMessage('ramp client paused', {
      level: 'warning',
      tags: { event: payload.event, service, period: decision.pause.period },
      extra: payload,
    })
  }
}

// After a webhook charged a deposit or a withdrawal: pause the client for that
// service when the day or month is used up. Only with the limits flag on.
export async function pauseIfExhausted(
  db: Queryable,
  clientKey: string,
  service: PausableService,
  now: Date = new Date(),
): Promise<PauseDecision | null> {
  const decision = await evaluatePause(db, clientKey, service, now)
  if (decision && (decision.opened || decision.excess > 0n)) reportPause(clientKey, service, decision)
  return decision
}

const PAUSABLE: ReadonlyArray<PausableService> = ['deposit', 'withdraw']

// After support changed a client's level, amounts or block: the pauses follow
// the new limits at once, lifted when there is room again or moved to the new
// window, instead of waiting for the old one to run out. A blocked client is
// refused everything, so its pauses are left as they are.
export async function refreshPauses(db: Queryable, clientKey: string, now: Date = new Date()): Promise<void> {
  const ctx = await loadContext(db, clientKey, now)
  if (ctx.client?.blocked) return
  for (const service of PAUSABLE) {
    const limits = limitsFor(ctx.client, ctx.level.level, service)
    const window = limits ? exhaustedWindow(limits, await loadUsage(db, clientKey, service, now), service, now) : null
    if (!window) {
      await db.query(
        `UPDATE ramp_client_pauses SET lifted_at = $3
         WHERE client_key = $1 AND service = $2 AND lifted_at IS NULL`,
        [clientKey, service, now],
      )
      continue
    }
    await db.query(
      `INSERT INTO ramp_client_pauses (client_key, service, period, paused_until, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (client_key, service) DO UPDATE
         SET period = EXCLUDED.period, paused_until = EXCLUDED.paused_until, lifted_at = NULL,
             created_at = CASE WHEN ramp_client_pauses.lifted_at IS NULL
                               THEN ramp_client_pauses.created_at ELSE EXCLUDED.created_at END`,
      [clientKey, service, window.period, window.until, now],
    )
  }
}

const pendingPauses = new Set<Promise<unknown>>()

export function schedulePause(db: Queryable, clientKey: string, service: PausableService): void {
  const task: Promise<unknown> = pauseIfExhausted(db, clientKey, service)
    .catch((err) => reportLimitsFailure('tucopramp_client_limits_pause_check_failed', err, { service }))
    .finally(() => {
      pendingPauses.delete(task)
    })
  pendingPauses.add(task)
}

export async function _settlePausesForTests(): Promise<void> {
  await Promise.all([...pendingPauses])
}

export interface SweepResult {
  lifted: number
  converted: number
  restored?: number
}

// With the flag off the sweep lifts every pause. Once it is on again, the
// clients that moved money this month get their pauses back at once rather
// than on their next notice. Returns how many clients were looked at.
export async function restorePauses(db: Queryable, now: Date): Promise<number> {
  const { rows } = await db.query<{ client_key: string }>(
    `SELECT DISTINCT client_key FROM ramp_client_operations
      WHERE service = ANY($1::text[]) AND created_at >= $2`,
    [PAUSABLE, periodStarts(now).month],
  )
  for (const { client_key: key } of rows) await refreshPauses(db, key, now)
  if (rows.length) log.warn(JSON.stringify({ event: 'tucopramp_client_pause_restore', clients: rows.length }))
  return rows.length
}

async function convertFiat(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ fiat_currency: string }>(
    `SELECT DISTINCT fiat_currency FROM ramp_client_operations
      WHERE fiat_amount IS NOT NULL AND fx_rate IS NULL AND fiat_currency IS NOT NULL`,
  )
  let converted = 0
  for (const { fiat_currency: currency } of rows) {
    const rate = await fiatPerUsdc(currency)
    if (rate) converted += await convertPendingFiat(db, currency, rate)
  }
  return converted
}

// One pass: lift the pauses whose window reset, and give USDC units to
// deposits stored in fiat. With the limits flag off every pause is lifted.
export async function sweepPauses(db: Queryable, now: Date, enforce: boolean): Promise<SweepResult> {
  const lifted = await db.query(
    `UPDATE ramp_client_pauses SET lifted_at = $1
      WHERE lifted_at IS NULL AND ($2 OR paused_until <= $1)`,
    [now, !enforce],
  )
  const converted = await convertFiat(db)
  const result = { lifted: lifted.rowCount ?? 0, converted }
  if (result.lifted || result.converted) {
    log.warn(JSON.stringify({ event: 'tucopramp_client_pause_sweep', ...result }))
  }
  return result
}

const SWEEP_LOCK = 'tucopramp_client_pause_sweep'

// Several processes may share the database; one sweeps at a time.
export async function runSweepOnce(
  db: Db,
  now: Date,
  enforce: boolean,
  opts: { restore?: boolean } = {},
): Promise<SweepResult | null> {
  const { conn, done } = await checkout(db)
  let failed: unknown
  try {
    const { rows } = await conn.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [
      SWEEP_LOCK,
    ])
    if (!rows[0]?.locked) return null
    try {
      let restored: number | undefined
      if (opts.restore && enforce) {
        restored = await restorePauses(db, now).catch((err: unknown) => {
          reportLimitsFailure('tucopramp_client_limits_restore_failed', err)
          return undefined
        })
      }
      const result = await sweepPauses(db, now, enforce)
      return restored === undefined ? result : { ...result, restored }
    } finally {
      await conn.query('SELECT pg_advisory_unlock(hashtext($1))', [SWEEP_LOCK]).catch((err: unknown) => {
        failed = err
      })
    }
  } finally {
    done(failed)
  }
}

export function startPauseSweep(opts: {
  db: Db
  enforce: boolean
  signal: AbortSignal
  intervalMs?: number
}): void {
  let running = false
  // Until one restore has succeeded here with the lock: another process may
  // hold it at start, or the restore may fail.
  let restore = opts.enforce
  const tick = (): void => {
    if (running || opts.signal.aborted) return
    running = true
    runSweepOnce(opts.db, new Date(), opts.enforce, { restore })
      .then((result) => {
        if (result?.restored !== undefined) restore = false
      })
      .catch((err) => reportLimitsFailure('tucopramp_client_limits_sweep_failed', err))
      .finally(() => {
        running = false
      })
  }
  const timer = setInterval(tick, opts.intervalMs ?? SWEEP_INTERVAL_MS)
  timer.unref()
  opts.signal.addEventListener('abort', () => clearInterval(timer), { once: true })
  setTimeout(tick, 10_000).unref()
}
