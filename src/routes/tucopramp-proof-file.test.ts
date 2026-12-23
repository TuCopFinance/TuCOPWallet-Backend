import request from 'supertest'
import { _resetParsedEnvForTests } from '../lib/env'
import { _resetErrorReportingForTests } from '../lib/errorReporting'
import { logSafePath } from '../lib/tucoprampUpstream'
import { PROOF_MAX_BYTES, trustedProofUrl } from './tucopramp-proof-file'

const mockCaptureMessage = jest.fn()
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return {
    ...actual,
    Sentry: { ...actual.Sentry, captureMessage: (...args: unknown[]) => mockCaptureMessage(...args) },
  }
})

const UPSTREAM = 'https://api.ramp.tucop.xyz'
const ORDER = '0b8a3c1e-4f6d-4a2b-9c3d-5e6f7a8b9c0d'
const PROOF = '7d1e2f3a-4b5c-4d6e-8f9a-0b1c2d3e4f5a'
const SIG = 'SIGsecretValue9876543210'
const EXP = '1767000123'
const LINK = `${UPSTREAM}/p2p/proofs/${PROOF}?exp=${EXP}&sig=${SIG}`
const REAL_FETCH = global.fetch

interface Call {
  url: string
  headers: Headers
  redirect: RequestInit['redirect']
}
let calls: Call[] = []
let linkAnswer: () => Response
let fileAnswer: () => Response

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
const linkOk = (url: string = LINK) => () => json(200, { url, expires_at: '2026-12-23T15:00:00Z' })
const file = (status: number, body: Buffer | string, type = 'image/png', extra: Record<string, string> = {}) => () =>
  new Response(body, { status, headers: { 'Content-Type': type, ...extra } })

beforeEach(() => {
  calls = []
  mockCaptureMessage.mockClear()
  _resetErrorReportingForTests()
  linkAnswer = linkOk()
  fileAnswer = file(200, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))
  global.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: new Headers(init?.headers), redirect: init?.redirect })
    return url.includes('/proof-url') ? linkAnswer() : fileAnswer()
  }) as typeof global.fetch
  process.env.TUCOPRAMP_PROXY_ENABLED = 'true'
  process.env.TUCOPRAMP_UPSTREAM_URL = UPSTREAM
  process.env.TUCOPRAMP_CONSUMER_KEY_PROD = 'tcr_prod_test_key_cafebabe'
  _resetParsedEnvForTests()
})

afterEach(() => {
  global.fetch = REAL_FETCH
  delete process.env.TUCOPRAMP_PROXY_ENABLED
  delete process.env.TUCOPRAMP_UPSTREAM_URL
  delete process.env.TUCOPRAMP_CONSUMER_KEY_PROD
  _resetParsedEnvForTests()
})

import { app } from '../app'

function get(kind = 'user_incoming', id = ORDER) {
  return request(app)
    .get(`/api/tucopramp/p2p/orders/${id}/proof-file?kind=${kind}`)
    .set('X-Wallet-Address', '0x1111111111111111111111111111111111111111')
    .set('X-Wallet-Timestamp', '1767000000')
    .set('X-Wallet-Nonce', 'n-1')
    .set('X-Wallet-Signature', '0xsigned')
    .set('X-TuCOPRamp-Client-IP', '9.9.9.9')
}

