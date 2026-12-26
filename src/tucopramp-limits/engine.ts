import { createHmac, randomUUID } from 'crypto'
import type { Pool, PoolClient } from 'pg'
import { createLogger } from '../lib/logger'
import { Sentry } from '../lib/sentry'
import {
  HIGHEST_AUTO_LEVEL,
  P2P_SERVICES,
  TOP_LEVEL,
  currencyOf,
  fromUnits,
  getClientLevelsConfig,
  parseServiceOverrides,
  toUnits,
  type ClientLevelsConfig,
  type Level,
  type PromotedLevel,
  type PromotionRule,
  type Service,
  type ServiceLimits,
} from './config'

const log = createLogger('tucopramp-limits:engine')

// TuCOPRamp counts the day and the month on the Colombian calendar, and so do
// we, or a client would see two different "today"s. Colombia has no DST.
const BOGOTA_OFFSET_MS = 5 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export function periodStarts(now: Date): { day: Date; month: Date; nextDay: Date; nextMonth: Date } {
  const local = new Date(now.getTime() - BOGOTA_OFFSET_MS)
  const y = local.getUTCFullYear()
  const m = local.getUTCMonth()
  const d = local.getUTCDate()
  const at = (yy: number, mm: number, dd: number) =>
    new Date(Date.UTC(yy, mm, dd) + BOGOTA_OFFSET_MS)
  return { day: at(y, m, d), nextDay: at(y, m, d + 1), month: at(y, m, 1), nextMonth: at(y, m + 1, 1) }
}

// Statuses after which an operation no longer uses the client's limits.
// P2P values are TuCOPRamp's order statuses (upper case); the Direct ones are
// operation and payout statuses (lower case). REFUND_OWED releases on purpose:
// the money is on its way back, the same rule TuCOPRamp applies to its tier.
export const RELEASED_STATUSES: ReadonlyArray<string> = [
  'CANCELLED',
  'EXPIRED',
  'REJECTED',
  'REFUND_OWED',
  'REFUNDED',
  'failed',
  'canceled',
  'refunded',
]
export const COMPLETED_STATUSES: ReadonlyArray<string> = ['COMPLETED', 'completed']
// A Direct deposit is charged when the payment is received, and the USDC is
// delivered later (completed). Received already holds no open slot, but only
// a delivered one proves a wallet or counts toward a level.
const SETTLED_STATUSES: ReadonlyArray<string> = [...COMPLETED_STATUSES, 'received']
// A reservation older than this was left behind by a request that never
// finished (process restart mid-call) and stops counting.
const STALE_RESERVATION_MS = 10 * 60 * 1000
export const PENDING_STATUS = 'PENDING'
// A hold whose order upstream may or may not have created (timeout, 5xx). Its
// amount keeps counting for a day, the safe side, then stops; it does not take
// an open-operation slot, so an upstream failure never locks the client out.
// Its webhooks cannot be tied back to it: the hold never learned the order id.
export const UNCONFIRMED_STATUS = 'UNCONFIRMED'
const UNCONFIRMED_TTL_MS = 24 * 60 * 60 * 1000
// TuCOPRamp takes a receipt for an EXPIRED purchase for 7 days after it
// expired, and the order can still complete. Its amount keeps counting for
// that long, plus an hour in case the expiry time we keep is early; it takes
// no open-operation slot.
export const LATE_PROOF_STATUS = 'EXPIRED'
export const LATE_PROOF_SERVICE: Service = 'p2p_onramp'
const LATE_PROOF_MS = (7 * 24 + 1) * 60 * 60 * 1000
const PENDING_STATUS_TTL_DAYS = 30

export function p2pClientKey(secret: string, documentType: string, documentNumber: string): string {
  const normalized = `${documentType.trim().toUpperCase()}:${documentNumber.replace(/[\s.-]/g, '')}`
  return `doc:${createHmac('sha256', secret).update(normalized).digest('hex')}`
}

export function partyClientKey(partyId: string): string {
  return `party:${partyId}`
}

export interface ClientRow {
  client_key: string
  manual_level: number | null
  overrides: unknown
  blocked: boolean
  verified: boolean
  last_incident_at: Date | null
}

export interface ClientStats {
  completed: number
  firstOperationAt: Date | null
  lastOperationAt: Date | null
}

type Queryable = Pick<Pool, 'query'>

export async function ensureClient(
  db: Queryable,
  clientKey: string,
  opts: { verified?: boolean } = {},
): Promise<void> {
  await db.query(
    `INSERT INTO ramp_clients (client_key, verified) VALUES ($1, $2)
     ON CONFLICT (client_key) DO UPDATE
       SET verified = ramp_clients.verified OR EXCLUDED.verified,
           updated_at = CASE WHEN EXCLUDED.verified AND NOT ramp_clients.verified
                             THEN now() ELSE ramp_clients.updated_at END`,
    [clientKey, opts.verified === true],
  )
}

export async function loadClient(db: Queryable, clientKey: string): Promise<ClientRow | null> {
  const { rows } = await db.query<ClientRow>(
    `SELECT client_key, manual_level, overrides, blocked, verified, last_incident_at
       FROM ramp_clients WHERE client_key = $1`,
    [clientKey],
  )
  return rows[0] ?? null
}

// Only completed operations count toward a level: cancelled, expired and
// rejected ones do not.
export async function loadStats(db: Queryable, clientKey: string): Promise<ClientStats> {
  const { rows } = await db.query<{
    completed: string
    first_at: Date | null
    last_at: Date | null
  }>(
    `SELECT count(*) FILTER (WHERE status = ANY($2::text[])) AS completed,
            min(created_at) FILTER (WHERE status = ANY($2::text[])) AS first_at,
            max(created_at) FILTER (WHERE status = ANY($2::text[])) AS last_at
       FROM ramp_client_operations WHERE client_key = $1`,
    [clientKey, COMPLETED_STATUSES],
  )
  const row = rows[0]
  return {
    completed: Number(row?.completed ?? 0),
    firstOperationAt: row?.first_at ?? null,
    lastOperationAt: row?.last_at ?? null,
  }
}

