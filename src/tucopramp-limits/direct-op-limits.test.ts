import express from 'express'
import request from 'supertest'
import { _resetParsedEnvForTests } from '../lib/env'
import router, { _resetDirectOpLimitsCacheForTests, readDirectOpLimits } from './direct-op-limits'
import { _resetPartyCacheForTests } from './party'
import { _resetReportsForTests } from './report'

const REAL_FETCH = global.fetch
const ENV = {
  TUCOPRAMP_PROXY_ENABLED: 'true',
  TUCOPRAMP_UPSTREAM_URL: 'https://api.ramp.example',
  TUCOPRAMP_CONSUMER_KEY_PROD: 'tcr_prod_test_key_cafebabe',
}

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  _resetParsedEnvForTests()
}

const money = (amount: string) => ({ amount, asset: 'USDC' })
const window = { limit: money('100000'), used: money('12'), remaining: money('99988') }
const LIMITS_BODY = {
  usdc: {
    tier: 'starter',
    pay: { minimum_per_operation: money('15'), maximum_per_operation: money('500'), integrator_day: window, integrator_month: window },
    withdraw: { minimum_per_operation: money('50'), maximum_per_operation: money('2000'), integrator_day: window, integrator_month: window },
    deposit: { minimum_per_operation: money('50'), maximum_per_operation: money('2000'), integrator_day: window, integrator_month: window },
  },
  pay: { remaining: { amount: '1', asset: 'COP' } },
}

interface Call {
  url: string
  headers: Record<string, string>
}
let calls: Call[] = []
let session: { status: number; body: unknown }
let limits: { status: number; body: unknown }

const app = express()
app.use(router)

beforeEach(() => {
  setEnv(ENV)
  _resetDirectOpLimitsCacheForTests()
  _resetPartyCacheForTests()
  _resetReportsForTests()
  calls = []
  session = { status: 200, body: { party_id: 'pty_1', expires_at: '2099-01-01T00:00:00Z' } }
  limits = { status: 200, body: LIMITS_BODY }
  global.fetch = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers ?? {}).entries()) })
    const r = url.endsWith('/direct/sessions/current') ? session : limits
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
})

afterAll(() => {
  global.fetch = REAL_FETCH
})

function get(token: string | null = 'tps_1') {
  const r = request(app).get('/api/tucopramp/direct-op-limits')
  return token === null ? r : r.set('X-TuCOPRamp-Party-Session', token)
}

describe('GET /api/tucopramp/direct-op-limits', () => {
  it('returns the tier and per-operation amounts only', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body).toEqual({
      tier: 'starter',
      pay: { minimum_per_operation: money('15'), maximum_per_operation: money('500') },
      withdraw: { minimum_per_operation: money('50'), maximum_per_operation: money('2000') },
      deposit: { minimum_per_operation: money('50'), maximum_per_operation: money('2000') },
    })
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.ramp.example/direct/sessions/current',
      'https://api.ramp.example/direct/limits',
    ])
    const { 'x-request-id': rampId, ...sent } = calls[1]?.headers ?? {}
    expect(sent).toEqual({ 'x-tucopramp-key': ENV.TUCOPRAMP_CONSUMER_KEY_PROD, 'x-tucopramp-party-session': 'tps_1' })
    expect(rampId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('serves a second caller from the cache, still checking its session', async () => {
    await get('tps_1')
    session = { status: 200, body: { party_id: null } }
    const res = await get('tps_2')
    expect(res.status).toBe(200)
    expect(res.body.tier).toBe('starter')
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['current', 'limits', 'current'])
  })

  it('reads upstream again once the cache is older than 5 minutes', async () => {
    const now = jest.spyOn(Date, 'now')
    now.mockReturnValue(1_000_000)
    await get('tps_1')
    now.mockReturnValue(1_000_000 + 5 * 60 * 1000 + 1)
    await get('tps_1')
    now.mockRestore()
    expect(calls.filter((c) => c.url.endsWith('/direct/limits'))).toHaveLength(2)
  })

  it('needs a session', async () => {
    const res = await get(null)
    expect(res.status).toBe(401)
    expect(res.body.code).toBe('party_session_required')
    expect(calls).toHaveLength(0)
  })

  it('rejects an invalid session, even with a warm cache', async () => {
    await get('tps_1')
    session = { status: 401, body: {} }
    const res = await get('tps_bad')
    expect(res.status).toBe(401)
    expect(res.body.code).toBe('party_session_invalid')
  })

  it('answers 409 for a session without a party and no cache', async () => {
    session = { status: 200, body: { party_id: null } }
    const res = await get()
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('party_required')
    expect(calls).toHaveLength(1)
  })

  it('maps an upstream 401 to party_session_invalid', async () => {
    limits = { status: 401, body: {} }
    expect((await get()).body.code).toBe('party_session_invalid')
  })

  it('answers 503 on an upstream error or an unreadable body, without caching', async () => {
    limits = { status: 502, body: {} }
    let res = await get()
    expect(res.status).toBe(503)
    expect(res.body.code).toBe('direct_op_limits_unavailable')
    limits = { status: 200, body: { usdc: { tier: 'starter', pay: { minimum_per_operation: money('x') } } } }
    res = await get()
    expect(res.status).toBe(503)
    limits = { status: 200, body: LIMITS_BODY }
    expect((await get()).status).toBe(200)
  })

  it('stays off with the proxy switch off', async () => {
    setEnv({ TUCOPRAMP_PROXY_ENABLED: 'false' })
    const res = await get()
    expect(res.status).toBe(503)
    expect(res.body.code).toBe('proxy_disabled')
    expect(calls).toHaveLength(0)
  })
})

describe('readDirectOpLimits', () => {
  it('keeps only the products upstream sent', () => {
    expect(readDirectOpLimits({ usdc: { tier: 'custom', withdraw: LIMITS_BODY.usdc.withdraw } })).toEqual({
      tier: 'custom',
      withdraw: { minimum_per_operation: money('50'), maximum_per_operation: money('2000') },
    })
  })

  it('refuses a wrong asset, a bad amount or a bad tier', () => {
    const bad = (pay: unknown, tier = 'starter') => readDirectOpLimits({ usdc: { tier, pay } })
    expect(bad({ minimum_per_operation: { amount: '1', asset: 'COP' }, maximum_per_operation: money('2') })).toBeNull()
    expect(bad({ minimum_per_operation: money('-1'), maximum_per_operation: money('2') })).toBeNull()
    expect(bad(LIMITS_BODY.usdc.pay, 'Starter<script>')).toBeNull()
    expect(readDirectOpLimits(null)).toBeNull()
  })
})
