import { _resetMarketAnchorForTests, marketAmountOut, marketQuote } from './swapMarketAnchor'

const mockGetMentoRoute: jest.Mock = jest.fn()
const mockGetMentoQuote: jest.Mock = jest.fn()
jest.mock('./mento', () => ({
  getMentoRoute: (...a: unknown[]) => mockGetMentoRoute(...a),
  getMentoQuote: (...a: unknown[]) => mockGetMentoQuote(...a),
}))
const mockSquidRoute: jest.Mock = jest.fn()
jest.mock('./squid', () => ({
  squidRoute: (...a: unknown[]) => mockSquidRoute(...a),
}))
const mockReadIntegratorFee: jest.Mock = jest.fn()
jest.mock('./uniswapV4Executor', () => ({
  readIntegratorFee: () => mockReadIntegratorFee(),
}))

const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const ROUTE = [{ from: USDT, to: COPM }]

const ORIGINAL_ID = process.env.SQUID_INTEGRATOR_ID

beforeEach(() => {
  _resetMarketAnchorForTests()
  mockGetMentoRoute.mockReset()
  mockGetMentoQuote.mockReset()
  mockSquidRoute.mockReset()
  mockReadIntegratorFee.mockReset().mockReturnValue(null)
  process.env.SQUID_INTEGRATOR_ID = 'test-integrator'
})

afterAll(() => {
  if (ORIGINAL_ID === undefined) delete process.env.SQUID_INTEGRATOR_ID
  else process.env.SQUID_INTEGRATOR_ID = ORIGINAL_ID
})

describe('marketAmountOut', () => {
  it('uses Mento first', async () => {
    mockGetMentoRoute.mockReturnValue(ROUTE)
    mockGetMentoQuote.mockResolvedValue({ amountOut: 18_000n })
    expect(await marketAmountOut(USDT, COPM, 5_000_000n, 1)).toBe(18_000n)
    expect(mockGetMentoQuote).toHaveBeenCalledWith(ROUTE, 5_000_000n)
    expect(mockSquidRoute).not.toHaveBeenCalled()
  })

  it('falls back to a quote-only Squid route when Mento has no price', async () => {
    mockGetMentoRoute.mockReturnValue(ROUTE)
    mockGetMentoQuote.mockRejectedValue(new Error('oracle has no median'))
    mockSquidRoute.mockResolvedValue({ route: { estimate: { toAmount: '17950' } } })
    expect(await marketAmountOut(USDT, COPM, 5_000_000n, 1)).toBe(17_950n)
    const [body, id] = mockSquidRoute.mock.calls[0] as [Record<string, unknown>, string]
    expect(id).toBe('test-integrator')
    expect(body).toMatchObject({ fromToken: USDT, toToken: COPM, fromAmount: '5000000', quoteOnly: true })
    expect(body).not.toHaveProperty('collectFees')
  })

  it('returns null when neither answers, or without an integrator id', async () => {
    mockGetMentoRoute.mockReturnValue(null)
    mockSquidRoute.mockRejectedValue(new Error('400'))
    expect(await marketAmountOut(USDT, COPM, 5_000_000n, 1)).toBeNull()
    delete process.env.SQUID_INTEGRATOR_ID
    expect(await marketAmountOut(USDT, COPM, 6_000_000n, 1)).toBeNull()
    expect(mockSquidRoute).toHaveBeenCalledTimes(1)
    expect(await marketAmountOut(USDT, COPM, 0n, 1)).toBeNull()
  })

  it('caches answers, null included, for a minute', async () => {
    mockGetMentoRoute.mockReturnValue(ROUTE)
    mockGetMentoQuote.mockResolvedValue({ amountOut: 18_000n })
    await marketAmountOut(USDT, COPM, 5_000_000n, 1_000)
    await marketAmountOut(USDT, COPM, 5_000_000n, 50_000)
    expect(mockGetMentoQuote).toHaveBeenCalledTimes(1)
    await marketAmountOut(USDT, COPM, 5_000_000n, 62_000)
    expect(mockGetMentoQuote).toHaveBeenCalledTimes(2)
  })
})

describe('fees Squid takes on its own', () => {
  const fee = (name: string, amount: string, address: string): unknown => ({
    name,
    amount,
    token: { address, symbol: 'any', decimals: 6 },
  })
  const answer = (toAmount: string, feeCosts?: unknown): void => {
    mockGetMentoRoute.mockReturnValue(null)
    mockSquidRoute.mockResolvedValue({ route: { estimate: { toAmount, feeCosts } } })
  }
  beforeEach(() => mockReadIntegratorFee.mockReturnValue({ bips: 50 }))

  it('adds back fees taken from the sell token', async () => {
    answer('9950', [fee('Integrator fee', '12500', USDT), fee('Service fee', '12500', USDT.toUpperCase().replace('0X', '0x'))])
    expect(await marketQuote(USDT, COPM, 5_000_000n, 1)).toEqual({
      amountOut: 10_000n,
      netAmountOut: 9_950n,
      source: 'squid',
    })
  })

  it('adds back fees taken from the bought token', async () => {
    answer('4975000', [fee('Integrator fee', '12500', USDT), fee('Service fee', '12500', USDT)])
    expect((await marketQuote(COPM, USDT, 10n ** 18n, 1))?.amountOut).toBe(5_000_000n)
  })

  it.each<[string, unknown]>([
    ['fees that are not a list', { amount: '1' }],
    ['an empty entry', [null]],
    ['a fee over 5%', [fee('Integrator fee', '4999999', USDT)]],
    ['no fee detail', undefined],
    ['an empty list', []],
    ['another token', [fee('Integrator fee', '12500', '0x00000000000000000000000000000000000000aa')]],
    ['an unreadable amount', [fee('Integrator fee', '1.5', USDT)]],
    ['an unrelated cost', [fee('Gas receiver fee', '12500', USDT)]],
    ['a fee as large as the amount', [fee('Integrator fee', '5000000', USDT)]],
    ['only one of the two fees readable', [fee('Integrator fee', '12500', USDT), fee('Service fee', '', USDT)]],
  ])('assumes our configured fee with %s', async (_label, feeCosts) => {
    answer('9950', feeCosts)
    expect(await marketQuote(USDT, COPM, 5_000_000n, 1)).toEqual({
      amountOut: 10_000n,
      netAmountOut: 9_950n,
      source: 'squid',
    })
  })

  it('keeps the quoted output when no fee is reported or configured', async () => {
    mockReadIntegratorFee.mockReturnValue(null)
    answer('9950')
    expect((await marketQuote(USDT, COPM, 5_000_000n, 1))?.amountOut).toBe(9_950n)
  })
})
