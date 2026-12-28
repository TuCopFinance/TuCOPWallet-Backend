const mockMulticall: jest.Mock = jest.fn()
jest.mock('./celoClient', () => ({
  getCeloPublicClient: () => ({ multicall: (args: unknown) => mockMulticall(args) }),
}))

import { feedsOf, MENTO_FEED_MAX_AGE_S, mentoFeedsFresh } from './mentoFeeds'

const USDM = '0x765de816845861e75a25fca122bb6898b8b1282a'
const USDC = '0xceba9300f2b948710d2653dd7b07f33a8b32118c'
const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const COP_USD = '0x0196d1f4fda21fa442e53eaf18bf31282f6139f1'
const USDT_USD = '0xe06c10c63377cd098b589c0b90314bfb55751558'
const NOW = 1_800_000_000

beforeEach(() => mockMulticall.mockReset())

describe('feedsOf', () => {
  it('one feed per priced token, USDm has none, no repeats', () => {
    expect(feedsOf([COPM, USDM, USDM, USDT])).toEqual([COP_USD, USDT_USD])
    expect(feedsOf([USDM])).toEqual([])
  })
})

describe('mentoFeedsFresh', () => {
  it.each<[number, boolean]>([
    [MENTO_FEED_MAX_AGE_S - 1, true],
    [MENTO_FEED_MAX_AGE_S, true],
    [MENTO_FEED_MAX_AGE_S + 1, false],
    [361, false],
  ])('a report %i s old is fresh: %s', async (age, fresh) => {
    mockMulticall.mockResolvedValue([BigInt(NOW - age)])
    expect(await mentoFeedsFresh([COPM, USDM], NOW)).toBe(fresh)
  })

  it('the oldest feed on the route decides', async () => {
    mockMulticall.mockResolvedValue([BigInt(NOW - 10), BigInt(NOW - 400)])
    expect(await mentoFeedsFresh([COPM, USDM, USDT], NOW)).toBe(false)
    const contracts = mockMulticall.mock.calls[0]![0].contracts
    expect(contracts.map((c: { args: string[] }) => c.args[0])).toEqual([COP_USD, USDT_USD])
    expect(contracts[0].functionName).toBe('medianTimestamp')
  })

  it('a route through USDm only reads nothing', async () => {
    expect(await mentoFeedsFresh([USDM], NOW)).toBe(true)
    expect(mockMulticall).not.toHaveBeenCalled()
  })

  it('an unreadable age does not block (the chain still refuses)', async () => {
    mockMulticall.mockRejectedValue(new Error('fetch failed'))
    expect(await mentoFeedsFresh([USDC, USDM], NOW)).toBe(true)
  })
})
