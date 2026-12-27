import { _resetParsedEnvForTests } from '../lib/env'

const mockFetch = jest.fn()
jest.mock('../lib/http', () => ({ fetchWithTimeout: (...a: unknown[]) => mockFetch(...a) }))

import { _resetRatesForTests, fiatPerUsdc, fiatToUnits, isFiat } from './rates'

function answer(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body }
}

beforeEach(() => {
  mockFetch.mockReset()
  _resetRatesForTests()
  process.env.TUCOPRAMP_UPSTREAM_URL = 'https://api.ramp.tucop.xyz'
  process.env.TUCOPRAMP_CONSUMER_KEY_PROD = 'k_test'
  _resetParsedEnvForTests()
})

afterAll(() => {
  delete process.env.TUCOPRAMP_UPSTREAM_URL
  delete process.env.TUCOPRAMP_CONSUMER_KEY_PROD
  _resetParsedEnvForTests()
})

describe('fiatToUnits', () => {
  it.each([
    ['1200000', '4000', 300_000_000n],
    ['1200000.00', '4012.55', 299_061_694n],
    ['1', '4000', 250n],
    ['0', '4000', 0n],
  ])('%s at %s is %s micro-USDC, rounded up', (amount, rate, units) => {
    expect(fiatToUnits(amount, rate)).toBe(units)
  })

  it('refuses what is not a plain decimal', () => {
    expect(() => fiatToUnits('-5', '4000')).toThrow()
    expect(() => fiatToUnits('5', '0')).toThrow()
  })
})

describe('isFiat', () => {
  it('knows the account currencies only', () => {
    expect(isFiat('cop')).toBe(true)
    expect(isFiat('MXN')).toBe(true)
    expect(isFiat('USDC')).toBe(false)
    expect(isFiat(null)).toBe(false)
  })
})

describe('fiatPerUsdc', () => {
  const RATE = { rate: { value: '4012.55', base: 'USDC', quote: 'COP', observed_at: '2026-10-13T15:03:00.000Z' } }

  it('reads the provider rate and caches it for a minute', async () => {
    mockFetch.mockResolvedValue(answer(200, RATE))
    const first = await fiatPerUsdc('COP', 0)
    expect(first).toEqual({ value: '4012.55', observedAt: new Date('2026-10-13T15:03:00.000Z') })
    expect(mockFetch.mock.calls[0][0]).toBe('https://api.ramp.tucop.xyz/direct/rates')
    await fiatPerUsdc('COP', 59_000)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await fiatPerUsdc('COP', 61_000)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('asks for the currency other than COP', async () => {
    mockFetch.mockResolvedValue(answer(200, { rate: { value: '5.1', quote: 'BRL' } }))
    await fiatPerUsdc('brl', 0)
    expect(mockFetch.mock.calls[0][0]).toBe('https://api.ramp.tucop.xyz/direct/rates?currency=BRL')
  })

  it.each([
    ['an error status', () => mockFetch.mockResolvedValue(answer(502, {}))],
    ['a network failure', () => mockFetch.mockRejectedValue(new Error('ECONNRESET'))],
    ['no rate value', () => mockFetch.mockResolvedValue(answer(200, { rate: {} }))],
    ['another currency', () => mockFetch.mockResolvedValue(answer(200, { rate: { value: '5', quote: 'MXN' } }))],
  ])('is null on %s', async (_l, arrange) => {
    arrange()
    expect(await fiatPerUsdc('COP', 0)).toBeNull()
  })
})
