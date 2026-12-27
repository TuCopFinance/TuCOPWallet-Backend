const mockMarketQuote = jest.fn()
jest.mock('./swapMarketAnchor', () => ({
  marketQuote: (...args: unknown[]) => mockMarketQuote(...args),
}))
const mockCopUsdRate = jest.fn()
jest.mock('./mentoMarket', () => ({ copUsdRate: () => mockCopUsdRate() }))
const mockGetMixedQuote = jest.fn()
jest.mock('./uniswapMixed', () => ({
  getMixedRoute: () => ({ order: 'v3_then_v4' }),
  getMixedQuote: (...args: unknown[]) => mockGetMixedQuote(...args),
}))
const mockIsDelegated = jest.fn()
jest.mock('./uniswapV4Executor', () => ({
  isEip7702Delegated: () => mockIsDelegated(),
  readIntegratorFee: () => ({ bips: 50 }),
}))

import { hasTwoStepParams, runTwoStepQuote, type TwoStepOutcome } from './swapTwoStep'

const USER = '0x3333333333333333333333333333333333333333'
const OTHER = '0x4444444444444444444444444444444444444444'
const USDC = '0xceba9300f2b948710d2653dd7b07f33a8b32118c'
const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const SECRET = 'test-secret-test-secret-test-secret'
const E18 = 10n ** 18n

const NO_ROUTE: TwoStepOutcome = {
  status: 502,
  body: { error: 'squid_unavailable', code: 'swap_unavailable', reason_detail: 'no_price' },
}

const BASE = {
  sellToken: USDC,
  buyToken: COPM,
  sellIsNative: 'false',
  buyIsNative: 'false',
  sellNetworkId: 'celo-mainnet',
  buyNetworkId: 'celo-mainnet',
  sellAmount: '50000000',
  userAddress: USER,
}

// 4000 COPm per USDT at market.
const PER_USDT = 4_000n

function served(buyAmount: bigint, impactBps: number, extra: Record<string, unknown> = {}): TwoStepOutcome {
  return {
    status: 200,
    body: {
      unvalidatedSwapTransaction: { buyAmount: buyAmount.toString(), to: '0xrouter', data: '0x01' },
      details: {
        swapProvider: 'squid',
        guaranteedBuyAmount: ((buyAmount * keepBps) / 10_000n).toString(),
        price_impact: { impact_bps: impactBps },
        fee: { percentage: '0' },
        ...extra,
      },
    },
  }
}

const runQuote = jest.fn()
let firstOut = 50_000_000n
let secondLossBps = 100n
// Share of the expected output a quote guarantees.
let keepBps = 10_000n

function secondStep(query: Record<string, string>): TwoStepOutcome {
  const fair = (BigInt(query.sellAmount!) * PER_USDT * E18) / 1_000_000n
  return served((fair * (10_000n - secondLossBps)) / 10_000n, 50, {
    swapProvider: 'uniswap-v4',
    fee: { percentage: '0.5' },
    mentoOpen: false,
  })
}

const run = (over: Record<string, string> = {}, chainEnabled = true): Promise<TwoStepOutcome> =>
  runTwoStepQuote({ ...BASE, twoStep: 'true', ...over }, { chainEnabled, runQuote })

const runSecond = (token: string, over: Record<string, string> = {}): Promise<TwoStepOutcome> =>
  runTwoStepQuote(
    { ...BASE, sellToken: USDT, twoStepToken: token, ...over },
    { chainEnabled: true, runQuote },
  )

interface Body {
  error?: string
  reason_detail?: string
  unvalidatedSwapTransaction: Record<string, unknown>
  price_impact: Record<string, unknown>
  details: { price_impact: Record<string, unknown>; next_leg: Record<string, string> } & Record<
    string,
    unknown
  >
}
const bodyOf = (o: TwoStepOutcome): Body => o.body as Body