export interface Usage {
  day: bigint
  month: bigint
  open: number
}

// Whose usage: the document, or the share its unproven P2P wallets have
// together. The document counts what was completed from any wallet, plus the
// holds and open orders of its proven wallets (and rows with no wallet, such as
// the Direct services), so a stranger typing the document cannot use up its
// owner's limits. The unproven wallets share one small pool between them, so
// they cannot go over the document's limits by more than one such order.
export type UsageScope = 'document' | 'unproven'

function lateProof(alias: string, after: string): string {
  return `(${alias}.status = '${LATE_PROOF_STATUS}' AND ${alias}.service = '${LATE_PROOF_SERVICE}'
           AND coalesce(${alias}.status_at, ${alias}.created_at) >= ${after})`
}

export async function loadUsage(
  db: Queryable,
  clientKey: string,
  service: Service,
  now: Date,
  scope: UsageScope = 'document',
): Promise<Usage> {
  const { day, month } = periodStarts(now)
  const staleBefore = new Date(now.getTime() - STALE_RESERVATION_MS)
  const unconfirmedBefore = new Date(now.getTime() - UNCONFIRMED_TTL_MS)
  const lateProofAfter = new Date(now.getTime() - LATE_PROOF_MS)
  const proven = `EXISTS (
               SELECT 1 FROM ramp_client_wallets w
                WHERE w.wallet_address = o.wallet_address AND w.client_key = o.client_key
                  AND w.proven_at IS NOT NULL)`
  const whose =
    scope === 'unproven'
      ? `AND o.wallet_address IS NOT NULL AND NOT (o.status = ANY($6::text[])) AND NOT ${proven}`
      : `AND (o.status = ANY($6::text[]) OR o.wallet_address IS NULL OR ${proven})`
  const { rows } = await db.query<{ day: string | null; month: string | null; open: string }>(
    `SELECT coalesce(sum(amount_units) FILTER (WHERE created_at >= $3), 0) AS day,
            coalesce(sum(amount_units) FILTER (WHERE created_at >= $4), 0) AS month,
            count(*) FILTER (
              WHERE NOT (status = ANY($6::text[])) AND status <> '${UNCONFIRMED_STATUS}'
                AND NOT (status = ANY($5::text[]))
            ) AS open
       FROM ramp_client_operations o
      WHERE client_key = $1 AND service = $2
        AND created_at >= least($3, $4)
        AND (NOT (status = ANY($5::text[])) OR ${lateProof('o', '$9')})
        AND NOT (status = '${PENDING_STATUS}' AND created_at < $7)
        AND NOT (status = '${UNCONFIRMED_STATUS}' AND created_at < $8)
        ${whose}`,
    [
      clientKey,
      service,
      day,
      month,
      RELEASED_STATUSES,
      SETTLED_STATUSES,
      staleBefore,
      unconfirmedBefore,
      lateProofAfter,
    ],
  )
  const row = rows[0]
  return {
    day: BigInt(row?.day ?? 0),
    month: BigInt(row?.month ?? 0),
    open: Number(row?.open ?? 0),
  }
}

// What every client together, and the top-level clients alone, used of a
// service this day and month.
export interface ServiceTotals {
  day: bigint
  month: bigint
  topDay: bigint
  topMonth: bigint
}

export async function loadServiceTotals(db: Queryable, service: Service, now: Date): Promise<ServiceTotals> {
  const { day, month } = periodStarts(now)
  const staleBefore = new Date(now.getTime() - STALE_RESERVATION_MS)
  const unconfirmedBefore = new Date(now.getTime() - UNCONFIRMED_TTL_MS)
  const lateProofAfter = new Date(now.getTime() - LATE_PROOF_MS)
  const { rows } = await db.query<{ day: string; month: string; top_day: string; top_month: string }>(
    `SELECT coalesce(sum(o.amount_units) FILTER (WHERE o.created_at >= $2), 0) AS day,
            coalesce(sum(o.amount_units) FILTER (WHERE o.created_at >= $3), 0) AS month,
            coalesce(sum(o.amount_units) FILTER (WHERE o.created_at >= $2 AND c.manual_level = $6), 0) AS top_day,
            coalesce(sum(o.amount_units) FILTER (WHERE o.created_at >= $3 AND c.manual_level = $6), 0) AS top_month
       FROM ramp_client_operations o
       JOIN ramp_clients c ON c.client_key = o.client_key
      WHERE o.service = $1
        AND o.created_at >= least($2, $3)
        AND (NOT (o.status = ANY($4::text[])) OR ${lateProof('o', '$8')})
        AND NOT (o.status = '${PENDING_STATUS}' AND o.created_at < $5)
        AND NOT (o.status = '${UNCONFIRMED_STATUS}' AND o.created_at < $7)`,
    [service, day, month, RELEASED_STATUSES, staleBefore, TOP_LEVEL, unconfirmedBefore, lateProofAfter],
  )
  const row = rows[0]
  return {
    day: BigInt(row?.day ?? 0),
    month: BigInt(row?.month ?? 0),
    topDay: BigInt(row?.top_day ?? 0),
    topMonth: BigInt(row?.top_month ?? 0),
  }
}

function daysBetween(from: Date | null, to: Date): number {
  if (!from) return 0
  return Math.floor((to.getTime() - from.getTime()) / DAY_MS)
}

function incidentFree(client: ClientRow | null, rule: PromotionRule, now: Date): boolean {
  if (!client?.last_incident_at) return true
  return daysBetween(client.last_incident_at, now) >= rule.incident_free_days
}

