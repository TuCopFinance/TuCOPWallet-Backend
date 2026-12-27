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
// Highest total loss a user can accept on a Pesos/Oro swap with
// acceptedImpactBps. Never lifts the off-market cut above.
export const ACCEPTED_LOSS_MAX_BPS = 1500

const REFERENCE_TTL_MS = 60_000
const REFERENCE_CACHE_MAX = 500
const UNMEASURED_LOG_MS = 10 * 60_000
const ESTIMATE_CHECKS = 3

const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const XAUT0 = '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff'
const DOLLARS = new Set([
  '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e',
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c',
  '0x765de816845861e75a25fca122bb6898b8b1282a',
])

// Roughly US$5 of each token: small enough to sit at the pool's spot price.
const REFERENCE_USD = 5n
const REFERENCE_AMOUNT: Readonly<Record<string, bigint>> = {
  '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e': 5_000_000n,
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c': 5_000_000n,
  '0x765de816845861e75a25fca122bb6898b8b1282a': 5n * 10n ** 18n,
  [COPM]: 20_000n * 10n ** 18n,
  [XAUT0]: 1_500n,
}

// 'squid_reverse': the opposite Squid price inverted. 'squid_small': Squid's own
// price for a small amount, on a Squid route, within the official rate's band.
export type LossReference = 'mento' | 'squid' | 'squid_reverse' | 'squid_small' | 'market' | 'none'
export type RefusalReason = 'amount_too_large' | 'loss_too_large'

export interface PriceImpactAssessment {
  // null when the impact could not be measured: the wallet refuses those.
  impactBps: number | null
  // Ceiling the impact was held to: the default one, or the one the user
  // accepted when that applied.
  maxBps: number
  // How far the route's small-size rate sits below the market; null when no
  // market rate was available or none was asked for.
  offMarketBps: number | null
  // 1 - (1 - offMarket)(1 - impact): the whole loss against `reference`;
  // null when the market rate could not be read.
  totalLossBps: number | null
  reference: LossReference
  tooHigh: boolean
  reason: RefusalReason | null
  // Largest sell amount that stays under the ceiling that applies, checked
  // with a real quote on the same route; null when none was found.
  maxSellAmountEstimate: bigint | null
}

export type MarketAnswer =
  | bigint
  | { amountOut: bigint; source: 'mento' | 'squid' | 'squid_reverse' }
  | null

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
  marketAt?: (amountIn: bigint) => Promise<MarketAnswer>
  // The route is the market itself (Mento): no gap to measure.
  isMarket?: 'mento'
  // Loss the user accepted (acceptedImpactBps), already range checked.
  acceptedBps?: number
  feeBps: number
  // Our fee actually taken on this route; part of the total loss.
  chargedFeeBps?: number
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

export function acceptsLoss(sellToken: string, buyToken: string): boolean {
  return !(DOLLARS.has(sellToken.toLowerCase()) && DOLLARS.has(buyToken.toLowerCase()))
}

// Rough dollar value of a sell amount, from the same ~US$5 reference table.
// Only for coarse buckets; null for tokens outside the table.
export function approxUsd(sellToken: string, amount: bigint): number | null {
  const ref = REFERENCE_AMOUNT[sellToken.toLowerCase()]
  if (ref === undefined) return null
  return Number((amount * REFERENCE_USD * 100n) / ref) / 100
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
  return {
    impactBps: null,
    maxBps,
    offMarketBps: null,
    totalLossBps: null,
    reference: 'none',
    tooHigh: false,
    reason: null,
    maxSellAmountEstimate: null,
  }
}

async function offMarket(
  marketAt: PriceImpactInput['marketAt'],
  refIn: bigint,
  refOut: bigint,
): Promise<{ bps: number; reference: LossReference } | null> {
  if (!marketAt) return null
  let answer: MarketAnswer
  try {
    answer = await marketAt(refIn)
  } catch {
    answer = null
  }
  if (answer === null) return null
  const market = typeof answer === 'bigint' ? answer : answer.amountOut
  if (market <= 0n) return null
  return {
    bps: Math.max(0, 10_000 - Number((refOut * 10_000n) / market)),
    reference: typeof answer === 'bigint' ? 'market' : answer.source,
  }
}

