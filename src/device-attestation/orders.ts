import type { Pool, PoolClient } from 'pg'
import { COMPLETED_STATUSES, RELEASED_STATUSES, withTransaction } from '../tucopramp-limits/engine'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
// A hold with no order id: the ramp never said whether it created one.
const UNCONFIRMED_OPEN_MS = 10 * 60 * 1000
// Nothing told us the order ended (a lost notice). It stops blocking then.
const OPEN_ORDER_MAX_MS = 3 * DAY_MS
const isClosed = (status: string): boolean => [...RELEASED_STATUSES, ...COMPLETED_STATUSES].includes(status)
const PENDING = 'PENDING'

export interface OrderLimits {
  perWalletDay: number
  perDeviceDay: number
  perIpHour: number
  open: number
}

export interface OrderOwner {
  wallet: string
  deviceRef: string | null
  ipRef: string | null
}

export type LimitCheck = 'open_order' | 'wallet_day' | 'device_day' | 'ip_hour'

export type OrderHold =
  | { ok: true; id: string; replay: boolean }
  | { ok: false; check: LimitCheck; retryAfterSeconds: number | null }

interface Usage {
  used: number
  oldest: Date | null
}

async function usage(
  tx: PoolClient,
  column: 'wallet' | 'device_ref' | 'ip_ref',
  value: string,
  since: Date,
): Promise<Usage> {
  const { rows } = await tx.query<{ used: string; oldest: Date | null }>(
    `SELECT count(*) AS used, min(created_at) AS oldest FROM device_ramp_orders WHERE ${column} = $1 AND created_at > $2`,
    [value, since],
  )
  return { used: Number(rows[0]?.used ?? 0), oldest: rows[0]?.oldest ?? null }
}

// Counts and holds in one step, under locks taken in a fixed order, so orders
// sent at the same moment cannot all fit into the last free place.
export async function holdOrder(
  db: Pool,
  owner: OrderOwner,
  limits: OrderLimits,
  idempotencyKey: string | null,
  now: Date,
): Promise<OrderHold> {
  return withTransaction(db, async (tx) => {
    const locks = [
      `wallet:${owner.wallet}`,
      ...(owner.deviceRef ? [`device:${owner.deviceRef}`] : []),
      ...(owner.ipRef ? [`ip:${owner.ipRef}`] : []),
    ].sort()
    for (const lock of locks) await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lock])

    // The same request sent again is the same order upstream, not a new one.
    if (idempotencyKey) {
      const { rows } = await tx.query<{ id: string }>(
        `SELECT id FROM device_ramp_orders WHERE wallet = $1 AND idempotency_key = $2 AND created_at > $3 LIMIT 1`,
        [owner.wallet, idempotencyKey, new Date(now.getTime() - DAY_MS)],
      )
      if (rows[0]) return { ok: true, id: rows[0].id, replay: true }
    }

    const open = await tx.query<{ used: string }>(
      `SELECT count(*) AS used FROM device_ramp_orders
        WHERE (wallet = $1 OR device_ref = $2) AND closed_at IS NULL
          AND created_at > CASE WHEN order_id IS NULL THEN $3::timestamptz ELSE $4::timestamptz END`,
      [
        owner.wallet,
        owner.deviceRef,
        new Date(now.getTime() - UNCONFIRMED_OPEN_MS),
        new Date(now.getTime() - OPEN_ORDER_MAX_MS),
      ],
    )
    if (Number(open.rows[0]?.used ?? 0) >= limits.open) return { ok: false, check: 'open_order', retryAfterSeconds: null }

    const windows = [
      { check: 'wallet_day', column: 'wallet', value: owner.wallet, max: limits.perWalletDay, ms: DAY_MS },
      { check: 'device_day', column: 'device_ref', value: owner.deviceRef, max: limits.perDeviceDay, ms: DAY_MS },
      { check: 'ip_hour', column: 'ip_ref', value: owner.ipRef, max: limits.perIpHour, ms: HOUR_MS },
    ] as const
    for (const w of windows) {
      if (w.value === null) continue
      const { used, oldest } = await usage(tx, w.column, w.value, new Date(now.getTime() - w.ms))
      if (used >= w.max) {
        const freesAt = (oldest ?? now).getTime() + w.ms
        return { ok: false, check: w.check, retryAfterSeconds: Math.max(1, Math.ceil((freesAt - now.getTime()) / 1000)) }
      }
    }

    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO device_ramp_orders (wallet, device_ref, ip_ref, idempotency_key, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [owner.wallet, owner.deviceRef, owner.ipRef, idempotencyKey, PENDING, now],
    )
    return { ok: true, id: rows[0]!.id, replay: false }
  })
}

export async function releaseOrder(db: Pool, holdId: string): Promise<void> {
  await db.query('DELETE FROM device_ramp_orders WHERE id = $1 AND order_id IS NULL', [holdId])
}

export async function confirmOrder(db: Pool, holdId: string, orderId: string, status: string): Promise<void> {
  await db.query(
    `UPDATE device_ramp_orders
        SET order_id = $2, status = $3, closed_at = CASE WHEN $4 THEN now() ELSE closed_at END
      WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM device_ramp_orders o WHERE o.order_id = $2 AND o.id <> $1)`,
    [holdId, orderId, status, isClosed(status)],
  )
}

// Called with every order status that passes by: the notices from the ramp and
// the answers the app reads. Only the ones that end an order matter.
export async function closeOrders(
  db: Pick<Pool, 'query'>,
  seen: ReadonlyArray<{ orderId: string; status: string }>,
): Promise<void> {
  const closed = seen.filter((o) => isClosed(o.status))
  if (closed.length === 0) return
  await db.query(
    `UPDATE device_ramp_orders d SET status = s.status, closed_at = now()
       FROM unnest($1::text[], $2::text[]) AS s(order_id, status)
      WHERE d.order_id = s.order_id AND d.closed_at IS NULL`,
    [closed.map((o) => o.orderId), closed.map((o) => o.status)],
  )
}
