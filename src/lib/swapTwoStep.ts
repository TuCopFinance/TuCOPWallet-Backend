import { createHmac, timingSafeEqual } from 'crypto'
import { z } from 'zod'
import { firstZodIssueAsError, zBoolString } from '../routes/schemas/common'
import { createLogger } from './logger'
import { copUsdRate } from './mentoMarket'
import { swapQuoteRouteTotal } from './metrics'
import { marketQuote } from './swapMarketAnchor'
import {
  ACCEPTED_LOSS_MAX_BPS,
  OFF_MARKET_MAX_BPS,
  PESOS_ORO_MAX_IMPACT_BPS,
  type MarketAnswer,
} from './swapPriceImpact'
import { getMixedQuote, getMixedRoute, type MixedRoute } from './uniswapMixed'
import { isEip7702Delegated, readIntegratorFee } from './uniswapV4Executor'

const log = createLogger('lib:swapTwoStep')

const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'

// About US$5 of each token: small enough to read a rate without size impact.
const SMALL_AMOUNT: Readonly<Record<string, bigint>> = {
  [USDT]: 5_000_000n,
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c': 5_000_000n,
  '0x765de816845861e75a25fca122bb6898b8b1282a': 5n * 10n ** 18n,
  '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff': 1_500n,
  [COPM]: 20_000n * 10n ** 18n,
}
const ESTIMATE_CHECKS = 3
const TOKEN_TTL_MS = 30 * 60_000
const MIN_SECRET_BYTES = 32

export interface TwoStepOutcome {
  status: number
  body: unknown
  retryAfter?: string
}

export interface TwoStepQuoteOptions {
  emitEvents?: boolean
  // Leaves our fee out, and Squid with it: it is charged on the second step only.
  withoutFee?: boolean
  marketAt?: (amountIn: bigint) => Promise<MarketAnswer>
}

export interface TwoStepDeps {
  chainEnabled: boolean
  runQuote: (query: Record<string, string>, opts?: TwoStepQuoteOptions) => Promise<TwoStepOutcome>
}

type PesosReference = 'mento' | 'squid' | 'squid_reverse'

// amountOut / amountIn, both in base units.
interface Rate {
  amountIn: bigint
  amountOut: bigint
}

const paramsSchema = z.object({
  twoStep: zBoolString.optional(),
  // Second step only: details.next_leg.token from the first step.
  twoStepToken: z.string().min(1).max(1024).optional(),
})

const tokenSchema = z.object({
  wallet: z.string(),
  sellToken: z.string(),
  sellAmount: z.string(),
  // What the original sell amount was worth in USDT, at market.
  reference: z.string().regex(/^[1-9]\d*$/),
  maxSellAmount: z.string().regex(/^[1-9]\d*$/),
  acceptedBps: z.number().int().min(0).max(ACCEPTED_LOSS_MAX_BPS),
  exp: z.number().int(),
})
type TokenClaims = z.infer<typeof tokenSchema>

// Read per request, like the chain flag, so it can be set or rotated alone.
function tokenSecret(): string | null {
  const secret = process.env.SWAP_TWO_STEP_SECRET
  return secret && Buffer.byteLength(secret) >= MIN_SECRET_BYTES ? secret : null
}

function sign(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`swap-two-step:${payload}`).digest()
}

