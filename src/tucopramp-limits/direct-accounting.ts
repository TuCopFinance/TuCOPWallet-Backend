// Charging the Direct deposit and withdrawal notices to their client. Shared
// by the webhook receiver and the replay from the event feed.
import type { Pool } from 'pg'
import { createLogger } from '../lib/logger'
import { recordDeadLetter } from './dead-letters'
import { toUnits } from './config'
import {
  clientForResource,
  linkResource,
  recordOperation,
  updateOperationStatus,
  withTransaction,
  type StatusChange,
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
  const amount = money(data.fiat_received) ?? money(data.amount)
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

// Since 2026-12-22 upstream sends one deposit.received per payment, and the
// later deposit.completed and deposit.returned of that payment carry the same
// provider_payment_id, so the payment is the operation. Older notices came one
// per provider line with no payment id and stay keyed by their event id.
export function paymentOperationId(paymentId: string): string {
  return `payment:${paymentId}`
}

export function depositOperationId(data: Data): string | null {
  const paymentId = str(data, 'provider_payment_id')
  return paymentId ? paymentOperationId(paymentId) : str(data, 'event_id')
}

async function chargeDeposit(db: Db, data: Data, clientKey: string, rate: FxRate | null): Promise<Charged | null> {
  const eventId = depositOperationId(data)
  if (!eventId) return null
  const amount = money(data.fiat_received) ?? money(data.amount)
  const at = date(str(data, 'received_at')) ?? date(str(data, 'created_at')) ?? undefined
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

// Only what charging needs is kept while a notice waits for its owner.
const PARKED_FIELDS = [
  'event_id',
  'provider_payment_id',
  'deposit_id',
  'withdrawal_id',
  'payout_id',
  'status',
  'amount',
  'fiat_received',
  'chain',
  'created_at',
  'received_at',
  'updated_at',
] as const

export function parkedFields(data: Data): Data {
  const out: Data = {}
  for (const field of PARKED_FIELDS) {
    const value = data[field]
    if ((field === 'amount' || field === 'fiat_received') && typeof value === 'object' && value !== null) {
      const m = value as Data
      out[field] = { amount: m.amount, asset: m.asset }
    } else if (typeof value === 'string' || typeof value === 'number') {
      out[field] = value
    }
  }
  return out
}

async function park(db: Db, eventId: string, type: ChargedType, resourceId: string, data: Data): Promise<void> {
  await db.query(
    `INSERT INTO ramp_client_unowned_events (event_id, type, resource_id, data)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (event_id) DO NOTHING`,
    [eventId, type, resourceId, JSON.stringify(parkedFields(data))],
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
// kept in fiat and converted by the sweep. A notice that cannot be charged is
// set aside as a dead letter, so it never stops the owner from being recorded.
export async function recordOwnership(
  pool: Pick<Pool, 'connect' | 'query'>,
  resourceId: string,
  clientKey: string,
  kind: 'deposit' | 'withdraw',
): Promise<Charged[]> {
  const failed: { eventId: string; type: ChargedType; err: unknown }[] = []
  const out = await withTransaction(pool, async (tx) => {
    await linkResource(tx, resourceId, clientKey, kind)
    const owner = await clientForResource(tx, resourceId)
    if (owner !== clientKey) return []
    const { rows } = await tx.query<{ event_id: string; type: ChargedType; data: Data }>(
      `DELETE FROM ramp_client_unowned_events WHERE resource_id = $1
       RETURNING event_id, type, data`,
      [resourceId],
    )
    const charged: Charged[] = []
    for (const row of rows) {
      await tx.query('SAVEPOINT parked_event')
      try {
        const c = await charge(tx, row.type, row.data, clientKey, null)
        if (c) charged.push(c)
      } catch (err) {
        await tx.query('ROLLBACK TO SAVEPOINT parked_event')
        failed.push({ eventId: row.event_id, type: row.type, err })
      }
      await tx.query('RELEASE SAVEPOINT parked_event')
    }
    if (rows.length > 0) {
      log.warn(
        JSON.stringify({ event: 'ramp_client_unowned_events_applied', count: rows.length, failed: failed.length, kind }),
      )
    }
    return charged
  })
  for (const f of failed) {
    await recordDeadLetter(pool, { source: 'direct', eventId: f.eventId, type: f.type, err: f.err })
  }
  return out
}

export const DEPOSIT_STAGES = {
  'deposit.completed': { status: 'completed', at: 'completed_at' },
  'deposit.returned': { status: 'refunded', at: 'returned_at' },
} as const
export type DepositStage = keyof typeof DEPOSIT_STAGES

// A later stage of a payment already charged by its deposit.received: only
// the status moves. A refund puts the payment among the released statuses,
// so it stops counting. Before the payment is recorded the status waits
// (updateOperationStatus parks it) and applies once it is.
export async function applyDepositStage(db: Db, stage: DepositStage, data: Data): Promise<StatusChange | null> {
  const paymentId = str(data, 'provider_payment_id')
  const at = date(str(data, DEPOSIT_STAGES[stage].at))
  if (!paymentId || !at) return null
  return updateOperationStatus(db, paymentOperationId(paymentId), DEPOSIT_STAGES[stage].status, at)
}
