import type { ErrorEvent, EventHint } from '@sentry/node'
import {
  makeBeforeSend,
  makeTracesSampler,
  resolveDeployTarget,
  resolveRelease,
  scrubBreadcrumb,
} from './sentry'

const ADDR = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd'

function event(partial: Partial<ErrorEvent> = {}): ErrorEvent {
  return { type: undefined, ...partial } as ErrorEvent
}

describe('release and host', () => {
  it('prefers GIT_SHA over the Railway sha', () => {
    expect(resolveRelease({ GIT_SHA: 'abc', RAILWAY_GIT_COMMIT_SHA: 'def' })).toBe('abc')
    expect(resolveRelease({ RAILWAY_GIT_COMMIT_SHA: 'def' })).toBe('def')
    expect(resolveRelease({})).toBeUndefined()
  })

  it('derives the host tag', () => {
    expect(resolveDeployTarget({ DEPLOY_TARGET: 'vps', RAILWAY_ENVIRONMENT: 'production' })).toBe('vps')
    expect(resolveDeployTarget({ RAILWAY_ENVIRONMENT: 'production' })).toBe('railway')
    expect(resolveDeployTarget({ NODE_ENV: 'production' })).toBe('vps')
    expect(resolveDeployTarget({ NODE_ENV: 'development' })).toBe('local')
  })
})

describe('beforeSend', () => {
  it('scrubs query strings, urls, addresses and secrets from the event', () => {
    const beforeSend = makeBeforeSend(1)
    const out = beforeSend(
      event({
        message: `failed for ${ADDR}`,
        request: {
          url: `https://backend.test/api/tokens/info?address=${ADDR}`,
          query_string: `address=${ADDR}&apikey=xyz`,
        },
        exception: {
          values: [{ type: 'Error', value: 'URL: https://rpc.example.com/v2/AbCdEf1234567890XyZ' }],
        },
        breadcrumbs: [{ message: 'GET https://api.example.com/x?token=t', data: { to: ADDR } }],
        contexts: { request: { query: { address: ADDR } } },
      }),
      {} as EventHint,
    )
    const json = JSON.stringify(out)
    expect(json).not.toContain(ADDR)
    expect(json).not.toContain('AbCdEf1234567890XyZ')
    expect(json).not.toContain('apikey=xyz')
    expect(json).not.toContain('token=t')
    expect(out?.request?.query_string).toBeUndefined()
    expect(out?.request?.url).toBe('https://backend.test/api/tokens/info?<redacted>')
  })

  it('drops the request body and every header outside the allowlist', () => {
    const out = makeBeforeSend(1)(
      event({
        request: {
          url: 'https://backend.test/api/tucopramp/p2p/offramp/orders',
          data: {
            cedula: '1234567890',
            full_name: 'Ana Maria Perez',
            destination: {
              ownership: 'third_party',
              holder: { full_name: 'Luisa Perez Gomez', document_number: '9876543210', reason: 'family' },
            },
          },
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'okhttp/4',
            'X-Wallet-Signature': '0xsig',
            'X-Wallet-Address': ADDR,
            'X-TuCOPRamp-Party-Session': 'tps_secret',
            'Idempotency-Key': 'k1',
            'X-Forwarded-For': '203.0.113.9',
          },
          env: { REMOTE_ADDR: '198.51.100.23' },
        },
      }),
      {} as EventHint,
    )
    const json = JSON.stringify(out)
    expect(out?.request?.data).toBeUndefined()
    expect(out?.request?.env).toBeUndefined()
    expect(json).not.toMatch(/198\.51\.100\.23/)
    expect(json).not.toMatch(/1234567890|9876543210|Perez|0xsig|tps_secret|203\.0\.113\.9|k1/)
    expect(out?.request?.headers).toEqual({ 'Content-Type': 'application/json', 'User-Agent': 'okhttp/4' })
  })

  it('blanks identity fields in extra and contexts and drops the client IP everywhere', () => {
    const out = makeBeforeSend(1)(
      event({
        extra: {
          body: {
            cedula: '1234567890',
            full_name: 'Ana Maria Perez',
            origin: { ownership: 'third_party', holder: { full_name: 'Luisa Gomez', document_number: '9876543210' } },
            destination: { ownership: 'own' },
          },
          partySession: 'tps_secret',
          payer_cedula: '5550001111',
          recipient_full_name: 'Carlos Ruiz',
          order_id: 'ord_1',
          deep: { a: { b: { c: { d: { e: { f: { g: 'Perez' } } } } } } },
        },
        contexts: {
          trace: { origin: 'auto.http.otel.http', data: { 'http.client_ip': '203.0.113.9', 'http.route': '/x' } },
          ramp: { X_Wallet_Signature: '0xsig', document_type: 'CC' },
        },
        user: { ip_address: '203.0.113.9' },
        spans: [{ data: { 'http.client_ip': '203.0.113.9', 'net.peer.ip': '203.0.113.9', 'http.method': 'POST' } }],
      } as unknown as Partial<ErrorEvent>),
      {} as EventHint,
    )
    const json = JSON.stringify(out)
    expect(json).not.toMatch(/1234567890|9876543210|5550001111|Perez|Gomez|Ruiz|tps_secret|0xsig|203\.0\.113\.9/)
    expect(out?.extra?.order_id).toBe('ord_1')
    expect((out?.extra?.body as { destination: unknown }).destination).toBe('<redacted>')
    expect((out?.contexts?.trace as { origin: unknown }).origin).toBe('auto.http.otel.http')
    expect((out?.contexts?.trace as { data: Record<string, unknown> }).data).toEqual({ 'http.route': '/x' })
    expect(out?.spans?.[0]?.data).toEqual({ 'http.method': 'POST' })
  })

  it('samples timeouts instead of dropping all of them', () => {
    const timeout = Object.assign(new Error('aborted'), { name: 'AbortError', provider: 'dia' })
    const hint = { originalException: timeout } as EventHint
    expect(makeBeforeSend(0.1, () => 0.5)(event(), hint)).toBeNull()
    const kept = makeBeforeSend(0.1, () => 0.05)(event(), hint)
    expect(kept?.fingerprint).toEqual(['upstream', 'dia', 'timeout'])
    expect(kept?.tags?.['error.kind']).toBe('timeout')
  })

  it('keeps the upstream fingerprint for tagged errors', () => {
    const err = Object.assign(new Error('x'), { provider: 'squid', status: 502 })
    const out = makeBeforeSend(0)(event(), { originalException: err } as EventHint)
    expect(out?.fingerprint).toEqual(['upstream', 'squid', '502'])
  })
})

describe('breadcrumbs', () => {
  it('scrubs message and data', () => {
    const crumb = scrubBreadcrumb({
      message: `RPC failed on https://rpc.example.com/key/AbCdEf1234567890XyZ`,
      data: { url: 'https://x.test/a?apikey=1', from: ADDR },
    })
    expect(JSON.stringify(crumb)).not.toMatch(/AbCdEf1234567890XyZ|apikey=1|0xabcdef/)
  })
})

describe('traces sampler', () => {
  const sampler = makeTracesSampler(0.02, 0)
  it('inherits the parent decision', () => {
    expect(sampler({ name: 'rpc.getLogs', parentSampled: true })).toBe(true)
  })
  it('uses the rpc rate for root rpc spans and the default otherwise', () => {
    expect(sampler({ name: 'rpc.getLogs' })).toBe(0)
    expect(sampler({ name: 'GET /api/tokens/info' })).toBe(0.02)
  })
})