function issueToken(claims: TokenClaims, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${payload}.${sign(payload, secret).toString('base64url')}`
}

function readToken(token: string, wallet: unknown): TokenClaims | 'invalid' | 'expired' {
  const secret = tokenSecret()
  const [payload, signature, ...rest] = token.split('.')
  if (!secret || !payload || !signature || rest.length > 0) return 'invalid'
  const given = Buffer.from(signature, 'base64url')
  const expected = sign(payload, secret)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'invalid'
  let claims: TokenClaims
  try {
    claims = tokenSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
  } catch {
    return 'invalid'
  }
  if (claims.wallet !== wallet) return 'invalid'
  return claims.exp <= Date.now() ? 'expired' : claims
}

export function hasTwoStepParams(query: Record<string, unknown>): boolean {
  return query.twoStep !== undefined || query.twoStepToken !== undefined
}

function badRequest(error: string): TwoStepOutcome {
  return { status: 400, body: { error } }
}

function at(rate: Rate, amountIn: bigint): bigint {
  return (amountIn * rate.amountOut) / rate.amountIn
}

// Loss of `got` against `reference`, rounded up; a better price is 0.
function lossBps(got: bigint, reference: bigint): number {
  if (got >= reference) return 0
  return Number(((reference - got) * 10_000n + reference - 1n) / reference)
}

function combine(a: number, b: number): number {
  return Math.ceil(10_000 - ((10_000 - a) * (10_000 - b)) / 10_000)
}

function digits(v: unknown): bigint | null {
  return typeof v === 'string' && /^\d+$/.test(v) && BigInt(v) > 0n ? BigInt(v) : null
}

function bps(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : null
}

interface QuoteBody {
  unvalidatedSwapTransaction?: { buyAmount?: unknown }
  details?: Record<string, unknown>
}

// COPm per USDT. Squid can refuse USDT -> COPm at any size and still quote
// COPm -> USDT. That rate inverted includes the seller's own costs, so it
// can only overstate the loss, never hide it. It may read the same pool the
// swap uses, so the official rate checks that the pool has not drifted away.
async function pesosRate(): Promise<
  { rate: Rate; reference: PesosReference } | 'off_market' | null
> {
  const direct = await marketQuote(USDT, COPM, SMALL_AMOUNT[USDT]!)
  if (direct) {
    return { rate: { amountIn: SMALL_AMOUNT[USDT]!, amountOut: direct.amountOut }, reference: direct.source }
  }
  const [reverse, official] = await Promise.all([
    marketQuote(COPM, USDT, SMALL_AMOUNT[COPM]!),
    copUsdRate(),
  ])
  if (reverse?.source !== 'squid' || !official) return null
  const rate = { amountIn: reverse.netAmountOut, amountOut: SMALL_AMOUNT[COPM]! }
  const expected =
    (rate.amountIn * 10n ** 12n * official.denominator) / official.numerator
  if (expected <= 0n) return null
  const gap = rate.amountOut > expected ? rate.amountOut - expected : expected - rate.amountOut
  if (gap * 10_000n > expected * BigInt(OFF_MARKET_MAX_BPS)) return 'off_market'
  return { rate, reference: 'squid_reverse' }
}

async function dollarsRate(sellToken: string): Promise<Rate | null> {
  const amountIn = SMALL_AMOUNT[sellToken]
  if (amountIn === undefined) return null
  const quote = await marketQuote(sellToken, USDT, amountIn)
  return quote ? { amountIn, amountOut: quote.amountOut } : null
}

function ceiling(accepted: number): number {
  return Math.min(Math.max(PESOS_ORO_MAX_IMPACT_BPS, accepted), ACCEPTED_LOSS_MAX_BPS)
}

function feeBps(): number {
  return Math.max(0, Math.round(readIntegratorFee()?.bips ?? 0))
}

interface TotalImpact {
  impact_bps: number | null
  total_loss_bps: number
  // What is left of the total once size impact and our fee are taken out.
  off_market_bps: number | null
  reference: PesosReference
  guaranteed_buy_amount: string | null
  provider: string | null
}

// Loss of one step at the output the quote expects and at the output it
// guarantees after slippage.
interface StepLoss {
  expected: number
  guaranteed: number
}

// The total is what the user can lose at worst, so it uses the guaranteed
// outputs. Slippage is not a market gap, so that one uses the expected ones.
function totalImpact(input: {
  firstLoss: StepLoss
  firstImpactBps: number | null
  secondLoss: StepLoss
  secondImpactBps: number | null
  secondFeeBps: number
  reference: PesosReference
  guaranteedBuyAmount: unknown
  provider: unknown
}): TotalImpact {
  const total = combine(input.firstLoss.guaranteed, input.secondLoss.guaranteed)
  const expected = combine(input.firstLoss.expected, input.secondLoss.expected)
  const impact =
    input.firstImpactBps === null || input.secondImpactBps === null
      ? null
      : combine(input.firstImpactBps, input.secondImpactBps)
  const kept = impact === null ? 0 : ((10_000 - impact) * (10_000 - input.secondFeeBps)) / 10_000
  return {
    impact_bps: impact,
    total_loss_bps: total,
    off_market_bps: kept > 0 ? Math.max(0, Math.round(10_000 - ((10_000 - expected) * 10_000) / kept)) : null,
    reference: input.reference,
    guaranteed_buy_amount:
      typeof input.guaranteedBuyAmount === 'string' ? input.guaranteedBuyAmount : null,
    provider: typeof input.provider === 'string' ? input.provider : null,
  }
}

// The figure to show, under the same name every served quote uses.
function withCost(impact: TotalImpact) {
  return { ...impact, cost_bps: impact.total_loss_bps, cost_reference: impact.reference }
}

function refuse(
  base: TwoStepOutcome,
  impact: TotalImpact,
  maxBps: number,
  maxSellAmount: bigint | null,
): TwoStepOutcome {
  log.warn(
    JSON.stringify({
      event: 'swap_two_step_refused',
      impactBps: impact.impact_bps,
      totalLossBps: impact.total_loss_bps,
      offMarketBps: impact.off_market_bps,
      reference: impact.reference,
      maxBps,
    }),
  )
  return {
    status: 502,
    body: {
      ...(base.body as Record<string, unknown>),
      error: 'squid_unavailable',
      message: 'squid upstream unavailable',
      code: 'swap_unavailable',
      retry_after_seconds: null,
      reason: 'price_impact_too_high',
      reason_detail:
        impact.total_loss_bps > ACCEPTED_LOSS_MAX_BPS ? 'loss_too_large' : 'amount_too_large',
      price_impact: {
        max_bps: maxBps,
        ...impact,
        rejected: [{ provider: impact.provider, impact_bps: impact.impact_bps, max_bps: maxBps }],
        max_sell_amount_estimate: maxSellAmount === null ? null : maxSellAmount.toString(),
      },
    },
  }
}

// Largest sell amount whose two steps stay under the ceiling: a linear guess
// from the measured impact, checked with quotes on the pools both steps use.
async function largestSell(input: {
  route: MixedRoute
  sellToken: string
  sellAmount: bigint
  slippageBps: bigint
  impact: TotalImpact
  maxBps: number
  dollars: Rate
  pesos: Rate
}): Promise<bigint | null> {
  const { impact, maxBps } = input
  if (!impact.impact_bps) return null
  const fixed = impact.total_loss_bps - impact.impact_bps
  const room = maxBps - fixed
  if (room <= 0) return null
  let size = (input.sellAmount * BigInt(room) * 98n) / (BigInt(impact.impact_bps) * 100n)
  if (size >= input.sellAmount) size = (input.sellAmount * 9n) / 10n
  const fee = BigInt(10_000 - feeBps())
  const slip = 10_000n - input.slippageBps
  for (let i = 0; i < ESTIMATE_CHECKS && size >= SMALL_AMOUNT[input.sellToken]!; i++) {
    const quote = await getMixedQuote(input.route, size).catch(() => null)
    if (!quote) return null
    const net = (quote.amountOut * fee * slip * slip) / 10_000n ** 3n
    if (lossBps(net, at(input.pesos, at(input.dollars, size))) <= maxBps) return size
    size = (size * 9n) / 10n
  }
  return null
}

function refuseOffMarket(base: TwoStepOutcome): TwoStepOutcome {
  log.warn(JSON.stringify({ event: 'swap_two_step_off_market' }))
  return {
    status: 502,
    body: { ...(base.body as Record<string, unknown>), reason_detail: 'loss_too_large' },
  }
}

function noPrice(): TwoStepOutcome {
  return {
    status: 502,
    body: {
      error: 'squid_unavailable',
      message: 'squid upstream unavailable',
      route: 'USDT->COPm',
      fallback_hint: null,
      retry_after_seconds: null,
      code: 'swap_unavailable',
      reason_detail: 'no_price',
    },
  }
}

interface SecondStep {
  outcome: TwoStepOutcome
  loss: StepLoss
  impactBps: number | null
  feeBps: number
  guaranteedBuyAmount: unknown
  provider: unknown
}

// Quotes USDT -> COPm with the usual chain and measures what the user loses
// on it, our fee included. A refusal for price is measured too, so the caller
// can report the total; null when there is no price at all.
async function quoteSecondStep(
  query: Record<string, string>,
  sellAmount: bigint,
  pesos: Rate,
  deps: TwoStepDeps,
  opts: TwoStepQuoteOptions,
): Promise<SecondStep | TwoStepOutcome> {
  const outcome = await deps.runQuote(
    { ...query, sellToken: USDT, buyToken: COPM, sellAmount: sellAmount.toString() },
    { ...opts, marketAt: async (amountIn) => ({ amountOut: at(pesos, amountIn), source: 'squid' }) },
  )
  const fair = at(pesos, sellAmount)
  if (outcome.status === 200) {
    const body = outcome.body as QuoteBody
    const buyAmount = digits(body.unvalidatedSwapTransaction?.buyAmount)
    const guaranteed = digits(body.details?.guaranteedBuyAmount)
    if (buyAmount === null || guaranteed === null) return outcome
    const fee = body.details?.fee as { percentage?: unknown } | undefined
    return {
      outcome,
      loss: {
        expected: lossBps(buyAmount, fair),
        guaranteed: lossBps(guaranteed, fair),
      },
      impactBps: bps((body.details?.price_impact as { impact_bps?: unknown } | undefined)?.impact_bps),
      feeBps: Math.max(0, Math.round(Number(fee?.percentage ?? 0) * 100)) || 0,
      guaranteedBuyAmount: guaranteed.toString(),
      provider: body.details?.swapProvider,
    }
  }
  const refused = (outcome.body as { price_impact?: Record<string, unknown> } | null)?.price_impact
  const loss = bps(refused?.total_loss_bps)
  if (!refused || loss === null) return outcome
  const worst = digits(refused.guaranteed_buy_amount)
  return {
    outcome,
    loss: {
      expected: loss,
      guaranteed: worst === null ? loss : Math.max(loss, lossBps(worst, fair)),
    },
    impactBps: bps(refused.impact_bps),
    feeBps: feeBps(),
    guaranteedBuyAmount: refused.guaranteed_buy_amount,
    provider: refused.provider,
  }
}

async function canSignOnlyOneByOne(userAddress: string): Promise<boolean> {
  try {
    return !(await isEip7702Delegated(userAddress as `0x${string}`))
  } catch (err) {
    log.warn('7702 delegation read failed:', err instanceof Error ? err.message : err)
    return false
  }
}

async function runFirstStep(
  query: Record<string, string>,
  deps: TwoStepDeps,
): Promise<TwoStepOutcome> {
  const plain = await deps.runQuote(query)
  // A rate limit is not a missing route: the app retries the direct swap.
  if (plain.status !== 502) return plain
  const sellToken = query.sellToken!
  const route = query.buyToken === COPM ? getMixedRoute(sellToken, COPM) : null
  const secret = tokenSecret()
  if (
    !secret ||
    !deps.chainEnabled ||
    !route ||
    query.sellIsNative === 'true' ||
    query.buyIsNative === 'true' ||
    query.sellNetworkId !== 'celo-mainnet' ||
    query.buyNetworkId !== 'celo-mainnet' ||
    !(await canSignOnlyOneByOne(query.userAddress!))
  ) {
    return plain
  }

  const [first, dollars, market] = await Promise.all([
    deps.runQuote({ ...query, buyToken: USDT }, { emitEvents: false, withoutFee: true }),
    dollarsRate(sellToken),
    pesosRate(),
  ])
  const firstBody = first.body as QuoteBody
  const received = digits(firstBody?.unvalidatedSwapTransaction?.buyAmount)
  const guaranteed = digits(firstBody?.details?.guaranteedBuyAmount)
  if (market === 'off_market') {
    swapQuoteRouteTotal.inc({ route: 'two_step', outcome: 'error' })
    return refuseOffMarket(plain)
  }
  if (first.status !== 200 || received === null || guaranteed === null || !dollars || !market) {
    swapQuoteRouteTotal.inc({ route: 'two_step', outcome: 'error' })
    return plain
  }

  const second = await quoteSecondStep(query, guaranteed, market.rate, deps, {
    emitEvents: false,
  })
  if (!('outcome' in second)) {
    swapQuoteRouteTotal.inc({ route: 'two_step', outcome: 'error' })
    return plain
  }

  const sellAmount = BigInt(query.sellAmount!)
  const referenceAmount = at(dollars, sellAmount)
  if (referenceAmount <= 0n) return plain
  const acceptedBps = Number(query.acceptedImpactBps ?? 0)
  const maxBps = ceiling(acceptedBps)
  const impact = totalImpact({
    firstLoss: {
      expected: lossBps(received, referenceAmount),
      guaranteed: lossBps(guaranteed, referenceAmount),
    },
    firstImpactBps: bps(
      (firstBody.details?.price_impact as { impact_bps?: unknown } | undefined)?.impact_bps,
    ),
    secondLoss: second.loss,
    secondImpactBps: second.impactBps,
    secondFeeBps: second.feeBps,
    reference: market.reference,
    guaranteedBuyAmount: second.guaranteedBuyAmount,
    provider: second.provider,
  })
  if (second.outcome.status !== 200 || impact.total_loss_bps > maxBps) {
    swapQuoteRouteTotal.inc({ route: 'two_step', outcome: 'error' })
    const fits = await largestSell({
      route,
      sellToken,
      sellAmount,
      slippageBps: BigInt(Math.min(10_000, Math.round(Number(query.slippagePercentage ?? 0.5) * 100))),
      impact,
      maxBps,
      dollars,
      pesos: market.rate,
    })
    return refuse(plain, impact, maxBps, fits)
  }

  swapQuoteRouteTotal.inc({ route: 'two_step', outcome: 'fallback' })
  const secondBody = second.outcome.body as {
    unvalidatedSwapTransaction: { buyAmount: string }
    details: Record<string, unknown>
  }
  const { mentoOpen, mentoNextOpenAt } = secondBody.details
  const nextFee = secondBody.details.fee as { percentage?: string } | undefined
  // Prices move while the first step confirms, so a little more than quoted
  // can arrive.
  const maxSellAmount = ((received * 101n) / 100n).toString()
  const exp = Date.now() + TOKEN_TTL_MS
  return {
    status: 200,
    body: {
      ...firstBody,
      details: {
        ...firstBody.details,
        price_impact: withCost(impact),
        ...(mentoOpen !== undefined ? { mentoOpen } : {}),
        ...(mentoNextOpenAt !== undefined ? { mentoNextOpenAt } : {}),
        next_leg: {
          sellToken: USDT,
          buyToken: COPM,
          expected_sell_amount: guaranteed.toString(),
          expected_buy_amount: secondBody.unvalidatedSwapTransaction.buyAmount,
          guaranteed_buy_amount: second.guaranteedBuyAmount,
          fee_percentage: nextFee?.percentage ?? '0',
          max_sell_amount: maxSellAmount,
          token: issueToken(
            {
              wallet: query.userAddress!,
              sellToken,
              sellAmount: query.sellAmount!,
              reference: referenceAmount.toString(),
              maxSellAmount,
              acceptedBps,
              exp,
            },
            secret,
          ),
          expires_at: new Date(exp).toISOString(),
        },
      },
    },
  }
}

// The USDT -> COPm step, quoted for the USDT that arrived. The ceiling is
// held against both steps: the first one's real cost is what arrived against
// what the original amount was worth. The ceiling is the loss accepted on the
// first step unless the user accepted a new one on this request.
async function runSecondStep(
  rawQuery: Record<string, string>,
  token: string,
  deps: TwoStepDeps,
): Promise<TwoStepOutcome> {
  if (!deps.chainEnabled) return badRequest('invalid twoStepToken')
  if (rawQuery.sellToken !== USDT || rawQuery.buyToken !== COPM) {
    return badRequest('invalid twoStepToken')
  }
  const claims = readToken(token, rawQuery.userAddress)
  if (claims === 'invalid') return badRequest('invalid twoStepToken')
  if (claims === 'expired') return badRequest('expired twoStepToken')
  const sellAmount = digits(rawQuery.sellAmount)
  if (sellAmount === null || sellAmount > BigInt(claims.maxSellAmount)) {
    return badRequest('invalid sellAmount')
  }
  const query = {
    ...rawQuery,
    acceptedImpactBps: rawQuery.acceptedImpactBps ?? claims.acceptedBps.toString(),
  }

  const market = await pesosRate()
  if (market === null) return noPrice()
  if (market === 'off_market') return refuseOffMarket(noPrice())

  const second = await quoteSecondStep(query, sellAmount, market.rate, deps, {})
  if (!('outcome' in second)) return second
  const maxBps = ceiling(Number(query.acceptedImpactBps))
  const arrived = lossBps(sellAmount, BigInt(claims.reference))
  const impact = totalImpact({
    firstLoss: { expected: arrived, guaranteed: arrived },
    firstImpactBps: 0,
    secondLoss: second.loss,
    secondImpactBps: second.impactBps,
    secondFeeBps: second.feeBps,
    reference: market.reference,
    guaranteedBuyAmount: second.guaranteedBuyAmount,
    provider: second.provider,
  })
  if (second.outcome.status !== 200 || impact.total_loss_bps > maxBps) {
    return refuse(
      second.outcome.status === 200 ? noPrice() : second.outcome,
      impact,
      maxBps,
      null,
    )
  }
  const body = second.outcome.body as QuoteBody
  return {
    status: 200,
    body: { ...body, details: { ...body.details, price_impact: withCost(impact) } },
  }
}

// Buying Pesos with USDC, USDm or XAUt0 from a wallet that can't batch:
// first X -> USDT, then USDT -> COPm, each one signed on its own. Only used
// when the wallet asks for it and nothing serves the pair in one step.
export async function runTwoStepQuote(
  rawQuery: Record<string, string>,
  deps: TwoStepDeps,
): Promise<TwoStepOutcome> {
  const { twoStep, twoStepToken, ...query } = rawQuery
  for (const key of ['sellToken', 'buyToken', 'userAddress']) {
    if (typeof query[key] === 'string') query[key] = query[key].toLowerCase()
  }
  const parsed = paramsSchema.safeParse({ twoStep, twoStepToken })
  if (!parsed.success) return badRequest(firstZodIssueAsError(parsed.error))
  if (query.buyAmount !== undefined) return badRequest('two steps need sellAmount')
  if (parsed.data.twoStepToken !== undefined) {
    if (parsed.data.twoStep) return badRequest('use twoStep or twoStepToken, not both')
    return runSecondStep(query, parsed.data.twoStepToken, deps)
  }
  return parsed.data.twoStep ? runFirstStep(query, deps) : deps.runQuote(query)
}
