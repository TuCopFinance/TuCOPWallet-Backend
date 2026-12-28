import { decodeFunctionData } from 'viem'

const mockCall: jest.Mock = jest.fn()
jest.mock('./celoClient', () => ({
  getCeloPublicClient: () => ({ call: (args: unknown) => mockCall(args) }),
}))
const mockFits: jest.Mock = jest.fn()
jest.mock('./mentoLimits', () => ({ fitsMentoNetFlow: (hop: unknown) => mockFits(hop) }))
const mockFresh: jest.Mock = jest.fn()
jest.mock('./mentoFeeds', () => ({ mentoFeedsFresh: (tokens: unknown) => mockFresh(tokens) }))

import {
  buildErc20TransferCalldata,
  buildMentoSwapCalldata,
  getMentoQuote,
  getMentoRoute,
  MENTO_ROUTER_ADDRESS,
} from './mento'

const USDM = '0x765de816845861e75a25fca122bb6898b8b1282a'
const USDC = '0xceba9300f2b948710d2653dd7b07f33a8b32118c'
const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const XAUT0 = '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff'
const FPMM = '0xa849b475FE5a4B5C9C3280152c7a1945b907613b'.toLowerCase()
const VIRTUAL = '0x22abd4ADF6aab38aC1022352d496A07Acee5aCB3'.toLowerCase()
const USER = '0x3333333333333333333333333333333333333333'

const SWAP_ABI = [
  {
    name: 'swapExactTokensForTokens',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'amountOutMin', type: 'uint256' },
      {
        name: 'routes',
        type: 'tuple[]',
        components: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'factory', type: 'address' },
        ],
      },
      { name: 'to', type: 'address' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [{ name: 'amounts', type: 'uint256[]' }],
  },
] as const

function lower(route: ReturnType<typeof getMentoRoute>): string[][] {
  return (route ?? []).map((h) => [h.from.toLowerCase(), h.to.toLowerCase(), h.factory.toLowerCase()])
}

describe('getMentoRoute', () => {
  it('one hop when either side is USDm', () => {
    expect(lower(getMentoRoute(USDC, USDM))).toEqual([[USDC, USDM, FPMM]])
    expect(lower(getMentoRoute(USDM, COPM))).toEqual([[USDM, COPM, VIRTUAL]])
  })

  it('two hops through USDm otherwise, the COPm hop on the virtual pool', () => {
    expect(lower(getMentoRoute(COPM, USDC))).toEqual([
      [COPM, USDM, VIRTUAL],
      [USDM, USDC, FPMM],
    ])
    expect(lower(getMentoRoute(USDT, USDC))).toEqual([
      [USDT, USDM, FPMM],
      [USDM, USDC, FPMM],
    ])
  })

  it('no route for unlisted tokens or the same token', () => {
    expect(getMentoRoute(USDC, XAUT0)).toBeNull()
    expect(getMentoRoute(USDC, USDC.toUpperCase().replace('0X', '0x'))).toBeNull()
  })
})