function meetsRule(
  client: ClientRow | null,
  stats: ClientStats,
  rule: PromotionRule,
  now: Date,
): boolean {
  if (!incidentFree(client, rule, now)) return false
  if (rule.verified_shortcut && client?.verified) return true
  return (
    stats.completed >= rule.completed_operations &&
    daysBetween(stats.firstOperationAt, now) >= rule.days_since_first_operation
  )
}

export interface NextLevel {
  level: Level
  name: string
  missing: {
    completed_operations: number
    days: number
    incident_free_days: number
  }
  verified_shortcut: boolean
}

export interface LevelResult {
  level: Level
  name: string
  manual: boolean
  // Dropped one level for having no completed operation in a long time.
  inactive: boolean
  next: NextLevel | null
}

export function evaluateLevel(
  client: ClientRow | null,
  stats: ClientStats,
  now: Date,
  cfg: ClientLevelsConfig = getClientLevelsConfig(),
): LevelResult {
  if (client?.manual_level) {
    const level = client.manual_level as Level
    return { level, name: cfg.levels[level].name, manual: true, inactive: false, next: null }
  }
  let earned: Level = 1
  while (earned < HIGHEST_AUTO_LEVEL) {
    const target = (earned + 1) as PromotedLevel
    if (!meetsRule(client, stats, cfg.promotion[target], now)) break
    earned = target
  }
  const inactive =
    earned > 1 &&
    cfg.inactive_days !== null &&
    stats.lastOperationAt !== null &&
    daysBetween(stats.lastOperationAt, now) >= cfg.inactive_days
  const level = (inactive ? earned - 1 : earned) as Level
  let next: NextLevel | null = null
  if (level < HIGHEST_AUTO_LEVEL) {
    const target = (level + 1) as PromotedLevel
    const rule = cfg.promotion[target]
    const since = client?.last_incident_at ? daysBetween(client.last_incident_at, now) : null
    next = {
      level: target,
      name: cfg.levels[target].name,
      missing: {
        completed_operations: Math.max(0, rule.completed_operations - stats.completed),
        days: Math.max(0, rule.days_since_first_operation - daysBetween(stats.firstOperationAt, now)),
        incident_free_days: since === null ? 0 : Math.max(0, rule.incident_free_days - since),
      },
      verified_shortcut: rule.verified_shortcut,
    }
  }
  return { level, name: cfg.levels[level].name, manual: false, inactive, next }
}

export function limitsFor(
  client: ClientRow | null,
  level: Level,
  service: Service,
  cfg: ClientLevelsConfig = getClientLevelsConfig(),
): ServiceLimits | null {
  const override = parseServiceOverrides(client?.overrides)[service]
  if (override) return override
  return cfg.levels[level].services[service] ?? null
}

export type LimitCheck =
  | 'blocked'
  | 'unavailable'
  | 'identity_mismatch'
  | 'below_minimum'
  | 'above_maximum'
  | 'day'
  | 'month'
  | 'open_operations'
  | 'service_paused'
  | 'capacity_reached'

export interface Violation {
  check: LimitCheck
  service: Service
  currency: 'COP' | 'USDC'
  level: Level
  limit: string | null
  remaining: string | null
  resets_at: string | null
  // Set when the refusal is a deposit or withdrawal pause.
  paused_until?: string
}

export function findViolation(args: {
  service: Service
  amount: bigint | null
  limits: ServiceLimits | null
  usage: Usage
  level: Level
  blocked: boolean
  now: Date
}): Violation | null {
  const { service, amount, limits, usage, level, blocked, now } = args
  const base = { service, currency: currencyOf(service), level }
  if (blocked) return { ...base, check: 'blocked', limit: null, remaining: null, resets_at: null }
  if (!limits) return { ...base, check: 'unavailable', limit: null, remaining: null, resets_at: null }
  const periods = periodStarts(now)
  const dayLimit = toUnits(limits.day, service)
  const monthLimit = toUnits(limits.month, service)
  const dayLeft = dayLimit > usage.day ? dayLimit - usage.day : 0n
  const monthLeft = monthLimit > usage.month ? monthLimit - usage.month : 0n
  const remaining = dayLeft < monthLeft ? dayLeft : monthLeft
  const fmt = (u: bigint) => fromUnits(u, service)

  if (
    limits.max_open_operations !== null &&
    P2P_SERVICES.includes(service) &&
    usage.open >= limits.max_open_operations
  ) {
    return {
      ...base,
      check: 'open_operations',
      limit: String(limits.max_open_operations),
      remaining: '0',
      resets_at: null,
    }
  }
  if (amount !== null) {
    if (limits.min_per_operation !== null && amount < toUnits(limits.min_per_operation, service)) {
      return { ...base, check: 'below_minimum', limit: limits.min_per_operation, remaining: fmt(remaining), resets_at: null }
    }
    if (limits.max_per_operation !== null && amount > toUnits(limits.max_per_operation, service)) {
      return { ...base, check: 'above_maximum', limit: limits.max_per_operation, remaining: fmt(remaining), resets_at: null }
    }
  }
  const wanted = amount ?? 1n
  if (usage.month + wanted > monthLimit) {
    return { ...base, check: 'month', limit: limits.month, remaining: fmt(monthLeft), resets_at: periods.nextMonth.toISOString() }
  }
  if (usage.day + wanted > dayLimit) {
    return { ...base, check: 'day', limit: limits.day, remaining: fmt(dayLeft), resets_at: periods.nextDay.toISOString() }
  }
  return null
}

function shareOf(units: bigint, share: number): bigint {
  return (units * BigInt(Math.round(share * 10_000))) / 10_000n
}

