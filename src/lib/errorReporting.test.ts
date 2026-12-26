import express from 'express'
import request from 'supertest'

const captureMessage = jest.fn()
const captureException = jest.fn()
const setTag = jest.fn()

jest.mock('./sentry', () => ({
  Sentry: {
    captureMessage: (...args: unknown[]) => captureMessage(...args),
    captureException: (...args: unknown[]) => captureException(...args),
    getIsolationScope: () => ({ setTag }),
  },
}))

import {
  _resetErrorReportingForTests,
  finalErrorHandler,
  markCaptured,
  notFoundHandler,
  reportUpstreamFailure,
  requestIdMiddleware,
  resolveRequestId,
  serverErrorCapture,
} from './errorReporting'
import { HttpError, sendError } from './httpError'
import { getRequestId } from './requestContext'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function buildApp(): express.Express {
  const app = express()
  app.use(requestIdMiddleware)
  app.use(serverErrorCapture)
  app.use(express.json())
  app.get('/ok', async (_req, res) => {
    await new Promise((r) => setTimeout(r, 1))
    res.json({ requestId: getRequestId() })
  })
  app.get('/boom', () => {
    throw new Error('kaboom at https://rpc.example.com/v2/AbCdEf1234567890XyZ')
  })
  app.get('/http-error', () => {
    throw new HttpError(409, 'quote_expired', { extra: { limit: 5 } })
  })
  app.get('/upstream-502', (_req, res) => {
    res.status(502).json({ code: 'upstream_unavailable' })
  })
  app.get('/captured-503', (_req, res) => {
    markCaptured(res)
    res.status(503).json({ code: 'x' })
  })
  app.get('/helper', (_req, res) => {
    sendError(res, 503, 'proxy_disabled')
  })
  app.post('/json', (req, res) => res.json(req.body))
  app.use(notFoundHandler)
  app.use(finalErrorHandler)
  return app
}

beforeEach(() => {
  _resetErrorReportingForTests()
  captureMessage.mockReset()
  captureException.mockReset()
  setTag.mockReset()
})

describe('request id', () => {
  it('generates an id, echoes it in the header and exposes it to async handlers', async () => {
    const res = await request(buildApp()).get('/ok')
    expect(res.status).toBe(200)
    expect(res.headers['x-request-id']).toMatch(UUID_RE)
    expect(res.body.requestId).toBe(res.headers['x-request-id'])
    expect(setTag).toHaveBeenCalledWith('request_id', res.headers['x-request-id'])
  })

  it('accepts a sane incoming id', async () => {
    const res = await request(buildApp()).get('/ok').set('X-Request-Id', 'wallet-abc12345')
    expect(res.headers['x-request-id']).toBe('wallet-abc12345')
  })

  it('replaces an unsafe incoming id', () => {
    expect(resolveRequestId('short')).toMatch(UUID_RE)
    expect(resolveRequestId('bad id with spaces and more')).toMatch(UUID_RE)
    expect(resolveRequestId('x'.repeat(200))).toMatch(UUID_RE)
    expect(resolveRequestId(undefined)).toMatch(UUID_RE)
  })
})

describe('final JSON error handler', () => {
  it('turns an uncaught throw into a JSON 500 with request_id', async () => {
    const res = await request(buildApp()).get('/boom')
    expect(res.status).toBe(500)
    expect(res.headers['content-type']).toMatch(/application\/json/)
    expect(res.body).toEqual({
      error: 'internal error',
      code: 'internal_error',
      category: 'internal',
      retryable: false,
      request_id: res.headers['x-request-id'],
    })
    expect(captureException).toHaveBeenCalledTimes(1)
    expect(captureMessage).not.toHaveBeenCalled()
  })

  it('serializes HttpError with its code and extras', async () => {
    const res = await request(buildApp()).get('/http-error')
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'quote_expired',
      category: 'conflict',
      retryable: false,
      limit: 5,
      request_id: res.headers['x-request-id'],
    })
    expect(captureException).not.toHaveBeenCalled()
  })

  it('returns JSON for malformed request bodies', async () => {
    const res = await request(buildApp())
      .post('/json')
      .set('Content-Type', 'application/json')
      .send('{"a":')
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ code: 'invalid_json', category: 'validation' })
    expect(captureException).not.toHaveBeenCalled()
  })

  it('keeps the 404 shape', async () => {
    const res = await request(buildApp()).get('/nope')
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'not found' })
  })

  it('sendError adds the envelope fields', async () => {
    const res = await request(buildApp()).get('/helper')
    expect(res.body).toEqual({
      error: 'proxy_disabled',
      code: 'proxy_disabled',
      category: 'unavailable',
      retryable: true,
      request_id: res.headers['x-request-id'],
    })
  })
})

describe('5xx capture', () => {
  it('captures a handled 5xx with route, status, feature and provider tags', async () => {
    const res = await request(buildApp()).get('/upstream-502')
    expect(res.status).toBe(502)
    await new Promise((r) => setImmediate(r))
    expect(captureMessage).toHaveBeenCalledTimes(1)
    const [msg, ctx] = captureMessage.mock.calls[0]
    expect(msg).toBe('http_502 GET /upstream-502')
    expect(ctx.tags).toMatchObject({
      route: '/upstream-502',
      status: '502',
      feature: 'api',
      provider: 'internal',
      request_id: res.headers['x-request-id'],
    })
  })

  it('tags a 5xx sent through sendError with its error code', async () => {
    await request(buildApp()).get('/helper')
    await new Promise((r) => setImmediate(r))
    expect(captureMessage).toHaveBeenCalledTimes(1)
    expect(captureMessage.mock.calls[0][1].tags).toMatchObject({ error_code: 'proxy_disabled' })
  })

  it('throttles repeats of the same route and status', async () => {
    const app = buildApp()
    await request(app).get('/upstream-502')
    await request(app).get('/upstream-502')
    await new Promise((r) => setImmediate(r))
    expect(captureMessage).toHaveBeenCalledTimes(1)
  })

  it('skips responses whose route already reported', async () => {
    await request(buildApp()).get('/captured-503')
    await new Promise((r) => setImmediate(r))
    expect(captureMessage).not.toHaveBeenCalled()
  })
})

describe('reportUpstreamFailure', () => {
  it('captures once per window with scrubbed detail', () => {
    const err = new Error('fetch failed https://api.example.com/v1?apikey=zzz')
    reportUpstreamFailure({ feature: 'hooks_api', provider: 'bridge', action: 'positions', err })
    reportUpstreamFailure({ feature: 'hooks_api', provider: 'bridge', action: 'positions', err })
    expect(captureMessage).toHaveBeenCalledTimes(1)
    const [, ctx] = captureMessage.mock.calls[0]
    expect(ctx.extra.detail).not.toContain('zzz')
    expect(ctx.tags).toMatchObject({ feature: 'hooks_api', provider: 'bridge', action: 'positions' })
  })

  it('holds a repeat for the longer window a caller asks for', () => {
    const now = jest.spyOn(Date, 'now')
    try {
      const f = { feature: 'ramp', provider: 'ramp', action: 'integrator', status: 'api_key_suspended', windowMs: 600_000 }
      now.mockReturnValue(1_000_000)
      reportUpstreamFailure(f)
      now.mockReturnValue(1_000_000 + 120_000)
      reportUpstreamFailure(f)
      expect(captureMessage).toHaveBeenCalledTimes(1)
      now.mockReturnValue(1_000_000 + 600_000)
      reportUpstreamFailure(f)
      expect(captureMessage).toHaveBeenCalledTimes(2)
    } finally {
      now.mockRestore()
    }
  })
})
