import type { Pool } from 'pg'
import { env } from '../lib/env'
import { rampFetch } from './ramp-call'
import { createLogger } from '../lib/logger'

const log = createLogger('tucopramp-limits:rates')

// The rate is fetched before the webhook transaction opens, and the wait is
// kept short; with no rate the deposit is stored in fiat and converted later.
// Upstream allows 120 requests a minute per consumer, so a minute of cache.
const TIMEOUT_MS = 3_000
const TTL_MS = 60 * 1000
const FIAT = new Set(['COP', 'BRL', 'MXN'])

export interface FxRate {
  // Units of the fiat currency per 1 USDC, as a decimal string. It is the
  // provider's sell rate (the one pay uses), not the deposit rate, so the
  // converted amount is an approximation, good enough for limits only.
  value: string
  observedAt: Date
}

const cache = new Map<string, { rate: FxRate; expiresAt: number }>()

export function _resetRatesForTests(): void {
  cache.clear()
}

export function isFiat(asset: string | null | undefined): asset is string {
  return typeof asset === 'string' && FIAT.has(asset.toUpperCase())
}

const DECIMAL = /^\d+(\.\d+)?$/

function scaled(value: string): { int: bigint; scale: bigint } {
  const [whole, frac = ''] = value.split('.')
  return { int: BigInt(`${whole}${frac}`), scale: 10n ** BigInt(frac.length) }
}

// micro-USDC for a fiat amount, rounded up: a limit is better charged a unit
// too much than a unit too little.
export function fiatToUnits(amount: string, rate: string): bigint {
  if (!DECIMAL.test(amount) || !DECIMAL.test(rate)) throw new Error('not a decimal')
  const a = scaled(amount)
  const r = scaled(rate)
  if (r.int === 0n) throw new Error('zero rate')
  const num = a.int * 1_000_000n * r.scale
  const den = r.int * a.scale
  return (num + den - 1n) / den
}

// Null when the rate cannot be had right now; the caller keeps the fiat amount.
export async function fiatPerUsdc(currency: string, now: number = Date.now()): Promise<FxRate | null> {
  const ccy = currency.toUpperCase()
  const hit = cache.get(ccy)
  if (hit && hit.expiresAt > now) return hit.rate
  const upstream = env.TUCOPRAMP_UPSTREAM_URL
  const key = env.TUCOPRAMP_CONSUMER_KEY_PROD
  if (!upstream || !key) return null
  try {
    const query = ccy === 'COP' ? '' : `?currency=${encodeURIComponent(ccy)}`
    const res = await rampFetch(
      'rates',
      `${upstream.replace(/\/+$/, '')}/direct/rates${query}`,
      { method: 'GET', headers: { 'X-TuCOPRamp-Key': key } },
      TIMEOUT_MS,
      { noClientIp: true },
    )
    if (!res.ok) throw new Error(`rates answered ${res.status}`)
    const body = (await res.json()) as { rate?: { value?: unknown; quote?: unknown; observed_at?: unknown } }
    const value = body.rate?.value
    const quote = body.rate?.quote
    if (typeof value !== 'string' || !DECIMAL.test(value) || (typeof quote === 'string' && quote.toUpperCase() !== ccy)) {
      throw new Error('rates answer without a usable rate')
    }
    const observed = typeof body.rate?.observed_at === 'string' ? Date.parse(body.rate.observed_at) : NaN
    const rate = { value, observedAt: new Date(Number.isNaN(observed) ? now : observed) }
    cache.set(ccy, { rate, expiresAt: now + TTL_MS })
    return rate
  } catch (err) {
    log.warn(`no ${ccy} rate: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

// Deposits stored in fiat while no rate was available get their USDC units
// once one is. Returns how many were converted.
export async function convertPendingFiat(db: Pick<Pool, 'query'>, currency: string, rate: FxRate): Promise<number> {
  const result = await db.query(
    `UPDATE ramp_client_operations
        SET amount_units = ceil(fiat_amount * 1000000 / $2::numeric)::bigint,
            fx_rate = $2::numeric, fx_rate_at = $3
      WHERE fiat_currency = $1 AND fx_rate IS NULL AND fiat_amount IS NOT NULL`,
    [currency.toUpperCase(), rate.value, rate.observedAt],
  )
  return result.rowCount ?? 0
}
