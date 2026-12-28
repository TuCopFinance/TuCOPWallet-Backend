import request from 'supertest'
import { decodeAbiParameters, decodeFunctionData } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { _resetParsedEnvForTests } from '../lib/env'
import { app } from '../app'
import { swapQuoteRefusalsTotal, swapQuoteRouteTotal } from '../lib/metrics'
import { _resetSquidBreakerForTests } from '../lib/squid'
import { _resetMarketAnchorForTests } from '../lib/swapMarketAnchor'

jest.mock('../lib/mentoMarket', () => ({
  mentoCopmState: () => ({ open: false, nextOpenAt: '2026-12-27T23:00:00.000Z' }),
  copUsdRate: async () => ({ numerator: 1n, denominator: 3_800n }),
}))

async function refusalCount(reason: string, bucket: string): Promise<number> {
  const metric = await swapQuoteRefusalsTotal.get()
  return metric.values.find((v) => v.labels.reason_detail === reason && v.labels.size_bucket === bucket)?.value ?? 0
}

async function routeCount(route: string, outcome: string): Promise<number> {
  const metric = await swapQuoteRouteTotal.get()
  return metric.values.find((v) => v.labels.route === route && v.labels.outcome === outcome)?.value ?? 0
}

const mockRedisGet = jest.fn()
const mockRedisSet = jest.fn()
const mockRedisClient = { get: mockRedisGet, set: mockRedisSet }
let useRedis = false

jest.mock('../lib/redis', () => ({
  getRedis: () => (useRedis ? mockRedisClient : null),
}))

const mockGetUniswapV4Quote: jest.Mock = jest.fn()
const mockIsUsdtCopmPair: jest.Mock = jest.fn()
jest.mock('../lib/uniswapV4', () => {
  const actual = jest.requireActual('../lib/uniswapV4')
  return {
    ...actual,
    getUniswapV4Quote: (
      direction: 'USDT_TO_COPM' | 'COPM_TO_USDT',
      exactAmount: bigint,
    ) => mockGetUniswapV4Quote(direction, exactAmount),
    isUsdtCopmPair: (sell: string, buy: string) =>
      mockIsUsdtCopmPair(sell, buy),
  }
})

const mockGetUniswapV3Quote: jest.Mock = jest.fn()
jest.mock('../lib/uniswapV3', () => {
  const actual = jest.requireActual('../lib/uniswapV3')
  return {
    ...actual,
    getUniswapV3Quote: (sell: string, buy: string, amountIn: bigint) =>
      mockGetUniswapV3Quote(sell, buy, amountIn),
  }
})

const mockGetMixedQuote: jest.Mock = jest.fn()
jest.mock('../lib/uniswapMixed', () => {
  const actual = jest.requireActual('../lib/uniswapMixed')
  return {
    ...actual,
    getMixedQuote: (route: unknown, amountIn: bigint) => mockGetMixedQuote(route, amountIn),
  }
})

const mockGetMentoQuote: jest.Mock = jest.fn()
jest.mock('../lib/mento', () => {
  const actual = jest.requireActual('../lib/mento')
  return {
    ...actual,
    getMentoQuote: (...args: unknown[]) => mockGetMentoQuote(...args),
  }
})

const mockAssessPriceImpact: jest.Mock = jest.fn()
jest.mock('../lib/swapPriceImpact', () => {
  const actual = jest.requireActual('../lib/swapPriceImpact')
  return {
    ...actual,
    assessPriceImpact: (...args: unknown[]) => mockAssessPriceImpact(...args),
  }
})
const NO_IMPACT_REFERENCE = {
  impactBps: null,
  maxBps: 500,
  offMarketBps: null,
  tooHigh: false,
  maxSellAmountEstimate: null,
}
beforeEach(() => {
  mockAssessPriceImpact.mockReset()
  mockAssessPriceImpact.mockResolvedValue(NO_IMPACT_REFERENCE)
})

const actualAnchor = jest.requireActual('../lib/swapMarketAnchor')
const mockMarketQuote: jest.Mock = jest.fn()
jest.mock('../lib/swapMarketAnchor', () => ({
  ...jest.requireActual('../lib/swapMarketAnchor'),
  marketQuote: (...args: unknown[]) => mockMarketQuote(...args),
}))
beforeEach(() => {
  mockMarketQuote.mockReset()
  mockMarketQuote.mockResolvedValue(null)
})

const mockGetPermit2AllowanceInfo: jest.Mock = jest.fn()
const mockIsEip7702Delegated: jest.Mock = jest.fn()
const mockReadDelegation: jest.Mock = jest.fn()
const mockGetErc20Allowance: jest.Mock = jest.fn()
jest.mock('../lib/uniswapV4Executor', () => {
  const actual = jest.requireActual('../lib/uniswapV4Executor')
  return {
    ...actual,
    getPermit2AllowanceInfo: (
      user: `0x${string}`,
      token: `0x${string}`,
      spender?: `0x${string}`,
    ) => mockGetPermit2AllowanceInfo(user, token, spender),
    isEip7702Delegated: (user: `0x${string}`) => mockIsEip7702Delegated(user),
    readWalletDelegation: (user: `0x${string}`) => mockReadDelegation(user),
    getErc20Allowance: (
      token: `0x${string}`,
      owner: `0x${string}`,
      spender: `0x${string}`,
    ) => mockGetErc20Allowance(token, owner, spender),
  }
})

