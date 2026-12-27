const mockReadContract = jest.fn()
jest.mock('./celoClient', () => ({ getCeloPublicClient: () => ({ readContract: mockReadContract }) }))

import { _mentoRefreshForTests, _resetMentoMarketForTests, copUsdRate, mentoCopmState } from './mentoMarket'

const OPEN_AT = Date.parse('2026-12-27T23:00:00Z') / 1000

beforeEach(() => {
  _resetMentoMarketForTests()
  mockReadContract.mockReset()
})

function rate(over: Partial<{ tradingMode: number; isRecent: boolean; isFXMarketOpen: boolean }>) {
  return { numerator: 1n, denominator: 1n, tradingMode: 0, isRecent: true, isFXMarketOpen: true, ...over }
}

describe('mentoCopmState', () => {
  it('is unknown until the first read lands, then open', async () => {
    mockReadContract.mockResolvedValueOnce(rate({}))
    expect(mentoCopmState(1_000)).toEqual({ open: null, nextOpenAt: null })
    await _mentoRefreshForTests()
    expect(mentoCopmState(2_000)).toEqual({ open: true, nextOpenAt: null })
    expect(mockReadContract).toHaveBeenCalledTimes(1)
  })

  it('finds the next scheduled opening to the second when closed', async () => {
    const now = Date.parse('2026-12-27T12:47:06Z')
    mockReadContract.mockImplementation(async ({ functionName, args }) => {
      if (functionName === 'getRate') return rate({ isRecent: false, isFXMarketOpen: false })
      return Number(args[0]) >= OPEN_AT
    })
    mentoCopmState(now)
    await _mentoRefreshForTests()
    expect(mentoCopmState(now + 1)).toEqual({ open: false, nextOpenAt: '2026-12-27T23:00:00.000Z' })
  })

  it('a stale report inside market hours is closed, with no opening time', async () => {
    mockReadContract.mockResolvedValueOnce(rate({ isRecent: false }))
    mentoCopmState(1)
    await _mentoRefreshForTests()
    expect(mentoCopmState(2)).toEqual({ open: false, nextOpenAt: null })
  })

  it('a tripped breaker is closed', async () => {
    mockReadContract.mockResolvedValueOnce(rate({ tradingMode: 1 }))
    mentoCopmState(1)
    await _mentoRefreshForTests()
    expect(mentoCopmState(2).open).toBe(false)
  })

  it('a failed read is unknown, never closed', async () => {
    mockReadContract.mockRejectedValueOnce(new Error('rpc down'))
    mentoCopmState(1)
    await _mentoRefreshForTests()
    expect(mentoCopmState(2)).toEqual({ open: null, nextOpenAt: null })
  })
})

describe('copUsdRate', () => {
  it('returns the last report even when the market is closed, cached for a minute', async () => {
    mockReadContract.mockResolvedValue({
      ...rate({ isRecent: false, isFXMarketOpen: false }),
      numerator: 1n,
      denominator: 3_400n,
    })
    expect(await copUsdRate(1_000)).toEqual({ numerator: 1n, denominator: 3_400n })
    await copUsdRate(60_999)
    expect(mockReadContract).toHaveBeenCalledTimes(1)
    await copUsdRate(61_000)
    expect(mockReadContract).toHaveBeenCalledTimes(2)
  })

  it('is null when the read fails or reports nothing, and is not cached', async () => {
    mockReadContract.mockRejectedValueOnce(new Error('rpc down'))
    expect(await copUsdRate(1)).toBeNull()
    mockReadContract.mockResolvedValueOnce({ ...rate({}), numerator: 0n })
    expect(await copUsdRate(2)).toBeNull()
    expect(mockReadContract).toHaveBeenCalledTimes(2)
  })
})
