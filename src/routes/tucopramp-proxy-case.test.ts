// Only lower-case paths are accepted under /api/tucopramp.
import request from 'supertest'
import { _resetParsedEnvForTests } from '../lib/env'

jest.mock('../lib/db', () => ({ getDb: () => null }))
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return { ...actual, Sentry: { ...actual.Sentry, captureMessage: jest.fn(), captureException: jest.fn() } }
})

import { app } from '../app'

const WALLET = '0x' + 'a'.repeat(40)
const OTHER = '0x' + 'b'.repeat(40)
const ENV: Record<string, string | undefined> = {
  TUCOPRAMP_PROXY_ENABLED: 'true',
  TUCOPRAMP_UPSTREAM_URL: 'https://api.ramp.tucop.xyz',
  TUCOPRAMP_CONSUMER_KEY_PROD: 'tcr_prod_test_key_cafebabe',
  DATABASE_URL: 'postgres://test/test',
  DEVICE_ATTESTATION_MODE: 'enforce',
  DEVICE_SESSION_SECRET: 's'.repeat(40),
  PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON: '{}',
  DEVICE_ATTESTATION_ANDROID_PACKAGE: 'org.example.wallet',
  DEVICE_ATTESTATION_APPLE_APP_ID: 'TEAMID1234.org.example.wallet',
}

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  _resetParsedEnvForTests()
}

const realFetch = global.fetch
let forwarded: string[] = []

beforeEach(() => {
  setEnv(ENV)
  forwarded = []
  global.fetch = (async (input: unknown) => {
    forwarded.push(String(input))
    return Response.json({ code: 'not_found' }, { status: 404 })
  }) as typeof fetch
})
afterAll(() => {
  global.fetch = realFetch
  setEnv(Object.fromEntries(Object.keys(ENV).map((k) => [k, undefined])))
})

describe('paths that are not all lower case', () => {
  it.each([
    ['GET', '/API/TUCOPRAMP/p2p/onramp/orders', 'prefix in capitals'],
    ['GET', '/api/tucopramp/P2P/onramp/orders', 'a listing'],
    ['GET', '/api/tucopramp/p2p/Onramp/Orders', 'mixed case'],
    ['POST', '/api/tucopramp/p2p/onramp/ORDERS', 'an order create'],
    ['POST', '/api/tucopramp/P2P/offramp/orders', 'another order create'],
    ['POST', '/api/tucopramp/Direct/deposits', 'a deposit account (levels)'],
    ['POST', '/api/tucopramp/direct/Withdrawals', 'a withdrawal (levels)'],
    ['GET', '/api/tucopramp/Direct/payments', 'a platform read'],
    ['GET', '/api/tucopramp/P2P/orders/9f1c/proof-url', 'a proof link'],
    ['GET', '/api/tucopramp/p2p/orders/9f1c/Proof-File', 'the proof file route'],
    ['POST', '/api/tucopramp/Device/session', 'the device session route'],
    ['GET', '/api/tucopramp/Client-Limits', 'the client limits route'],
    ['GET', '/api/tucopramp/V1/p2p/orders', 'the retired version prefix'],
  ])('%s %s (%s) is 404 and never leaves', async (method, path) => {
    const call = method === 'GET' ? request(app).get(path) : request(app).post(path).send({ wallet_address: OTHER })
    const res = await call.set('X-Wallet-Address', WALLET)
    expect([res.status, res.body.code]).toEqual([404, 'not_found'])
    expect(forwarded).toHaveLength(0)
  })

  it.each([
    '/api/tucopramp/p2p/%4fnramp/orders',
    '/api/tucopramp/p2p/%4Fnramp/orders',
    '/api/tucopramp/%50%32%50/onramp/orders',
    '/api/tucopramp/p2p/orders/9f1c/proof-%66ile',
    '/api/tucopramp/%64evice/session',
  ])('refuses escaped letters in %s before anything leaves', async (path) => {
    const res = await request(app).get(path).set('X-Wallet-Address', WALLET)
    expect([400, 404]).toContain(res.status)
    expect(forwarded).toHaveLength(0)
  })

  it('still lets lower-case paths through, whatever the case of the query', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'off' })
    await request(app).get('/api/tucopramp/p2p/orders?status=OPEN').set('X-Wallet-Address', WALLET)
    expect(forwarded).toEqual(['https://api.ramp.tucop.xyz/p2p/orders?status=OPEN'])
  })
})

describe('empty path segments on every route under the prefix', () => {
  it.each([
    ['GET', '/api/tucopramp/client-limits/'],
    ['GET', '/api/tucopramp//client-limits'],
    ['GET', '/api/tucopramp/client-payments/'],
    ['POST', '/api/tucopramp/device/challenge/'],
    ['POST', '/api/tucopramp/device//session'],
    ['GET', '/api/tucopramp/p2p/orders/0b5c2a8e-4d3f-4a51-9a6e-2f7d1c3b9e10/proof-file/'],
    ['GET', '/api/tucopramp/'],
  ])('%s %s answers 400 invalid_path', async (method, path) => {
    const res =
      method === 'GET' ? await request(app).get(path) : await request(app).post(path).send({})
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ code: 'invalid_path' })
    expect(forwarded).toHaveLength(0)
  })

  it('leaves the bare prefix and normal paths alone', async () => {
    const res = await request(app).get('/api/tucopramp/client-limits')
    expect(res.status).not.toBe(400)
  })
})

describe('the proof file route', () => {
  it('goes through the device check', async () => {
    const res = await request(app).get('/api/tucopramp/p2p/orders/9f1c/proof-file').set('X-Wallet-Address', WALLET)
    expect([res.status, res.body.code]).toEqual([401, 'device_session_required'])
    expect(forwarded).toHaveLength(0)
  })

  it('refuses an order id with capitals smuggled in through an escape', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor' })
    const res = await request(app)
      .get('/api/tucopramp/p2p/orders/%41bcdef00-0000-4000-8000-000000000000/proof-file?kind=user_incoming')
      .set('X-Wallet-Address', WALLET)
    expect([res.status, res.body.code]).toEqual([400, 'invalid_query'])
    expect(forwarded).toHaveLength(0)
  })

  it('is unchanged when the check is not enforced', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor' })
    const res = await request(app).get('/api/tucopramp/p2p/orders/9f1c/proof-file').set('X-Wallet-Address', WALLET)
    // The handler's own answer to a bad order id: the device check let it in.
    expect([res.status, res.body.code]).toEqual([400, 'invalid_query'])
  })
})
