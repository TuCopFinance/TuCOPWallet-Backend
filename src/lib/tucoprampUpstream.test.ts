import {
  clientUserAgent,
  isServicePaused,
  moneyOperation,
  upstreamErrorCode,
  warnsClientIpMissing,
} from './tucoprampUpstream'

describe('moneyOperation', () => {
  it.each([
    ['/quotes', 'quote'],
    ['/payments', 'payment'],
    ['/withdrawals', 'withdrawal'],
    ['/deposits', 'deposit'],
    ['/deposits/dep_1/reactivate', 'deposit'],
  ])('names the platform call POST %s', (platform, op) => {
    expect(moneyOperation('POST', platform, `/direct${platform}`)).toBe(op)
  })

  it.each([
    ['/p2p/onramp/quote', 'p2p_quote'],
    ['/p2p/offramp/quote', 'p2p_quote'],
    ['/p2p/onramp/orders', 'p2p_order'],
    ['/p2p/offramp/orders', 'p2p_order'],
    ['/p2p/orders/ord_1/cancel', 'p2p_order_action'],
    ['/p2p/orders/ord_1/tx-hash', 'p2p_order_action'],
  ])('names the P2P call POST %s', (path, op) => {
    expect(moneyOperation('POST', null, path)).toBe(op)
  })

  it('leaves reads and other calls unnamed', () => {
    expect(moneyOperation('GET', '/payments', '/direct/payments')).toBeNull()
    expect(moneyOperation('POST', '/sessions/email-otp', '/direct/sessions/email-otp')).toBeNull()
    expect(moneyOperation('POST', null, '/p2p/users/register')).toBeNull()
    expect(moneyOperation('GET', null, '/p2p/banks')).toBeNull()
  })
})

describe('upstreamErrorCode', () => {
  const body = (v: unknown) => Buffer.from(JSON.stringify(v))
  it('reads the code of an error answer', () => {
    expect(upstreamErrorCode(503, body({ code: 'service_paused' }))).toBe('service_paused')
  })
  it('ignores success answers, odd codes and non-JSON', () => {
    expect(upstreamErrorCode(200, body({ code: 'x' }))).toBeNull()
    expect(upstreamErrorCode(400, body({ code: 'Bad Code' }))).toBeNull()
    expect(upstreamErrorCode(400, Buffer.from('<html>'))).toBeNull()
    expect(upstreamErrorCode(400, undefined)).toBeNull()
  })
  it('only a 503 with service_paused is a pause', () => {
    expect(isServicePaused(503, 'service_paused')).toBe(true)
    expect(isServicePaused(500, 'service_paused')).toBe(false)
    expect(isServicePaused(503, 'unavailable')).toBe(false)
  })
})

describe('relay headers', () => {
  it('keeps printable ASCII of the user agent, at most 300', () => {
    expect(clientUserAgent('App/1.0 (iOS 18)\r\nX-Evil: 1')).toBe('App/1.0 (iOS 18)X-Evil: 1')
    expect(clientUserAgent('  ')).toBeNull()
    expect(clientUserAgent(undefined)).toBeNull()
    expect(clientUserAgent('b'.repeat(500))).toHaveLength(300)
  })
  it('finds client_ip_missing among warnings', () => {
    expect(warnsClientIpMissing('client_ip_missing')).toBe(true)
    expect(warnsClientIpMissing('other, client_ip_missing')).toBe(true)
    expect(warnsClientIpMissing('other')).toBe(false)
    expect(warnsClientIpMissing(null)).toBe(false)
  })
})