beforeEach(() => {
  process.env.SWAP_TWO_STEP_SECRET = SECRET
  firstOut = 50_000_000n
  secondLossBps = 100n
  keepBps = 10_000n
  mockIsDelegated.mockReset().mockResolvedValue(false)
  mockGetMixedQuote.mockReset().mockResolvedValue(null)
  mockCopUsdRate.mockReset().mockResolvedValue({ numerator: 1n, denominator: 3_800n })
  mockMarketQuote.mockReset().mockImplementation(async (sell: string, buy: string, amount: bigint) => {
    if (sell === COPM) {
      const net = amount / 10n ** 12n / PER_USDT
      return { amountOut: (net * 1_000n) / 995n, netAmountOut: net, source: 'squid' }
    }
    if (buy === COPM) return null
    return { amountOut: amount, source: 'squid' }
  })
  runQuote.mockReset().mockImplementation(async (query: Record<string, string>) => {
    if (query.buyToken === USDT) return served(firstOut, 0)
    if (query.sellToken === USDT) return secondStep(query)
    return NO_ROUTE
  })
})

afterEach(() => {
  delete process.env.SWAP_TWO_STEP_SECRET
  jest.restoreAllMocks()
})

describe('when two steps are used', () => {
  it('only for requests that carry its params', () => {
    expect(hasTwoStepParams(BASE)).toBe(false)
    expect(hasTwoStepParams({ ...BASE, twoStep: 'true' })).toBe(true)
    expect(hasTwoStepParams({ ...BASE, twoStepToken: 'x' })).toBe(true)
  })

  it('returns the direct quote untouched when the pair has a route', async () => {
    const direct = served(1n, 0)
    runQuote.mockReset().mockResolvedValue(direct)
    expect(await run()).toBe(direct)
    expect(runQuote).toHaveBeenCalledTimes(1)
    expect(runQuote).toHaveBeenCalledWith(BASE)
  })

  it.each([400, 429, 503])('returns a direct %s untouched', async (status) => {
    const direct = { status, body: { error: 'x' } }
    runQuote.mockReset().mockResolvedValue(direct)
    expect(await run()).toBe(direct)
    expect(runQuote).toHaveBeenCalledTimes(1)
  })

  it('twoStep=false is the direct quote', async () => {
    expect(await run({ twoStep: 'false' })).toBe(NO_ROUTE)
    expect(runQuote).toHaveBeenCalledTimes(1)
  })

  it.each<[string, () => void]>([
    ['the wallet is delegated', () => mockIsDelegated.mockResolvedValue(true)],
    ['the delegation read fails', () => mockIsDelegated.mockRejectedValue(new Error('rpc'))],
    ['there is no secret', () => delete process.env.SWAP_TWO_STEP_SECRET],
    ['the secret is short', () => (process.env.SWAP_TWO_STEP_SECRET = 'x'.repeat(31))],
  ])('keeps the plain refusal when %s', async (_name, arrange) => {
    arrange()
    expect(await run()).toBe(NO_ROUTE)
    expect(runQuote).toHaveBeenCalledTimes(1)
  })

  it('keeps the plain refusal with the chain off', async () => {
    expect(await run({}, false)).toBe(NO_ROUTE)
    expect(runQuote).toHaveBeenCalledTimes(1)
  })

  it('refuses buyAmount, unknown values and both params at once', async () => {
    expect((await run({ buyAmount: '1' })).status).toBe(400)
    expect((await run({ twoStep: 'yes' })).body).toEqual({ error: 'invalid twoStep' })
    expect((await run({ twoStepToken: 'x' })).status).toBe(400)
    expect(runQuote).not.toHaveBeenCalled()
  })
})

