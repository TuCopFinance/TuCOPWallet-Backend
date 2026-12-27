const logWarn = jest.fn()
jest.mock('../lib/logger', () => ({
  createLogger: () => ({ warn: (...a: unknown[]) => logWarn(...a), info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}))

import type { Request, Response } from 'express'
import { rampRouteTemplate, traceRampRequest } from './request-trace'

const WALLET = '0x00000000000000000000000000000000000000ab'

function fakeReq(path: string, headers: Record<string, string>, body?: unknown): Request {
  return {
    method: 'POST',
    originalUrl: `/api/tucopramp${path}?x=1`,
    ip: '203.0.113.9',
    body: body === undefined ? {} : Buffer.from(JSON.stringify(body)),
    header: (name: string) => headers[name],
  } as unknown as Request
}

function fakeRes(status: number): Response {
  return { statusCode: status, locals: { requestId: 'req-1', edgeRequestId: 'edge-1', errorTags: { error_code: 'x_code' } } } as unknown as Response
}

beforeEach(() => logWarn.mockReset())

describe('rampRouteTemplate', () => {
  it('keeps route words and replaces ids', () => {
    expect(rampRouteTemplate('/p2p/orders/ord_01HXYZ/cancel')).toBe('/p2p/orders/:id/cancel')
    expect(rampRouteTemplate('/direct/parties/pty_abc')).toBe('/direct/parties/:id')
    expect(rampRouteTemplate('/direct/withdrawals/3f2b7c1e-1111-4a4a-9b9b-123456789abc')).toBe('/direct/withdrawals/:id')
    expect(rampRouteTemplate('/direct/sessions/email-otp/verify')).toBe('/direct/sessions/email-otp/verify')
    expect(rampRouteTemplate('/p2p/orders/abc123')).toBe('/p2p/orders/:id')
    expect(rampRouteTemplate('/direct/parties/someone')).toBe('/direct/parties/:id')
  })
})

describe('traceRampRequest', () => {
  it('writes one line with hashes only, never the raw identities', () => {
    traceRampRequest(
      fakeReq('/direct/sessions/email-otp', { 'X-Wallet-Address': WALLET, 'X-TuCOPRamp-Party-Session': 'sess-secret', 'User-Agent': 'TuCOP/1.2\u0000 (Android)' + 'x'.repeat(200) }, { email: 'rosa@empresa.co' }),
      fakeRes(429),
      '/api/tucopramp',
      Date.now(),
    )
    expect(logWarn).toHaveBeenCalledTimes(1)
    const line = String(logWarn.mock.calls[0][0])
    const parsed = JSON.parse(line) as Record<string, unknown>
    expect(parsed).toMatchObject({
      event: 'ramp_request',
      request_id: 'req-1',
      method: 'POST',
      route: '/direct/sessions/email-otp',
      status: 429,
      error_code: 'x_code',
      party_session: true,
      device: 'absent',
      edge_request_id: 'edge-1',
      country: 'unknown',
      asn: null,
    })
    expect(parsed.ua).toBe(('TuCOP/1.2 (Android)' + 'x'.repeat(200)).slice(0, 120))
    for (const field of ['chain', 'wallet', 'ip', 'email_domain']) expect(parsed[field]).toMatch(/^[0-9a-f]{16}$/)
    for (const raw of [WALLET, 'sess-secret', 'rosa', 'empresa.co', '203.0.113.9', 'x=1']) expect(line).not.toContain(raw)
  })

  it('the same actor gets the same chain across calls', () => {
    const h = { 'X-TuCOPRamp-Party-Session': 'sess-a' }
    traceRampRequest(fakeReq('/direct/parties', h), fakeRes(201), '/api/tucopramp', Date.now())
    traceRampRequest(fakeReq('/direct/deposits', h), fakeRes(200), '/api/tucopramp', Date.now())
    const a = JSON.parse(String(logWarn.mock.calls[0][0])) as { chain: string }
    const b = JSON.parse(String(logWarn.mock.calls[1][0])) as { chain: string }
    expect(a.chain).toBe(b.chain)
  })
})
