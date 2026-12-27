import { createLogger } from './logger'
import { copUsdRate } from './mentoMarket'
import { marketQuote, type MarketSource } from './swapMarketAnchor'
import { OFF_MARKET_MAX_BPS } from './swapPriceImpact'

const log = createLogger('lib:swapPesosReference')

const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const COPM_DECIMALS = 18
const SMALL_COPM = 20_000n * 10n ** 18n
const DOLLAR_DECIMALS: Readonly<Record<string, number>> = {
  '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e': 6,
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c': 6,
  '0x765de816845861e75a25fca122bb6898b8b1282a': 18,
}

export type PesosSource = MarketSource | 'squid_reverse'

export interface PesosQuote {
  amountOut: bigint
  source: PesosSource
}

// True for COPm against a dollar token, in either direction.
export function isPesosDollarPair(sellToken: string, buyToken: string): boolean {
  const sell = sellToken.toLowerCase()
  const buy = buyToken.toLowerCase()
  return (sell === COPM && buy in DOLLAR_DECIMALS) || (buy === COPM && sell in DOLLAR_DECIMALS)
}

// Distance in bps between a COPm price and the official rate, on either side.
// The official rate sits several points from what COPm trades at, so this only
// tells whether a price has drifted away; it is never part of a loss. null
// when the rate can't be read or the pair is not COPm against a dollar token.
export async function officialGapBps(
  sellToken: string,
  buyToken: string,
  amountIn: bigint,
  amountOut: bigint,
): Promise<number | null> {
  if (!isPesosDollarPair(sellToken, buyToken) || amountIn <= 0n || amountOut <= 0n) return null
  const official = await copUsdRate()
  if (!official) return null
  const selling = sellToken.toLowerCase() === COPM
  const [pesos, dollars, dollarToken] = selling
    ? [amountIn, amountOut, buyToken]
    : [amountOut, amountIn, sellToken]
  const scale = 10n ** BigInt(COPM_DECIMALS - DOLLAR_DECIMALS[dollarToken.toLowerCase()]!)
  const expected = (dollars * scale * official.denominator) / official.numerator
  if (expected <= 0n) return null
  const gap = pesos > expected ? pesos - expected : expected - pesos
  return Number((gap * 10_000n + expected - 1n) / expected)
}

// Market output of COPm for a dollar token. Squid can refuse to sell COPm at
// any size and still buy it. That rate inverted includes the seller's own
// costs, so it can only overstate the loss, never hide it. It may read the
// same pool the swap uses, so the official rate checks that the pool has not
// drifted away.
export async function pesosMarket(
  sellToken: string,
  amountIn: bigint,
): Promise<PesosQuote | 'off_market' | null> {
  const direct = await marketQuote(sellToken, COPM, amountIn)
  if (direct) return { amountOut: direct.amountOut, source: direct.source }
  if (!isPesosDollarPair(sellToken, COPM)) return null
  const reverse = await marketQuote(COPM, sellToken, SMALL_COPM)
  if (reverse?.source !== 'squid') return null
  const amountOut = (amountIn * SMALL_COPM) / reverse.netAmountOut
  const gap = await officialGapBps(sellToken, COPM, reverse.netAmountOut, SMALL_COPM)
  if (gap === null) return null
  if (gap > OFF_MARKET_MAX_BPS) {
    log.warn(JSON.stringify({ event: 'swap_pesos_reference_off_market', sellToken, gapBps: gap }))
    return 'off_market'
  }
  return { amountOut, source: 'squid_reverse' }
}

// The market price a quote is measured against, for any pair.
export async function marketReference(
  sellToken: string,
  buyToken: string,
  amountIn: bigint,
): Promise<PesosQuote | null> {
  if (buyToken.toLowerCase() !== COPM) {
    const quote = await marketQuote(sellToken, buyToken, amountIn)
    return quote && { amountOut: quote.amountOut, source: quote.source }
  }
  const quote = await pesosMarket(sellToken, amountIn)
  return quote === 'off_market' ? null : quote
}