describe('first step', () => {
  it('answers the USDT quote plus a summary of the second step', async () => {
    keepBps = 9_950n
    const res = await run({ sellToken: USDC.toUpperCase().replace('0X', '0x') })
    expect(res.status).toBe(200)
    const { details, unvalidatedSwapTransaction } = bodyOf(res)
    expect(unvalidatedSwapTransaction).toMatchObject({ buyAmount: '50000000', data: '0x01' })
    expect(details).toMatchObject({ swapProvider: 'squid', mentoOpen: false })
    expect(details.next_leg).toEqual({
      sellToken: USDT,
      buyToken: COPM,
      expected_sell_amount: '49750000',
      expected_buy_amount: (197_010n * E18).toString(),
      guaranteed_buy_amount: ((197_010n * E18 * 995n) / 1000n).toString(),
      fee_percentage: '0.5',
      max_sell_amount: '50500000',
      token: expect.any(String),
      expires_at: expect.any(String),
    })
  })

  it('never carries calldata, a target or a spender for the second step', async () => {
    const { next_leg } = bodyOf(await run()).details
    expect(Object.keys(next_leg).sort()).toEqual([
      'buyToken',
      'expected_buy_amount',
      'expected_sell_amount',
      'expires_at',
      'fee_percentage',
      'guaranteed_buy_amount',
      'max_sell_amount',
      'sellToken',
      'token',
    ])
  })

  it('quotes the first step to USDT without our fee and the second one with it', async () => {
    keepBps = 9_950n
    await run()
    expect(runQuote).toHaveBeenNthCalledWith(
      2,
      { ...BASE, buyToken: USDT },
      { emitEvents: false, withoutFee: true },
    )
    const [secondQuery, secondOpts] = runQuote.mock.calls[2]!
    expect(secondQuery).toEqual({ ...BASE, sellToken: USDT, sellAmount: '49750000' })
    expect(secondOpts.withoutFee).toBeUndefined()
  })

  it('says the fee is 0 when the second step can not charge it', async () => {
    runQuote.mockImplementation(async (q: Record<string, string>) =>
      q.buyToken === USDT ? served(firstOut, 0) : q.sellToken === USDT ? served(197_000n * E18, 0) : NO_ROUTE,
    )
    expect(bodyOf(await run()).details.next_leg.fee_percentage).toBe('0')
  })

  it('reports the loss of both steps together', async () => {
    firstOut = 49_000_000n // 2%
    secondLossBps = 200n // 2%
    const { price_impact } = bodyOf(await run()).details
    // 1 - 0.98 * 0.98
    expect(price_impact).toMatchObject({
      total_loss_bps: 396,
      reference: 'squid_reverse',
      cost_bps: 396,
      cost_reference: 'squid_reverse',
      provider: 'uniswap-v4',
    })
  })

  it('refuses when each step fits but the total does not', async () => {
    firstOut = 48_500_000n // 3%
    secondLossBps = 300n // 3%
    const res = await run()
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({
      code: 'swap_unavailable',
      reason: 'price_impact_too_high',
      reason_detail: 'amount_too_large',
      price_impact: { max_bps: 500, total_loss_bps: 591 },
    })
    expect((await run({ acceptedImpactBps: '590' })).status).toBe(502)
    expect((await run({ acceptedImpactBps: '591' })).status).toBe(200)
  })

  it('holds the limit to the guaranteed outputs, not the expected ones', async () => {
    firstOut = 49_000_000n // 2%
    secondLossBps = 200n // 2%, 3.96% expected in total
    keepBps = 9_900n
    const res = await run()
    expect(res.status).toBe(502)
    // 1 - (0.98 * 0.99) ^ 2
    expect(bodyOf(res).price_impact.total_loss_bps).toBe(588)
    const accepted = await run({ acceptedImpactBps: '588' })
    expect(accepted.status).toBe(200)
    // Slippage is not reported as a market gap: 3.96% less impact and fee.
    expect(bodyOf(accepted).details.price_impact.off_market_bps).toBe(299)
  })

  it('counts the slippage of a refused second step too', async () => {
    const fair = 200_000n * E18
    runQuote.mockImplementation(async (q: Record<string, string>) =>
      q.buyToken === USDT
        ? served(firstOut, 0)
        : q.sellToken === USDT
          ? {
              status: 502,
              body: {
                price_impact: {
                  total_loss_bps: 700,
                  impact_bps: 600,
                  guaranteed_buy_amount: ((fair * 92n) / 100n).toString(),
                },
              },
            }
          : NO_ROUTE,
    )
    expect(bodyOf(await run()).price_impact.total_loss_bps).toBe(800)
  })

  it('never goes over 15%, whatever was accepted', async () => {
    firstOut = 46_000_000n // 8%
    secondLossBps = 800n // 8%
    const res = await run({ acceptedImpactBps: '1500' })
    expect(res.body).toMatchObject({
      reason_detail: 'loss_too_large',
      price_impact: { max_bps: 1500, total_loss_bps: 1536 },
    })
  })

  it('suggests an amount only when a quote confirms it fits', async () => {
    secondLossBps = 700n
    runQuote.mockImplementation(async (q: Record<string, string>) =>
      q.buyToken === USDT
        ? served(firstOut, 0)
        : q.sellToken === USDT
          ? {
              status: 502,
              body: { price_impact: { total_loss_bps: 700, impact_bps: 600, provider: 'uniswap-v4' } },
            }
          : NO_ROUTE,
    )
    mockGetMixedQuote.mockImplementation(async (_r: unknown, amount: bigint) => ({
      amountOut: (amount * PER_USDT * E18 * 98n) / 100n / 1_000_000n,
    }))
    const estimate = bodyOf(await run()).price_impact.max_sell_amount_estimate as string
    expect(BigInt(estimate)).toBeGreaterThan(5_000_000n)
    expect(BigInt(estimate)).toBeLessThan(50_000_000n)
    // The same quotes stop fitting once slippage takes 2% on each step.
    const wide = bodyOf(await run({ slippagePercentage: '2' }))
    expect(wide.price_impact.max_sell_amount_estimate).toBeNull()
    mockGetMixedQuote.mockResolvedValue(null)
    expect(bodyOf(await run()).price_impact.max_sell_amount_estimate).toBeNull()
  })

  it.each<[string, () => void]>([
    ['no reference', () => mockMarketQuote.mockResolvedValue(null)],
    ['no official rate to check the reference', () => mockCopUsdRate.mockResolvedValue(null)],
    ['no first step', () => runQuote.mockResolvedValue(NO_ROUTE)],
    [
      'no second step',
      () =>
        runQuote.mockImplementation(async (q: Record<string, string>) =>
          q.buyToken === USDT ? served(firstOut, 0) : NO_ROUTE,
        ),
    ],
  ])('keeps the plain refusal with %s', async (_name, arrange) => {
    arrange()
    expect(await run()).toBe(NO_ROUTE)
  })

  it.each([
    ['above', 3_479n, 200],
    ['above', 3_478n, 502],
    ['below', 4_706n, 502],
    ['below', 4_705n, 200],
  ])('holds the reversed price to 15%% of the official rate (%s, %s)', async (_side, official, status) => {
    mockCopUsdRate.mockResolvedValue({ numerator: 1n, denominator: official })
    const res = await run()
    expect(res.status).toBe(status)
    if (status === 502) expect(bodyOf(res).reason_detail).toBe('loss_too_large')
  })

  it('does not need the official rate when the direct price exists', async () => {
    mockCopUsdRate.mockResolvedValue(null)
    mockMarketQuote.mockImplementation(async (_s: string, buy: string, amount: bigint) =>
      buy === COPM
        ? { amountOut: (amount * PER_USDT * E18) / 1_000_000n, source: 'mento' }
        : { amountOut: amount, source: 'squid' },
    )
    expect(bodyOf(await run()).details.price_impact.reference).toBe('mento')
  })
})