// Rules over all clients together, against what TuCOPRamp lets the whole
// integrator move. `alert` asks the caller to warn the team; it never blocks.
export function findAggregateViolation(args: {
  service: Service
  amount: bigint | null
  level: Level
  totals: ServiceTotals
  now: Date
  cfg?: ClientLevelsConfig
}): { violation: Violation | null; alert: boolean } {
  const { service, amount, level, totals, now } = args
  const agg = (args.cfg ?? getClientLevelsConfig()).aggregate
  const caps = agg?.integrator[service]
  if (!agg || !caps) return { violation: null, alert: false }
  const base = { service, currency: currencyOf(service), level }
  const periods = periodStarts(now)
  const dayCap = toUnits(caps.day, service)
  const monthCap = toUnits(caps.month, service)
  const wanted = amount ?? 0n
  const monthAfter = totals.month + wanted
  const alert = agg.alert_at !== null && monthAfter >= shareOf(monthCap, agg.alert_at)

  if (agg.pause_low_levels_at !== null && level <= agg.pause_levels_up_to) {
    const pauseAt = shareOf(monthCap, agg.pause_low_levels_at)
    if (amount === null ? totals.month >= pauseAt : monthAfter > pauseAt) {
      return {
        violation: { ...base, check: 'service_paused', limit: null, remaining: '0', resets_at: periods.nextMonth.toISOString() },
        alert,
      }
    }
  }
  if (agg.top_level_share !== null && level === TOP_LEVEL) {
    const monthTop = shareOf(monthCap, agg.top_level_share)
    const dayTop = shareOf(dayCap, agg.top_level_share)
    const fmt = (u: bigint) => fromUnits(u, service)
    if (amount === null ? totals.topMonth >= monthTop : totals.topMonth + wanted > monthTop) {
      const left = monthTop > totals.topMonth ? monthTop - totals.topMonth : 0n
      return {
        violation: { ...base, check: 'capacity_reached', limit: null, remaining: fmt(left), resets_at: periods.nextMonth.toISOString() },
        alert,
      }
    }
    if (amount === null ? totals.topDay >= dayTop : totals.topDay + wanted > dayTop) {
      const left = dayTop > totals.topDay ? dayTop - totals.topDay : 0n
      return {
        violation: { ...base, check: 'capacity_reached', limit: null, remaining: fmt(left), resets_at: periods.nextDay.toISOString() },
        alert,
      }
    }
  }
  return { violation: null, alert }
}

const alerted = new Set<string>()

function alertOnce(service: Service, totals: ServiceTotals, now: Date): void {
  const key = `${service}:${periodStarts(now).month.toISOString()}`
  if (alerted.has(key)) return
  alerted.add(key)
  const payload = {
    event: 'ramp_integrator_capacity_alert',
    service,
    month_used: fromUnits(totals.month, service),
    currency: currencyOf(service),
  }
  log.warn(JSON.stringify(payload))
  Sentry.captureMessage('ramp integrator capacity alert', { level: 'warning', extra: payload })
}

export function _resetAlertsForTests(): void {
  alerted.clear()
}

export interface ClientContext {
  client: ClientRow | null
  level: LevelResult
}

export async function loadContext(db: Queryable, clientKey: string, now: Date): Promise<ClientContext> {
  // One after the other: db may be a single client inside a transaction.
  const client = await loadClient(db, clientKey)
  const stats = await loadStats(db, clientKey)
  return { client, level: evaluateLevel(client, stats, now) }
}

// True when the wallet is proven for another document, or another wallet is
// proven for this one. Unproven links never lock anyone out: anyone can type
// a document, only a completed operation speaks for it.
export async function walletConflict(db: Queryable, clientKey: string, wallet: string): Promise<boolean> {
  const { rows } = await db.query<{ owner: string | null; others: string }>(
    `SELECT (SELECT client_key FROM ramp_client_wallets
              WHERE wallet_address = $2 AND proven_at IS NOT NULL) AS owner,
            (SELECT count(*) FROM ramp_client_wallets
              WHERE client_key = $1 AND wallet_address <> $2 AND proven_at IS NOT NULL) AS others`,
    [clientKey, wallet.toLowerCase()],
  )
  const row = rows[0]
  return (row?.owner != null && row.owner !== clientKey) || Number(row?.others ?? 0) > 0
}