function impactAt(sellAmount: bigint, amountOut: bigint, ref: { amountIn: bigint; amountOut: bigint }): number {
  const ratioBps = (amountOut * ref.amountIn * 10_000n) / (sellAmount * ref.amountOut)
  return Math.max(0, 10_000 - Number(ratioBps))
}

export interface MarketLoss {
  totalLossBps: number
  reference: LossReference
  // The small amount and its market output, which the loss is measured with.
  smallIn: bigint
  smallOut: bigint
}

// Total loss of a quote already net of our fee against the market price of a
// small amount. On a Squid route the market price can come from Squid itself,
// which can't show a rate that is off market: check it before deciding on the
// result. null when it can't be measured.
export async function lossAgainstMarket(input: {
  sellToken: string
  sellAmount: bigint
  marketAt: (amountIn: bigint) => Promise<MarketAnswer>
}): Promise<((amountOut: bigint) => MarketLoss) | null> {
  const amountIn = REFERENCE_AMOUNT[input.sellToken.toLowerCase()]
  if (amountIn === undefined || input.sellAmount <= 0n) return null
  const answer = await input.marketAt(amountIn).catch(() => null)
  if (answer === null) return null
  const market = typeof answer === 'bigint' ? answer : answer.amountOut
  if (market <= 0n) return null
  const reference = typeof answer === 'bigint' ? 'market' : answer.source
  return (amountOut) => ({
    totalLossBps: impactAt(input.sellAmount, amountOut, { amountIn, amountOut: market }),
    reference,
    smallIn: amountIn,
    smallOut: market,
  })
}

// Impact that keeps the total loss at `totalBps` given the market gap.
function impactForTotal(totalBps: number, offBps: number): number {
  if (offBps >= totalBps) return 0
  return Math.floor(10_000 - ((10_000 - totalBps) * 10_000) / (10_000 - offBps))
}

// Constant-product guess for the size that lands at `limitBps`, then checked
// with real quotes and shrunk until it fits.
async function sizeUnder(
  input: PriceImpactInput,
  ref: { amountIn: bigint; amountOut: bigint },
  impactBps: number,
  limitBps: number,
): Promise<bigint | null> {
  if (limitBps <= 0 || impactBps <= limitBps) return null
  let size =
    (input.sellAmount * BigInt(limitBps) * BigInt(10_000 - Math.min(impactBps, 9_999))) /
    (BigInt(10_000 - limitBps) * BigInt(impactBps))
  for (let i = 0; i < ESTIMATE_CHECKS && size > ref.amountIn; i++) {
    let out: bigint | null
    try {
      out = await input.quoteAt(size)
    } catch {
      out = null
    }
    if (out === null || out <= 0n) return null
    if (impactAt(size, out, ref) <= limitBps) return size
    size = (size * 9n) / 10n
  }
  return null
}

