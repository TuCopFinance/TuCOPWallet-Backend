import type { Pool } from 'pg'

export interface FiatAmount {
  amount: string
  currency: string
}

export interface PayQuote {
  clientKey: string
  units: bigint
  fiat: FiatAmount | null
}

// A pay quote lives 2 minutes upstream; kept longer here so a payment sent
// right at the edge is still recognised.
export const PAY_QUOTE_TTL_MS = 5 * 60 * 1000

export async function rememberPayQuote(db: Pool, id: string, quote: PayQuote, now: Date): Promise<void> {
  await db.query('DELETE FROM ramp_client_pay_quotes WHERE expires_at <= $1', [now])
  // A quote id belongs to the client it was first answered to.
  await db.query(
    `INSERT INTO ramp_client_pay_quotes
       (quote_id, client_key, amount_units, fiat_amount, fiat_currency, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (quote_id) DO UPDATE SET
       amount_units = EXCLUDED.amount_units,
       fiat_amount = EXCLUDED.fiat_amount,
       fiat_currency = EXCLUDED.fiat_currency,
       expires_at = EXCLUDED.expires_at
     WHERE ramp_client_pay_quotes.client_key = EXCLUDED.client_key`,
    [
      id,
      quote.clientKey,
      quote.units.toString(),
      quote.fiat?.amount ?? null,
      quote.fiat?.currency ?? null,
      new Date(now.getTime() + PAY_QUOTE_TTL_MS),
    ],
  )
}

export async function findPayQuote(db: Pool, id: string, now: Date): Promise<PayQuote | null> {
  const { rows } = await db.query<{
    client_key: string
    amount_units: string
    fiat_amount: string | null
    fiat_currency: string | null
  }>(
    `SELECT client_key, amount_units::text AS amount_units, fiat_amount, fiat_currency
       FROM ramp_client_pay_quotes
      WHERE quote_id = $1 AND expires_at > $2`,
    [id, now],
  )
  const row = rows[0]
  if (!row) return null
  return {
    clientKey: row.client_key,
    units: BigInt(row.amount_units),
    fiat:
      row.fiat_amount !== null && row.fiat_currency !== null
        ? { amount: row.fiat_amount, currency: row.fiat_currency }
        : null,
  }
}

export async function forgetPayQuote(db: Pool, id: string): Promise<void> {
  await db.query('DELETE FROM ramp_client_pay_quotes WHERE quote_id = $1', [id])
}
