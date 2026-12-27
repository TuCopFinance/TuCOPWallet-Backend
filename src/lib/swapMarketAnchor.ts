import { createLogger } from './logger'
import { getMentoQuote, getMentoRoute } from './mento'
import { squidRoute, type SquidFeeCost } from './squid'

const log = createLogger('lib:swapMarketAnchor')

const ANCHOR_TTL_MS = 60_000
const ANCHOR_CACHE_MAX = 500
const CELO_CHAIN = '42220'
// Quote-only probe address: no balance, no allowance, never signs.
const PROBE_ADDRESS = '0x000000000000000000000000000000000000dEaD'

export type MarketSource = 'mento' | 'squid'

export interface MarketQuote {
  // Before fees.
  amountOut: bigint
  // What the source quoted, after the fees it takes itself.
  netAmountOut: bigint
  source: MarketSource
}

const anchorCache = new Map<string, { quote: MarketQuote | null; at: number }>()
let unreadableFeesLogged = false

export function _resetMarketAnchorForTests(): void {
  anchorCache.clear()
  unreadableFeesLogged = false
}

async function fromMento(sellToken: string, buyToken: string, amountIn: bigint): Promise<bigint | null> {
  const route = getMentoRoute(sellToken, buyToken)
  if (!route) return null
  try {
    const q = await getMentoQuote(route, amountIn)
    return q && q.amountOut > 0n ? q.amountOut : null
  } catch {
    return null
  }
}

// Squid takes the fee tied to our integrator id even when the request asks for
// none, so its output is already net of it. Adds back only what the answer
// reports, on the side it was taken from; anything unreadable leaves the
// output as quoted, which can understate a loss but never inflate it.
function beforeFees(
  out: bigint,
  amountIn: bigint,
  sellToken: string,
  buyToken: string,
  feeCosts: readonly SquidFeeCost[] | undefined,
): bigint {
  let sold = 0n
  let bought = 0n
  let unreadable = feeCosts === undefined
  for (const fee of feeCosts ?? []) {
    if (!/^(integrator|service)/i.test(fee.name ?? '')) continue
    const token = fee.token?.address?.toLowerCase()
    const amount = /^\d+$/.test(fee.amount ?? '') ? BigInt(fee.amount!) : null
    if (amount !== null && token === sellToken.toLowerCase()) sold += amount
    else if (amount !== null && token === buyToken.toLowerCase()) bought += amount
    else unreadable = true
  }
  if (unreadable && !unreadableFeesLogged) {
    unreadableFeesLogged = true
    log.warn(JSON.stringify({ event: 'swap_market_anchor_fees_unreadable', sellToken, buyToken, feeCosts: feeCosts ?? null }))
  }
  return sold >= amountIn ? out : ((out + bought) * amountIn) / (amountIn - sold)
}

async function fromSquid(
  sellToken: string,
  buyToken: string,
  amountIn: bigint,
): Promise<{ gross: bigint; net: bigint } | null> {
  const integratorId = process.env.SQUID_INTEGRATOR_ID
  if (!integratorId) return null
  try {
    const r = await squidRoute(
      {
        fromAddress: PROBE_ADDRESS,
        fromChain: CELO_CHAIN,
        fromToken: sellToken,
        fromAmount: amountIn.toString(),
        toChain: CELO_CHAIN,
        toToken: buyToken,
        toAddress: PROBE_ADDRESS,
        slippage: 1,
        quoteOnly: true,
      },
      integratorId,
    )
    const out = r.route?.estimate?.toAmount
    if (typeof out !== 'string' || !/^\d+$/.test(out) || BigInt(out) <= 0n) return null
    const net = BigInt(out)
    return { net, gross: beforeFees(net, amountIn, sellToken, buyToken, r.route.estimate.feeCosts) }
  } catch {
    return null
  }
}

// Market output for a small amount, from Mento's oracle-priced pools first and
// Squid's aggregated route second, with the source that answered. Used to spot
// a fallback pool that is far from the market and to name the loss reference;
// null when neither answers.
export async function marketQuote(
  sellToken: string,
  buyToken: string,
  amountIn: bigint,
  now: number = Date.now(),
): Promise<MarketQuote | null> {
  if (amountIn <= 0n) return null
  const key = `${sellToken.toLowerCase()}>${buyToken.toLowerCase()}:${amountIn}`
  const hit = anchorCache.get(key)
  if (hit && now - hit.at < ANCHOR_TTL_MS) return hit.quote

  const mento = await fromMento(sellToken, buyToken, amountIn)
  const squid = mento === null ? await fromSquid(sellToken, buyToken, amountIn) : null
  const quote: MarketQuote | null =
    mento !== null
      ? { amountOut: mento, netAmountOut: mento, source: 'mento' }
      : squid !== null
        ? { amountOut: squid.gross, netAmountOut: squid.net, source: 'squid' }
        : null
  if (quote === null) {
    log.info(JSON.stringify({ event: 'swap_market_anchor_unavailable', pair: key.split(':')[0] }))
  }
  anchorCache.delete(key)
  anchorCache.set(key, { quote, at: now })
  if (anchorCache.size > ANCHOR_CACHE_MAX) {
    const oldest = anchorCache.keys().next().value
    if (oldest !== undefined) anchorCache.delete(oldest)
  }
  return quote
}

export async function marketAmountOut(
  sellToken: string,
  buyToken: string,
  amountIn: bigint,
  now: number = Date.now(),
): Promise<bigint | null> {
  return (await marketQuote(sellToken, buyToken, amountIn, now))?.amountOut ?? null
}