describe('GET proof-file', () => {
  it('asks for the link with the wallet headers and serves the file with no wallet headers', async () => {
    const res = await get().buffer(true)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['content-length']).toBe('7')
    expect(res.headers['content-disposition']).toBe('inline')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox")
    expect(Buffer.from(res.body as Buffer)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))

    expect(calls).toHaveLength(2)
    const [link, fileCall] = calls
    expect(link!.url).toBe(`${UPSTREAM}/p2p/orders/${ORDER}/proof-url?kind=user_incoming`)
    expect(link!.headers.get('X-Wallet-Signature')).toBe('0xsigned')
    expect(link!.headers.get('X-Wallet-Nonce')).toBe('n-1')
    expect(link!.headers.get('X-TuCOPRamp-Key')).toBe('tcr_prod_test_key_cafebabe')
    expect(link!.headers.get('X-TuCOPRamp-Client-IP')).not.toBe('9.9.9.9')
    expect(fileCall!.url).toBe(LINK)
    expect(fileCall!.redirect).toBe('manual')
    expect(fileCall!.headers.get('X-TuCOPRamp-Key')).toBe('tcr_prod_test_key_cafebabe')
    expect([...fileCall!.headers.keys()].filter((k) => k.startsWith('x-wallet'))).toEqual([])
  })

  it('refuses a bad order id or kind before any upstream call', async () => {
    expect((await get('everything')).body.code).toBe('invalid_query')
    expect((await get('user_incoming', 'not-a-uuid')).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  it('passes a refused link request through with its status and code', async () => {
    linkAnswer = () => json(401, { status: 401, code: 'signature_expired' })
    const res = await get()
    expect(res.status).toBe(401)
    expect(res.body.code).toBe('signature_expired')
    expect(calls).toHaveLength(1)
  })

  it.each([
    ['another host', `https://evil.example/p2p/proofs/${PROOF}?exp=1&sig=x`],
    ['plain http', `http://api.ramp.tucop.xyz/p2p/proofs/${PROOF}?exp=1&sig=x`],
    ['another path', `${UPSTREAM}/p2p/orders/${ORDER}?exp=1&sig=x`],
    ['an extra query key', `${LINK}&next=https://evil.example`],
    ['credentials', `https://u:p@api.ramp.tucop.xyz/p2p/proofs/${PROOF}?exp=1&sig=x`],
  ])('does not fetch a link to %s', async (_name, url) => {
    linkAnswer = linkOk(url)
    const res = await get()
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('proof_url_untrusted')
    expect(calls).toHaveLength(1)
    await new Promise((r) => setImmediate(r))
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(mockCaptureMessage.mock.calls)).not.toContain('evil')
  })

  it('treats a redirect from the file host as an upstream error', async () => {
    fileAnswer = file(302, '', 'text/html', { Location: 'https://evil.example/x' })
    const res = await get()
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('upstream_error')
    expect(calls).toHaveLength(2)
  })

  it('refuses a file over 10 MB, declared or streamed', async () => {
    fileAnswer = file(200, Buffer.alloc(PROOF_MAX_BYTES + 1))
    const res = await get()
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('proof_too_large')
    fileAnswer = file(200, Buffer.alloc(10), 'image/png', { 'Content-Length': String(PROOF_MAX_BYTES + 1) })
    expect((await get()).body.code).toBe('proof_too_large')
  })

  it('serves only allowed file types', async () => {
    fileAnswer = file(200, '<svg onload=alert(1)>', 'image/svg+xml')
    const res = await get()
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('proof_type_unsupported')
    fileAnswer = file(200, '%PDF-1.7', 'application/pdf; charset=binary')
    const pdf = await get('operator_outgoing')
    expect(pdf.status).toBe(200)
    expect(pdf.headers['content-type']).toBe('application/pdf')
  })

  it.each([
    [403, 'forbidden'],
    [404, 'proof_not_found'],
    [410, 'proof_url_expired'],
  ])('keeps a file %i as a JSON error', async (status, code) => {
    fileAnswer = file(status, 'nope', 'text/plain')
    const res = await get()
    expect(res.status).toBe(status)
    expect(res.body.code).toBe(code)
  })

  it('keeps the upstream code of a JSON file error', async () => {
    fileAnswer = () => json(410, { status: 410, code: 'proof_link_expired' })
    expect((await get()).body.code).toBe('proof_link_expired')
  })

  it('never logs the link, its expiry or its signature', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      await get()
      fileAnswer = file(200, 'x', 'text/html')
      await get()
      await request(app).get(`/api/tucopramp/p2p/proofs/${PROOF}?exp=${EXP}&sig=${SIG}`)
      const out = JSON.stringify([...warn.mock.calls, ...log.mock.calls])
      expect(out).not.toContain(SIG)
      expect(out).not.toContain(EXP)
      expect(out).not.toContain('/p2p/proofs/' + PROOF + '?')
    } finally {
      warn.mockRestore()
      log.mockRestore()
    }
  })

  it('answers 503 with the proxy switched off', async () => {
    process.env.TUCOPRAMP_PROXY_ENABLED = 'false'
    _resetParsedEnvForTests()
    expect((await get()).status).toBe(503)
    expect(calls).toHaveLength(0)
  })
})

describe('trustedProofUrl', () => {
  it('accepts only https links to the upstream proof path with exp and sig', () => {
    expect(trustedProofUrl(LINK, UPSTREAM)?.toString()).toBe(LINK)
    expect(trustedProofUrl(`${UPSTREAM}/p2p/proofs/${PROOF}?exp=1&exp=2`, UPSTREAM)).toBeNull()
    expect(trustedProofUrl(`${UPSTREAM}/p2p/proofs/${PROOF}?sig=1`, UPSTREAM)).toBeNull()
    expect(trustedProofUrl(`${UPSTREAM}:8443/p2p/proofs/${PROOF}?exp=1&sig=2`, UPSTREAM)).toBeNull()
    expect(trustedProofUrl(`${LINK}#x`, UPSTREAM)).toBeNull()
    expect(trustedProofUrl(42, UPSTREAM)).toBeNull()
  })
})

describe('logSafePath', () => {
  it('drops the query of a proof link and masks exp and sig elsewhere', () => {
    expect(logSafePath(`/p2p/proofs/${PROOF}?exp=1&sig=abc`)).toBe(`/p2p/proofs/${PROOF}`)
    expect(logSafePath('/p2p/orders?limit=5&sig=abc&exp=9')).toBe(
      '/p2p/orders?limit=5&sig=<redacted>&exp=<redacted>',
    )
    expect(logSafePath('/p2p/banks')).toBe('/p2p/banks')
  })
})