export async function walletProven(db: Queryable, clientKey: string, wallet: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM ramp_client_wallets
      WHERE wallet_address = $2 AND client_key = $1 AND proven_at IS NOT NULL`,
    [clientKey, wallet.toLowerCase()],
  )
  return (rowCount ?? 0) > 0
}

// What the unproven wallets of a document may use together: level-1 amounts
// and one open order, whatever the document's level. The document's own
// limits still apply on top.
export function unprovenLimits(
  docLimits: ServiceLimits | null,
  service: Service,
  cfg: ClientLevelsConfig = getClientLevelsConfig(),
): ServiceLimits | null {
  if (!docLimits) return null
  const base = cfg.levels[1].services[service] ?? docLimits
  return { ...base, max_open_operations: 1 }
}

// Operations placed before support unlinked the wallet do not count.
const AFTER_UNLINK = `NOT EXISTS (
  SELECT 1 FROM ramp_client_wallet_unlinks u
   WHERE u.wallet_address = o.wallet_address AND u.client_key = o.client_key
     AND o.created_at <= u.unlinked_at)`

// The first completed operation from a wallet proves its link to the document.
async function proveWallet(db: Queryable, operationId: string, at: Date | null): Promise<void> {
  await db.query(
    `UPDATE ramp_client_wallets w SET proven_at = coalesce($2, now())
       FROM ramp_client_operations o
      WHERE o.operation_id = $1 AND o.wallet_address IS NOT NULL
        AND w.wallet_address = o.wallet_address AND w.client_key = o.client_key
        AND w.proven_at IS NULL AND ${AFTER_UNLINK}`,
    [operationId, at],
  )
}

export interface CheckOptions {
  // The signing wallet of a P2P request, for the one-wallet-per-document rule.
  wallet?: string
}

// Check without writing: P2P quotes, Direct quotes, address creation.
export async function check(
  db: Queryable,
  clientKey: string,
  service: Service,
  amount: bigint | null,
  now: Date,
  opts: CheckOptions = {},
): Promise<Violation | null> {
  const cfg = getClientLevelsConfig()
  const ctx = await loadContext(db, clientKey, now)
  const usage = await loadUsage(db, clientKey, service, now)
  const level = ctx.level.level
  const blocked = ctx.client?.blocked === true
  if (
    !blocked &&
    opts.wallet &&
    level <= cfg.one_wallet_per_document_up_to_level &&
    (await walletConflict(db, clientKey, opts.wallet))
  ) {
    return {
      check: 'identity_mismatch',
      service,
      currency: currencyOf(service),
      level,
      limit: null,
      remaining: null,
      resets_at: null,
    }
  }
  const limits = limitsFor(ctx.client, level, service, cfg)
  if (opts.wallet && !blocked && limits && !(await walletProven(db, clientKey, opts.wallet))) {
    const own = await loadUsage(db, clientKey, service, now, 'unproven')
    const ownViolation = findViolation({
      service,
      amount,
      limits: unprovenLimits(limits, service, cfg),
      usage: own,
      level,
      blocked,
      now,
    })
    if (ownViolation) return ownViolation
  }
  const violation = findViolation({ service, amount, limits, usage, level, blocked, now })
  if (violation || !cfg.aggregate?.integrator[service]) return violation
  const totals = await loadServiceTotals(db, service, now)
  const agg = findAggregateViolation({ service, amount, level, totals, now, cfg })
  if (agg.alert) alertOnce(service, totals, now)
  return agg.violation
}

// A connection that drops while checked out emits 'error' on the client, and
// pg-pool only listens while the client sits idle: unheard, that event would
// crash the process. The pending query rejects on its own, so the listener
// only remembers the error, and release() then discards the broken client.
const CHECKOUT_TIMEOUT_RE = /connection timeout|timeout exceeded when trying to connect/i
const CHECKOUT_RETRY_DELAY_MS = 200

export function isCheckoutTimeout(err: unknown): boolean {
  return err instanceof Error && CHECKOUT_TIMEOUT_RE.test(err.message)
}

// Only the checkout is retried: nothing has been sent on the connection yet,
// so a second attempt cannot repeat a write.
async function connectWithRetry(pool: Pick<Pool, 'connect'>): Promise<PoolClient> {
  try {
    return await pool.connect()
  } catch (err) {
    if (!isCheckoutTimeout(err)) throw err
    log.warn(`database checkout timed out, retrying once: ${(err as Error).message}`)
    await new Promise((resolve) => setTimeout(resolve, CHECKOUT_RETRY_DELAY_MS))
    return pool.connect()
  }
}

export async function checkout(
  pool: Pick<Pool, 'connect'>,
): Promise<{ conn: PoolClient; done: (failed?: unknown) => void }> {
  const conn = await connectWithRetry(pool)
  let broken: Error | undefined
  const onError = (err: Error): void => {
    broken = err
    log.warn(`database connection lost during a limits transaction: ${err.message}`)
  }
  conn.on('error', onError)
  return {
    conn,
    done: (failed) => {
      conn.off('error', onError)
      const discard = broken ?? (failed instanceof Error ? failed : failed ? new Error(String(failed)) : undefined)
      conn.release(discard)
    },
  }
}

async function rollback(conn: PoolClient): Promise<unknown> {
  try {
    await conn.query('ROLLBACK')
    return undefined
  } catch (err) {
    return err
  }
}

export async function withTransaction<T>(
  pool: Pick<Pool, 'connect'>,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const { conn, done } = await checkout(pool)
  let failed: unknown
  try {
    await conn.query('BEGIN')
    const out = await fn(conn)
    await conn.query('COMMIT')
    return out
  } catch (err) {
    failed = await rollback(conn)
    throw err
  } finally {
    done(failed)
  }
}

// Check and hold the amount in one step, under a per-client lock, so two
// orders sent at the same time cannot both fit into the last of the limit.
// The hold is a PENDING row that confirm() turns into the real operation or
// release() deletes.
export async function reserve(
  pool: Pick<Pool, 'connect'>,
  clientKey: string,
  service: Service,
  amount: bigint,
  now: Date,
  opts: CheckOptions & { idempotencyKey?: string } = {},
): Promise<{ ok: true; reservationId: string } | { ok: false; violation: Violation }> {
  const { conn, done } = await checkout(pool)
  let failed: unknown
  try {
    await conn.query('BEGIN')
    await conn.query('SELECT pg_advisory_xact_lock(hashtext($1))', [clientKey])
    await ensureClient(conn, clientKey)
    const violation = await check(conn, clientKey, service, amount, now, opts)
    if (violation) {
      await conn.query('ROLLBACK')
      return { ok: false, violation }
    }
    const reservationId = `pending:${randomUUID()}`
    await conn.query(
      `INSERT INTO ramp_client_operations
         (operation_id, client_key, service, amount_units, status, created_at, wallet_address, idempotency_key)
       VALUES ($1, $2, $3, $4, '${PENDING_STATUS}', $5, $6, $7)`,
      [
        reservationId,
        clientKey,
        service,
        amount.toString(),
        now,
        opts.wallet?.toLowerCase() ?? null,
        opts.idempotencyKey ?? null,
      ],
    )
    await conn.query('COMMIT')
    return { ok: true, reservationId }
  } catch (err) {
    failed = await rollback(conn)
    throw err
  } finally {
    done(failed)
  }
}

// statusAt is upstream's time for `status`, when the answer carries one. It
// is never our clock: a webhook stamped a moment before we got here must
// still be able to move the status.
// fiat is what the payout delivers (a pay quote's destination amount), kept
// for the payment history. fx_rate is filled from it so the fiat conversion
// sweep, which only looks for a missing rate, never rewrites amount_units.
export async function confirm(
  db: Queryable,
  reservationId: string,
  operationId: string,
  amount: bigint,
  status: string,
  statusAt: Date | null = null,
  fiat: { amount: string; currency: string } | null = null,
): Promise<void> {
  const withFiat = fiat !== null && amount > 0n
  const { rows: holds } = await db.query<RetryHold>(
    `SELECT client_key, service, idempotency_key, wallet_address, created_at
       FROM ramp_client_operations WHERE operation_id = $1`,
    [reservationId],
  )
  const hold = holds[0]
  let updated: number
  try {
    const res = await db.query(
    `UPDATE ramp_client_operations
        SET operation_id = $2, amount_units = $3, status = $4, status_at = $5
            ${withFiat ? `, fiat_amount = $6::numeric, fiat_currency = $7,
              fx_rate = $6::numeric * 1000000 / $8::numeric, fx_rate_at = now()` : ''}
      WHERE operation_id = $1`,
    withFiat
      ? [reservationId, operationId, amount.toString(), status, statusAt, fiat.amount, fiat.currency, amount.toString()]
      : [reservationId, operationId, amount.toString(), status, statusAt],
    )
    updated = res.rowCount ?? 0
  } catch (err) {
    // Two calls with one Idempotency-Key get the same operation back: the
    // first already recorded it, so this hold would only count it twice.
    if ((err as { code?: unknown }).code !== '23505') throw err
    await release(db, reservationId)
    await dropRetriedHolds(db, hold)
    return
  }
  // The hold went away between the read and the update: the operation is
  // still real upstream, so it is recorded rather than lost.
  if (updated === 0 && hold) {
    await recordOperation(db, {
      operationId,
      clientKey: hold.client_key,
      service: hold.service as Service,
      amount,
      status,
      at: hold.created_at,
      statusAt: statusAt ?? undefined,
      wallet: hold.wallet_address,
    })
  }
  await dropRetriedHolds(db, hold)
  if (COMPLETED_STATUSES.includes(status)) await proveWallet(db, operationId, statusAt)
  await applyPendingStatus(db, operationId)
}

// Earlier tries of the same request (same client, service, wallet and
// Idempotency-Key) that timed out without learning their operation: the
// confirmed one stands for them now. Holds still in flight are left alone,
// they confirm on their own and count once each.
interface RetryHold {
  client_key: string
  service: string
  idempotency_key: string | null
  wallet_address: string | null
  created_at: Date
}

async function dropRetriedHolds(db: Queryable, hold: RetryHold | undefined): Promise<void> {
  if (!hold?.idempotency_key) return
  await db.query(
    `DELETE FROM ramp_client_operations
      WHERE client_key = $1 AND service = $2 AND idempotency_key = $3
        AND wallet_address IS NOT DISTINCT FROM $4
        AND status = '${UNCONFIRMED_STATUS}' AND operation_id LIKE 'pending:%'`,
    [hold.client_key, hold.service, hold.idempotency_key, hold.wallet_address],
  )
}

export async function release(db: Queryable, reservationId: string): Promise<void> {
  await db.query('DELETE FROM ramp_client_operations WHERE operation_id = $1', [reservationId])
}

export async function keepUnconfirmed(db: Queryable, reservationId: string): Promise<void> {
  await db.query(
    `UPDATE ramp_client_operations SET status = '${UNCONFIRMED_STATUS}'
      WHERE operation_id = $1 AND status = '${PENDING_STATUS}'`,
    [reservationId],
  )
}

export async function recordOperation(
  db: Queryable,
  args: {
    operationId: string
    clientKey: string
    service: Service
    amount: bigint
    status: string
    at?: Date
    // Upstream's time for `status`; null when the notice has none.
    statusAt?: Date
    // A deposit reported in fiat: the amount, and the rate that turned it into
    // `amount` (null when there was none yet and `amount` is 0 for now).
    fiat?: { amount: string; currency: string; rate: string | null; rateAt: Date | null }
    // The signing wallet of a P2P hold, so an unproven wallet's operation
    // stays out of the document's total.
    wallet?: string | null
  },
): Promise<void> {
  await ensureClient(db, args.clientKey)
  await db.query(
    `INSERT INTO ramp_client_operations
       (operation_id, client_key, service, amount_units, status, status_at, created_at,
        fiat_amount, fiat_currency, fx_rate, fx_rate_at, wallet_address)
     VALUES ($1, $2, $3, $4, $5, $7, coalesce($6, now()), $8::numeric, $9, $10::numeric, $11, $12)
     ON CONFLICT (operation_id) DO NOTHING`,
    [
      args.operationId,
      args.clientKey,
      args.service,
      args.amount.toString(),
      args.status,
      args.at ?? null,
      args.statusAt ?? null,
      args.fiat?.amount ?? null,
      args.fiat?.currency ?? null,
      args.fiat?.rate ?? null,
      args.fiat?.rateAt ?? null,
      args.wallet ?? null,
    ],
  )
  await applyPendingStatus(db, args.operationId)
}

export interface StatusChange {
  clientKey: string
  service: Service
  status: string
  at: Date
}

// A status for an operation we have not recorded yet (the webhook beat the
// proxy's confirm) waits here, newest kept, until the operation shows up.
async function parkStatus(
  db: Queryable,
  operationId: string,
  status: string,
  at: Date,
  amountUnits: bigint | null,
): Promise<void> {
  await db.query(
    `INSERT INTO ramp_client_pending_statuses (operation_id, status, status_at, amount_units)
     VALUES ($1, $2, $3, $4::numeric)
     ON CONFLICT (operation_id) DO UPDATE
       SET status = EXCLUDED.status, status_at = EXCLUDED.status_at,
           amount_units = coalesce(EXCLUDED.amount_units, ramp_client_pending_statuses.amount_units)
       WHERE ramp_client_pending_statuses.status_at <= EXCLUDED.status_at`,
    [operationId, status, at, amountUnits === null ? null : amountUnits.toString()],
  )
  // Statuses of orders never made through this proxy would park forever.
  const purged = await db.query(
    `DELETE FROM ramp_client_pending_statuses
      WHERE created_at < now() - make_interval(days => $1)`,
    [PENDING_STATUS_TTL_DAYS],
  )
  if ((purged.rowCount ?? 0) > 0) {
    log.warn(JSON.stringify({ event: 'ramp_client_pending_statuses_purged', count: purged.rowCount }))
  }
}

export async function applyPendingStatus(db: Queryable, operationId: string): Promise<StatusChange | null> {
  const { rows } = await db.query<{ client_key: string; service: Service; status: string; status_at: Date }>(
    `WITH p AS (
       DELETE FROM ramp_client_pending_statuses
        WHERE operation_id = $1
          AND EXISTS (SELECT 1 FROM ramp_client_operations WHERE operation_id = $1)
       RETURNING status, status_at, amount_units
     )
     UPDATE ramp_client_operations o SET status = p.status, status_at = p.status_at,
            amount_units = coalesce(p.amount_units, o.amount_units)
       FROM p
      WHERE o.operation_id = $1 AND (o.status_at IS NULL OR o.status_at <= p.status_at)
      RETURNING o.client_key, o.service, o.status, o.status_at`,
    [operationId],
  )
  const row = rows[0]
  if (!row) return null
  const change = { clientKey: row.client_key, service: row.service, status: row.status, at: row.status_at }
  await recordStatusIncident(db, change)
  if (COMPLETED_STATUSES.includes(change.status)) await proveWallet(db, operationId, change.at)
  return change
}

// A rejected on-ramp means the payment never arrived: an incident.
async function recordStatusIncident(db: Queryable, change: StatusChange): Promise<void> {
  if (change.service === 'p2p_onramp' && change.status === 'REJECTED') {
    await recordIncident(db, change.clientKey, change.at)
  }
}

// Webhooks can arrive out of order; an older status never overwrites a newer.
// One that arrives before the operation is recorded is parked, not dropped.
// Any status can follow any other, a final one included: upstream reopens
// orders. A notice with the same status again carries a corrected amount.
export async function updateOperationStatus(
  db: Queryable,
  operationId: string,
  status: string,
  at: Date,
  amountUnits: bigint | null = null,
): Promise<StatusChange | null> {
  const { rows } = await db.query<{ client_key: string; service: Service }>(
    `UPDATE ramp_client_operations SET status = $2, status_at = $3,
            amount_units = coalesce($4::numeric, amount_units)
      WHERE operation_id = $1 AND (status_at IS NULL OR status_at <= $3)
      RETURNING client_key, service`,
    [operationId, status, at, amountUnits === null ? null : amountUnits.toString()],
  )
  const row = rows[0]
  if (row) {
    const change = { clientKey: row.client_key, service: row.service, status, at }
    await recordStatusIncident(db, change)
    if (COMPLETED_STATUSES.includes(status)) await proveWallet(db, operationId, at)
    return change
  }
  const known = await db.query('SELECT 1 FROM ramp_client_operations WHERE operation_id = $1', [operationId])
  if ((known.rowCount ?? 0) > 0) return null
  await parkStatus(db, operationId, status, at, amountUnits)
  // The operation may have been recorded between the two statements above.
  return applyPendingStatus(db, operationId)
}

export async function recordIncident(db: Queryable, clientKey: string, at: Date): Promise<void> {
  await db.query(
    `UPDATE ramp_clients
        SET last_incident_at = greatest(coalesce(last_incident_at, $2), $2),
            incident_count = incident_count + 1,
            updated_at = now()
      WHERE client_key = $1`,
    [clientKey, at],
  )
}

// The order may complete before the link is written: the proof is looked up
// here too. A wallet moved to another document starts unproven there.
export async function linkWallet(db: Queryable, wallet: string, clientKey: string): Promise<void> {
  await db.query(
    `INSERT INTO ramp_client_wallets (wallet_address, client_key, proven_at)
     VALUES ($1, $2, (
       SELECT min(coalesce(o.status_at, o.created_at)) FROM ramp_client_operations o
        WHERE o.client_key = $2 AND o.wallet_address = $1 AND o.status = ANY($3::text[])
          AND ${AFTER_UNLINK}
     ))
     ON CONFLICT (wallet_address) DO UPDATE
       SET client_key = EXCLUDED.client_key, updated_at = now(),
           proven_at = CASE WHEN ramp_client_wallets.client_key = EXCLUDED.client_key
                            THEN coalesce(ramp_client_wallets.proven_at, EXCLUDED.proven_at)
                            ELSE EXCLUDED.proven_at END`,
    [wallet.toLowerCase(), clientKey, COMPLETED_STATUSES],
  )
}

export async function unlinkWallet(
  db: Queryable,
  wallet: string,
  clientKey: string,
  at: Date = new Date(),
): Promise<boolean> {
  const { rowCount } = await db.query(
    `WITH gone AS (
       DELETE FROM ramp_client_wallets WHERE wallet_address = $1 AND client_key = $2
       RETURNING wallet_address, client_key
     )
     INSERT INTO ramp_client_wallet_unlinks (wallet_address, client_key, unlinked_at)
     SELECT wallet_address, client_key, $3 FROM gone
     ON CONFLICT (wallet_address, client_key) DO UPDATE SET unlinked_at = EXCLUDED.unlinked_at`,
    [wallet.toLowerCase(), clientKey, at],
  )
  return (rowCount ?? 0) > 0
}

export async function clientForWallet(db: Queryable, wallet: string): Promise<string | null> {
  const { rows } = await db.query<{ client_key: string }>(
    'SELECT client_key FROM ramp_client_wallets WHERE wallet_address = $1',
    [wallet.toLowerCase()],
  )
  return rows[0]?.client_key ?? null
}

export async function linkResource(
  db: Queryable,
  resourceId: string,
  clientKey: string,
  kind: 'withdraw' | 'deposit',
): Promise<void> {
  await db.query(
    `INSERT INTO ramp_client_resources (resource_id, client_key, kind) VALUES ($1, $2, $3)
     ON CONFLICT (resource_id) DO NOTHING`,
    [resourceId, clientKey, kind],
  )
}

export async function clientForResource(db: Queryable, resourceId: string): Promise<string | null> {
  const { rows } = await db.query<{ client_key: string }>(
    'SELECT client_key FROM ramp_client_resources WHERE resource_id = $1',
    [resourceId],
  )
  return rows[0]?.client_key ?? null
}

export type LimitKind = 'hard' | 'soft'

// Money sent to a deposit account or withdrawal address that is already open
// still goes through upstream, so those limits are soft: they stop new and
// re-enabled accounts and addresses, and what comes in anyway is counted.
export function limitKindOf(service: Service): LimitKind {
  return service === 'withdraw' || service === 'deposit' ? 'soft' : 'hard'
}

export type PausableService = 'deposit' | 'withdraw'

export function isPausable(service: Service): service is PausableService {
  return service === 'deposit' || service === 'withdraw'
}

export interface ActivePause {
  period: 'day' | 'month'
  pausedUntil: Date
}

export async function loadActivePause(
  db: Queryable,
  clientKey: string,
  service: PausableService,
  now: Date,
): Promise<ActivePause | null> {
  const { rows } = await db.query<{ period: 'day' | 'month'; paused_until: Date }>(
    `SELECT period, paused_until FROM ramp_client_pauses
      WHERE client_key = $1 AND service = $2 AND lifted_at IS NULL AND paused_until > $3`,
    [clientKey, service, now],
  )
  const row = rows[0]
  return row ? { period: row.period, pausedUntil: row.paused_until } : null
}

export function pauseViolation(service: PausableService, level: Level, pause: ActivePause): Violation {
  const until = pause.pausedUntil.toISOString()
  return {
    check: pause.period,
    service,
    currency: currencyOf(service),
    level,
    limit: null,
    remaining: '0',
    resets_at: until,
    paused_until: until,
  }
}

export interface ServiceSummary {
  currency: 'COP' | 'USDC'
  limit_kind: LimitKind
  // Deposit and withdraw only: when the pause ends, null when not paused.
  paused_until?: string | null
  available: boolean
  min_per_operation: string | null
  max_per_operation: string | null
  day: { limit: string; used: string; remaining: string } | null
  month: { limit: string; used: string; remaining: string } | null
  open_operations: { limit: number; current: number } | null
}

export interface ClientSummary {
  level: Level
  level_name: string
  manual: boolean
  inactive: boolean
  blocked: boolean
  next_level: NextLevel | null
  // P2P with a signing wallet only: false while the wallet has no completed
  // operation for the document; the services then show its own share.
  wallet_proven?: boolean
  services: Partial<Record<Service, ServiceSummary>>
}

const NO_STATS: ClientStats = { completed: 0, firstOperationAt: null, lastOperationAt: null }

export async function summarize(
  db: Queryable,
  clientKey: string | null,
  services: ReadonlyArray<Service>,
  now: Date,
  opts: { verified?: boolean; wallet?: string } = {},
): Promise<ClientSummary> {
  const ctx: ClientContext = clientKey
    ? await loadContext(db, clientKey, now)
    : { client: null, level: evaluateLevel(null, NO_STATS, now) }
  let level = ctx.level
  if (!ctx.client && opts.verified) {
    level = evaluateLevel(
      { client_key: '', manual_level: null, overrides: null, blocked: false, verified: true, last_incident_at: null },
      NO_STATS,
      now,
    )
  }
  const blocked = ctx.client?.blocked === true
  const proven = opts.wallet !== undefined ? clientKey !== null && (await walletProven(db, clientKey, opts.wallet)) : null
  const none: Usage = { day: 0n, month: 0n, open: 0 }
  const out: Partial<Record<Service, ServiceSummary>> = {}
  for (const service of services) {
    const docLimits = blocked ? null : limitsFor(ctx.client, level.level, service)
    const docUsage = clientKey ? await loadUsage(db, clientKey, service, now) : none
    const share = proven === false && docLimits !== null
    const limits = share ? unprovenLimits(docLimits, service) : docLimits
    const usage = share ? (clientKey ? await loadUsage(db, clientKey, service, now, 'unproven') : none) : docUsage
    const left = (limit: string, used: bigint) => {
      const l = toUnits(limit, service)
      return l > used ? l - used : 0n
    }
    // The unproven share never shows more than the document has left.
    const window = (limit: string, used: bigint, docLeft: bigint | null) => {
      const own = left(limit, used)
      const remaining = docLeft !== null && docLeft < own ? docLeft : own
      return { limit, used: fromUnits(used, service), remaining: fromUnits(remaining, service) }
    }
    const docDayLeft = share && docLimits ? left(docLimits.day, docUsage.day) : null
    const docMonthLeft = share && docLimits ? left(docLimits.month, docUsage.month) : null
    const pause = clientKey && isPausable(service) ? await loadActivePause(db, clientKey, service, now) : null
    out[service] = {
      currency: currencyOf(service),
      limit_kind: limitKindOf(service),
      ...(isPausable(service) ? { paused_until: pause ? pause.pausedUntil.toISOString() : null } : {}),
      available: limits !== null,
      min_per_operation: limits?.min_per_operation ?? null,
      max_per_operation: limits?.max_per_operation ?? null,
      day: limits ? window(limits.day, usage.day, docDayLeft) : null,
      month: limits ? window(limits.month, usage.month, docMonthLeft) : null,
      open_operations:
        limits && limits.max_open_operations !== null && P2P_SERVICES.includes(service)
          ? { limit: limits.max_open_operations, current: usage.open }
          : null,
    }
  }
  return {
    level: level.level,
    level_name: level.name,
    manual: level.manual,
    inactive: level.inactive,
    blocked,
    next_level: blocked ? null : level.next,
    ...(proven !== null ? { wallet_proven: proven } : {}),
    services: out,
  }
}
