import request from 'supertest'
import { app } from '../app'
import { _resetErrorReportingForTests } from '../lib/errorReporting'
import { _resetEventsCacheForTests, classifyNotOk } from './events'

jest.mock('../lib/redis', () => ({ getRedis: () => null }))

const captureMessage = jest.fn()
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return {
    ...actual,
    Sentry: new Proxy(actual.Sentry, {
      get: (target, prop) =>
        prop === 'captureMessage' ? (...args: unknown[]) => captureMessage(...args) : Reflect.get(target, prop),
    }),
  }
})

const TOPIC0 = '0x' + 'a'.repeat(64)
const TOPIC1 = '0x' + '0'.repeat(24) + 'b'.repeat(40)

function etherscan(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
}

const OK = (result: unknown[]) => etherscan({ status: '1', message: 'OK', result })
const RATE = () => etherscan({ status: '0', message: 'NOTOK', result: 'Max calls per sec rate limit reached (3/sec)' })

const WHITELISTED = '0x947c6db1569edc9fd37b017b791ca0f008ab4946'
const NOT_WHITELISTED = '0x1111111111111111111111111111111111111111'

describe('GET /events', () => {
  const ORIGINAL_ENV = { ...process.env }
  let fetchSpy: jest.SpyInstance

  const captureSpy = captureMessage

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV }
    fetchSpy = jest.spyOn(global, 'fetch')
    captureSpy.mockReset()
    _resetEventsCacheForTests()
    _resetErrorReportingForTests()
  })

  afterEach(() => {
    fetchSpy.mockRestore()
  })

  afterAll(() => {
    process.env = ORIGINAL_ENV
  })

  it('returns 503 when ETHERSCAN_API_KEY is not set', async () => {
    delete process.env.ETHERSCAN_API_KEY

    const res = await request(app).get(`/events?address=${WHITELISTED}`)

    expect(res.status).toBe(503)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('returns 400 when address is not a 0x-prefixed 40-hex string', async () => {
    process.env.ETHERSCAN_API_KEY = 'test-key'

    const res = await request(app).get('/events?address=0xnothex')

    expect(res.status).toBe(400)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('returns 403 when address is well-formed but not whitelisted', async () => {
    process.env.ETHERSCAN_API_KEY = 'test-key'

    const res = await request(app).get(`/events?address=${NOT_WHITELISTED}`)

    expect(res.status).toBe(403)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('returns events from upstream on a whitelisted address', async () => {
    process.env.ETHERSCAN_API_KEY = 'test-key'
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ status: '1', message: 'OK', result: [{ topics: ['0xdead'] }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const res = await request(app).get(`/events?address=${WHITELISTED}`)

    expect(res.status).toBe(200)
    expect(res.body.events).toEqual([{ topics: ['0xdead'] }])
  })

  it('treats Etherscan "No records found" as empty success', async () => {
    process.env.ETHERSCAN_API_KEY = 'test-key'
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: '0', message: 'No records found', result: [] }), {
        status: 200,
      }),
    )

    const res = await request(app).get(`/events?address=${WHITELISTED}`)

    expect(res.status).toBe(200)
    expect(res.body.events).toEqual([])
  })

  it('returns 502 with NO upstream detail leak on Etherscan error', async () => {
    process.env.ETHERSCAN_API_KEY = 'test-key'
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: '0',
          message: 'NOTOK: invalid api key, key=secret123',
          result: '',
        }),
        { status: 200 },
      ),
    )

    const res = await request(app).get(`/events?address=${WHITELISTED}`)

    expect(res.status).toBe(502)
    expect(res.body.error).toBe('etherscan error')
    expect(JSON.stringify(res.body)).not.toContain('secret123')
    expect(JSON.stringify(res.body)).not.toContain('rate limit')
  })

  it('returns 400 when topic0 is malformed', async () => {
    process.env.ETHERSCAN_API_KEY = 'test-key'

    const res = await request(app).get(`/events?address=${WHITELISTED}&topic0=0xshort`)

    expect(res.status).toBe(400)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  describe('when Etherscan fails', () => {
    const path = `/events?address=${WHITELISTED}&topic0=${TOPIC0}&topic1=${TOPIC1}`

    beforeEach(() => {
      process.env.ETHERSCAN_API_KEY = 'test-key'
    })

    function lastCapture(): { msg: string; ctx: { tags: Record<string, string>; fingerprint: string[]; level: string; extra?: { detail?: string } } } {
      const call = captureSpy.mock.calls.find(([m]) => String(m).startsWith('upstream_failure'))
      return { msg: call?.[0], ctx: call?.[1] }
    }

    it('classifies NOTOK reasons from message and result', () => {
      expect(classifyNotOk('NOTOK', 'Max calls per sec rate limit reached (3/sec)')).toBe('rate_limit')
      expect(classifyNotOk('NOTOK', 'Query Timeout occured. Please select a smaller result dataset')).toBe('timeout')
      expect(classifyNotOk('NOTOK', 'Invalid API Key (#err2)|x')).toBe('invalid_key')
      expect(classifyNotOk('NOTOK', 'Free API access is not supported for this chain. Please upgrade your api plan')).toBe('plan_unsupported')
      expect(classifyNotOk('NOTOK', '')).toBe('notok_empty')
      expect(classifyNotOk('NOTOK', null)).toBe('notok_empty')
      expect(classifyNotOk('NOTOK', 'Error! Something else')).toBe('notok_other')
      expect(classifyNotOk('NOTOK', 'No explanation given')).toBe('notok_other')
    })

    it('retries once on a transient reason and serves the second answer', async () => {
      fetchSpy.mockResolvedValueOnce(RATE()).mockResolvedValueOnce(OK([{ topics: ['0x1'] }]))

      const res = await request(app).get(path)

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ events: [{ topics: ['0x1'] }] })
      expect(fetchSpy).toHaveBeenCalledTimes(2)
      expect(captureSpy).not.toHaveBeenCalled()
    })

    it('treats "No transactions found" as an empty success without retry', async () => {
      fetchSpy.mockResolvedValueOnce(etherscan({ status: '0', message: 'No transactions found', result: [] }))

      const res = await request(app).get(path)

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ events: [] })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    it('does not retry a permanent reason and reports it grouped by reason', async () => {
      fetchSpy.mockResolvedValue(
        etherscan({ status: '0', message: 'NOTOK', result: 'Invalid API Key apikey=test-key ' + 'x'.repeat(400) }),
      )

      const res = await request(app).get(path)

      expect(res.status).toBe(502)
      expect(res.body).toMatchObject({ error: 'etherscan error', code: 'etherscan_error', retryable: false })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const { msg, ctx } = lastCapture()
      expect(msg).toBe('upstream_failure etherscan get_logs')
      expect(ctx.tags).toMatchObject({ provider: 'etherscan', feature: 'subsidies', status: 'invalid_key' })
      expect(ctx.fingerprint).toEqual(['upstream', 'etherscan', 'get_logs', 'invalid_key'])
      expect(ctx.level).toBe('error')
      expect(ctx.extra?.detail).toContain('Invalid API Key')
      expect(ctx.extra?.detail).not.toContain('test-key')
      expect((ctx.extra?.detail ?? '').length).toBeLessThanOrEqual(200)
      // One event per failure: the generic 5xx capture is suppressed.
      expect(captureSpy.mock.calls.filter(([m]) => String(m).startsWith('http_'))).toHaveLength(0)
    })

    it('redacts a bare key even when it straddles the detail cut', async () => {
      process.env.ETHERSCAN_API_KEY = 'K'.repeat(32)
      const prefix = 'Error: '.padEnd(190, 'y')
      fetchSpy.mockResolvedValue(
        etherscan({ status: '0', message: 'NOTOK', result: prefix + 'K'.repeat(32) + ' tail' }),
      )

      const res = await request(app).get(path)

      expect(res.status).toBe(502)
      const detail = lastCapture().ctx.extra?.detail ?? ''
      expect(detail).not.toContain('KKKK')
      expect(detail.length).toBeLessThanOrEqual(200)
    })

    it('gives up after one retry and answers 502 when nothing is cached', async () => {
      fetchSpy.mockResolvedValueOnce(RATE()).mockResolvedValueOnce(RATE())

      const res = await request(app).get(path)

      expect(res.status).toBe(502)
      expect(res.body).toMatchObject({ code: 'etherscan_error', retryable: true })
      expect(fetchSpy).toHaveBeenCalledTimes(2)
      expect(lastCapture().ctx.tags.status).toBe('rate_limit')
    })

    it('maps HTTP errors, bad bodies and network errors to reasons', async () => {
      const cases: Array<[() => Promise<Response>, string, number]> = [
        [() => Promise.resolve(etherscan('', 503)), 'http_5xx', 2],
        [() => Promise.resolve(etherscan('', 429)), 'rate_limit', 2],
        [() => Promise.resolve(etherscan('', 403)), 'http_4xx', 1],
        [() => Promise.resolve(etherscan('<html>')), 'bad_response', 1],
        [() => Promise.reject(new TypeError('fetch failed')), 'network', 2],
        [() => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), 'timeout', 2],
      ]
      for (const [reply, reason, calls] of cases) {
        fetchSpy.mockReset()
        captureSpy.mockClear()
        _resetErrorReportingForTests()
        fetchSpy.mockImplementation(reply)

        const res = await request(app).get(path)

        expect(res.status).toBe(502)
        expect(fetchSpy).toHaveBeenCalledTimes(calls)
        expect(lastCapture().ctx.tags.status).toBe(reason)
      }
    })

    it('treats topics case-insensitively in the cache', async () => {
      fetchSpy.mockResolvedValueOnce(OK([{ topics: ['0x1'] }]))
      await request(app).get(path)

      const upper = `/events?address=${WHITELISTED}&topic0=0x${'A'.repeat(64)}&topic1=0x${'0'.repeat(24)}${'B'.repeat(40)}`
      const res = await request(app).get(upper)

      expect(res.body).toEqual({ events: [{ topics: ['0x1'] }] })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    it('serves the cached answer for a minute without calling Etherscan', async () => {
      fetchSpy.mockResolvedValueOnce(OK([{ topics: ['0x1'] }]))
      await request(app).get(path)

      const res = await request(app).get(path)

      expect(res.body).toEqual({ events: [{ topics: ['0x1'] }] })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    it('keeps the cache per query, so another wallet is not served from it', async () => {
      fetchSpy.mockResolvedValueOnce(OK([{ topics: ['0x1'] }])).mockResolvedValueOnce(OK([]))
      await request(app).get(path)

      const other = `/events?address=${WHITELISTED}&topic0=${TOPIC0}&topic1=0x${'0'.repeat(24)}${'c'.repeat(40)}`
      const res = await request(app).get(other)

      expect(res.body).toEqual({ events: [] })
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })

    it('serves the last good answer marked stale when Etherscan fails later', async () => {
      const t0 = Date.now()
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(t0)
      try {
        fetchSpy.mockResolvedValueOnce(OK([{ topics: ['0x1'] }]))
        await request(app).get(path)

        nowSpy.mockReturnValue(t0 + 5 * 60_000)
        fetchSpy.mockResolvedValueOnce(RATE()).mockResolvedValueOnce(RATE())
        const res = await request(app).get(path)

        expect(res.status).toBe(200)
        expect(res.body).toEqual({ events: [{ topics: ['0x1'] }], stale: true })
        const { ctx } = lastCapture()
        expect(ctx.level).toBe('warning')
        expect(ctx.tags.status).toBe('rate_limit')

        nowSpy.mockReturnValue(t0 + 7 * 60 * 60_000)
        fetchSpy.mockResolvedValueOnce(RATE()).mockResolvedValueOnce(RATE())
        const old = await request(app).get(path)
        expect(old.status).toBe(502)
      } finally {
        nowSpy.mockRestore()
      }
    })
  })
})
