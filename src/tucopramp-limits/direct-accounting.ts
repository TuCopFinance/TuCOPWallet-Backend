// Charging the Direct deposit and withdrawal notices to their client. Shared
// by the webhook receiver and the replay from the event feed.
import type { Pool } from 'pg'
import { createLogger } from '../lib/logger'
import { toUnits } from './config'
import {
  clientForResource,
  linkResource,
  recordOperation,
  updateOperationStatus,
  withTransaction,
} from './engine'
import { convertPendingFiat, fiatPerUsdc, fiatToUnits, isFiat, type FxRate } from './rates'

const log = createLogger('tucopramp-limits:direct-accounting')

type Db = Pick<Pool, 'query'>
export type Data = Record<string, unknown>

export const CHARGED_TYPES = ['deposit.received', 'withdraw.drained'] as const
export type ChargedType = (typeof CHARGED_TYPES)[number]

const UNOWNED_TTL_DAYS = 40

// The client and service a notice charged, so a used-up limit can pause them
// once the transaction committed.
export interface Charged {
  clientKey: string
  service: 'deposit' | 'withdraw'
}

export function str(source: Data, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

export function date(value: string | null): Date | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : new Date(ms)
}

// `amount` comes either as a decimal string or as a Money object.
export function money(value: unknown): { amount: string; asset: string | null } | null {
  if (typeof value === 'string' && value.trim().length > 0) return { amount: value, asset: null }
  if (typeof value === 'object' && value !== null) {
    const m = value as Data
    const amount = str(m, 'amount')
    if (!amount) return null
    return { amount, asset: str(m, 'asset') }
  }
  return null
}

export function isChargedType(type: string): type is ChargedType {
  return (CHARGED_TYPES as ReadonlyArray<string>).includes(type)
}

export function resourceOf(type: ChargedType, data: Data): string | null {
  return str(data, type === 'deposit.received' ? 'deposit_id' : 'withdrawal_id')
}

// Anything that waits on the network is fetched before the transaction opens,
// so a slow upstream never holds a database connection and its locks.
export async function prefetchRate(type: string, data: Data): Promise<FxRate | null> {
  if (type !== 'deposit.received') return null
  const amount = money(data.amount)
  if (!amount || !isFiat(amount.asset)) return null
  return fiatPerUsdc(amount.asset.toUpperCase())
}

async function chargeWithdrawal(db: Db, data: Data, clientKey: string): Promise<Charged | null> {
  const payoutId = str(data, 'payout_id')
  const status = str(data, 'status')
  const amount = money(data.amount)
  if (!payoutId || !status || !amount) return null
  await recordOperation(db, {
    operationId: payoutId,
    clientKey,
    service: 'withdraw',
    amount: toUnits(amount.amount, 'withdraw'),
    status,
    at: date(str(data, 'created_at')) ?? undefined,
    statusAt: date(str(data, 'updated_at')) ?? date(str(data, 'created_at')) ?? undefined,
  })
  // Already recorded by an earlier notice for the same payout: move its status.
  const updatedAt = date(str(data, 'updated_at')) ?? date(str(data, 'created_at'))
  if (updatedAt) await updateOperationStatus(db, payoutId, status, updatedAt)
  return { clientKey, service: 'withdraw' }
}