describe('getMentoQuote', () => {
  beforeEach(() => {
    mockCall.mockReset()
    mockFresh.mockReset()
    mockFresh.mockResolvedValue(true)
  })

  it('returns the last amount of getAmountsOut', async () => {
    const word = (n: bigint): string => n.toString(16).padStart(64, '0')
    mockCall.mockResolvedValueOnce({
      data: ('0x' + word(32n) + word(3n) + word(1000n) + word(999n) + word(998n)) as `0x${string}`,
    })
    const route = getMentoRoute(USDC, USDT)!
    expect(await getMentoQuote(route, 1000n)).toEqual({ amountOut: 998n })
    expect(mockCall.mock.calls[0]![0].to).toBe(MENTO_ROUTER_ADDRESS)
  })

  describe('net-flow limit', () => {
    const word = (n: bigint): string => n.toString(16).padStart(64, '0')
    const amounts = (...n: bigint[]) => ({
      data: ('0x' + [32n, BigInt(n.length), ...n].map(word).join('')) as `0x${string}`,
    })
    const quote = (from: string, to: string) =>
      getMentoQuote(getMentoRoute(from, to)!, 5n, { toExecute: true })
    beforeEach(() => mockFits.mockReset())

    it('checks the COPm hop with its own amounts, on either side of the route', async () => {
      mockFits.mockResolvedValue(true)
      mockCall.mockResolvedValueOnce(amounts(5n, 7n, 9n))
      expect(await quote(COPM, USDC)).toEqual({ amountOut: 9n })
      const sell = mockFits.mock.calls[0]![0]
      expect([sell.tokenIn.toLowerCase(), sell.tokenOut.toLowerCase()]).toEqual([COPM, USDM])
      expect([sell.amountIn, sell.amountOut]).toEqual([5n, 7n])
      mockCall.mockResolvedValueOnce(amounts(5n, 7n, 9n))
      await quote(USDC, COPM)
      const buy = mockFits.mock.calls[1]![0]
      expect([buy.tokenIn.toLowerCase(), buy.tokenOut.toLowerCase()]).toEqual([USDM, COPM])
      expect([buy.amountIn, buy.amountOut]).toEqual([7n, 9n])
    })

    it('over the limit is "no quote"', async () => {
      mockFits.mockResolvedValue(false)
      mockCall.mockResolvedValueOnce(amounts(5n, 7n))
      expect(await quote(COPM, USDM)).toBeNull()
    })

    it('a price probe is not limited', async () => {
      mockCall.mockResolvedValueOnce(amounts(5n, 7n))
      expect(await getMentoQuote(getMentoRoute(COPM, USDM)!, 5n)).toEqual({ amountOut: 7n })
      expect(mockFits).not.toHaveBeenCalled()
    })

    it('a route without COPm is not checked', async () => {
      mockCall.mockResolvedValueOnce(amounts(5n, 7n))
      expect(await quote(USDC, USDM)).toEqual({ amountOut: 7n })
      expect(mockFits).not.toHaveBeenCalled()
    })
  })

  it('a feed about to expire is "no quote", for probes too', async () => {
    const word = (n: bigint): string => n.toString(16).padStart(64, '0')
    mockFresh.mockResolvedValue(false)
    mockCall.mockResolvedValueOnce({ data: ('0x' + [32n, 2n, 5n, 7n].map(word).join('')) as `0x${string}` })
    expect(await getMentoQuote(getMentoRoute(COPM, USDM)!, 5n)).toBeNull()
    const tokens = (mockFresh.mock.calls[0]![0] as string[]).map((t) => t.toLowerCase())
    expect(tokens).toEqual([COPM, USDM])
  })

  it('a revert (no oracle median) is "no quote"', async () => {
    mockCall.mockRejectedValueOnce(new Error('execution reverted: no valid median'))
    expect(await getMentoQuote(getMentoRoute(COPM, USDM)!, 10n ** 18n)).toBeNull()
  })

  it('a transport error is thrown', async () => {
    mockCall.mockRejectedValueOnce(new Error('fetch failed'))
    await expect(getMentoQuote(getMentoRoute(USDC, USDM)!, 1000n)).rejects.toThrow('fetch failed')
  })

  it('zero input is not quoted', async () => {
    expect(await getMentoQuote(getMentoRoute(USDC, USDM)!, 0n)).toBeNull()
    expect(mockCall).not.toHaveBeenCalled()
  })
})

describe('calldata', () => {
  it('swapExactTokensForTokens carries amount, floor, route, recipient and deadline', () => {
    const route = getMentoRoute(COPM, USDC)!
    const data = buildMentoSwapCalldata({
      route,
      amountIn: 40_000n * 10n ** 18n,
      minOut: 9_900_000n,
      recipient: USER,
      deadline: 1_900_000_000n,
    })
    const { args } = decodeFunctionData({ abi: SWAP_ABI, data })
    expect(args[0]).toBe(40_000n * 10n ** 18n)
    expect(args[1]).toBe(9_900_000n)
    expect(args[2].map((h) => h.factory.toLowerCase())).toEqual([VIRTUAL, FPMM])
    expect(args[3].toLowerCase()).toBe(USER)
    expect(args[4]).toBe(1_900_000_000n)
  })

  it('transfer calldata', () => {
    const data = buildErc20TransferCalldata(USER, 5000n)
    expect(data.slice(0, 10)).toBe('0xa9059cbb')
    expect(data.slice(34, 74)).toBe(USER.slice(2))
    expect(BigInt('0x' + data.slice(74))).toBe(5000n)
  })
})