// Price impact = how far the requested trade's rate falls below the rate the
// same route gives for a small amount.
export async function assessPriceImpact(input: PriceImpactInput): Promise<PriceImpactAssessment> {
  const now = input.now ?? Date.now()
  const defaultMax = maxImpactBps(input.sellToken, input.buyToken, input.feeBps)
  const refIn = referenceAmount(input.sellToken, input.sellAmount)
  if (refIn <= 0n || input.amountOut <= 0n) return unmeasured(input.routeKey, defaultMax, now)

  const cacheKey = `${input.routeKey}:${refIn}`
  let ref = referenceCache.get(cacheKey)
  if (!ref || now - ref.at >= REFERENCE_TTL_MS) {
    let out: bigint | null
    try {
      out = await input.quoteAt(refIn)
    } catch {
      out = null
    }
    if (out === null || out <= 0n) return unmeasured(input.routeKey, defaultMax, now)
    ref = { amountIn: refIn, amountOut: out, at: now }
    referenceCache.delete(cacheKey)
    referenceCache.set(cacheKey, ref)
    if (referenceCache.size > REFERENCE_CACHE_MAX) {
      const oldest = referenceCache.keys().next().value
      if (oldest !== undefined) referenceCache.delete(oldest)
    }
  }

  const impactBps = impactAt(input.sellAmount, input.amountOut, ref)
  const gap = input.isMarket
    ? { bps: 0, reference: input.isMarket as LossReference }
    : await offMarket(input.marketAt, ref.amountIn, ref.amountOut)
  const offMarketBps = input.marketAt || input.isMarket ? (gap?.bps ?? null) : null
  const feeBps = Math.min(Math.max(0, Math.round(input.chargedFeeBps ?? 0)), 9_999)
  const outsideImpactBps = gap === null ? null : 10_000 - ((10_000 - gap.bps) * (10_000 - feeBps)) / 10_000
  const totalLossBps =
    outsideImpactBps === null
      ? null
      : Math.round(10_000 - ((10_000 - outsideImpactBps) * (10_000 - impactBps)) / 10_000)
  const reference: LossReference = gap?.reference ?? 'none'
  const offMarketTooFar = offMarketBps !== null && offMarketBps > OFF_MARKET_MAX_BPS

  // Pesos/Oro are held to the total loss whenever it is measured; the
  // accepted loss only widens that ceiling. Every pair stops at the 15% total.
  const pesos = acceptsLoss(input.sellToken, input.buyToken)
  const accepted =
    input.acceptedBps !== undefined && pesos
      ? Math.min(Math.max(0, Math.floor(input.acceptedBps)), ACCEPTED_LOSS_MAX_BPS)
      : null
  const widened = accepted !== null && accepted > defaultMax && totalLossBps !== null
  const maxBps = widened ? accepted : defaultMax
  const onTotal = pesos && totalLossBps !== null

  const fitTarget = (): number =>
    onTotal ? impactForTotal(Math.min(maxBps, ACCEPTED_LOSS_MAX_BPS), outsideImpactBps!) : maxBps

  let tooHigh: boolean
  let reason: RefusalReason | null = null
  let maxSellAmountEstimate: bigint | null = null
  if (offMarketTooFar) {
    tooHigh = true
    reason = 'loss_too_large'
  } else if (totalLossBps !== null && totalLossBps > ACCEPTED_LOSS_MAX_BPS) {
    tooHigh = true
    reason = 'loss_too_large'
    maxSellAmountEstimate = await sizeUnder(input, ref, impactBps, fitTarget())
  } else {
    tooHigh = onTotal ? totalLossBps! > maxBps : impactBps > maxBps
    if (tooHigh) {
      reason = 'amount_too_large'
      maxSellAmountEstimate = await sizeUnder(input, ref, impactBps, fitTarget())
    }
  }

  return { impactBps, maxBps, offMarketBps, totalLossBps, reference, tooHigh, reason, maxSellAmountEstimate }
}

// Holds a quote that comes with its total loss already measured (a Squid
// route) to the same ceilings: 5%, or what the user accepted, never over 15%.
export function assessMeasuredLoss(input: {
  impactBps: number
  totalLossBps: number
  offMarketBps: number | null
  reference: LossReference
  acceptedBps?: number
}): PriceImpactAssessment {
  const accepted = Math.max(0, Math.floor(input.acceptedBps ?? 0))
  const maxBps = Math.min(Math.max(PESOS_ORO_MAX_IMPACT_BPS, accepted), ACCEPTED_LOSS_MAX_BPS)
  const { impactBps, totalLossBps, offMarketBps, reference } = input
  const tooHigh = totalLossBps > maxBps
  return {
    impactBps,
    maxBps,
    offMarketBps,
    totalLossBps,
    reference,
    tooHigh,
    reason: !tooHigh ? null : totalLossBps > ACCEPTED_LOSS_MAX_BPS ? 'loss_too_large' : 'amount_too_large',
    maxSellAmountEstimate: null,
  }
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