// Synthetic test address. Avoid wallet-shaped prefixes that might collide with
// a real maintainer key.
const USER = '0x3333333333333333333333333333333333333333'
const USDC = '0xceba9300f2b948710d2653dd7b07f33a8b32118c'
const EXECUTE_ABI = [
  {
    type: 'function',
    name: 'execute',
    stateMutability: 'payable',
    inputs: [
      { name: 'commands', type: 'bytes' },
      { name: 'inputs', type: 'bytes[]' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
] as const
// Test-only keys, never funded.
const SIGNER = privateKeyToAccount(('0x' + '42'.repeat(32)) as `0x${string}`)
const OTHER_SIGNER = privateKeyToAccount(('0x' + '43'.repeat(32)) as `0x${string}`)
const SIGNER_ADDR = SIGNER.address.toLowerCase()

interface PermitFields {
  permitToken: string
  permitAmount: string
  permitExpiration: number
  permitNonce: number
  permitSigDeadline: string
}

async function signPermit(fields: PermitFields, by = SIGNER): Promise<`0x${string}`> {
  return by.signTypedData({
    domain: {
      name: 'Permit2',
      chainId: 42220,
      verifyingContract: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
    },
    types: {
      PermitDetails: [
        { name: 'token', type: 'address' },
        { name: 'amount', type: 'uint160' },
        { name: 'expiration', type: 'uint48' },
        { name: 'nonce', type: 'uint48' },
      ],
      PermitSingle: [
        { name: 'details', type: 'PermitDetails' },
        { name: 'spender', type: 'address' },
        { name: 'sigDeadline', type: 'uint256' },
      ],
    },
    primaryType: 'PermitSingle',
    message: {
      details: {
        token: fields.permitToken as `0x${string}`,
        amount: BigInt(fields.permitAmount),
        expiration: fields.permitExpiration,
        nonce: fields.permitNonce,
      },
      spender: '0x8b844f885672f333bc0042cb669255f93a4c1e6b',
      sigDeadline: BigInt(fields.permitSigDeadline),
    },
  })
}

async function signed<T extends PermitFields>(body: T, by = SIGNER): Promise<T & { permit2Signature: string }> {
  return { ...body, permit2Signature: await signPermit(body, by) }
}

const PERMIT_INPUT = [
  {
    type: 'tuple',
    components: [
      {
        name: 'details',
        type: 'tuple',
        components: [
          { name: 'token', type: 'address' },
          { name: 'amount', type: 'uint160' },
          { name: 'expiration', type: 'uint48' },
          { name: 'nonce', type: 'uint48' },
        ],
      },
      { name: 'spender', type: 'address' },
      { name: 'sigDeadline', type: 'uint256' },
    ],
  },
  { type: 'bytes' },
] as const
const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const USDM = '0x765de816845861e75a25fca122bb6898b8b1282a'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const SWAP_TARGET = '0x1111111111111111111111111111111111111111'

function paramsTo(overrides: Record<string, string> = {}): string {
  const base: Record<string, string> = {
    buyToken: USDT,
    buyIsNative: 'false',
    buyNetworkId: 'celo-mainnet',
    sellToken: USDC,
    sellIsNative: 'false',
    sellNetworkId: 'celo-mainnet',
    sellAmount: '1000000',
    userAddress: USER,
  }
  return new URLSearchParams({ ...base, ...overrides }).toString()
}

function squidResponse(extra: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      route: {
        estimate: {
          fromAmount: '1000000',
          toAmount: '998000',
          toAmountMin: '993000',
          exchangeRate: '0.998',
          aggregatePriceImpact: '0.2',
          estimatedRouteDuration: 30,
          feeCosts: [],
          gasCosts: [{ amount: '0', limit: '200000' }],
          ...extra,
        },
        transactionRequest: {
          target: SWAP_TARGET,
          data: '0xabcdef',
          value: '0',
          gasLimit: '300000',
        },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

function openActivation(): void {
  process.env.WRI_DELEGATE_RELAY_ENABLED = 'true'
  _resetParsedEnvForTests()
}

afterEach(() => {
  if (!process.env.WRI_DELEGATE_RELAY_ENABLED) return
  delete process.env.WRI_DELEGATE_RELAY_ENABLED
  _resetParsedEnvForTests()
})

describe('GET /api/swap/quote', () => {
  const ORIGINAL_ENV = { ...process.env }
  let fetchSpy: jest.SpyInstance

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV }
    process.env.SQUID_INTEGRATOR_ID = 'tucop-test-integrator-id'
    fetchSpy = jest.spyOn(global, 'fetch')
    useRedis = false
    mockRedisGet.mockReset()
    mockRedisSet.mockReset()
    _resetSquidBreakerForTests()
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  afterAll(() => {
    process.env = ORIGINAL_ENV
  })

  it('rejects invalid sellToken', async () => {
    const res = await request(app).get('/api/swap/quote?' + paramsTo({ sellToken: '0xnothex' }))
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/sellToken/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects unknown query param without echoing param name', async () => {
    const res = await request(app).get('/api/swap/quote?' + paramsTo() + '&evil=1')
    expect(res.status).toBe(400)
    // Canonical message; the param name 'evil' MUST NOT be reflected.
    expect(res.body.error).toBe('unknown param')
    expect(res.body.error).not.toMatch(/evil/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('returns 503 when SQUID_INTEGRATOR_ID is missing', async () => {
    delete process.env.SQUID_INTEGRATOR_ID
    const res = await request(app).get('/api/swap/quote?' + paramsTo())
    expect(res.status).toBe(503)
    expect(res.body.error).toMatch(/integrator/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('proxies a same-chain quote and shapes the response', async () => {
    fetchSpy.mockResolvedValueOnce(squidResponse())

    const res = await request(app).get('/api/swap/quote?' + paramsTo())

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      details: {
        swapProvider: 'squid',
        worstCaseSellAmount: '1000000',
      },
      unvalidatedSwapTransaction: {
        swapType: 'same-chain',
        chainId: 42220,
        buyAmount: '998000',
        sellAmount: '1000000',
        buyTokenAddress: USDT,
        sellTokenAddress: USDC,
        price: '0.998',
        estimatedPriceImpact: '0.2',
        gas: '300000',
        to: SWAP_TARGET,
        data: '0xabcdef',
        value: '0',
        from: USER,
        allowanceTarget: SWAP_TARGET,
      },
    })
    expect(res.body.unvalidatedSwapTransaction).not.toHaveProperty('estimatedDuration')
    expect(res.body.unvalidatedSwapTransaction).not.toHaveProperty('maxCrossChainFee')

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe('https://apiplus.squidrouter.com/v2/route')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toMatchObject({ 'x-integrator-id': 'tucop-test-integrator-id' })
    const body = JSON.parse(init?.body as string)
    expect(body).toMatchObject({
      fromAddress: USER,
      fromChain: '42220',
      fromToken: USDC,
      fromAmount: '1000000',
      toChain: '42220',
      toToken: USDT,
      slippage: 0.5,
      quoteOnly: false,
    })
  })

  it('Squid path guaranteedPrice: cross-decimal USDT (6-dec) -> USDm (18-dec) stays human-readable (regression for wallet approve() sizing bug)', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          route: {
            estimate: {
              fromAmount: '1000000',
              toAmount: '994454241988839083',
              toAmountMin: '989481970778894887',
              exchangeRate: '0.994454241988839083',
              aggregatePriceImpact: '0.0',
              estimatedRouteDuration: 30,
              feeCosts: [],
              gasCosts: [{ amount: '0', limit: '200000' }],
            },
            transactionRequest: {
              target: SWAP_TARGET,
              data: '0xabcdef',
              value: '0',
              gasLimit: '300000',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const res = await request(app).get(
      '/api/swap/quote?' + paramsTo({ sellToken: USDT, buyToken: USDM, sellAmount: '1000000' }),
    )
    expect(res.status).toBe(200)
    const price = Number(res.body.unvalidatedSwapTransaction.price)
    const guaranteedPrice = Number(res.body.unvalidatedSwapTransaction.guaranteedPrice)
    expect(price).toBeGreaterThan(0.9)
    expect(price).toBeLessThan(1.1)
    expect(guaranteedPrice).toBeGreaterThan(0.9)
    expect(guaranteedPrice).toBeLessThan(1.1)
    expect(guaranteedPrice).toBeLessThanOrEqual(price)
    expect(guaranteedPrice).toBeGreaterThan(price * 0.99)
  })

  it('Squid path guaranteedPrice: cross-decimal USDm (18-dec) -> USDT (6-dec) stays human-readable', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          route: {
            estimate: {
              fromAmount: '1000000000000000000',
              toAmount: '994500',
              toAmountMin: '989527',
              exchangeRate: '0.9945',
              aggregatePriceImpact: '0.0',
              estimatedRouteDuration: 30,
              feeCosts: [],
              gasCosts: [{ amount: '0', limit: '200000' }],
            },
            transactionRequest: {
              target: SWAP_TARGET,
              data: '0xabcdef',
              value: '0',
              gasLimit: '300000',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const res = await request(app).get(
      '/api/swap/quote?' + paramsTo({
        sellToken: USDM,
        buyToken: USDT,
        sellAmount: '1000000000000000000',
      }),
    )
    expect(res.status).toBe(200)
    const price = Number(res.body.unvalidatedSwapTransaction.price)
    const guaranteedPrice = Number(res.body.unvalidatedSwapTransaction.guaranteedPrice)
    expect(price).toBeGreaterThan(0.9)
    expect(price).toBeLessThan(1.1)
    expect(guaranteedPrice).toBeGreaterThan(0.9)
    expect(guaranteedPrice).toBeLessThan(1.1)
    expect(guaranteedPrice).toBeLessThanOrEqual(price)
  })

  it('Squid path guaranteedPrice: same-decimal USDC->USDT stays correct (regression guard on the fix)', async () => {
    fetchSpy.mockResolvedValueOnce(squidResponse())
    const res = await request(app).get('/api/swap/quote?' + paramsTo())
    expect(res.status).toBe(200)
    expect(res.body.unvalidatedSwapTransaction.price).toBe('0.998')
    const gp = Number(res.body.unvalidatedSwapTransaction.guaranteedPrice)
    expect(gp).toBeGreaterThan(0.99)
    expect(gp).toBeLessThan(0.998)
    expect(gp).toBeCloseTo(0.993, 3)
  })

  it('Squid path: details.worstCaseSellAmount equals fromAmount (dedicated approve-size field)', async () => {
    // Wallet team feedback (2026-08-21): the existing `guaranteedPrice`
    // wire field cannot be used to derive `amountToApprove` on cross-
    // decimal pairs without per-token decimals lookup wallet-side. The
    // backend now emits `details.worstCaseSellAmount` = fromAmount so
    // the wallet's useSwapQuote.ts approve path can consume a single
    // pre-computed wei-SELL value regardless of pair decimals.
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          route: {
            estimate: {
              fromAmount: '1000000',
              toAmount: '994454241988839083',
              toAmountMin: '989481970778894887',
              exchangeRate: '0.994454241988839083',
              aggregatePriceImpact: '0.0',
              feeCosts: [],
              gasCosts: [{ amount: '0', limit: '200000' }],
            },
            transactionRequest: {
              target: SWAP_TARGET,
              data: '0xabcdef',
              value: '0',
              gasLimit: '300000',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const res = await request(app).get(
      '/api/swap/quote?' + paramsTo({ sellToken: USDT, buyToken: USDM, sellAmount: '1000000' }),
    )
    expect(res.status).toBe(200)
    expect(res.body.details.swapProvider).toBe('squid')
    expect(res.body.details.worstCaseSellAmount).toBe('1000000')
    // Wallet-side integration: approve amount is now a direct BigInt of
    // this field. No math against guaranteedPrice, no per-token decimals.
    expect(BigInt(res.body.details.worstCaseSellAmount)).toBe(1000000n)
  })

  it('forwards quoteOnly=true to upstream (planning phase, no per-wallet bucket charge)', async () => {
    fetchSpy.mockResolvedValueOnce(squidResponse())

    await request(app).get('/api/swap/quote?' + paramsTo({ quoteOnly: 'true' }))

    const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)
    expect(body.quoteOnly).toBe(true)
  })

  it('defaults quoteOnly to false when omitted (commit phase)', async () => {
    fetchSpy.mockResolvedValueOnce(squidResponse())

    await request(app).get('/api/swap/quote?' + paramsTo())

    const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)
    expect(body.quoteOnly).toBe(false)
  })

  it('rejects invalid quoteOnly', async () => {
    const res = await request(app).get('/api/swap/quote?' + paramsTo({ quoteOnly: 'maybe' }))
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/quoteOnly/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('substitutes the native-token sentinel when sellIsNative or buyIsNative is true', async () => {
    fetchSpy.mockResolvedValueOnce(squidResponse())

    await request(app).get('/api/swap/quote?' + paramsTo({ sellIsNative: 'true' }))

    const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)
    expect(body.fromToken).toBe('0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE')
    expect(body.toToken).toBe(USDT)
  })

  it('proxies a cross-chain quote and includes the extra fields', async () => {
    fetchSpy.mockResolvedValueOnce(
      squidResponse({
        estimatedRouteDuration: 1800,
        feeCosts: [
          { amount: '100', name: 'Axelar Gas' },
          { amount: '50', name: 'Bridge Fee' },
        ],
      }),
    )

    const res = await request(app).get(
      '/api/swap/quote?' + paramsTo({ buyNetworkId: 'ethereum-mainnet' }),
    )

    expect(res.status).toBe(200)
    expect(res.body.unvalidatedSwapTransaction).toMatchObject({
      swapType: 'cross-chain',
      estimatedDuration: 1800,
      estimatedCrossChainFee: '150',
      maxCrossChainFee: '150',
    })
  })

  it('returns 502 enriched envelope when upstream returns 5xx (not rate-limit)', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('', { status: 500 }))

    const res = await request(app).get('/api/swap/quote?' + paramsTo())

    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({
      error: 'squid_unavailable',
      message: 'squid upstream unavailable',
      route: expect.stringMatching(/->/),
      retry_after_seconds: null,
    })
    // fallback_hint may be a string or null depending on pair; both are valid.
    expect('fallback_hint' in res.body).toBe(true)
  })

  it('502 envelope suggests USDT fallback_hint for USDC<->COPm', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
    const res = await request(app).get(
      '/api/swap/quote?' + paramsTo({ sellToken: USDC, buyToken: COPM }),
    )
    expect(res.status).toBe(502)
    expect(res.body.error).toBe('squid_unavailable')
    expect(res.body.route).toBe('USDC->COPm')
    expect(res.body.fallback_hint).toBe('USDT')
  })

  it('502 envelope null fallback_hint for USDT<->COPm (V4 would rescue)', async () => {
    // V4 shadow flag off so this hits the plain-Squid failure path
    fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
    const res = await request(app).get(
      '/api/swap/quote?' + paramsTo({ sellToken: USDT, buyToken: COPM }),
    )
    expect(res.status).toBe(502)
    expect(res.body.fallback_hint).toBeNull()
  })

  it('passes through 429 + Retry-After header when Squid rate-limits us', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response('', { status: 429, headers: { 'retry-after': '7' } }),
    )

    const res = await request(app).get('/api/swap/quote?' + paramsTo())

    expect(res.status).toBe(429)
    expect(res.body.error).toBe('squid_rate_limited')
    expect(res.body.message).toMatch(/rate limited/i)
    expect(res.body.retry_after_seconds).toBe(7)
    expect(res.headers['retry-after']).toBe('7')
  })

  it('returns 429 without Retry-After when upstream did not send one', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('', { status: 429 }))

    const res = await request(app).get('/api/swap/quote?' + paramsTo())

    expect(res.status).toBe(429)
    expect(res.headers['retry-after']).toBeUndefined()
  })

  it('does not echo upstream error body to the client', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'leaky-detail-with-integrator-id-secret-xyz' }), {
        status: 502,
      }),
    )

    const res = await request(app).get('/api/swap/quote?' + paramsTo())

    expect(res.status).toBe(502)
    expect(JSON.stringify(res.body)).not.toContain('secret-xyz')
    expect(JSON.stringify(res.body)).not.toContain('leaky-detail')
  })

  describe('integrator fees (ENABLE_SQUID_INTEGRATOR_FEES flag)', () => {
    const FEE_ADDRESS = '0x17CD032F61998cD0E8e9AF87c8390b98496b9354'
    const FEE_PERCENTAGE = '0.5'

    beforeEach(() => {
      delete process.env.ENABLE_SQUID_INTEGRATOR_FEES
      delete process.env.SQUID_INTEGRATOR_FEE_ADDRESS
      delete process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE
    })

    it('flag OFF (default): request body has no collectFees, response has no appFeePercentageIncludedInPrice', async () => {
      // Baseline: identical to the pre-feature behaviour. This is THE test
      // that guards live users during a merge with the flag off.
      fetchSpy.mockResolvedValueOnce(squidResponse())

      const res = await request(app).get('/api/swap/quote?' + paramsTo())

      expect(res.status).toBe(200)
      expect(res.body.unvalidatedSwapTransaction).not.toHaveProperty(
        'appFeePercentageIncludedInPrice',
      )
      const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)
      expect(body).not.toHaveProperty('collectFees')
    })

    it('flag ON with env set: request body includes collectFees, response includes appFeePercentageIncludedInPrice', async () => {
      process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
      process.env.SQUID_INTEGRATOR_FEE_ADDRESS = FEE_ADDRESS
      process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = FEE_PERCENTAGE
      fetchSpy.mockResolvedValueOnce(
        squidResponse({ appFeePercentageIncludedInPrice: '0.5' }),
      )

      const res = await request(app).get('/api/swap/quote?' + paramsTo())

      expect(res.status).toBe(200)
      expect(res.body.unvalidatedSwapTransaction.appFeePercentageIncludedInPrice).toBe(
        '0.5',
      )
      const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)
      expect(body.collectFees).toEqual({
        integratorAddress: FEE_ADDRESS,
        feeType: 'percentage',
        feeValue: 0.5,
      })
    })

    it.each([
      ['missing', undefined],
      ['out of range', '6'],
    ])('flag ON with the address set but the percentage %s: no fee requested or shown', async (_label, pct) => {
      process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
      process.env.SQUID_INTEGRATOR_FEE_ADDRESS = FEE_ADDRESS
      if (pct !== undefined) process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = pct
      fetchSpy.mockResolvedValueOnce(squidResponse())

      const res = await request(app).get('/api/swap/quote?' + paramsTo())

      expect(res.status).toBe(200)
      expect(res.body.unvalidatedSwapTransaction).not.toHaveProperty(
        'appFeePercentageIncludedInPrice',
      )
      const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string)
      expect(body).not.toHaveProperty('collectFees')
    })

    it('flag ON but Squid did NOT echo appFeePercentageIncludedInPrice: falls back to requested percentage', async () => {
      // Squid may omit the echo field for routes that could not honor the
      // integrator fee (e.g. an intermediate hop that does not support it).
      // We still surface the REQUESTED percentage so the wallet renders a
      // fee line matching what the user will actually be charged on the
      // hops that do apply it.
      process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
      process.env.SQUID_INTEGRATOR_FEE_ADDRESS = FEE_ADDRESS
      process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = FEE_PERCENTAGE
      fetchSpy.mockResolvedValueOnce(squidResponse()) // no echo

      const res = await request(app).get('/api/swap/quote?' + paramsTo())

      expect(res.status).toBe(200)
      expect(res.body.unvalidatedSwapTransaction.appFeePercentageIncludedInPrice).toBe(
        '0.5',
      )
    })

    it('flag ON: cache key differs vs flag OFF so a flip does not serve stale cross-state responses', async () => {
      useRedis = true

      // First hit: flag OFF, populates cache under the "_fees=0" bucket.
      mockRedisGet.mockResolvedValueOnce(null)
      fetchSpy.mockResolvedValueOnce(squidResponse())
      await request(app).get('/api/swap/quote?' + paramsTo())
      const keyOff = mockRedisSet.mock.calls[0]?.[0] as string

      // Second hit: flag ON. Cache lookup must use a DIFFERENT key so the
      // OFF-state cached value is not returned. Redis returns null for the
      // new key -> upstream is called again.
      process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
      process.env.SQUID_INTEGRATOR_FEE_ADDRESS = FEE_ADDRESS
      process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = FEE_PERCENTAGE
      mockRedisGet.mockResolvedValueOnce(null)
      fetchSpy.mockResolvedValueOnce(
        squidResponse({ appFeePercentageIncludedInPrice: '0.5' }),
      )
      await request(app).get('/api/swap/quote?' + paramsTo())
      const keyOn = mockRedisSet.mock.calls[1]?.[0] as string

      expect(keyOff).not.toBe(keyOn)
      // Both hits went to upstream (no cross-state cache hit).
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })
  })

  it('caches responses for 30 seconds (cache hit skips upstream)', async () => {
    useRedis = true
    mockRedisGet.mockResolvedValueOnce(null)
    fetchSpy.mockResolvedValueOnce(squidResponse())

    await request(app).get('/api/swap/quote?' + paramsTo())

    expect(mockRedisSet).toHaveBeenCalledTimes(1)
    const [key, , mode, ttl] = mockRedisSet.mock.calls[0]
    expect(key).toContain('squid:')
    expect(mode).toBe('EX')
    expect(ttl).toBe(30)

    mockRedisGet.mockResolvedValueOnce(
      JSON.stringify({
        unvalidatedSwapTransaction: { from: USER, fromCache: true },
        details: { swapProvider: 'squid' },
      }),
    )
    fetchSpy.mockClear()

    const second = await request(app).get('/api/swap/quote?' + paramsTo())

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(second.body.unvalidatedSwapTransaction).toMatchObject({ fromCache: true })
  })

  describe('Uniswap V4 shadow log (SWAP_FALLBACK_UNISWAP_V4_ENABLED)', () => {
    // The USDT<->COPm pair triggers the shadow. Params helper for that pair.
    const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
    function usdtCopmParams(overrides: Record<string, string> = {}): string {
      return paramsTo({
        buyToken: COPM,
        sellToken: USDT,
        sellAmount: '2000000',
        ...overrides,
      })
    }

    // Stubs at module top-level via jest.mock. Reset + configure per test.
    beforeEach(() => {
      mockGetUniswapV4Quote.mockReset()
      mockIsUsdtCopmPair.mockReset()
      // Default: real detector recognizes USDT<->COPm; tests can override.
      mockIsUsdtCopmPair.mockImplementation((sell: string, buy: string) => {
        const s = sell.toLowerCase()
        const b = buy.toLowerCase()
        if (s === USDT && b === COPM) return 'USDT_TO_COPM'
        if (s === COPM && b === USDT) return 'COPM_TO_USDT'
        return null
      })
    })

    afterEach(() => {
      delete process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED
    })

    it('flag OFF: does NOT call Uniswap V4 Quoter, even for USDT<->COPm pair', async () => {
      // Baseline: no extra RPC roundtrip when the flag is off. Guards against
      // ambient shadow calls that would burn Alchemy CU/s budget for nothing.
      fetchSpy.mockResolvedValueOnce(squidResponse())
      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())
      expect(res.status).toBe(200)
      expect(mockGetUniswapV4Quote).not.toHaveBeenCalled()
    })

    it('flag ON + non-USDT<->COPm pair: does NOT call Uniswap V4 (detector says no)', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      fetchSpy.mockResolvedValueOnce(squidResponse())
      // paramsTo() defaults to USDC/USDT, not USDT/COPm.
      const res = await request(app).get('/api/swap/quote?' + paramsTo())
      expect(res.status).toBe(200)
      expect(mockGetUniswapV4Quote).not.toHaveBeenCalled()
    })

    it('flag ON + USDT->COPm + Squid OK + Uniswap OK: response unchanged (still Squid), shadow log emitted', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      fetchSpy.mockResolvedValueOnce(squidResponse({ toAmount: '5000000000000000000000' }))

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(200)
      // Response is still Squid-shaped. No new fields, no source key.
      expect(res.body).toMatchObject({ details: { swapProvider: 'squid' } })
      expect(res.body).not.toHaveProperty('source')
      // Uniswap Quoter WAS called with the right direction + amount.
      expect(mockGetUniswapV4Quote).toHaveBeenCalledWith('USDT_TO_COPM', 2_000_000n)
    })

    it('flag ON + USDT->COPm + Squid 502 + Uniswap OK: still returns 502 (Fase 1 does not route), shadow log captures the gap', async () => {
      // This is exactly the weekend Mento scenario. Fase 1 records the
      // opportunity but does not yet act on it; Fase 2 will.
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(502)
      // Enriched envelope shipped with the fallback_hint field so the
      // wallet can render an actionable message; older-shape check
      // (`{error: 'squid upstream unavailable'}`) was replaced by the
      // machine-parseable `squid_unavailable` code.
      expect(res.body.error).toBe('squid_unavailable')
      expect(res.body.route).toMatch(/->/)
      // Uniswap was still called + comparison log emitted.
      expect(mockGetUniswapV4Quote).toHaveBeenCalledTimes(1)
    })

    it('flag ON + Uniswap Quoter throws: does not break Squid path', async () => {
      // Uniswap-side failure must not leak into the user response. Squid
      // still serves; shadow log records the Uniswap error.
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      mockGetUniswapV4Quote.mockRejectedValueOnce(new Error('rpc timeout'))
      fetchSpy.mockResolvedValueOnce(squidResponse())

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ details: { swapProvider: 'squid' } })
    })

    it('flag ON + USDT->COPm + Squid 429: preserves 429 pass-through even with shadow active', async () => {
      // The 429 path is separate from the 502 path; wallet team said rate-limit
      // "probably NO gatilla Uniswap sino retry". Verify shadow doesn't change
      // the 429 semantics.
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce(null) // no liquidity
      fetchSpy.mockResolvedValueOnce(
        new Response('', { status: 429, headers: { 'retry-after': '3' } }),
      )

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(429)
      expect(res.headers['retry-after']).toBe('3')
    })
  })

  describe('Uniswap V4 executor (SWAP_FALLBACK_UNISWAP_V4_ACTIVE)', () => {
    const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
    function usdtCopmParams(overrides: Record<string, string> = {}): string {
      return paramsTo({
        buyToken: COPM,
        sellToken: USDT,
        sellAmount: '2000000',
        ...overrides,
      })
    }

    beforeEach(() => {
      mockGetUniswapV4Quote.mockReset()
      mockIsUsdtCopmPair.mockReset()
      mockGetPermit2AllowanceInfo.mockReset()
      mockIsEip7702Delegated.mockReset()
      mockIsUsdtCopmPair.mockImplementation((sell: string, buy: string) => {
        const s = sell.toLowerCase()
        const b = buy.toLowerCase()
        if (s === USDT && b === COPM) return 'USDT_TO_COPM'
        if (s === COPM && b === USDT) return 'COPM_TO_USDT'
        return null
      })
      mockGetPermit2AllowanceInfo.mockResolvedValue({
        amount: 0n,
        expiration: 0,
        nonce: 0,
      })
      // Default: user NOT delegated -> Permit2 signature path (existing
      // integration tests remain valid for this branch).
      mockIsEip7702Delegated.mockResolvedValue(false)
      // Default: no ERC20 allowance to Permit2 (fresh EOA scenario).
      // Delegated-branch tests override this per case.
      mockGetErc20Allowance.mockReset()
      mockGetErc20Allowance.mockResolvedValue(0n)
    })

    afterEach(() => {
      delete process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED
      delete process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE
    })

    it('active flag ON + Uniswap quotes more but Squid prices: Squid serves', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      fetchSpy.mockResolvedValueOnce(
        squidResponse({ toAmount: '5000000000000000000000' }),
      )
      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())
      expect(res.status).toBe(200)
      expect(res.body.details.swapProvider).toBe('squid')
      expect(res.body.unvalidatedSwapTransaction.buyAmount).toBe('5000000000000000000000')
    })

    it('active flag ON + Squid prices zero: Uniswap V4 serves', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      fetchSpy.mockResolvedValueOnce(squidResponse({ toAmount: '0' }))
      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())
      expect(res.status).toBe(200)
      expect(res.body.details.swapProvider).toBe('uniswap-v4')
    })

    it('Squid prices zero and no fallback can quote: error, not a zero quote', async () => {
      fetchSpy.mockResolvedValueOnce(squidResponse({ toAmount: '0' }))
      const res = await request(app).get('/api/swap/quote?' + paramsTo())
      expect(res.status).toBeGreaterThanOrEqual(500)
      expect(res.body.unvalidatedSwapTransaction).toBeUndefined()
    })

    it('active flag ON + Squid fails: returns uniswap-v4 provider + permit2 payload', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const before = await routeCount('uniswap_v4', 'fallback')
      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(200)
      expect(await routeCount('uniswap_v4', 'fallback')).toBe(before + 1)
      expect(res.body.details.swapProvider).toBe('uniswap-v4')
      expect(res.body.details.worstCaseSellAmount).toBe('2000000')
      expect(res.body.unvalidatedSwapTransaction.data).toBe('0x')
      expect(res.body.unvalidatedSwapTransaction.allowanceTarget).toBe(
        '0x000000000022d473030f116ddee9f6b43ac78ba3',
      )
      expect(res.body.unvalidatedSwapTransaction.to).toBe(
        '0x8b844f885672f333bc0042cb669255f93a4c1e6b',
      )
      expect(res.body.details.permit2.typedData.primaryType).toBe('PermitSingle')
      expect(res.body.details.permit2.buildTxUrl).toBe('/api/swap/build-tx')
      expect(res.body.details.permit2.buildTxRequest.direction).toBe(
        'USDT_TO_COPM',
      )
      // Regression guard: price + guaranteedPrice must be human-readable
      // (whole/whole ratio adjusted for token decimals), NOT wei/wei.
      // Wallet renderer bails on magnitudes that don't match sellToken
      // in whole units. Bug caught by wallet team 2026-08-10.
      // For 2 USDT (10^6 * 2) -> 6484 COPm (10^18 * 6484), price should be
      // ~3242 (COPm per USDT), NOT ~3.24e15 (wei per wei).
      const price = res.body.unvalidatedSwapTransaction.price
      expect(price).toMatch(/^\d+(\.\d+)?$/)
      const priceNum = Number(price)
      expect(priceNum).toBeGreaterThan(1000)
      expect(priceNum).toBeLessThan(10000)
      const guaranteedPrice =
        res.body.unvalidatedSwapTransaction.guaranteedPrice
      expect(Number(guaranteedPrice)).toBeGreaterThan(1000)
      expect(Number(guaranteedPrice)).toBeLessThan(10000)
    })

    it('COPm->USDT direction: price is human-readable (0.0003xx, NOT wei/wei)', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 1018330n, // ~1 USDT (6 decimals) out for 3242 COPm in
        gasEstimate: 36719n,
      })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
      const res = await request(app)
        .get('/api/swap/quote?' + usdtCopmParams({
          sellToken: COPM,
          buyToken: USDT,
          sellAmount: '3242000000000000000000',
        }))
      expect(res.status).toBe(200)
      expect(res.body.details.swapProvider).toBe('uniswap-v4')
      const price = Number(res.body.unvalidatedSwapTransaction.price)
      // ~0.000314 USDT per 1 COPm. Sanity: between 1e-5 and 1e-2.
      expect(price).toBeGreaterThan(1e-5)
      expect(price).toBeLessThan(1e-2)
    })

    it('active flag ON + Uniswap loses price: returns Squid (unchanged wire)', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 1000000000000000000n, // way less than Squid
        gasEstimate: 36719n,
      })
      fetchSpy.mockResolvedValueOnce(
        squidResponse({ toAmount: '5000000000000000000000' }),
      )

      const before = await routeCount('squid', 'ok')
      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(200)
      expect(await routeCount('squid', 'ok')).toBe(before + 1)
      expect(res.body.details.swapProvider).toBe('squid')
    })

    it('active flag ON + Squid 502 + Uniswap OK: returns Uniswap response instead of 502', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const before = await routeCount('uniswap_v4', 'fallback')
      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(200)
      expect(await routeCount('uniswap_v4', 'fallback')).toBe(before + 1)
      expect(res.body.details.swapProvider).toBe('uniswap-v4')
    })

    it('a V4 fallback past the price-impact cap is refused, with the impact detail', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      mockAssessPriceImpact.mockResolvedValueOnce({
        impactBps: 1180,
        maxBps: 500,
        tooHigh: true,
        maxSellAmountEstimate: 776000n,
      })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(502)
      expect(res.body.reason).toBe('price_impact_too_high')
      expect(res.body.error).toBe('squid_unavailable')
      expect(res.body.price_impact).toEqual({
        max_bps: 500,
        rejected: [{ provider: 'uniswap-v4', impact_bps: 1180, max_bps: 500 }],
        max_sell_amount_estimate: '776000',
        impact_bps: 1180,
        total_loss_bps: null,
        off_market_bps: null,
        reference: null,
        guaranteed_buy_amount: '6451580000000000000000',
        provider: 'uniswap-v4',
      })
      expect(res.body.reason_detail).toBe('amount_too_large')
      expect(mockAssessPriceImpact).toHaveBeenCalledWith(
        expect.objectContaining({
          sellToken: USDT,
          buyToken: COPM,
          sellAmount: 2000000n,
          amountOut: 6484000000000000000000n,
          routeKey: 'uniswap-v4:USDT_TO_COPM',
        }),
      )
    })

    it('a V4 fallback at 5% or less serves and reports its impact', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      mockAssessPriceImpact.mockResolvedValueOnce({ impactBps: 500, maxBps: 500, tooHigh: false, maxSellAmountEstimate: null })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(200)
      expect(res.body.details.swapProvider).toBe('uniswap-v4')
      expect(res.body.unvalidatedSwapTransaction.estimatedPriceImpact).toBe('5.00')
      expect(res.body).not.toHaveProperty('reason')
    })

    it('chain on: a served quote carries the loss detail and the Mento state for COPm', async () => {
      process.env.SWAP_CHAIN_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      mockAssessPriceImpact.mockResolvedValueOnce({
        impactBps: 300,
        maxBps: 500,
        tooHigh: false,
        maxSellAmountEstimate: null,
        offMarketBps: 40,
        totalLossBps: 340,
        reference: 'mento',
      })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())
      delete process.env.SWAP_CHAIN_ENABLED

      expect(res.status).toBe(200)
      expect(res.body.details.swapProvider).toBe('uniswap-v4')
      expect(res.body.details.price_impact).toMatchObject({
        impact_bps: 300,
        total_loss_bps: 340,
        off_market_bps: 40,
        reference: 'mento',
        provider: 'uniswap-v4',
      })
      expect(typeof res.body.details.price_impact.guaranteed_buy_amount).toBe('string')
      expect(res.body.details.mentoOpen).toBe(false)
      expect(res.body.details.mentoNextOpenAt).toBe('2026-12-27T23:00:00.000Z')
    })

    it('a pool far off market is refused even at a small impact', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      mockAssessPriceImpact.mockResolvedValueOnce({
        impactBps: 20,
        maxBps: 500,
        offMarketBps: 2400,
        tooHigh: true,
        maxSellAmountEstimate: null,
      })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(502)
      expect(res.body.price_impact).toMatchObject({
        max_bps: 500,
        rejected: [{ provider: 'uniswap-v4', impact_bps: 20, max_bps: 500, off_market_bps: 2400 }],
        max_sell_amount_estimate: null,
        impact_bps: 20,
        off_market_bps: 2400,
        provider: 'uniswap-v4',
      })
      expect(mockAssessPriceImpact.mock.calls[0][0].marketAt).toEqual(expect.any(Function))
    })

    it('Squid without a price and V4 past the cap: refused, impact checked once', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      mockAssessPriceImpact.mockResolvedValueOnce({ impactBps: 2300, maxBps: 500, tooHigh: true, maxSellAmountEstimate: 400000n })
      fetchSpy.mockResolvedValueOnce(squidResponse({ toAmount: '0', toAmountMin: '0' }))

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(502)
      expect(res.body.reason).toBe('price_impact_too_high')
      expect(res.body.price_impact.rejected).toEqual([{ provider: 'uniswap-v4', impact_bps: 2300, max_bps: 500 }])
      expect(mockAssessPriceImpact).toHaveBeenCalledTimes(1)
    })

    it('Squid refusing for price impact shows in the error body', async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            message: 'Price impact is above 5%. Try reducing the swap amount.',
            statusCode: 400,
            type: 'BAD_REQUEST',
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      )

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      // Squid says "price impact" even for tiny amounts when it has no
      // liquidity, so on its own it is no price, not a size refusal.
      expect(res.status).toBe(502)
      expect(res.body.reason).toBeUndefined()
      expect(res.body.price_impact).toBeUndefined()
      expect(res.body.reason_detail).toBe('no_price')
    })

    it('a measured route keeps price_impact_too_high next to an unmeasured Squid refusal', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({ amountOut: 6484000000000000000000n, gasEstimate: 36719n })
      mockAssessPriceImpact.mockResolvedValueOnce({
        impactBps: 1900,
        maxBps: 1500,
        offMarketBps: 100,
        totalLossBps: 1981,
        reference: 'mento',
        tooHigh: true,
        reason: 'loss_too_large',
        maxSellAmountEstimate: 900000n,
      })
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Price impact is above 5%.', statusCode: 400 }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      )

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams({ acceptedImpactBps: '1500' }))

      expect(res.status).toBe(502)
      expect(res.body.reason).toBe('price_impact_too_high')
      expect(res.body.reason_detail).toBe('loss_too_large')
      expect(res.body.price_impact).toMatchObject({
        impact_bps: 1900,
        total_loss_bps: 1981,
        off_market_bps: 100,
        reference: 'mento',
        provider: 'uniswap-v4',
        max_sell_amount_estimate: '900000',
      })
      expect(mockAssessPriceImpact).toHaveBeenCalledWith(expect.objectContaining({ acceptedBps: 1500 }))
      expect(await refusalCount('loss_too_large', 'lt10')).toBeGreaterThanOrEqual(1)
    })

    it('without acceptedImpactBps the assessment gets no accepted loss', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockResolvedValueOnce({ amountOut: 6484000000000000000000n, gasEstimate: 36719n })
      mockAssessPriceImpact.mockResolvedValueOnce({ impactBps: 600, maxBps: 500, tooHigh: true, maxSellAmountEstimate: null })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(mockAssessPriceImpact.mock.calls[0][0].acceptedBps).toBeUndefined()
    })

    it.each(['1501', '-1', '1.5', 'abc', '99999'])('refuses acceptedImpactBps=%s as a bad request', async (v) => {
      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams({ acceptedImpactBps: v }))
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('invalid acceptedImpactBps')
    })

    it('active flag ON + Squid 502 + Uniswap fails: counts both routes as errors', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      mockGetUniswapV4Quote.mockRejectedValueOnce(new Error('quoter down'))
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const squidBefore = await routeCount('squid', 'error')
      const v4Before = await routeCount('uniswap_v4', 'error')
      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBeGreaterThanOrEqual(500)
      expect(await routeCount('squid', 'error')).toBe(squidBefore + 1)
      expect(await routeCount('uniswap_v4', 'error')).toBe(v4Before + 1)
    })

    it('active flag OFF (shadow ON): even if Uniswap wins, returns Squid', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
      delete process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE
      mockGetUniswapV4Quote.mockResolvedValueOnce({
        amountOut: 6484000000000000000000n,
        gasEstimate: 36719n,
      })
      fetchSpy.mockResolvedValueOnce(
        squidResponse({ toAmount: '5000000000000000000000' }),
      )

      const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())

      expect(res.status).toBe(200)
      expect(res.body.details.swapProvider).toBe('squid')
    })

    describe('EIP-7702 delegated user: batchCalls path (option B)', () => {
      beforeEach(() => {
        process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED = 'true'
        process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
        mockIsEip7702Delegated.mockResolvedValue(true)
      })

      it('user with sufficient ERC20 allowance: batchCalls = [Permit2.approve, UR.execute] (2 items)', async () => {
        mockGetErc20Allowance.mockResolvedValueOnce(
          10_000_000_000n, // 10k USDT, way more than needed
        )
        mockGetUniswapV4Quote.mockResolvedValueOnce({
          amountOut: 6484000000000000000000n,
          gasEstimate: 36719n,
        })
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
        const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())
        expect(res.status).toBe(200)
        expect(res.body.details.swapProvider).toBe('uniswap-v4')
        expect(res.body.details.permit2).toBeUndefined()
        expect(res.body.details.batchCalls).toHaveLength(2)
        expect(res.body.details.batchCalls[0].to).toBe(
          '0x000000000022d473030f116ddee9f6b43ac78ba3',
        )
        expect(res.body.details.batchCalls[0].data.startsWith('0x87517c45')).toBe(true)
        expect(res.body.details.batchCalls[1].to).toBe(
          '0x8b844f885672f333bc0042cb669255f93a4c1e6b',
        )
      })

      it('fresh user (zero ERC20 allowance): batchCalls = [USDT.approve, Permit2.approve, UR.execute] (3 items)', async () => {
        mockGetErc20Allowance.mockResolvedValueOnce(0n)
        mockGetUniswapV4Quote.mockResolvedValueOnce({
          amountOut: 6484000000000000000000n,
          gasEstimate: 36719n,
        })
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
        const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())
        expect(res.status).toBe(200)
        expect(res.body.details.batchCalls).toHaveLength(3)
        // [0] = USDT.approve(Permit2, sellAmount)
        expect(res.body.details.batchCalls[0].to).toBe(USDT)
        expect(res.body.details.batchCalls[0].data.startsWith('0x095ea7b3')).toBe(true) // ERC20 approve selector
        // [1] = Permit2.approve
        expect(res.body.details.batchCalls[1].to).toBe(
          '0x000000000022d473030f116ddee9f6b43ac78ba3',
        )
        expect(res.body.details.batchCalls[1].data.startsWith('0x87517c45')).toBe(true)
        // [2] = UR.execute
        expect(res.body.details.batchCalls[2].to).toBe(
          '0x8b844f885672f333bc0042cb669255f93a4c1e6b',
        )
      })

      it('user with non-zero-but-insufficient ERC20 allowance: batchCalls = [approve 0, approve target, Permit2.approve, UR.execute] (4 items, Tether edge)', async () => {
        mockGetErc20Allowance.mockResolvedValueOnce(1_000n) // < 2 USDT (sellAmount)
        mockGetUniswapV4Quote.mockResolvedValueOnce({
          amountOut: 6484000000000000000000n,
          gasEstimate: 36719n,
        })
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
        const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())
        expect(res.status).toBe(200)
        expect(res.body.details.batchCalls).toHaveLength(4)
        // [0] = USDT.approve(Permit2, 0) - Tether reset
        expect(res.body.details.batchCalls[0].to).toBe(USDT)
        expect(res.body.details.batchCalls[0].data.startsWith('0x095ea7b3')).toBe(true)
        // [1] = USDT.approve(Permit2, sellAmount)
        expect(res.body.details.batchCalls[1].to).toBe(USDT)
        expect(res.body.details.batchCalls[1].data.startsWith('0x095ea7b3')).toBe(true)
        // [2] = Permit2.approve
        expect(res.body.details.batchCalls[2].to).toBe(
          '0x000000000022d473030f116ddee9f6b43ac78ba3',
        )
        // [3] = UR.execute
        expect(res.body.details.batchCalls[3].to).toBe(
          '0x8b844f885672f333bc0042cb669255f93a4c1e6b',
        )
      })

      it('non-delegated user gets permit2 path (existing behavior)', async () => {
        mockIsEip7702Delegated.mockResolvedValueOnce(false)
        mockGetUniswapV4Quote.mockResolvedValueOnce({
          amountOut: 6484000000000000000000n,
          gasEstimate: 36719n,
        })
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
        const res = await request(app).get('/api/swap/quote?' + usdtCopmParams())
        expect(res.status).toBe(200)
        expect(res.body.details.swapProvider).toBe('uniswap-v4')
        expect(res.body.details.batchCalls).toBeUndefined()
        expect(res.body.details.permit2).toBeDefined()
      })
    })
  })

  describe('POST /api/swap/build-tx', () => {
    beforeEach(() => {
      delete process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE
    })

    const validBody = () => ({
      direction: 'USDT_TO_COPM' as const,
      userAddress: SIGNER_ADDR,
      sellAmount: '1000000',
      minBuyAmount: '3000000000000000000000',
      deadline: '9999999999',
      permit2Signature: '0x' + '11'.repeat(64) + '1b',
      permitToken: '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e', // USDT
      permitAmount: '1000000',
      permitExpiration: 1800000000,
      permitNonce: 0,
      permitSigDeadline: '9999999999',
    })

    it('flag OFF: returns 503', async () => {
      const res = await request(app).post('/api/swap/build-tx').send(validBody())
      expect(res.status).toBe(503)
    })

    it.each<[string, () => Promise<Record<string, unknown>>]>([
      ['signed by another key', async () => signed(validBody(), OTHER_SIGNER)],
      ['for another userAddress', async () => ({
        ...(await signed(validBody())),
        userAddress: '0x1111111111111111111111111111111111111111',
      })],
      ['over other permit values', async () => ({
        ...(await signed(validBody())),
        permitNonce: 1,
      })],
      ['that does not recover', async () => validBody()],
    ])('flag ON + a permit %s: 400', async (_l, body) => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      const res = await request(app).post('/api/swap/build-tx').send(await body())
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/not from userAddress/)
    })

    it('flag ON + valid body: returns {to, data, value}', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      const res = await request(app).post('/api/swap/build-tx').send(await signed(validBody()))
      expect(res.status).toBe(200)
      expect(res.body.to).toBe('0x8b844f885672f333bc0042cb669255f93a4c1e6b')
      expect(res.body.value).toBe('0')
      expect(res.body.data.startsWith('0x')).toBe(true)
      expect(res.body.data.length).toBeGreaterThan(200)
    })

    it('flag ON + wrong permitToken for direction: 400', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      const body = validBody()
      body.permitToken = '0x8a567e2ae79ca692bd748ab832081c45de4041ea' // COPm, not USDT
      const res = await request(app).post('/api/swap/build-tx').send(body)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/direction sell token/i)
    })

    it('flag ON + permitAmount < sellAmount: 400', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      const body = validBody()
      body.permitAmount = '500'
      const res = await request(app).post('/api/swap/build-tx').send(body)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/less than sellAmount/i)
    })

    describe('two pools (route v4_v3)', () => {
      const mixedBody = () => ({
        route: 'v4_v3' as const,
        sellToken: '0xceba9300f2b948710d2653dd7b07f33a8b32118c',
        buyToken: '0x8a567e2ae79ca692bd748ab832081c45de4041ea',
        userAddress: SIGNER_ADDR,
        sellAmount: '1000000',
        minBuyAmount: '3000000000000000000000',
        deadline: '9999999999',
        permit2Signature: '0x' + '11'.repeat(64) + '1b',
        permitToken: '0xceba9300f2b948710d2653dd7b07f33a8b32118c',
        permitAmount: '1000000',
        permitExpiration: 1800000000,
        permitNonce: 0,
        permitSigDeadline: '9999999999',
      })
      beforeEach(() => {
        delete process.env.SWAP_CHAIN_ENABLED
        process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
        process.env.SQUID_INTEGRATOR_FEE_ADDRESS = '0x17CD032F61998cD0E8e9AF87c8390b98496b9354'
        process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '0.5'
      })
      afterEach(() => {
        delete process.env.SWAP_CHAIN_ENABLED
        delete process.env.ENABLE_SQUID_INTEGRATOR_FEES
        delete process.env.SQUID_INTEGRATOR_FEE_ADDRESS
        delete process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE
      })

      it('chain OFF: 503, even with the V4 flag on', async () => {
        process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
        const res = await request(app).post('/api/swap/build-tx').send(mixedBody())
        expect(res.status).toBe(503)
      })

      it('chain ON, V4 flag off: permit first, floor keeps minBuyAmount after the fee', async () => {
        process.env.SWAP_CHAIN_ENABLED = 'true'
        const body = await signed(mixedBody())
        const res = await request(app).post('/api/swap/build-tx').send(body)
        expect(res.status).toBe(200)
        expect(res.body.to).toBe('0x8b844f885672f333bc0042cb669255f93a4c1e6b')
        const { args } = decodeFunctionData({ abi: EXECUTE_ABI, data: res.body.data })
        expect(args[0]).toBe('0x0a0010')
        expect(args[2]).toBe(9999999999n)
        const [permit, sig] = decodeAbiParameters(PERMIT_INPUT, args[1][0]!)
        expect(permit.details.amount).toBe(1000000n)
        expect(permit.spender.toLowerCase()).toBe('0x8b844f885672f333bc0042cb669255f93a4c1e6b')
        expect(sig).toBe(body.permit2Signature)
      })

      it('400 when the permit is not from userAddress, so the output cannot be sent elsewhere', async () => {
        process.env.SWAP_CHAIN_ENABLED = 'true'
        const theirs = await signed(mixedBody())
        const res = await request(app)
          .post('/api/swap/build-tx')
          .send({ ...theirs, userAddress: '0x1111111111111111111111111111111111111111' })
        expect(res.status).toBe(400)
        expect(res.body.error).toMatch(/not from userAddress/)
        const other = await signed(mixedBody(), OTHER_SIGNER)
        expect((await request(app).post('/api/swap/build-tx').send(other)).status).toBe(400)
      })

      it.each<[string, Record<string, unknown>, RegExp]>([
        ['an unsupported pair', { buyToken: '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e' }, /unsupported pair/],
        ['a permit for another token', { permitToken: '0x8a567e2ae79ca692bd748ab832081c45de4041ea' }, /permitToken/],
        ['a permit below the amount', { permitAmount: '500' }, /less than sellAmount/],
        ['a fee field from the client', { fee: '0' }, /.+/],
        ['a bad signature', { permit2Signature: '0x1234' }, /permit2Signature/],
      ])('400 on %s', async (_l, patch, msg) => {
        process.env.SWAP_CHAIN_ENABLED = 'true'
        const res = await request(app).post('/api/swap/build-tx').send({ ...mixedBody(), ...patch })
        expect(res.status).toBe(400)
        expect(res.body.error).toMatch(msg)
      })
    })

    it('flag ON + malformed signature: 400', async () => {
      process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE = 'true'
      const body = validBody()
      body.permit2Signature = '0x1234'
      const res = await request(app).post('/api/swap/build-tx').send(body)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/permit2Signature/i)
    })
  })

  describe('swap chain (SWAP_CHAIN_ENABLED)', () => {
    const SQUID_ROUTER = '0xce16F69375520ab01377ce7B88f5BA8C48F8D666'
    const V3_ROUTER = '0x5615cdab10dc425a742d643d949a7f474c01abc4'
    const COLLECTOR = '0x17CD032F61998cD0E8e9AF87c8390b98496b9354'
    const UNIVERSAL_ROUTER = '0x8b844f885672f333bc0042cb669255f93a4c1e6b'
    const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
    const MENTO_ROUTER = '0x4861840C2EfB2b98312B0aE34d86fD73E8f9B6f6'
    const V3_PATH = ('0x' + USDC.slice(2) + '000064' + USDT.slice(2)) as `0x${string}`

    function squidRouted(target: string): Response {
      return new Response(
        JSON.stringify({
          route: {
            estimate: {
              fromAmount: '1000000',
              toAmount: '998000',
              toAmountMin: '993000',
              exchangeRate: '0.998',
              gasCosts: [{ amount: '0', limit: '200000' }],
            },
            transactionRequest: { target, data: '0xabcdef', value: '0', gasLimit: '300000' },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    beforeEach(() => {
      process.env.SWAP_CHAIN_ENABLED = 'true'
      mockIsUsdtCopmPair.mockReset()
      mockIsUsdtCopmPair.mockReturnValue(null)
      mockGetUniswapV3Quote.mockReset()
      mockGetMixedQuote.mockReset()
      mockGetMentoQuote.mockReset()
      mockGetMentoQuote.mockResolvedValue(null)
      mockIsEip7702Delegated.mockReset()
      mockIsEip7702Delegated.mockResolvedValue(false)
      mockReadDelegation.mockReset()
      mockReadDelegation.mockResolvedValue('none')
      mockGetErc20Allowance.mockReset()
    })

    it('flag off: Squid answer passes unchanged, no allowlist, no extra fields', async () => {
      delete process.env.SWAP_CHAIN_ENABLED
      fetchSpy.mockResolvedValueOnce(squidResponse())
      const res = await request(app).get('/api/swap/quote?' + paramsTo())
      expect(res.status).toBe(200)
      expect(res.body.details).toEqual({ swapProvider: 'squid', worstCaseSellAmount: '1000000' })
      expect(mockGetUniswapV3Quote).not.toHaveBeenCalled()
    })

    describe('cost of a Squid quote (cost_bps)', () => {
      const lossOf = async (extra: Record<string, string> = {}) => {
        const res = await request(app).get('/api/swap/quote?' + paramsTo(extra))
        expect(res.status).toBe(200)
        expect(res.body.details.swapProvider).toBe('squid')
        return res.body.details.price_impact
      }
      beforeEach(() => {
        fetchSpy.mockImplementation(async () => squidRouted(SQUID_ROUTER))
      })

      it('is measured against the market price of a small amount', async () => {
        // 1 USDC -> 0.998 USDT against 1.003 at market.
        mockMarketQuote.mockResolvedValue({ amountOut: 5_015_000n, source: 'mento' })
        expect(await lossOf()).toMatchObject({
          cost_bps: 50,
          cost_reference: 'mento',
          off_market_bps: null,
          provider: 'squid',
        })
        expect(mockMarketQuote).toHaveBeenCalledWith(USDC, USDT, 5_000_000n)
      })

      it('is 0 when the quote beats the market', async () => {
        mockMarketQuote.mockResolvedValue({ amountOut: 4_900_000n, source: 'squid' })
        expect(await lossOf()).toMatchObject({ cost_bps: 0, cost_reference: 'squid' })
      })

      it('never refuses a quote nor fills the loss clients refuse on', async () => {
        mockMarketQuote.mockResolvedValue({ amountOut: 10_000_000n, source: 'mento' })
        expect(await lossOf()).toMatchObject({ cost_bps: 5010, total_loss_bps: null, reference: null })
      })

      it('does not hold the quote for a slow reference', async () => {
        mockMarketQuote.mockReturnValue(new Promise(() => undefined))
        const start = Date.now()
        expect(await lossOf()).toMatchObject({ cost_bps: null, cost_reference: null })
        expect(Date.now() - start).toBeLessThan(3_000)
      })

      it.each<[string, () => void, Record<string, string>]>([
        ['there is no reference', () => undefined, {}],
        ['the reference fails', () => mockMarketQuote.mockRejectedValue(new Error('rpc')), {}],
        [
          'the token has no reference amount',
          () => mockMarketQuote.mockResolvedValue({ amountOut: 1n, source: 'mento' }),
          { sellToken: '0x471ece3750da237f93b8e339c536989b8978a438' },
        ],
        [
          'a native token is sold',
          () => mockMarketQuote.mockResolvedValue({ amountOut: 1n, source: 'mento' }),
          { sellIsNative: 'true' },
        ],
      ])('is null when %s', async (_name, arrange, extra) => {
        arrange()
        expect(await lossOf(extra)).toMatchObject({ cost_bps: null, cost_reference: null })
      })
    })

    describe('loss of a Squid quote between COPm and dollars', () => {
      // 40,000 COPm against 20,000 COPm -> 5.00 USDC at market.
      const SELL = '40000000000000000000000'
      const squidPays = (toAmount: number, impact?: string): void => {
        fetchSpy.mockImplementation(
          async () =>
            new Response(
              JSON.stringify({
                route: {
                  estimate: {
                    toAmount: String(toAmount),
                    toAmountMin: String(Math.floor(toAmount * 0.99)),
                    ...(impact === undefined ? {} : { aggregatePriceImpact: impact }),
                    gasCosts: [],
                  },
                  transactionRequest: { target: SQUID_ROUTER, data: '0xabcdef', value: '0', gasLimit: '1' },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        )
      }
      const sell = (extra: Record<string, string> = {}) =>
        request(app).get(
          '/api/swap/quote?' + paramsTo({ sellToken: COPM, buyToken: USDC, sellAmount: SELL, ...extra }),
        )
      const small = (amountOut: bigint, source: string) =>
        mockMarketQuote.mockResolvedValue({ amountOut, netAmountOut: amountOut, source })

      it.each([
        // At the official 3,800 of this file 5.00 USDC is 19,000 COPm.
        ['mento', 'mento', null],
        ['squid', 'squid_small', 527],
      ])('a %s price gives a total, reference %s', async (source, reference, gap) => {
        small(5_000_000n, source)
        squidPays(9_700_000, '2.5')
        const res = await sell()
        expect(res.status).toBe(200)
        expect(res.body.details.price_impact).toMatchObject({
          impact_bps: 250,
          total_loss_bps: 300,
          cost_bps: 300,
          reference,
          cost_reference: reference,
          off_market_bps: gap,
          provider: 'squid',
          guaranteed_buy_amount: '9603000',
        })
        expect(res.body.unvalidatedSwapTransaction.estimatedPriceImpact).toBe('2.5')
      })

      it('over 5% is refused with what the app needs to offer it', async () => {
        small(5_000_000n, 'squid')
        squidPays(9_472_000, '4.93')
        const res = await sell()
        expect(res.status).toBe(502)
        expect(res.body).toMatchObject({
          code: 'swap_unavailable',
          reason: 'price_impact_too_high',
          reason_detail: 'amount_too_large',
          price_impact: {
            max_bps: 500,
            impact_bps: 493,
            total_loss_bps: 528,
            reference: 'squid_small',
            provider: 'squid',
            guaranteed_buy_amount: '9377280',
          },
        })
      })

      it('an accepted loss serves it, up to what was accepted', async () => {
        small(5_000_000n, 'squid')
        squidPays(9_472_000, '4.93')
        const ok = await sell({ acceptedImpactBps: '700' })
        expect(ok.status).toBe(200)
        expect(ok.body.details.price_impact).toMatchObject({ total_loss_bps: 528, reference: 'squid_small' })
        expect((await sell({ acceptedImpactBps: '520' })).status).toBe(502)
      })

      it('over 15% is refused whatever was accepted', async () => {
        small(5_000_000n, 'mento')
        squidPays(8_400_000, '4')
        const res = await sell({ acceptedImpactBps: '1500' })
        expect(res.status).toBe(502)
        expect(res.body.reason_detail).toBe('loss_too_large')
        expect(res.body.price_impact.total_loss_bps).toBe(1600)
      })

      it('a Squid price outside the official band is no reference: served with null', async () => {
        small(3_000_000n, 'squid')
        squidPays(9_472_000, '4.93')
        const res = await sell({ acceptedImpactBps: '700' })
        expect(res.status).toBe(200)
        expect(res.body.details.price_impact).toMatchObject({
          total_loss_bps: null,
          reference: null,
          cost_reference: 'squid',
        })
      })

      it('without a reference it is served as before, with null', async () => {
        squidPays(9_472_000, '2')
        const res = await sell()
        expect(res.status).toBe(200)
        expect(res.body.details.price_impact).toMatchObject({ total_loss_bps: null, cost_bps: null })
      })

      it.each([
        ['dollars', USDC, USDT, '10000000'],
        ['Oro for dollars', '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff', USDC, '3000'],
        ['Pesos for Oro', COPM, '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff', SELL],
      ])('%s keep a null total', async (_name, sellToken, buyToken, sellAmount) => {
        small(5_000_000n, 'mento')
        squidPays(9_000_000, '1')
        const res = await sell({ sellToken, buyToken, sellAmount })
        expect(res.status).toBe(200)
        expect(res.body.details.price_impact).toMatchObject({ total_loss_bps: null, reference: null })
        expect(res.body.details.price_impact.cost_bps).toBeGreaterThan(500)
      })

      it('the largest amount that fits comes from the pool route behind it', async () => {
        mockReadDelegation.mockResolvedValue('other')
        small(5_000_000n, 'squid')
        squidPays(9_472_000, '4.93')
        mockGetMixedQuote.mockResolvedValue({ amountOut: 9_500_000n, gasEstimate: 1n })
        mockAssessPriceImpact.mockResolvedValue({
          impactBps: 510,
          maxBps: 500,
          offMarketBps: 0,
          totalLossBps: 558,
          reference: 'squid',
          tooHigh: true,
          reason: 'amount_too_large',
          maxSellAmountEstimate: 36_000n,
        })
        const res = await sell()
        expect(res.body.price_impact).toMatchObject({
          provider: 'squid',
          total_loss_bps: 528,
          max_sell_amount_estimate: '36000',
        })
      })

      describe('when only the pool route is left', () => {
        const refused = {
          impactBps: 600,
          maxBps: 500,
          offMarketBps: 0,
          totalLossBps: 648,
          reference: 'squid',
          tooHigh: true,
          reason: 'amount_too_large',
          maxSellAmountEstimate: 36_000n,
        }
        beforeEach(() => {
          fetchSpy.mockImplementation(
            async () =>
              new Response(JSON.stringify({ message: 'Price impact is above 5%.', statusCode: 400 }), { status: 400 }),
          )
          mockGetMixedQuote.mockResolvedValue({ amountOut: 9_400_000n, gasEstimate: 1n })
          mockAssessPriceImpact.mockResolvedValue(refused)
        })

        it.each<[Record<string, string>]>([[{}], [{ acceptedImpactBps: '1000' }]])(
          'a wallet with other code is told how much fits, with no loss to accept (%j)',
          async (extra) => {
            mockReadDelegation.mockResolvedValue('other')
            const res = await sell(extra)
            expect(res.status).toBe(502)
            expect(res.body.reason_detail).toBe('amount_too_large')
            expect(res.body.price_impact).toMatchObject({
              total_loss_bps: null,
              reference: null,
              guaranteed_buy_amount: null,
              max_sell_amount_estimate: '36000',
            })
            expect(mockAssessPriceImpact.mock.calls[0][0].acceptedBps).toBeUndefined()
          },
        )

        it('a wallet without code gets the total and its accepted loss counts', async () => {
          const res = await sell({ acceptedImpactBps: '600' })
          expect(res.body.price_impact).toMatchObject({ total_loss_bps: 648, reference: 'squid' })
          expect(mockAssessPriceImpact.mock.calls[0][0].acceptedBps).toBe(600)
        })

        it('a 7702 wallet gets the total and its accepted loss counts', async () => {
          mockIsEip7702Delegated.mockResolvedValue(true)
          const res = await sell({ acceptedImpactBps: '600' })
          expect(res.body.price_impact).toMatchObject({ total_loss_bps: 648, reference: 'squid' })
          expect(mockAssessPriceImpact.mock.calls[0][0].acceptedBps).toBe(600)
        })

        it('so does a plain wallet that will delegate', async () => {
          openActivation()
          const res = await sell({ acceptedImpactBps: '600', activateFirst: 'true' })
          expect(res.status).toBe(502)
          expect(res.body.price_impact).toMatchObject({ total_loss_bps: 648, reference: 'squid' })
          expect(mockAssessPriceImpact.mock.calls[0][0].acceptedBps).toBe(600)
        })
      })
    })

    describe('two steps to Pesos (twoStep)', () => {
      interface Sent {
        fromAddress: string
        fromToken: string
        toToken: string
        fromAmount: string
        collectFees?: unknown
      }
      const sent = (): Sent[] =>
        fetchSpy.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body) as Sent)
      const toPesos = (extra: Record<string, string> = {}): string =>
        '/api/swap/quote?' + paramsTo({ buyToken: COPM, ...extra })

      function routed(toAmount: bigint): Response {
        return new Response(
          JSON.stringify({
            route: {
              estimate: {
                toAmount: toAmount.toString(),
                toAmountMin: ((toAmount * 995n) / 1000n).toString(),
                aggregatePriceImpact: '0.0',
                gasCosts: [],
              },
              transactionRequest: { target: SQUID_ROUTER, data: '0xabcdef', value: '0', gasLimit: '1' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      beforeEach(() => {
        _resetMarketAnchorForTests()
        mockMarketQuote.mockImplementation(actualAnchor.marketQuote)
        process.env.SWAP_TWO_STEP_SECRET = 'test-secret-test-secret-test-secret'
        process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
        process.env.SQUID_INTEGRATOR_FEE_ADDRESS = COLLECTOR
        process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '0.5'
        mockGetUniswapV3Quote.mockResolvedValue({ path: V3_PATH, amountOut: 1_000_000n, gasEstimate: 1n })
        mockGetErc20Allowance.mockResolvedValue(0n)
        fetchSpy.mockImplementation(async (_url: string, init: { body: string }) => {
          const q = JSON.parse(init.body) as Sent
          const amount = BigInt(q.fromAmount)
          const probe = q.fromAddress.toLowerCase() !== USER
          if (q.fromToken === USDC && q.toToken === USDT) return routed(amount)
          if (q.fromToken === COPM) return routed(amount / 10n ** 12n / 4_000n)
          if (q.fromToken === USDT && !probe) return routed((amount * 3_960n * 10n ** 18n) / 1_000_000n)
          return new Response(JSON.stringify({ message: 'Price impact is above 6%.', statusCode: 400 }), {
            status: 400,
          })
        })
      })

      it('answers USDC -> USDT without our fee, then USDT -> COPm with it', async () => {
        const res = await request(app).get(toPesos({ twoStep: 'true' }))
        expect(res.status).toBe(200)
        expect(res.body.unvalidatedSwapTransaction).toMatchObject({
          sellTokenAddress: USDC,
          buyTokenAddress: USDT,
          buyAmount: '1000000',
        })
        // 50 bps of each total are the first step against Squid's quote before its fee.
        expect(res.body.details.price_impact).toMatchObject({
          total_loss_bps: 249,
          reference: 'squid_reverse',
        })
        expect(res.body.details.swapProvider).toBe('uniswap-v3')
        const { next_leg, ...details } = res.body.details
        expect(details.fee).toMatchObject({ percentage: '0', recipient: null })
        expect(JSON.stringify([res.body.unvalidatedSwapTransaction, details]).toLowerCase()).not.toContain(
          COLLECTOR.slice(2).toLowerCase(),
        )
        expect(sent().find((q) => q.fromToken === USDT && q.fromAddress === USER)).toHaveProperty(
          'collectFees',
        )

        const second = await request(app).get(
          toPesos({ sellToken: USDT, sellAmount: '1000000', twoStepToken: next_leg.token }),
        )
        expect(second.status).toBe(200)
        expect(second.body.details.price_impact.total_loss_bps).toBe(200)
        expect(second.body.details.fee.percentage).toBe('0.5')
      })

      it('never asks Squid for the first step: it would take our fee twice', async () => {
        const firstStepOnSquid = (): Sent[] =>
          sent().filter((q) => q.fromToken === USDC && q.toToken === USDT && q.fromAddress === USER)
        await request(app).get(toPesos({ twoStep: 'true' }))
        expect(firstStepOnSquid()).toHaveLength(0)

        mockGetUniswapV3Quote.mockResolvedValue(null)
        const res = await request(app).get(toPesos({ twoStep: 'true' }))
        expect(res.status).toBe(502)
        expect(firstStepOnSquid()).toHaveLength(0)
      })

      it('without the param the refusal stays as it was, with no USDT quote for the user', async () => {
        const res = await request(app).get(toPesos())
        expect(res.status).toBe(502)
        expect(res.body).toEqual({
          error: 'squid_unavailable',
          message: 'squid upstream unavailable',
          route: 'USDC->COPm',
          fallback_hint: 'USDT',
          retry_after_seconds: null,
          code: 'swap_unavailable',
          providers_tried: expect.any(Array),
          reason_detail: 'no_price',
        })
        expect(sent().filter((q) => q.fromAddress === USER)).toHaveLength(1)
      })

      it('a buyAmount request can not ask for two steps', async () => {
        const q = new URLSearchParams(paramsTo({ buyToken: COPM, buyAmount: '1', twoStep: 'true' }))
        q.delete('sellAmount')
        const res = await request(app).get('/api/swap/quote?' + q.toString())
        expect(res.status).toBe(400)
        expect(fetchSpy).not.toHaveBeenCalled()
      })
    })

    describe('exact output (buyAmount)', () => {
      function exactOut(buyAmount: string, extra: Record<string, string> = {}): string {
        const q = new URLSearchParams(paramsTo(extra))
        q.delete('sellAmount')
        q.set('buyAmount', buyAmount)
        return q.toString()
      }
      function sentFromAmount(call: number): string {
        const init = fetchSpy.mock.calls[call]?.[1] as { body?: string } | undefined
        return JSON.parse(init?.body ?? '{}').fromAmount
      }

      it('sizes sellAmount from the reverse quote and echoes the target', async () => {
        fetchSpy.mockResolvedValueOnce(squidRouted(SQUID_ROUTER))
        fetchSpy.mockResolvedValueOnce(squidRouted(SQUID_ROUTER))
        const res = await request(app).get('/api/swap/quote?' + exactOut('990000'))
        expect(res.status).toBe(200)
        expect(fetchSpy).toHaveBeenCalledTimes(2)
        expect(sentFromAmount(0)).toBe('990000')
        // 998000 * (10000 + 50 slippage + 0 fee + 20 pad) / 10000 + 1
        expect(sentFromAmount(1)).toBe('1004987')
        expect(res.body.details).toMatchObject({
          swapProvider: 'squid',
          guaranteedBuyAmount: '993000',
          requestedBuyAmount: '990000',
        })
      })

      it('fails closed when the guaranteed output never covers buyAmount', async () => {
        for (let i = 0; i < 5; i++) fetchSpy.mockResolvedValueOnce(squidRouted(SQUID_ROUTER))
        const res = await request(app).get('/api/swap/quote?' + exactOut('995000'))
        expect(res.status).toBe(502)
        expect(res.body).toMatchObject({ error: 'exact_out_not_covered', code: 'swap_unavailable' })
        expect(fetchSpy).toHaveBeenCalledTimes(5)
      })

      it('re-quotes stay on the provider that answered first', async () => {
        mockGetUniswapV3Quote.mockResolvedValue({
          path: V3_PATH,
          amountOut: 999_000n,
          gasEstimate: 80_000n,
        })
        fetchSpy.mockResolvedValueOnce(squidRouted(SWAP_TARGET))
        const res = await request(app).get('/api/swap/quote?' + exactOut('999500'))
        expect(res.status).toBe(502)
        expect(res.body.error).toBe('exact_out_not_covered')
        // V3 gives the reverse estimate; only the first forward quote asks Squid
        expect(fetchSpy).toHaveBeenCalledTimes(1)
        expect(mockGetUniswapV3Quote).toHaveBeenCalledTimes(5)
        expect(mockGetMentoQuote).not.toHaveBeenCalled()
      })

      it('reverse estimate does not use Squid when another provider quotes it', async () => {
        mockGetUniswapV3Quote.mockResolvedValue({
          path: V3_PATH,
          amountOut: 1_100_000n,
          gasEstimate: 80_000n,
        })
        fetchSpy.mockResolvedValueOnce(squidRouted(SQUID_ROUTER))
        const res = await request(app).get('/api/swap/quote?' + exactOut('990000'))
        expect(res.status).toBe(200)
        expect(fetchSpy).toHaveBeenCalledTimes(1)
        expect(res.body.details.swapProvider).toBe('squid')
        expect(mockGetUniswapV3Quote.mock.calls[0]).toEqual([USDT, USDC, 990_000n])
      })

      it('pinned Squid hits its rate limit: the rest of the chain serves the re-quote', async () => {
        mockGetUniswapV3Quote.mockResolvedValue({
          path: V3_PATH,
          amountOut: 1_100_000n,
          gasEstimate: 80_000n,
        })
        fetchSpy.mockResolvedValueOnce(squidRouted(SQUID_ROUTER))
        fetchSpy.mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'Too many quote requests for this address', retryAfter: 1 }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '1' },
          }),
        )
        const res = await request(app).get('/api/swap/quote?' + exactOut('995000'))
        expect(res.status).toBe(200)
        expect(fetchSpy).toHaveBeenCalledTimes(2)
        expect(res.body.details.swapProvider).toBe('uniswap-v3')
        expect(BigInt(res.body.details.guaranteedBuyAmount)).toBeGreaterThanOrEqual(995_000n)
        expect(res.body.details.requestedBuyAmount).toBe('995000')
      })

      it('rejects buyAmount together with sellAmount', async () => {
        const q = paramsTo() + '&buyAmount=990000'
        const res = await request(app).get('/api/swap/quote?' + q)
        expect(res.status).toBe(400)
        expect(fetchSpy).not.toHaveBeenCalled()
      })

      it('rejects a malformed buyAmount', async () => {
        const res = await request(app).get('/api/swap/quote?' + exactOut('01'))
        expect(res.status).toBe(400)
        expect(res.body.error).toMatch(/buyAmount/)
        expect(fetchSpy).not.toHaveBeenCalled()
      })

      it('chain off: buyAmount is refused', async () => {
        delete process.env.SWAP_CHAIN_ENABLED
        const res = await request(app).get('/api/swap/quote?' + exactOut('990000'))
        expect(res.status).toBe(400)
        expect(fetchSpy).not.toHaveBeenCalled()
      })
    })

    it('quoteOnly Squid answer without a transaction is served, not refused', async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            route: {
              estimate: {
                fromAmount: '1000000',
                toAmount: '998000',
                toAmountMin: '993000',
                exchangeRate: '0.998',
                gasCosts: [{ amount: '0', limit: '200000' }],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      const res = await request(app).get('/api/swap/quote?' + paramsTo({ quoteOnly: 'true' }))
      expect(res.status).toBe(200)
      expect(res.body.details.swapProvider).toBe('squid')
      expect(res.body.unvalidatedSwapTransaction.to).toBe('')
      expect(mockGetUniswapV3Quote).not.toHaveBeenCalled()
    })

    it('a Squid answer with an off-list target is still refused when quoteOnly', async () => {
      mockGetUniswapV3Quote.mockResolvedValueOnce(null)
      fetchSpy.mockResolvedValueOnce(squidRouted(SWAP_TARGET))
      const res = await request(app).get('/api/swap/quote?' + paramsTo({ quoteOnly: 'true' }))
      expect(res.body.details?.swapProvider).not.toBe('squid')
    })

    it('Squid on the allowlist: served with echo and fee block (fee off)', async () => {
      fetchSpy.mockResolvedValueOnce(squidRouted(SQUID_ROUTER))
      const res = await request(app).get('/api/swap/quote?' + paramsTo())
      expect(res.status).toBe(200)
      expect(res.body.details).toMatchObject({
        swapProvider: 'squid',
        sellToken: USDC,
        buyToken: USDT,
        userAddress: USER,
        fee: { percentage: '0', collection: 'none', recipient: null },
      })
      expect(mockGetUniswapV3Quote).not.toHaveBeenCalled()
    })

    it('Squid on the allowlist with the fee on: fee block names the collector', async () => {
      process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
      process.env.SQUID_INTEGRATOR_FEE_ADDRESS = COLLECTOR
      process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '0.5'
      fetchSpy.mockResolvedValueOnce(squidRouted(SQUID_ROUTER))
      const res = await request(app).get('/api/swap/quote?' + paramsTo())
      expect(res.body.details.fee).toEqual({
        percentage: '0.5',
        collection: 'in_swap',
        recipient: COLLECTOR,
      })
    })

    // Kept before the Squid 502 cases: five 502s in a row open the shared
    // Squid breaker and later Squid calls would not reach fetch.
    it('chain-on answers are cached apart from chain-off ones', async () => {
      useRedis = true
      mockRedisGet.mockResolvedValue(null)
      fetchSpy.mockResolvedValueOnce(squidRouted(SQUID_ROUTER))
      await request(app).get('/api/swap/quote?' + paramsTo())
      const keyOn = mockRedisSet.mock.calls[0]?.[0] as string
      delete process.env.SWAP_CHAIN_ENABLED
      fetchSpy.mockResolvedValueOnce(squidRouted(SQUID_ROUTER))
      await request(app).get('/api/swap/quote?' + paramsTo())
      const keyOff = mockRedisSet.mock.calls[1]?.[0] as string
      expect(keyOn).toBeDefined()
      expect(keyOff).toBeDefined()
      expect(keyOn).not.toBe(keyOff)
    })

    it('Squid target off the allowlist: refused, Uniswap V3 serves with the fee inside the swap', async () => {
      process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
      process.env.SQUID_INTEGRATOR_FEE_ADDRESS = COLLECTOR
      process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '0.5'
      mockGetUniswapV3Quote.mockResolvedValueOnce({
        path: V3_PATH,
        amountOut: 999_000n,
        gasEstimate: 80_000n,
      })
      fetchSpy.mockResolvedValueOnce(squidRouted(SWAP_TARGET))
      const skippedBefore = await routeCount('squid', 'skipped_allowlist')
      const v3Before = await routeCount('uniswap_v3', 'fallback')

      const res = await request(app).get('/api/swap/quote?' + paramsTo())

      expect(res.status).toBe(200)
      const tx = res.body.unvalidatedSwapTransaction
      expect(res.body.details.swapProvider).toBe('uniswap-v3')
      expect(tx.to).toBe(V3_ROUTER)
      expect(tx.allowanceTarget).toBe(V3_ROUTER)
      expect(tx.data).toMatch(/^0x5ae401dc/)
      expect(tx.buyAmount).toBe('994005')
      expect(tx.appFeePercentageIncludedInPrice).toBe('0.5')
      expect(tx.gas).toBe('200000')
      expect(res.body.details.fee.collection).toBe('in_swap')
      expect(res.body.details).not.toHaveProperty('batchCalls')
      expect(mockGetUniswapV3Quote).toHaveBeenCalledWith(USDC, USDT, 1_000_000n)
      expect(await routeCount('squid', 'skipped_allowlist')).toBe(skippedBefore + 1)
      expect(await routeCount('uniswap_v3', 'fallback')).toBe(v3Before + 1)
    })

    it('a V3 quote past the price-impact cap is not served', async () => {
      mockGetUniswapV3Quote.mockResolvedValueOnce({
        path: V3_PATH,
        amountOut: 999_000n,
        gasEstimate: 80_000n,
      })
      mockAssessPriceImpact.mockResolvedValueOnce({ impactBps: 900, maxBps: 150, tooHigh: true, maxSellAmountEstimate: 540_000n })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const res = await request(app).get('/api/swap/quote?' + paramsTo())

      expect(res.status).toBe(502)
      expect(res.body.code).toBe('swap_unavailable')
      expect(res.body.providers_tried).toContain('uniswap-v3')
      expect(res.body.reason).toBe('price_impact_too_high')
      expect(res.body.price_impact.rejected).toEqual([{ provider: 'uniswap-v3', impact_bps: 900, max_bps: 150 }])
      expect(res.body.price_impact.max_bps).toBe(150)
      expect(mockAssessPriceImpact).toHaveBeenCalledWith(
        expect.objectContaining({ routeKey: `uniswap-v3:${V3_PATH}`, feeBps: 0 }),
      )
      expect(res.body.price_impact.max_sell_amount_estimate).toBe('540000')
    })

    it('V3 for a 7702 wallet: batchCalls approve the router then call it', async () => {
      mockIsEip7702Delegated.mockResolvedValue(true)
      mockGetErc20Allowance.mockResolvedValue(0n)
      mockGetUniswapV3Quote.mockResolvedValueOnce({
        path: V3_PATH,
        amountOut: 999_000n,
        gasEstimate: 80_000n,
      })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

      const res = await request(app).get('/api/swap/quote?' + paramsTo())

      expect(res.status).toBe(200)
      const calls = res.body.details.batchCalls
      expect(res.body.unvalidatedSwapTransaction.data).toBe('0x')
      expect(res.body.unvalidatedSwapTransaction.to).toBe(V3_ROUTER)
      expect(calls).toHaveLength(2)
      expect(calls[0].to).toBe(USDC)
      expect(calls[0].data.slice(0, 10)).toBe('0x095ea7b3')
      expect(calls[0].data.slice(34, 74)).toBe(V3_ROUTER.slice(2))
      expect(calls[1]).toEqual({ to: V3_ROUTER, data: expect.stringMatching(/^0x5ae401dc/), value: '0' })
      expect(mockGetErc20Allowance).toHaveBeenCalledWith(USDC, USER, V3_ROUTER)
    })

    it('a fee above what sweepTokenWithFee allows: V3 is not served', async () => {
      process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
      process.env.SQUID_INTEGRATOR_FEE_ADDRESS = COLLECTOR
      process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '2'
      mockGetUniswapV3Quote.mockResolvedValueOnce({
        path: V3_PATH,
        amountOut: 999_000n,
        gasEstimate: 80_000n,
      })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
      const res = await request(app).get('/api/swap/quote?' + paramsTo())
      expect(res.status).toBe(502)
      expect(res.body.providers_tried).toEqual(['squid', 'uniswap-v3', 'mento'])
    })

    describe('Mento (last provider)', () => {
      function feeOn(): void {
        process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
        process.env.SQUID_INTEGRATOR_FEE_ADDRESS = COLLECTOR
        process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '0.5'
      }

      it('USDC -> USDT, wallet without 7702: one Router call, no fee', async () => {
        feeOn()
        mockGetMentoQuote.mockResolvedValueOnce({ amountOut: 999_500n })
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
        const before = await routeCount('mento', 'fallback')

        const res = await request(app).get('/api/swap/quote?' + paramsTo())

        expect(res.status).toBe(200)
        const tx = res.body.unvalidatedSwapTransaction
        expect(res.body.details.swapProvider).toBe('mento')
        expect(tx.to).toBe(MENTO_ROUTER)
        expect(tx.allowanceTarget).toBe(MENTO_ROUTER)
        expect(tx.buyAmount).toBe('999500')
        expect(tx).not.toHaveProperty('appFeePercentageIncludedInPrice')
        expect(res.body.details.fee).toEqual({ percentage: '0', collection: 'none', recipient: null })
        expect(res.body.details.feeCall).toBeNull()
        expect(res.body.details).not.toHaveProperty('batchCalls')
        expect(tx.data).not.toBe('0x')
        const [route, amountIn] = mockGetMentoQuote.mock.calls[0] as [Array<{ from: string; to: string }>, bigint]
        expect(amountIn).toBe(1_000_000n)
        expect(route.map((h) => [h.from.toLowerCase(), h.to.toLowerCase()])).toEqual([
          [USDC, USDM],
          [USDM, USDT],
        ])
        expect(await routeCount('mento', 'fallback')).toBe(before + 1)
      })

      it('Mento is never capped but reports its impact', async () => {
        mockGetMentoQuote.mockResolvedValueOnce({ amountOut: 999_500n })
        mockAssessPriceImpact.mockResolvedValue({ impactBps: 900, maxBps: 150, tooHigh: true, maxSellAmountEstimate: 1n })
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

        const res = await request(app).get('/api/swap/quote?' + paramsTo())

        expect(res.status).toBe(200)
        expect(res.body.details.swapProvider).toBe('mento')
        expect(res.body.unvalidatedSwapTransaction.estimatedPriceImpact).toBe('9.00')
        expect(res.body.details.estimatedPriceImpactBps).toBe(900)
        expect(mockAssessPriceImpact).toHaveBeenCalledWith(
          expect.objectContaining({ sellToken: USDC, buyToken: USDT, sellAmount: 1_000_000n, amountOut: 999_500n }),
        )
      })

      it('7702 wallet with atomicBatch=true: fee transfer, approve and swap in one batch', async () => {
        feeOn()
        mockIsEip7702Delegated.mockResolvedValue(true)
        mockGetErc20Allowance.mockResolvedValue(0n)
        mockGetMentoQuote.mockResolvedValueOnce({ amountOut: 994_500n })
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

        const res = await request(app).get(
          '/api/swap/quote?' + paramsTo({ atomicBatch: 'true' }),
        )

        expect(res.status).toBe(200)
        const tx = res.body.unvalidatedSwapTransaction
        expect(tx.appFeePercentageIncludedInPrice).toBe('0.5')
        expect(tx.buyAmount).toBe('994500')
        expect(mockGetMentoQuote.mock.calls[0]![1]).toBe(995_000n)
        expect(mockGetMentoQuote.mock.calls[0]![2]).toEqual({ toExecute: true })
        expect(res.body.details.fee).toEqual({
          percentage: '0.5',
          collection: 'separate_call',
          recipient: COLLECTOR,
        })
        const feeCall = res.body.details.feeCall
        expect(feeCall.to).toBe(USDC)
        expect(feeCall.data.slice(0, 10)).toBe('0xa9059cbb')
        expect(feeCall.data.slice(34, 74)).toBe(COLLECTOR.slice(2).toLowerCase())
        expect(BigInt('0x' + feeCall.data.slice(74))).toBe(5_000n)
        const calls = res.body.details.batchCalls
        expect(res.body.unvalidatedSwapTransaction.data).toBe('0x')
        expect(res.body.unvalidatedSwapTransaction.to).toBe(MENTO_ROUTER)
        expect(calls.map((c: { to: string }) => c.to)).toEqual([USDC, USDC, MENTO_ROUTER])
        expect(calls[0]).toEqual(feeCall)
        expect(calls[1].data.slice(0, 10)).toBe('0x095ea7b3')
        expect(calls[1].data.slice(34, 74)).toBe(MENTO_ROUTER.slice(2).toLowerCase())
        expect(BigInt('0x' + calls[1].data.slice(74))).toBe(995_000n)
        expect(calls[2]).toEqual({ to: MENTO_ROUTER, data: expect.stringMatching(/^0x3375aa2a/), value: '0' })
        expect(mockGetErc20Allowance).toHaveBeenCalledWith(USDC, USER, MENTO_ROUTER)
      })

      it('7702 wallet without atomicBatch: batch without fee', async () => {
        feeOn()
        mockIsEip7702Delegated.mockResolvedValue(true)
        mockGetErc20Allowance.mockResolvedValue(10n ** 12n)
        mockGetMentoQuote.mockResolvedValueOnce({ amountOut: 999_500n })
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))

        const res = await request(app).get('/api/swap/quote?' + paramsTo())

        expect(res.status).toBe(200)
        expect(res.body.details.fee.collection).toBe('none')
        expect(res.body.details.feeCall).toBeNull()
        expect(mockGetMentoQuote.mock.calls[0]![1]).toBe(1_000_000n)
        expect(res.body.details.batchCalls.map((c: { to: string }) => c.to)).toEqual([MENTO_ROUTER])
        expect(res.body.unvalidatedSwapTransaction.data).toBe('0x')
      })

      it('atomicBatch=true from a wallet without 7702: still no fee', async () => {
        feeOn()
        mockGetMentoQuote.mockResolvedValueOnce({ amountOut: 999_500n })
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
        const res = await request(app).get(
          '/api/swap/quote?' + paramsTo({ atomicBatch: 'true' }),
        )
        expect(res.status).toBe(200)
        expect(res.body.details.feeCall).toBeNull()
        expect(mockGetMentoQuote.mock.calls[0]![1]).toBe(1_000_000n)
      })

      it('Mento cannot price (oracle): 502 with mento in providers_tried and the error metric', async () => {
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
        const before = await routeCount('mento', 'error')
        const res = await request(app).get(
          '/api/swap/quote?' + paramsTo({ sellToken: USDT, buyToken: COPM }),
        )
        expect(res.status).toBe(502)
        expect(res.body.providers_tried).toEqual(['squid', 'mento'])
        expect(await routeCount('mento', 'error')).toBe(before + 1)
      })

      it('a pair Mento does not list (XAUt0) is not asked', async () => {
        const XAUT0 = '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff'
        fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
        const res = await request(app).get(
          '/api/swap/quote?' + paramsTo({ sellToken: USDC, buyToken: XAUT0 }),
        )
        expect(res.status).toBe(502)
        expect(res.body.providers_tried).not.toContain('mento')
        expect(mockGetMentoQuote).not.toHaveBeenCalled()
      })
    })

    it('every provider fails: same 502 body plus code and providers_tried', async () => {
      mockGetUniswapV3Quote.mockResolvedValueOnce(null)
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
      const v3ErrBefore = await routeCount('uniswap_v3', 'error')

      const res = await request(app).get('/api/swap/quote?' + paramsTo())

      expect(res.status).toBe(502)
      expect(res.body).toMatchObject({
        error: 'squid_unavailable',
        route: 'USDC->USDT',
        code: 'swap_unavailable',
        providers_tried: ['squid', 'uniswap-v3', 'mento'],
      })
      expect(await routeCount('uniswap_v3', 'error')).toBe(v3ErrBefore + 1)
    })

    it('COPm -> USDC for a wallet with other code: V3 is not asked, V4+V3 is not served', async () => {
      mockReadDelegation.mockResolvedValue('other')
      mockGetMixedQuote.mockResolvedValueOnce({ amountOut: 9_900_000n, gasEstimate: 100_000n })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
      const res = await request(app).get(
        '/api/swap/quote?' + paramsTo({ sellToken: COPM, buyToken: USDC }),
      )
      expect(res.status).toBe(502)
      expect(res.body.providers_tried).toEqual(['squid', 'uniswap-v4', 'mento'])
      expect(mockGetUniswapV3Quote).not.toHaveBeenCalled()
    })

    describe('a wallet without code: one Permit2 signature', () => {
      const USER_LC = USER.toLowerCase()
      beforeEach(() => {
        process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
        process.env.SQUID_INTEGRATOR_FEE_ADDRESS = COLLECTOR
        process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '0.5'
        mockGetPermit2AllowanceInfo.mockReset()
        mockGetPermit2AllowanceInfo.mockResolvedValue({ amount: 0n, expiration: 0, nonce: 3 })
        fetchSpy.mockImplementation(async () => new Response('', { status: 502 }))
      })

      it.each<[string, string, string]>([
        ['USDC -> COPm', USDC, COPM],
        ['COPm -> USDC', COPM, USDC],
      ])('%s: typed data for the router and a build-tx request, no batch', async (_l, sell, buy) => {
        const amountOut = buy === COPM ? 3_400n * 10n ** 18n : 9_900_000n
        mockGetMixedQuote.mockResolvedValue({ amountOut, gasEstimate: 100_000n })
        const sellAmount = sell === COPM ? '37000000000000000000000' : '1000000'
        const res = await request(app).get(
          '/api/swap/quote?' + paramsTo({ sellToken: sell, buyToken: buy, sellAmount }),
        )
        expect(res.status).toBe(200)
        const tx = res.body.unvalidatedSwapTransaction
        expect(res.body.details.swapProvider).toBe('uniswap-v4')
        expect(res.body.details).not.toHaveProperty('batchCalls')
        expect(res.body.details).not.toHaveProperty('needsActivation')
        expect(tx.to).toBe(UNIVERSAL_ROUTER)
        expect(tx.data).toBe('0x')
        expect(tx.allowanceTarget).toBe(PERMIT2)
        expect(tx.buyAmount).toBe(((amountOut * 9950n) / 10000n).toString())
        const p2 = res.body.details.permit2
        expect(p2.buildTxUrl).toBe('/api/swap/build-tx')
        expect(p2.typedData.message.spender.toLowerCase()).toBe(UNIVERSAL_ROUTER)
        expect(p2.typedData.message.details.token.toLowerCase()).toBe(sell)
        expect(p2.typedData.message.details.amount).toBe(sellAmount)
        expect(p2.typedData.message.details.nonce).toBe(3)
        expect(p2.buildTxRequest).toMatchObject({
          route: 'v4_v3',
          sellToken: sell,
          buyToken: buy,
          userAddress: USER_LC,
          sellAmount,
          permitToken: sell,
          permitAmount: sellAmount,
          permitNonce: 3,
        })
        expect(BigInt(p2.buildTxRequest.minBuyAmount)).toBeLessThan(BigInt(tx.buyAmount))
        expect(p2.buildTxRequest.deadline).toBe(p2.buildTxRequest.permitSigDeadline)
        expect(res.body.details.fee).toEqual({ percentage: '0.5', collection: 'in_swap', recipient: COLLECTOR })
      })

      it('the quote it returns builds through POST /api/swap/build-tx', async () => {
        process.env.SWAP_CHAIN_ENABLED = 'true'
        mockGetMixedQuote.mockResolvedValue({ amountOut: 3_400n * 10n ** 18n, gasEstimate: 1n })
        const res = await request(app).get(
          '/api/swap/quote?' + paramsTo({ sellToken: USDC, buyToken: COPM }),
        )
        const built = await request(app)
          .post('/api/swap/build-tx')
          .send(await signed({ ...res.body.details.permit2.buildTxRequest, userAddress: SIGNER_ADDR }))
        expect(built.status).toBe(200)
        expect(built.body.to).toBe(UNIVERSAL_ROUTER)
        expect(built.body.value).toBe('0')
        const { args } = decodeFunctionData({ abi: EXECUTE_ABI, data: built.body.data })
        expect(args[0].slice(0, 4)).toBe('0x0a')
        const [permit] = decodeAbiParameters(PERMIT_INPUT, args[1][0]!)
        expect(permit.spender.toLowerCase()).toBe(UNIVERSAL_ROUTER)
        expect(permit.details.token.toLowerCase()).toBe(USDC)
      })

      it('is not offered when our fee is above what the route can take', async () => {
        mockGetMixedQuote.mockResolvedValue({ amountOut: 3_400n * 10n ** 18n, gasEstimate: 1n })
        process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '2'
        const res = await request(app).get(
          '/api/swap/quote?' + paramsTo({ sellToken: USDC, buyToken: COPM }),
        )
        expect(res.status).toBe(502)
      })

      it('a 7702 wallet keeps the batch', async () => {
        mockIsEip7702Delegated.mockResolvedValue(true)
        mockGetErc20Allowance.mockResolvedValue(0n)
        mockGetMixedQuote.mockResolvedValue({ amountOut: 3_400n * 10n ** 18n, gasEstimate: 1n })
        const res = await request(app).get(
          '/api/swap/quote?' + paramsTo({ sellToken: USDC, buyToken: COPM }),
        )
        expect(res.status).toBe(200)
        expect(res.body.details.batchCalls).toHaveLength(3)
        expect(res.body.details).not.toHaveProperty('permit2')
      })
    })

    it('COPm -> USDC for a 7702 wallet: V4+V3 batch with Permit2 approve and the router call', async () => {
      process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
      process.env.SQUID_INTEGRATOR_FEE_ADDRESS = COLLECTOR
      process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '0.5'
      mockIsEip7702Delegated.mockResolvedValue(true)
      mockGetErc20Allowance.mockResolvedValue(0n)
      mockGetMixedQuote.mockResolvedValueOnce({ amountOut: 9_900_000n, gasEstimate: 100_000n })
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
      const before = await routeCount('uniswap_v4_v3', 'fallback')

      const res = await request(app).get(
        '/api/swap/quote?' + paramsTo({ sellToken: COPM, buyToken: USDC, sellAmount: '37000000000000000000000' }),
      )

      expect(res.status).toBe(200)
      const tx = res.body.unvalidatedSwapTransaction
      expect(res.body.details.swapProvider).toBe('uniswap-v4')
      expect(tx.to).toBe(UNIVERSAL_ROUTER)
      expect(tx.allowanceTarget).toBe(PERMIT2)
      expect(tx.data).toBe('0x')
      expect(tx.buyAmount).toBe('9850500')
      expect(tx.appFeePercentageIncludedInPrice).toBe('0.5')
      const calls = res.body.details.batchCalls
      expect(calls.map((c: { to: string }) => c.to)).toEqual([COPM, PERMIT2, UNIVERSAL_ROUTER])
      expect(calls[0].data.slice(34, 74)).toBe(PERMIT2.slice(2).toLowerCase())
      expect(calls[2].data.slice(0, 10)).toBe('0x3593564c')
      const expiry = Number(BigInt('0x' + calls[1].data.slice(10 + 64 * 3, 10 + 64 * 4)))
      const now = Math.floor(Date.now() / 1000)
      expect(expiry).toBeGreaterThan(now + 500)
      expect(expiry).toBeLessThanOrEqual(now + 610)
      expect(res.body.details.fee).toEqual({ percentage: '0.5', collection: 'in_swap', recipient: COLLECTOR })
      expect(mockGetErc20Allowance).toHaveBeenCalledWith(COPM, USER, PERMIT2)
      expect(await routeCount('uniswap_v4_v3', 'fallback')).toBe(before + 1)
    })

    describe('a wallet that will delegate (activateFirst)', () => {
      const buyPesos = (extra: Record<string, string> = {}) =>
        request(app).get('/api/swap/quote?' + paramsTo({ sellToken: USDC, buyToken: COPM, ...extra }))
      beforeEach(() => {
        openActivation()
        process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
        process.env.SQUID_INTEGRATOR_FEE_ADDRESS = COLLECTOR
        process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '0.5'
        mockGetErc20Allowance.mockResolvedValue(0n)
        mockGetMixedQuote.mockResolvedValue({ amountOut: 3_400n * 10n ** 18n, gasEstimate: 1n })
        fetchSpy.mockImplementation(async () => new Response('', { status: 502 }))
      })

      it('gets the same batch as a delegated wallet, marked needsActivation', async () => {
        const plain = await buyPesos({ activateFirst: 'true' })
        mockReadDelegation.mockResolvedValue('current')
        const delegated = await buyPesos({ activateFirst: 'true' })
        expect(plain.status).toBe(200)
        expect(delegated.status).toBe(200)
        expect(plain.body.details.needsActivation).toBe(true)
        expect(delegated.body.details).not.toHaveProperty('needsActivation')
        expect(plain.body.details.batchCalls.map((c: { to: string }) => c.to)).toEqual([
          USDC,
          PERMIT2,
          UNIVERSAL_ROUTER,
        ])
        expect(plain.body.details.fee).toEqual(delegated.body.details.fee)
        expect(plain.body.details.price_impact).toEqual(delegated.body.details.price_impact)
        expect(plain.body.unvalidatedSwapTransaction.buyAmount).toBe(
          delegated.body.unvalidatedSwapTransaction.buyAmount,
        )
      })

      it('moves a wallet on the first executor before it runs a batch', async () => {
        mockReadDelegation.mockResolvedValue('legacy')
        expect((await buyPesos({ activateFirst: 'true' })).body.details.needsActivation).toBe(true)
      })

      it('lets that wallet run its batch as it is while nobody is activated', async () => {
        mockReadDelegation.mockResolvedValue('legacy')
        process.env.WRI_DELEGATE_RELAY_ENABLED = 'false'
        const res = await buyPesos({ activateFirst: 'true' })
        expect(res.status).toBe(200)
        expect(res.body.details).not.toHaveProperty('needsActivation')
      })

      it.each<[string, Record<string, string>, string]>([
        ['the wallet does not ask for it', {}, 'true'],
        ['the wallet says false', { activateFirst: 'false' }, 'true'],
        ['nobody is being activated', { activateFirst: 'true' }, 'false'],
      ])('a wallet without code signs a permit instead when %s', async (_label, extra, open) => {
        mockReadDelegation.mockResolvedValue('none')
        process.env.WRI_DELEGATE_RELAY_ENABLED = open
        const res = await buyPesos(extra)
        expect(res.status).toBe(200)
        expect(res.body.details).not.toHaveProperty('needsActivation')
        expect(res.body.details).not.toHaveProperty('batchCalls')
        expect(res.body.details.permit2.buildTxRequest.route).toBe('v4_v3')
      })

      it('is not offered when the wallet has other code', async () => {
        mockReadDelegation.mockResolvedValue('other')
        const res = await buyPesos({ activateFirst: 'true' })
        expect(res.status).toBe(502)
        expect(res.body.code).toBe('swap_unavailable')
      })
    })

    describe('a planning quote through Mento for a wallet that will delegate', () => {
      const PLAN = { atomicBatch: 'true', quoteOnly: 'true', activateFirst: 'true' }
      const plan = (extra: Record<string, string> = {}) =>
        request(app).get('/api/swap/quote?' + paramsTo({ ...PLAN, ...extra }))
      beforeEach(() => {
        openActivation()
        process.env.ENABLE_SQUID_INTEGRATOR_FEES = 'true'
        process.env.SQUID_INTEGRATOR_FEE_ADDRESS = COLLECTOR
        process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE = '0.5'
        mockGetErc20Allowance.mockResolvedValue(0n)
        mockGetMentoQuote.mockImplementation(async (_route: unknown, amountIn: bigint) => ({ amountOut: amountIn }))
        fetchSpy.mockImplementation(async () => new Response('', { status: 502 }))
      })
      afterEach(() => mockGetMentoQuote.mockReset())

      it('has the price and the fee of the quote it signs once delegated', async () => {
        const preview = await plan()
        mockIsEip7702Delegated.mockResolvedValue(true)
        const signed = await request(app).get('/api/swap/quote?' + paramsTo({ atomicBatch: 'true' }))
        expect(preview.body.unvalidatedSwapTransaction.buyAmount).toBe('995000')
        expect(preview.body.details.needsActivation).toBe(true)
        expect(signed.body.details).not.toHaveProperty('needsActivation')
        for (const key of ['fee', 'feeCall', 'guaranteedBuyAmount', 'price_impact']) {
          expect(preview.body.details[key]).toEqual(signed.body.details[key])
        }
        const { buyAmount, price, guaranteedPrice } = signed.body.unvalidatedSwapTransaction
        expect(preview.body.unvalidatedSwapTransaction).toMatchObject({ buyAmount, price, guaranteedPrice })
      })

      it.each<[string, Record<string, string>, string, string]>([
        ['it is the quote to execute', { quoteOnly: 'false' }, 'none', 'true'],
        ['the wallet will not delegate', { activateFirst: 'false' }, 'none', 'true'],
        ['the wallet will not run a batch', { atomicBatch: 'false' }, 'none', 'true'],
        ['the wallet has other code', {}, 'other', 'true'],
        ['nobody is being activated', {}, 'none', 'false'],
      ])('has no fee when %s', async (_label, extra, delegation, open) => {
        mockReadDelegation.mockResolvedValue(delegation)
        process.env.WRI_DELEGATE_RELAY_ENABLED = open
        const res = await plan(extra)
        expect(res.status).toBe(200)
        expect(res.body.unvalidatedSwapTransaction.buyAmount).toBe('1000000')
        expect(res.body.unvalidatedSwapTransaction.data).not.toBe('0x')
        expect(res.body.details.fee.collection).toBe('none')
        for (const key of ['needsActivation', 'batchCalls']) expect(res.body.details).not.toHaveProperty(key)
      })
    })

    it('USDT -> COPm keeps the single V4 pool path only (no V4+V3 attempt)', async () => {
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
      const res = await request(app).get(
        '/api/swap/quote?' + paramsTo({ sellToken: USDT, buyToken: COPM }),
      )
      expect(res.status).toBe(502)
      expect(res.body.providers_tried).toEqual(['squid', 'mento'])
      expect(mockGetMixedQuote).not.toHaveBeenCalled()
    })

    it('a V3 quoter error falls through to the error envelope', async () => {
      mockGetUniswapV3Quote.mockRejectedValueOnce(new Error('rpc down'))
      fetchSpy.mockResolvedValueOnce(new Response('', { status: 502 }))
      const res = await request(app).get('/api/swap/quote?' + paramsTo())
      expect(res.status).toBe(502)
      expect(res.body.code).toBe('swap_unavailable')
    })
  })
})