describe('second step', () => {
  async function token(over: Record<string, string> = {}): Promise<string> {
    return bodyOf(await run(over)).details.next_leg.token!
  }

  it('is a normal quote whose price_impact covers both steps', async () => {
    const t = await token()
    runQuote.mockClear()
    const res = await runSecond(t, { sellAmount: '49500000' })
    expect(res.status).toBe(200)
    expect(bodyOf(res).unvalidatedSwapTransaction.data).toBe('0x01')
    expect(bodyOf(res).details.next_leg).toBeUndefined()
    // 1% short on arrival, 1% on this step.
    expect(bodyOf(res).details.price_impact.total_loss_bps).toBe(199)
    expect(runQuote).toHaveBeenCalledTimes(1)
    expect(runQuote.mock.calls[0]![0]).not.toHaveProperty('twoStepToken')
  })

  it('refuses a step under 5% that takes the total over it, until accepted again', async () => {
    const t = await token()
    secondLossBps = 300n
    const res = await runSecond(t, { sellAmount: '48000000' })
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({
      reason_detail: 'amount_too_large',
      price_impact: { max_bps: 500, total_loss_bps: 688 },
    })
    expect(
      (await runSecond(t, { sellAmount: '48000000', acceptedImpactBps: '700' })).status,
    ).toBe(200)
  })

  it('keeps the loss accepted on the first step when none is sent', async () => {
    const t = await token({ acceptedImpactBps: '800' })
    secondLossBps = 700n
    expect((await runSecond(t, { sellAmount: '50000000' })).status).toBe(200)
    expect(runQuote.mock.lastCall![0].acceptedImpactBps).toBe('800')
    secondLossBps = 801n
    expect((await runSecond(t, { sellAmount: '50000000' })).status).toBe(502)
  })

  it('holds the limit to the guaranteed Pesos', async () => {
    const t = await token()
    secondLossBps = 450n
    expect((await runSecond(t, { sellAmount: '50000000' })).status).toBe(200)
    keepBps = 9_900n
    expect((await runSecond(t, { sellAmount: '50000000' })).status).toBe(502)
  })

  it('does not count extra USDT as a gain', async () => {
    const t = await token()
    const res = await runSecond(t, { sellAmount: '50400000' })
    expect(bodyOf(res).details.price_impact.total_loss_bps).toBe(100)
  })

  it('sells up to the quoted USDT plus 1%, not more', async () => {
    const t = await token()
    expect((await runSecond(t, { sellAmount: '50500000' })).status).toBe(200)
    const over = await runSecond(t, { sellAmount: '50500001' })
    expect(over).toEqual({ status: 400, body: { error: 'invalid sellAmount' } })
  })

  it('refuses an altered token, another wallet, another pair or another secret', async () => {
    const t = await token()
    const invalid = { status: 400, body: { error: 'invalid twoStepToken' } }
    const [payload, signature] = t.split('.') as [string, string]
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    const altered = Buffer.from(JSON.stringify({ ...claims, acceptedBps: 1500 })).toString('base64url')
    runQuote.mockClear()
    expect(await runSecond(`${altered}.${signature}`)).toEqual(invalid)
    expect(await runSecond(payload)).toEqual(invalid)
    expect(await runSecond(t, { userAddress: OTHER })).toEqual(invalid)
    expect(await runSecond(t, { sellToken: USDC })).toEqual(invalid)
    process.env.SWAP_TWO_STEP_SECRET = `${SECRET}-rotated`
    expect(await runSecond(t)).toEqual(invalid)
    delete process.env.SWAP_TWO_STEP_SECRET
    expect(await runSecond(t)).toEqual(invalid)
    expect(runQuote).not.toHaveBeenCalled()
  })

  it('refuses the token after 30 minutes', async () => {
    const start = Date.now()
    const t = await token()
    const now = jest.spyOn(Date, 'now')
    now.mockReturnValue(start + 29 * 60_000)
    expect((await runSecond(t)).status).toBe(200)
    now.mockReturnValue(start + 31 * 60_000)
    expect(await runSecond(t)).toEqual({ status: 400, body: { error: 'expired twoStepToken' } })
  })

  it('refuses when the price can not be measured or drifted', async () => {
    const t = await token()
    mockCopUsdRate.mockResolvedValue({ numerator: 1n, denominator: 3_000n })
    expect(bodyOf(await runSecond(t)).reason_detail).toBe('loss_too_large')
    mockMarketQuote.mockResolvedValue(null)
    expect(bodyOf(await runSecond(t)).reason_detail).toBe('no_price')
  })
})
