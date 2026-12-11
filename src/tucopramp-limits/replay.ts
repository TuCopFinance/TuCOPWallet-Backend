// Catch-up of Direct deposit and withdrawal notices from the upstream event
// feed, for notices this backend never received as webhooks. Idempotent: an
// event is charged only if its webhook receipt is not stored yet, and the
// receipt is stored in the same transaction, so a later webhook delivery of the
// same event is a duplicate. The report holds counts and totals only, never ids.
import type { Pool } from 'pg'
import { fromUnits, toUnits } from './config'
import { chargeEvent, isChargedType, money, prefetchRate, resourceOf, type Charged, type Data } from './direct-accounting'
import { clientForResource, withTransaction } from './engine'
import { pauseIfExhausted } from './pauses'
import { isFiat } from './rates'

export interface FeedEvent {
  id: string
  seq: number
  type: string
  timestamp: string
  data: Data
}

export interface FeedPage {
  data: FeedEvent[]
  next_after: number
  has_more: boolean
}

export type FetchPage = (after: number) => Promise<FeedPage>

export interface ReplayOptions {
  since: Date
  apply: boolean
  after?: number
  // Evaluate pauses for the clients charged (only when limits are enforced).
  enforce?: boolean
  now?: Date
}

type ServiceTotals = { events: number; usdc: string; fiat: Record<string, { events: number; amount: string }> }

export interface ReplayReport {
  mode: 'dry_run' | 'apply'
  since: string
  pages: number
  events_read: number
  by_type: Record<string, number>
  before_since: number
  in_window: number
  already_recorded: number
  matched: number
  unmatched: number
  skipped: number
  charged: number
  parked: number
  clients: number
  pauses_opened: number
  totals: { deposit: ServiceTotals; withdraw: ServiceTotals }
  next_after: number
}

// Start of the current month in Bogota (UTC-5, no daylight saving).
export function startOfBogotaMonth(now: Date = new Date()): Date {
  const local = new Date(now.getTime() - 5 * 3_600_000)
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1, 5))
}

function emptyTotals(): ServiceTotals {
  return { events: 0, usdc: '0', fiat: {} }
}

function addDecimal(a: string, b: string): string {
  const scale = 6
  const toScaled = (v: string): bigint => {
    const neg = v.startsWith('-')
    const [w, f = ''] = (neg ? v.slice(1) : v).split('.')
    const n = BigInt(w || '0') * 10n ** BigInt(scale) + BigInt((f + '0'.repeat(scale)).slice(0, scale) || '0')
    return neg ? -n : n
  }
  const sum = toScaled(a) + toScaled(b)
  const whole = sum / 10n ** BigInt(scale)
  const frac = (sum % 10n ** BigInt(scale)).toString().padStart(scale, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole.toString()
}

function addToTotals(totals: ReplayReport['totals'], type: 'deposit.received' | 'withdraw.drained', data: Data): void {
  const service = type === 'deposit.received' ? 'deposit' : 'withdraw'
  const t = totals[service]
  const amount = money(data.amount)
  if (!amount) return
  t.events += 1
  const asset = amount.asset?.toUpperCase() ?? (service === 'withdraw' ? 'USDC' : null)
  if (asset === 'USDC') {
    t.usdc = fromUnits(toUnits(t.usdc, service) + toUnits(amount.amount, service), service)
  } else if (isFiat(asset)) {
    const f = (t.fiat[asset] ??= { events: 0, amount: '0' })
    f.events += 1
    f.amount = addDecimal(f.amount, amount.amount)
  }
}

async function receiptStored(db: Pick<Pool, 'query'>, eventId: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM tucopramp_direct_webhook_events WHERE event_id = $1', [eventId])
  return (rowCount ?? 0) > 0
}

export async function replayDirectEvents(
  pool: Pool,
  fetchPage: FetchPage,
  opts: ReplayOptions,
): Promise<ReplayReport> {
  const report: ReplayReport = {
    mode: opts.apply ? 'apply' : 'dry_run',
    since: opts.since.toISOString(),
    pages: 0,
    events_read: 0,
    by_type: {},
    before_since: 0,
    in_window: 0,
    already_recorded: 0,
    matched: 0,
    unmatched: 0,
    skipped: 0,
    charged: 0,
    parked: 0,
    clients: 0,
    pauses_opened: 0,
    totals: { deposit: emptyTotals(), withdraw: emptyTotals() },
    next_after: opts.after ?? 0,
  }
  const touched = new Map<string, Charged>()
  let after = opts.after ?? 0
  for (;;) {
    const page = await fetchPage(after)
    report.pages += 1
    for (const event of page.data) {
      report.events_read += 1
      report.by_type[event.type] = (report.by_type[event.type] ?? 0) + 1
      if (!isChargedType(event.type) || typeof event.data !== 'object' || event.data === null) continue
      const ts = Date.parse(event.timestamp)
      if (Number.isNaN(ts) || ts < opts.since.getTime()) {
        report.before_since += 1
        continue
      }
      report.in_window += 1
      addToTotals(report.totals, event.type, event.data)

      if (await receiptStored(pool, event.id)) {
        report.already_recorded += 1
        continue
      }
      const resourceId = resourceOf(event.type, event.data)
      if (!resourceId) {
        report.skipped += 1
        continue
      }
      if ((await clientForResource(pool, resourceId)) !== null) report.matched += 1
      else report.unmatched += 1
      if (!opts.apply) continue

      const type = event.type
      const rate = await prefetchRate(type, event.data)
      const outcome = await withTransaction(pool, async (tx) => {
        const stored = await tx.query(
          `INSERT INTO tucopramp_direct_webhook_events (event_id, type)
           VALUES ($1, $2)
           ON CONFLICT (event_id) DO NOTHING`,
          [event.id, type],
        )
        if ((stored.rowCount ?? 0) === 0) return null
        return chargeEvent(tx, type, event.id, event.data, rate)
      })
      if (!outcome) report.already_recorded += 1
      else if (outcome.kind === 'charged') {
        report.charged += 1
        touched.set(`${outcome.charged.clientKey}|${outcome.charged.service}`, outcome.charged)
      } else if (outcome.kind === 'parked') report.parked += 1
      else report.skipped += 1
    }
    after = page.next_after
    report.next_after = after
    if (!page.has_more || page.data.length === 0) break
  }

  report.clients = new Set([...touched.values()].map((c) => c.clientKey)).size
  if (opts.apply && opts.enforce) {
    for (const c of touched.values()) {
      const decision = await pauseIfExhausted(pool, c.clientKey, c.service, opts.now ?? new Date())
      if (decision?.opened) report.pauses_opened += 1
    }
  }
  return report
}
