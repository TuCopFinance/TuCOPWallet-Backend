import type { Pool } from 'pg'
import { fromUnits } from './config'
import { PENDING_STATUS, UNCONFIRMED_STATUS } from './engine'

export interface ClientPayment {
  id: string
  created_at: string
  status: string
  status_at: string | null
  amount_usdc: string
  amount_cop: string | null
  // The same amount in any currency; amount_cop stays for COP-only readers.
  destination_amount: { amount: string; asset: string } | null
}

export interface PaymentsPage {
  items: ClientPayment[]
  next_cursor: string | null
}

export const MAX_PAGE = 50
export const DEFAULT_PAGE = 20

interface Cursor {
  createdUs: string
  id: string
}

// Opaque to the app: the newest-first position of the last item, with the
// timestamp in whole microseconds so no precision is lost on the way back.
export function encodeCursor(c: Cursor): string {
  return Buffer.from(`${c.createdUs}:${c.id}`, 'utf8').toString('base64url')
}

// Any upstream id shape round-trips (it is a bound parameter); only control
// characters, which Postgres text cannot hold (NUL), are refused.
export function decodeCursor(raw: string): Cursor | null {
  if (!/^[A-Za-z0-9_-]{1,1100}$/.test(raw)) return null
  const m = /^(\d{1,18}):(\P{Cc}{1,200})$/u.exec(Buffer.from(raw, 'base64url').toString('utf8'))
  return m ? { createdUs: m[1]!, id: m[2]! } : null
}

interface Row {
  operation_id: string
  created_us: string
  created_at: Date
  status: string
  status_at: Date | null
  amount_units: string
  amount_cop: string | null
  fiat_amount: string | null
  fiat_currency: string | null
}

// Only confirmed payments: a hold keeps our pending:<uuid> id until confirm()
// swaps in upstream's, and the id must work on GET /direct/payments/{id}.
export async function listPayments(
  db: Pick<Pool, 'query'>,
  clientKey: string,
  limit: number,
  before: Cursor | null,
): Promise<PaymentsPage> {
  const params: unknown[] = [clientKey, limit + 1]
  let after = ''
  if (before) {
    params.push(before.createdUs, before.id)
    after = `AND (created_at, operation_id) <
                 (timestamptz 'epoch' + $3::bigint * interval '1 microsecond', $4)`
  }
  const { rows } = await db.query<Row>(
    `SELECT operation_id,
            (extract(epoch FROM created_at) * 1000000)::bigint::text AS created_us,
            created_at, status, status_at, amount_units::text AS amount_units,
            CASE WHEN fiat_currency = 'COP' THEN round(fiat_amount, 2)::text END AS amount_cop,
            round(fiat_amount, 2)::text AS fiat_amount, fiat_currency
       FROM ramp_client_operations
      WHERE client_key = $1 AND service = 'pay'
        AND operation_id NOT LIKE 'pending:%' AND status NOT IN ('${PENDING_STATUS}', '${UNCONFIRMED_STATUS}')
        ${after}
      ORDER BY created_at DESC, operation_id DESC
      LIMIT $2`,
    params,
  )
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return {
    items: page.map((r) => ({
      id: r.operation_id,
      created_at: r.created_at.toISOString(),
      status: r.status,
      status_at: r.status_at ? r.status_at.toISOString() : null,
      amount_usdc: fromUnits(BigInt(r.amount_units), 'pay'),
      amount_cop: r.amount_cop,
      destination_amount:
        r.fiat_amount !== null && r.fiat_currency !== null ? { amount: r.fiat_amount, asset: r.fiat_currency } : null,
    })),
    next_cursor: rows.length > limit && last ? encodeCursor({ createdUs: last.created_us, id: last.operation_id }) : null,
  }
}