async function chargeDeposit(db: Db, data: Data, clientKey: string, rate: FxRate | null): Promise<Charged | null> {
  const eventId = str(data, 'event_id')
  if (!eventId) return null
  const amount = money(data.amount)
  const at = date(str(data, 'created_at')) ?? undefined
  if (amount && amount.asset?.toUpperCase() === 'USDC') {
    await recordOperation(db, {
      operationId: eventId,
      clientKey,
      service: 'deposit',
      amount: toUnits(amount.amount, 'deposit'),
      status: 'received',
      at,
      statusAt: at,
    })
    return { clientKey, service: 'deposit' }
  }
  if (amount && isFiat(amount.asset)) {
    // Limits are in USDC. Without a rate right now the fiat amount is kept
    // and converted later, never dropped.
    const currency = amount.asset.toUpperCase()
    if (rate) await convertPendingFiat(db, currency, rate)
    await recordOperation(db, {
      operationId: eventId,
      clientKey,
      service: 'deposit',
      amount: rate ? fiatToUnits(amount.amount, rate.value) : 0n,
      status: 'received',
      at,
      statusAt: at,
      fiat: { amount: amount.amount, currency, rate: rate?.value ?? null, rateAt: rate?.observedAt ?? null },
    })
    if (!rate) {
      log.warn(JSON.stringify({ event: 'tucopramp_client_limits_deposit_unconverted', event_id: eventId, currency }))
    }
    return { clientKey, service: 'deposit' }
  }
  log.warn(
    JSON.stringify({
      event: 'tucopramp_client_limits_deposit_unknown_amount',
      event_id: eventId,
      asset: amount?.asset ?? null,
    }),
  )
  return null
}

async function charge(
  db: Db,
  type: ChargedType,
  data: Data,
  clientKey: string,
  rate: FxRate | null,
): Promise<Charged | null> {
  return type === 'deposit.received' ? chargeDeposit(db, data, clientKey, rate) : chargeWithdrawal(db, data, clientKey)
}

async function park(db: Db, eventId: string, type: ChargedType, resourceId: string, data: Data): Promise<void> {
  await db.query(
    `INSERT INTO ramp_client_unowned_events (event_id, type, resource_id, data)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (event_id) DO NOTHING`,
    [eventId, type, resourceId, JSON.stringify(data)],
  )
  const purged = await db.query(
    `DELETE FROM ramp_client_unowned_events WHERE created_at < now() - make_interval(days => $1)`,
    [UNOWNED_TTL_DAYS],
  )
  if ((purged.rowCount ?? 0) > 0) {
    log.warn(JSON.stringify({ event: 'ramp_client_unowned_events_purged', count: purged.rowCount }))
  }
}

export type ChargeOutcome = { kind: 'charged'; charged: Charged } | { kind: 'parked' } | { kind: 'skipped' }

// Charges the notice to the owner of its account or address, or parks it
// until the owner is known.
export async function chargeEvent(
  db: Db,
  type: ChargedType,
  eventId: string,
  data: Data,
  rate: FxRate | null,
): Promise<ChargeOutcome> {
  const resourceId = resourceOf(type, data)
  if (!resourceId) return { kind: 'skipped' }
  const clientKey = await clientForResource(db, resourceId)
  if (!clientKey) {
    await park(db, eventId, type, resourceId, data)
    return { kind: 'parked' }
  }
  const charged = await charge(db, type, data, clientKey, rate)
  return charged ? { kind: 'charged', charged } : { kind: 'skipped' }
}

// Records who owns an account or address and, in the same transaction,
// charges the notices that were waiting for it. Fiat deposits among them are
// kept in fiat and converted by the sweep.
export async function recordOwnership(
  pool: Pick<Pool, 'connect'>,
  resourceId: string,
  clientKey: string,
  kind: 'deposit' | 'withdraw',
): Promise<Charged[]> {
  return withTransaction(pool, async (tx) => {
    await linkResource(tx, resourceId, clientKey, kind)
    const owner = await clientForResource(tx, resourceId)
    if (owner !== clientKey) return []
    const { rows } = await tx.query<{ event_id: string; type: ChargedType; data: Data }>(
      `DELETE FROM ramp_client_unowned_events WHERE resource_id = $1
       RETURNING event_id, type, data`,
      [resourceId],
    )
    const out: Charged[] = []
    for (const row of rows) {
      const charged = await charge(tx, row.type, row.data, clientKey, null)
      if (charged) out.push(charged)
    }
    if (rows.length > 0) {
      log.warn(JSON.stringify({ event: 'ramp_client_unowned_events_applied', count: rows.length, kind }))
    }
    return out
  })
}
