import { createLogger } from './logger'

const log = createLogger('lib:swapPriceImpact')

// Same ceilings the wallet applies before signing, so both sides agree:
// 5% when Pesos (COPm) or Oro (XAUt0) is involved, 1% plus our fee between
// dollar tokens. Squid refuses above 5% on its own.
export const PESOS_ORO_MAX_IMPACT_BPS = 500
export const DOLLARS_BASE_MAX_IMPACT_BPS = 100
// A fallback pool whose small-size rate is this far below the market
// (Mento or Squid at the same size) is treated as off market, whatever the
// trade size.
export const OFF_MARKET_MAX_BPS = 1500

const REFERENCE_TTL_MS = 60_000
const REFERENCE_CACHE_MAX = 500
const UNMEASURED_LOG_MS = 10 * 60_000

const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const XAUT0 = '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff'
const DOLLARS = new Set([
  '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e',
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c',
  '0x765de816845861e75a25fca122bb6898b8b1282a',
])

// Roughly US$5 of each token: small enough to sit at the pool's spot price.
const REFERENCE_AMOUNT: Readonly<Record<string, bigint>> = {
  '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e': 5_000_000n,
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c': 5_000_000n,
  '0x765de816845861e75a25fca122bb6898b8b1282a': 5n * 10n ** 18n,
  [COPM]: 20_000n * 10n ** 18n,
  [XAUT0]: 1_500n,
}

export interface PriceImpactAssessment {
  // null when the impact could not be measured: the wallet refuses those.
  impactBps: number | null
  maxBps: number
  // How far the route's small-size rate sits below the market; null when no
  // market rate was available or none was asked for.
  offMarketBps: number | null
  tooHigh: boolean
  // Sell amount that would land near the ceiling, assuming a constant-product
  // pool. A hint for the error body, never a guarantee.
  maxSellAmountEstimate: bigint | null
}

export interface PriceImpactInput {
  sellToken: string
  buyToken: string
  sellAmount: bigint
  amountOut: bigint
  // Identifies the exact route (pool, path or hops) the reference is read from.
  routeKey: string
  // Quotes the same route for another input amount. Gross output, before our fee.
  quoteAt: (amountIn: bigint) => Promise<bigint | null>
  // Market output for the same small amount, to catch a pool far off market.
  marketAt?: (amountIn: bigint) => Promise<bigint | null>
  feeBps: number
  now?: number
}

const referenceCache = new Map<string, { amountIn: bigint; amountOut: bigint; at: number }>()
const lastUnmeasuredLog = new Map<string, number>()

export function _resetPriceImpactForTests(): void {
  referenceCache.clear()
  lastUnmeasuredLog.clear()
}

export function maxImpactBps(sellToken: string, buyToken: string, feeBps: number): number {
  const s = sellToken.toLowerCase()
  const b = buyToken.toLowerCase()
  if (DOLLARS.has(s) && DOLLARS.has(b)) return DOLLARS_BASE_MAX_IMPACT_BPS + Math.max(0, Math.round(feeBps))
  return PESOS_ORO_MAX_IMPACT_BPS
}

function referenceAmount(sellToken: string, sellAmount: bigint): bigint {
  const tenth = sellAmount / 10n
  const fixed = REFERENCE_AMOUNT[sellToken.toLowerCase()]
  return fixed !== undefined && fixed < tenth ? fixed : tenth
}

function unmeasured(routeKey: string, maxBps: number, now: number): PriceImpactAssessment {
  const last = lastUnmeasuredLog.get(routeKey)
  if (last === undefined || now - last >= UNMEASURED_LOG_MS) {
    lastUnmeasuredLog.set(routeKey, now)
    log.warn(JSON.stringify({ event: 'swap_price_impact_unmeasured', route: routeKey }))
  }
  return { impactBps: null, maxBps, offMarketBps: null, tooHigh: false, maxSellAmountEstimate: null }
}

async function offMarketBps(
  marketAt: PriceImpactInput['marketAt'],
  refIn: bigint,
  refOut: bigint,
): Promise<number | null> {
  if (!marketAt) return null
  let market: bigint | null
  try {
    market = await marketAt(refIn)
  } catch {
    market = null
  }
  if (market === null || market <= 0n) return null
  return Math.max(0, 10_000 - Number((refOut * 10_000n) / market))
}

// Price impact = how far the requested trade's rate falls below the rate the
// same route gives for a small amount.
export async function assessPriceImpact(input: PriceImpactInput): Promise<PriceImpactAssessment> {
  const now = input.now ?? Date.now()
  const maxBps = maxImpactBps(input.sellToken, input.buyToken, input.feeBps)
  const refIn = referenceAmount(input.sellToken, input.sellAmount)
  if (refIn <= 0n || input.amountOut <= 0n) return unmeasured(input.routeKey, maxBps, now)

  const cacheKey = `${input.routeKey}:${refIn}`
  let ref = referenceCache.get(cacheKey)
  if (!ref || now - ref.at >= REFERENCE_TTL_MS) {
    let out: bigint | null
    try {
      out = await input.quoteAt(refIn)
    } catch {
      out = null
    }
    if (out === null || out <= 0n) return unmeasured(input.routeKey, maxBps, now)
    ref = { amountIn: refIn, amountOut: out, at: now }
    referenceCache.delete(cacheKey)
    referenceCache.set(cacheKey, ref)
    if (referenceCache.size > REFERENCE_CACHE_MAX) {
      const oldest = referenceCache.keys().next().value
      if (oldest !== undefined) referenceCache.delete(oldest)
    }
  }

  const ratioBps = (input.amountOut * ref.amountIn * 10_000n) / (input.sellAmount * ref.amountOut)
  const impactBps = Math.max(0, 10_000 - Number(ratioBps))
  const offMarket = await offMarketBps(input.marketAt, ref.amountIn, ref.amountOut)
  const impactTooHigh = impactBps > maxBps
  const tooHigh = impactTooHigh || (offMarket !== null && offMarket > OFF_MARKET_MAX_BPS)
  const maxSellAmountEstimate =
    impactTooHigh && !(offMarket !== null && offMarket > OFF_MARKET_MAX_BPS)
      ? (input.sellAmount * BigInt(maxBps) * BigInt(10_000 - Math.min(impactBps, 9_999))) /
        (BigInt(10_000 - maxBps) * BigInt(impactBps))
      : null
  return { impactBps, maxBps, offMarketBps: offMarket, tooHigh, maxSellAmountEstimate }
}

// Same unit Squid uses for estimatedPriceImpact: a percent string.
export function formatImpactPercent(impactBps: number | null): string | null {
  return impactBps === null ? null : (impactBps / 100).toFixed(2)
}

// Squid answers 400 "Price impact is above 5%..." or "Low liquidity, please
// reduce swap amount" when it refuses a size.
export function isSquidPriceImpactRefusal(status: number | undefined, message: string): boolean {
  return status === 400 && /price impact is above|low liquidity/i.test(message)
}

export function _referenceCacheSizeForTests(): number {
  return referenceCache.size
}
