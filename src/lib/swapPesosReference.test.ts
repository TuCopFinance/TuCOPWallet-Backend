const mockMarketQuote: jest.Mock = jest.fn()
const mockCopUsdRate: jest.Mock = jest.fn()
jest.mock('./swapMarketAnchor', () => ({ marketQuote: (...a: unknown[]) => mockMarketQuote(...a) }))
jest.mock('./mentoMarket', () => ({ copUsdRate: () => mockCopUsdRate() }))

import { marketReference, officialGapBps, pesosMarket } from './swapPesosReference'

const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const USDM = '0x765de816845861e75a25fca122bb6898b8b1282a'
const XAUT0 = '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff'
const E18 = 10n ** 18n

// Squid refuses to sell COPm and pays `net` for 20,000 COPm.
function onlyReverse(net: bigint, source = 'squid'): void {
  mockMarketQuote.mockImplementation(async (sell: string) =>
    sell === COPM ? { amountOut: (net * 1_000n) / 995n, netAmountOut: net, source } : null,
  )
}

beforeEach(() => {
  mockMarketQuote.mockReset()
  mockCopUsdRate.mockReset()
  mockCopUsdRate.mockResolvedValue({ numerator: 1n, denominator: 4_000n })
})

describe('pesosMarket', () => {
  it('uses the direct price when there is one', async () => {
    mockMarketQuote.mockResolvedValue({ amountOut: 7n, netAmountOut: 7n, source: 'mento' })
    expect(await pesosMarket(USDT, 5n)).toEqual({ amountOut: 7n, source: 'mento' })
    expect(mockMarketQuote).toHaveBeenCalledTimes(1)
  })

  it('inverts what Squid pays for COPm when it will not sell it', async () => {
    onlyReverse(5_000_000n)
    expect(await pesosMarket(USDT, 10_000_000n)).toEqual({ amountOut: 40_000n * E18, source: 'squid_reverse' })
  })

  it('takes a token with 18 decimals', async () => {
    onlyReverse(5n * E18)
    expect(await pesosMarket(USDM, 10n * E18)).toEqual({ amountOut: 40_000n * E18, source: 'squid_reverse' })
  })

  it('is off market over 15% from the official rate', async () => {
    onlyReverse(4_000_000n)
    expect(await pesosMarket(USDT, 10_000_000n)).toBe('off_market')
    expect(await marketReference(USDT, COPM, 10_000_000n)).toBeNull()
  })

  it.each<[string, () => void, string]>([
    ['the official rate is unknown', () => mockCopUsdRate.mockResolvedValue(null), USDT],
    ['the opposite price is not from Squid', () => onlyReverse(5_000_000n, 'mento'), USDT],
    ['Oro is sold, which has no official rate here', () => undefined, XAUT0],
  ])('is null when %s', async (_name, arrange, token) => {
    onlyReverse(5_000_000n)
    arrange()
    expect(await pesosMarket(token, 10_000_000n)).toBeNull()
  })
})

describe('marketReference', () => {
  it('asks the direct price only when COPm is not bought', async () => {
    mockMarketQuote.mockResolvedValue(null)
    expect(await marketReference(COPM, USDT, 1n)).toBeNull()
    expect(mockMarketQuote).toHaveBeenCalledTimes(1)
  })
})

describe('officialGapBps', () => {
  it('is the distance on either side, in both directions', async () => {
    expect(await officialGapBps(COPM, USDT, 20_000n * E18, 5_000_000n)).toBe(0)
    expect(await officialGapBps(COPM, USDT, 22_000n * E18, 5_000_000n)).toBe(1_000)
    expect(await officialGapBps(COPM, USDT, 18_000n * E18, 5_000_000n)).toBe(1_000)
    expect(await officialGapBps(USDM, COPM, 5n * E18, 22_000n * E18)).toBe(1_000)
  })

  it('is null for other pairs', async () => {
    expect(await officialGapBps(COPM, XAUT0, 1n, 1n)).toBeNull()
  })
})
