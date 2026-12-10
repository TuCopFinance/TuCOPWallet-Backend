import { createHmac, randomUUID } from 'crypto'
import type { Pool, PoolClient } from 'pg'
import {
  P2P_SERVICES,
  currencyOf,
  fromUnits,
  getClientLevelsConfig,
  parseServiceOverrides,
  toUnits,
  type ClientLevelsConfig,
  type Level,
  type PromotionRule,
  type Service,
  type ServiceLimits,
} from './config'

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
export const COMPLETED_STATUSES: ReadonlyArray<string> = ['COMPLETED', 'completed', 'received']
// A reservation older than this was left behind by a request that never
// finished (process restart mid-call) and stops counting.
const STALE_RESERVATION_MS = 10 * 60 * 1000
export const PENDING_STATUS = 'PENDING'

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

export async function loadUsage(
  db: Queryable,
  clientKey: string,
  service: Service,
  now: Date,
): Promise<Usage> {
  const { day, month } = periodStarts(now)
  const staleBefore = new Date(now.getTime() - STALE_RESERVATION_MS)
  const { rows } = await db.query<{ day: string | null; month: string | null; open: string }>(
    `SELECT coalesce(sum(amount_units) FILTER (WHERE created_at >= $3), 0) AS day,
            coalesce(sum(amount_units) FILTER (WHERE created_at >= $4), 0) AS month,
            count(*) FILTER (WHERE NOT (status = ANY($6::text[]))) AS open
       FROM ramp_client_operations
      WHERE client_key = $1 AND service = $2
        AND created_at >= least($3, $4)
        AND NOT (status = ANY($5::text[]))
        AND NOT (status = '${PENDING_STATUS}' AND created_at < $7)`,
    [clientKey, service, day, month, RELEASED_STATUSES, COMPLETED_STATUSES, staleBefore],
  )
  const row = rows[0]
  return {
    day: BigInt(row?.day ?? 0),
    month: BigInt(row?.month ?? 0),
    open: Number(row?.open ?? 0),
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
  if (rule.inactive_days !== null && daysBetween(stats.lastOperationAt, now) >= rule.inactive_days) {
    return false
  }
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
    return { level, name: cfg.levels[level].name, manual: true, next: null }
  }
  const r2 = cfg.promotion[2]
  const r3 = cfg.promotion[3]
  let level: Level = 1
  if (meetsRule(client, stats, r2, now)) {
    level = meetsRule(client, stats, r3, now) ? 3 : 2
  }
  let next: NextLevel | null = null
  if (level < 3) {
    const target = (level + 1) as 2 | 3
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
  return { level, name: cfg.levels[level].name, manual: false, next }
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
  | 'below_minimum'
  | 'above_maximum'
  | 'day'
  | 'month'
  | 'open_operations'

export interface Violation {
  check: LimitCheck
  service: Service
  currency: 'COP' | 'USDC'
  level: Level
  limit: string | null
  remaining: string | null
  resets_at: string | null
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

export interface ClientContext {
  client: ClientRow | null
  level: LevelResult
}

export async function loadContext(db: Queryable, clientKey: string, now: Date): Promise<ClientContext> {
  const [client, stats] = await Promise.all([loadClient(db, clientKey), loadStats(db, clientKey)])
  return { client, level: evaluateLevel(client, stats, now) }
}

// Check without writing: P2P quotes, Direct quotes, address creation.
export async function check(
  db: Queryable,
  clientKey: string,
  service: Service,
  amount: bigint | null,
  now: Date,
): Promise<Violation | null> {
  const [ctx, usage] = await Promise.all([
    loadContext(db, clientKey, now),
    loadUsage(db, clientKey, service, now),
  ])
  return findViolation({
    service,
    amount,
    limits: limitsFor(ctx.client, ctx.level.level, service),
    usage,
    level: ctx.level.level,
    blocked: ctx.client?.blocked === true,
    now,
  })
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
): Promise<{ ok: true; reservationId: string } | { ok: false; violation: Violation }> {
  const conn: PoolClient = await pool.connect()
  try {
    await conn.query('BEGIN')
    await conn.query('SELECT pg_advisory_xact_lock(hashtext($1))', [clientKey])
    await ensureClient(conn, clientKey)
    const violation = await check(conn, clientKey, service, amount, now)
    if (violation) {
      await conn.query('ROLLBACK')
      return { ok: false, violation }
    }
    const reservationId = `pending:${randomUUID()}`
    await conn.query(
      `INSERT INTO ramp_client_operations (operation_id, client_key, service, amount_units, status, created_at)
       VALUES ($1, $2, $3, $4, '${PENDING_STATUS}', $5)`,
      [reservationId, clientKey, service, amount.toString(), now],
    )
    await conn.query('COMMIT')
    return { ok: true, reservationId }
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    conn.release()
  }
}

export async function confirm(
  db: Queryable,
  reservationId: string,
  operationId: string,
  amount: bigint,
  status: string,
): Promise<void> {
  await db.query(
    `UPDATE ramp_client_operations
        SET operation_id = $2, amount_units = $3, status = $4, status_at = now()
      WHERE operation_id = $1`,
    [reservationId, operationId, amount.toString(), status],
  )
}

export async function release(db: Queryable, reservationId: string): Promise<void> {
  await db.query('DELETE FROM ramp_client_operations WHERE operation_id = $1', [reservationId])
}

export async function recordOperation(
  db: Queryable,
  args: { operationId: string; clientKey: string; service: Service; amount: bigint; status: string; at?: Date },
): Promise<void> {
  await ensureClient(db, args.clientKey)
  await db.query(
    `INSERT INTO ramp_client_operations (operation_id, client_key, service, amount_units, status, status_at, created_at)
     VALUES ($1, $2, $3, $4, $5, now(), coalesce($6, now()))
     ON CONFLICT (operation_id) DO NOTHING`,
    [args.operationId, args.clientKey, args.service, args.amount.toString(), args.status, args.at ?? null],
  )
}

// Webhooks can arrive out of order; an older status never overwrites a newer.
export async function updateOperationStatus(
  db: Queryable,
  operationId: string,
  status: string,
  at: Date,
): Promise<{ clientKey: string; service: Service } | null> {
  const { rows } = await db.query<{ client_key: string; service: Service }>(
    `UPDATE ramp_client_operations SET status = $2, status_at = $3
      WHERE operation_id = $1 AND (status_at IS NULL OR status_at <= $3)
      RETURNING client_key, service`,
    [operationId, status, at],
  )
  const row = rows[0]
  return row ? { clientKey: row.client_key, service: row.service } : null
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

export async function linkWallet(db: Queryable, wallet: string, clientKey: string): Promise<void> {
  await db.query(
    `INSERT INTO ramp_client_wallets (wallet_address, client_key) VALUES ($1, $2)
     ON CONFLICT (wallet_address) DO UPDATE SET client_key = EXCLUDED.client_key, updated_at = now()`,
    [wallet.toLowerCase(), clientKey],
  )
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

export interface ServiceSummary {
  currency: 'COP' | 'USDC'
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
  blocked: boolean
  next_level: NextLevel | null
  services: Partial<Record<Service, ServiceSummary>>
}

export async function summarize(
  db: Queryable,
  clientKey: string | null,
  services: ReadonlyArray<Service>,
  now: Date,
  opts: { verified?: boolean } = {},
): Promise<ClientSummary> {
  const ctx: ClientContext = clientKey
    ? await loadContext(db, clientKey, now)
    : { client: null, level: evaluateLevel(null, { completed: 0, firstOperationAt: null, lastOperationAt: null }, now) }
  let level = ctx.level
  if (!ctx.client && opts.verified) {
    level = evaluateLevel(
      { client_key: '', manual_level: null, overrides: null, blocked: false, verified: true, last_incident_at: null },
      { completed: 0, firstOperationAt: null, lastOperationAt: null },
      now,
    )
  }
  const blocked = ctx.client?.blocked === true
  const out: Partial<Record<Service, ServiceSummary>> = {}
  for (const service of services) {
    const limits = blocked ? null : limitsFor(ctx.client, level.level, service)
    const usage = clientKey ? await loadUsage(db, clientKey, service, now) : { day: 0n, month: 0n, open: 0 }
    const window = (limit: string, used: bigint) => {
      const l = toUnits(limit, service)
      return { limit, used: fromUnits(used, service), remaining: fromUnits(l > used ? l - used : 0n, service) }
    }
    out[service] = {
      currency: currencyOf(service),
      available: limits !== null,
      min_per_operation: limits?.min_per_operation ?? null,
      max_per_operation: limits?.max_per_operation ?? null,
      day: limits ? window(limits.day, usage.day) : null,
      month: limits ? window(limits.month, usage.month) : null,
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
    blocked,
    next_level: blocked ? null : level.next,
    services: out,
  }
}
