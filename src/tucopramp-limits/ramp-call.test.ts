const logWarn = jest.fn()
jest.mock('../lib/logger', () => ({
  createLogger: () => ({ warn: (...a: unknown[]) => logWarn(...a), info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}))

import express from 'express'
import request from 'supertest'
import { _setEdgeHopsForTests, edgeRequestIdFrom } from '../lib/edgeRequestId'
import { requestIdMiddleware } from '../lib/errorReporting'
import { tucoprampBackendCallsTotal } from '../lib/metrics'
import { getRequestContext, runWithRequestContext } from '../lib/requestContext'
import { rampFetch } from './ramp-call'

const OURS = '2c4e6a8b-0d1f-4a3b-9c5d-7e9f1a2b3c4d'
const EDGE = '7d1f3a5c-9e0b-4c2d-8f4e-6a7b8c9d0e1f'
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

let sent: Headers[] = []
beforeEach(() => {
  sent = []
  logWarn.mockReset()
  jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    sent.push(new Headers((init as RequestInit).headers))
    return new Response('{}', { status: 200, headers: { 'X-Request-Id': 'up-1' } })
  })
})
afterEach(() => jest.restoreAllMocks())

const call = (primary?: boolean) =>
  rampFetch('party', 'https://ramp.test/direct/parties/pty_123', { method: 'GET', headers: { 'X-TuCOPRamp-Key': 'k_secret' } }, 1000, { primary })

describe('rampFetch', () => {
  it('the main call carries our UUID and the user IP; side calls get a fresh UUID', async () => {
    await runWithRequestContext({ requestId: OURS, clientIp: '181.49.0.9' }, async () => {
      await call(true)
      await call()
    })
    expect(sent[0]!.get('X-Request-Id')).toBe(OURS)
    expect(sent[1]!.get('X-Request-Id')).toMatch(UUID4)
    expect(sent[1]!.get('X-Request-Id')).not.toBe(OURS)
    expect(sent[0]!.get('X-TuCOPRamp-Client-IP')).toBe('181.49.0.9')
  })

  it('a non-UUID id of ours is replaced and both are logged', async () => {
    await runWithRequestContext({ requestId: 'wallet-abc12345', clientIp: null }, () => call(true))
    expect(sent[0]!.get('X-Request-Id')).toMatch(UUID4)
    const line = JSON.parse(String(logWarn.mock.calls[0][0])) as Record<string, unknown>
    expect(line).toMatchObject({ event: 'ramp_call', caller: 'party', request_id: 'wallet-abc12345', sent_ip: false, upstream_request_id: 'up-1' })
    expect(line.ramp_request_id).toBe(sent[0]!.get('X-Request-Id'))
    expect(line.route).toBe('/direct/parties/:id')
  })

  it('a background job sends no IP, and never the key in the log', async () => {
    const before = (await tucoprampBackendCallsTotal.get()).values.find((v) => v.labels.caller === 'party' && v.labels.sent_ip === 'no')?.value ?? 0
    await call()
    expect(sent[0]!.has('X-TuCOPRamp-Client-IP')).toBe(false)
    expect(String(logWarn.mock.calls[0][0])).not.toContain('k_secret')
    const after = (await tucoprampBackendCallsTotal.get()).values.find((v) => v.labels.caller === 'party' && v.labels.sent_ip === 'no')?.value ?? 0
    expect(after).toBe(before + 1)
  })

  it('a consumer-level read sends no IP even inside a user request', async () => {
    await runWithRequestContext({ requestId: OURS, clientIp: '181.49.0.9' }, () =>
      rampFetch('rates', 'https://ramp.test/direct/rates', { method: 'GET', headers: {} }, 1000, { noClientIp: true }),
    )
    expect(sent[0]!.has('X-TuCOPRamp-Client-IP')).toBe(false)
    expect(JSON.parse(String(logWarn.mock.calls[0][0]))).toMatchObject({ caller: 'rates', sent_ip: false, request_id: OURS })
  })

  it('a failed call is still counted and logged with status 0', async () => {
    jest.mocked(global.fetch).mockRejectedValueOnce(new Error('down'))
    await expect(call()).rejects.toThrow('down')
    expect(JSON.parse(String(logWarn.mock.calls[0][0]))).toMatchObject({ status: 0 })
  })
})

describe('edge request id', () => {
  beforeEach(() => _setEdgeHopsForTests(['172.22.0.22']))

  it('is taken only as a strict UUID from the edge hop', () => {
    expect(edgeRequestIdFrom(EDGE, '::ffff:172.22.0.22')).toBe(EDGE)
    expect(edgeRequestIdFrom(EDGE, '172.22.0.17')).toBeNull()
    expect(edgeRequestIdFrom('not-a-uuid-at-all', '172.22.0.22')).toBeNull()
    expect(edgeRequestIdFrom(undefined, '172.22.0.22')).toBeNull()
  })

  function app() {
    const a = express()
    a.use(requestIdMiddleware)
    a.get('/x', (_req, res) => res.json(getRequestContext() ?? null))
    return a
  }

  it('the app id wins; the edge id stands in only when the app sent none', async () => {
    _setEdgeHopsForTests(['127.0.0.1'])
    const both = await request(app()).get('/x').set('X-Request-Id', 'wallet-abc12345').set('X-Edge-Request-Id', EDGE)
    expect(both.body).toMatchObject({ requestId: 'wallet-abc12345', edgeRequestId: EDGE })
    const edgeOnly = await request(app()).get('/x').set('X-Edge-Request-Id', EDGE)
    expect(edgeOnly.body).toMatchObject({ requestId: EDGE, edgeRequestId: EDGE })
    expect(edgeOnly.headers['x-request-id']).toBe(EDGE)
  })

  it('from any other peer the edge header is ignored', async () => {
    _setEdgeHopsForTests(['172.22.0.22'])
    const res = await request(app()).get('/x').set('X-Edge-Request-Id', EDGE)
    expect(res.body.requestId).not.toBe(EDGE)
    expect(res.body.edgeRequestId).toBeUndefined()
  })
})
