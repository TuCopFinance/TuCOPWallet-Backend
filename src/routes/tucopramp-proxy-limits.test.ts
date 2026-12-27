import { createHash } from 'crypto'
import request from 'supertest'
import { privateKeyToAccount } from 'viem/accounts'
import { _resetParsedEnvForTests } from '../lib/env'
import { ClientLevelsConfigError } from '../tucopramp-limits/config'
import { _resetPartyCacheForTests } from '../tucopramp-limits/party'
import { decodeCursor, encodeCursor } from '../tucopramp-limits/payments'
import { _settleRecordingsForTests } from '../tucopramp-limits/proxy-hooks'

// This file drives the proxy with a stub database; the quotes keep their
// real behaviour in memory. pay-quotes.test.ts covers the table itself.
const mockPayQuotes = new Map<string, { quote: unknown; expiresAt: number }>()
const mockQuoteFaults = { forget: false }
jest.mock('../tucopramp-limits/pay-quotes', () => ({
  rememberPayQuote: async (_db: unknown, id: string, quote: unknown, now: Date) => {
    mockPayQuotes.set(id, { quote, expiresAt: now.getTime() + 5 * 60 * 1000 })
  },
  findPayQuote: async (_db: unknown, id: string, now: Date) => {
    const hit = mockPayQuotes.get(id)
    return hit && hit.expiresAt > now.getTime() ? hit.quote : null
  },
  forgetPayQuote: async (_db: unknown, id: string) => {
    if (mockQuoteFaults.forget) throw new Error('quote store unavailable')
    mockPayQuotes.delete(id)
  },
}))
import { _resetReportsForTests } from '../tucopramp-limits/report'

const REAL_FETCH = global.fetch

const mockDbQuery = jest.fn()
jest.mock('../lib/db', () => ({
  getDb: () => ({
    query: mockDbQuery,
    connect: async () => ({ query: mockDbQuery, on: jest.fn(), off: jest.fn(), release: jest.fn() }),
  }),
}))

const engine = {
  check: jest.fn(),
  reserve: jest.fn(),
  confirm: jest.fn(),
  release: jest.fn(),
  keepUnconfirmed: jest.fn(),
  ensureClient: jest.fn(),
  linkWallet: jest.fn(),
  linkResource: jest.fn(),
  summarize: jest.fn(),
  loadActivePause: jest.fn(),
  loadContext: jest.fn(),
  clientForResource: jest.fn(),
  clientForWallet: jest.fn(),
  unlinkWallet: jest.fn(),
  walletProven: jest.fn(),
}
jest.mock('../tucopramp-limits/engine', () => {
  const actual = jest.requireActual('../tucopramp-limits/engine')
  return {
    ...actual,
    check: (...a: unknown[]) => engine.check(...a),
    reserve: (...a: unknown[]) => engine.reserve(...a),
    confirm: (...a: unknown[]) => engine.confirm(...a),
    release: (...a: unknown[]) => engine.release(...a),
    keepUnconfirmed: (...a: unknown[]) => engine.keepUnconfirmed(...a),
    ensureClient: (...a: unknown[]) => engine.ensureClient(...a),
    linkWallet: (...a: unknown[]) => engine.linkWallet(...a),
    linkResource: (...a: unknown[]) => engine.linkResource(...a),
    summarize: (...a: unknown[]) => engine.summarize(...a),
    loadActivePause: (...a: unknown[]) => engine.loadActivePause(...a),
    loadContext: (...a: unknown[]) => engine.loadContext(...a),
    clientForResource: (...a: unknown[]) => engine.clientForResource(...a),
    clientForWallet: (...a: unknown[]) => engine.clientForWallet(...a),
    unlinkWallet: (...a: unknown[]) => engine.unlinkWallet(...a),
    walletProven: (...a: unknown[]) => engine.walletProven(...a),
  }
})

// Ownership goes through the shared recorder; here it only links.
const mockCharged = jest.fn()
const mockSchedulePause = jest.fn()
const mockRefreshPauses = jest.fn()
jest.mock('../tucopramp-limits/direct-accounting', () => ({
  ...jest.requireActual('../tucopramp-limits/direct-accounting'),
  recordOwnership: async (db: unknown, id: string, key: string, kind: string) => {
    await engine.linkResource(db, id, key, kind)
    return mockCharged(id)
  },
}))
jest.mock('../tucopramp-limits/pauses', () => ({
  ...jest.requireActual('../tucopramp-limits/pauses'),
  schedulePause: (...a: unknown[]) => mockSchedulePause(...a),
  refreshPauses: (...a: unknown[]) => mockRefreshPauses(...a),
}))

const mockCaptureException = jest.fn()
const mockCaptureMessage = jest.fn()
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return {
    ...actual,
    Sentry: {
      ...actual.Sentry,
      captureException: (...args: unknown[]) => mockCaptureException(...args),
      captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
    },
  }
})

interface Call {
  url: string
  method?: string
}
let calls: Call[] = []
let upstream: { status: number; body: unknown } = { status: 200, body: {} }
let session: { status: number; body: unknown } = {
  status: 200,
  body: { party_id: 'pty_1', expires_at: '2099-01-01T00:00:00Z' },
}

function installFetch(): void {
  global.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: init?.method })
    const r = url.endsWith('/direct/sessions/current') ? session : upstream
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof global.fetch
}

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  _resetParsedEnvForTests()
}

const ENV = {
  TUCOPRAMP_PROXY_ENABLED: 'true',
  TUCOPRAMP_UPSTREAM_URL: 'https://api.ramp.tucop.xyz',
  TUCOPRAMP_CONSUMER_KEY_PROD: 'tcr_prod_test_key_cafebabe',
  RAMP_CLIENT_LIMITS_ENABLED: 'true',
  DATABASE_URL: 'postgres://test/test',
  RAMP_CLIENT_KEY_SECRET: 'k'.repeat(40),
}

const VIOLATION = {
  check: 'day',
  service: 'p2p_onramp',
  currency: 'COP',
  level: 1,
  limit: '1000000',
  remaining: '200000',
  resets_at: '2026-12-11T05:00:00.000Z',
}

const ACCOUNT = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const WALLET = ACCOUNT.address.toLowerCase()
const order = JSON.stringify({
  wallet_address: WALLET,
  gross_amount_cop: 300000,
  cedula: '1020304050',
  document_type: 'CC',
  email: 'a@b.co',
})

beforeEach(() => {
  calls = []
  upstream = { status: 200, body: {} }
  session = { status: 200, body: { party_id: 'pty_1', expires_at: '2099-01-01T00:00:00Z' } }
  for (const fn of Object.values(engine)) fn.mockReset()
  engine.check.mockResolvedValue(null)
  engine.walletProven.mockResolvedValue(true)
  engine.reserve.mockResolvedValue({ ok: true, reservationId: 'pending:1' })
  engine.loadActivePause.mockResolvedValue(null)
  mockCharged.mockReset()
  mockCharged.mockReturnValue([])
  mockSchedulePause.mockReset()
  mockDbQuery.mockReset()
  mockDbQuery.mockResolvedValue({ rows: [], rowCount: 0 })
  engine.clientForResource.mockResolvedValue(null)
  engine.loadContext.mockResolvedValue({ client: null, level: { level: 2 } })
  _resetPartyCacheForTests()
  mockPayQuotes.clear()
  _resetReportsForTests()
  installFetch()
  setEnv(ENV)
})

afterEach(() => {
  global.fetch = REAL_FETCH
  setEnv(Object.fromEntries(Object.keys(ENV).map((k) => [k, undefined])))
})

import { app } from '../app'

let nonceSeq = 0

// The P2P signature as the wallet builds it, over the path after
// /api/tucopramp and the SHA-256 of the exact body.
async function walletHeaders(signedPath: string, body: string): Promise<Record<string, string>> {
  const ts = String(Math.floor(Date.now() / 1000))
  const nonce = `n${String(++nonceSeq).padStart(16, '0')}`
  const hash = createHash('sha256').update(body).digest('hex')
  const signature = await ACCOUNT.signMessage({
    message: `TuCOPRamp:POST:${signedPath}:${WALLET}:${ts}:${hash}:${nonce}`,
  })
  return {
    'X-Wallet-Address': ACCOUNT.address,
    'X-Wallet-Timestamp': ts,
    'X-Wallet-Nonce': nonce,
    'X-Wallet-Signature': signature,
  }
}

async function postOrder(path = '/api/tucopramp/p2p/onramp/orders', body = order, headers?: Record<string, string>) {
  const signed = headers ?? (await walletHeaders(path.replace('/api/tucopramp', ''), body))
  return request(app).post(path).set('Content-Type', 'application/json').set(signed).send(body)
}

describe('limits off', () => {
  it('forwards without touching the limits', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    upstream = { status: 200, body: { order_id: 'o1' } }
    const res = await postOrder()
    expect(res.status).toBe(200)
    expect(engine.reserve).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  function newDeposit() {
    return request(app)
      .post('/api/tucopramp/direct/deposits')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ chain: 'celo', wallet_address: WALLET, currency: 'COP' }))
  }

  it('still records who owns a new deposit address, without checking limits', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    upstream = { status: 201, body: { id: 'dep_9', status: 'active' } }
    const res = await newDeposit()
    expect(res.status).toBe(201)
    await _settleRecordingsForTests()
    expect(engine.check).not.toHaveBeenCalled()
    expect(engine.linkResource).toHaveBeenCalledWith(expect.anything(), 'dep_9', 'party:pty_1', 'deposit')
  })

  it('forwards untouched when recording fails', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    engine.ensureClient.mockRejectedValueOnce(new Error('db down'))
    upstream = { status: 201, body: { id: 'dep_9', status: 'active' } }
    const res = await newDeposit()
    expect(res.status).toBe(201)
    expect(res.body.id).toBe('dep_9')
    await _settleRecordingsForTests()
    expect(engine.linkResource).not.toHaveBeenCalled()
  })

  it('forwards before looking up the party, so the call waits on nothing new', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    upstream = { status: 201, body: { id: 'dep_9', status: 'active' } }
    await newDeposit()
    await _settleRecordingsForTests()
    expect(calls.map((c) => c.url.endsWith('/direct/sessions/current'))).toEqual([false, true])
  })

  it('records nothing when upstream refuses the address', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    upstream = { status: 422, body: { code: 'invalid' } }
    const res = await newDeposit()
    expect(res.status).toBe(422)
    await _settleRecordingsForTests()
    expect(calls).toHaveLength(1)
    expect(engine.linkResource).not.toHaveBeenCalled()
  })

  it('answers the upstream result when only the ownership write fails', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    engine.linkResource.mockRejectedValueOnce(new Error('db down'))
    upstream = { status: 201, body: { id: 'dep_9', status: 'active' } }
    const res = await newDeposit()
    expect(res.status).toBe(201)
    expect(res.body.id).toBe('dep_9')
    await _settleRecordingsForTests()
    expect(mockCaptureMessage).toHaveBeenCalled()
  })
})

describe('ownership from the app listing its accounts', () => {
  function list(path: string) {
    return request(app).get(path).set('X-TuCOPRamp-Party-Session', 'tps_1')
  }

  it.each([
    ['false', '/api/tucopramp/direct/deposits', 'deposit'],
    ['true', '/api/tucopramp/direct/deposits', 'deposit'],
    ['true', '/api/tucopramp/direct/withdrawals', 'withdraw'],
  ])('flag %s: records every listed id on %s as the party\'s, after answering', async (flag, path, kind) => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: flag })
    upstream = { status: 200, body: { data: [{ id: 'r_1' }, { id: 'r_2' }, { nope: 1 }, 'x'] } }
    const res = await list(path)
    expect(res.status).toBe(200)
    expect(res.body.data).toHaveLength(4)
    await _settleRecordingsForTests()
    expect(calls.map((c) => c.url.endsWith('/direct/sessions/current'))).toEqual([false, true])
    expect(engine.linkResource.mock.calls.map((c) => c.slice(1))).toEqual([
      ['r_1', 'party:pty_1', kind],
      ['r_2', 'party:pty_1', kind],
    ])
  })

  it('skips ids the party already owns with one lookup', async () => {
    mockDbQuery.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM ramp_client_resources') ? { rows: [{ resource_id: 'r_1' }] } : { rows: [] },
    )
    upstream = { status: 200, body: { data: [{ id: 'r_1' }, { id: 'r_2' }] } }
    await list('/api/tucopramp/direct/deposits')
    await _settleRecordingsForTests()
    const lookups = mockDbQuery.mock.calls.filter((c) => String(c[0]).includes('FROM ramp_client_resources'))
    expect(lookups).toHaveLength(1)
    expect(lookups[0]![1]).toEqual([['r_1', 'r_2'], 'party:pty_1'])
    expect(engine.linkResource.mock.calls.map((c) => c[1])).toEqual(['r_2'])
  })

  it('pauses clients whose parked notices were charged, only with the flag on', async () => {
    mockCharged.mockReturnValue([{ clientKey: 'party:pty_1', service: 'deposit' }])
    upstream = { status: 200, body: { data: [{ id: 'r_1' }, { id: 'r_2' }] } }
    await list('/api/tucopramp/direct/deposits')
    await _settleRecordingsForTests()
    expect(mockSchedulePause).toHaveBeenCalledTimes(2)
    expect(mockSchedulePause.mock.calls[0].slice(1)).toEqual(['party:pty_1', 'deposit'])

    mockSchedulePause.mockReset()
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    await list('/api/tucopramp/direct/deposits')
    await _settleRecordingsForTests()
    expect(mockSchedulePause).not.toHaveBeenCalled()
  })

  it('records nothing on an error answer or one without a list', async () => {
    upstream = { status: 401, body: { code: 'party_session_invalid' } }
    await list('/api/tucopramp/direct/deposits')
    upstream = { status: 200, body: { id: 'dep_1' } }
    await list('/api/tucopramp/direct/deposits')
    await _settleRecordingsForTests()
    expect(engine.linkResource).not.toHaveBeenCalled()
    expect(calls.every((c) => !c.url.endsWith('/direct/sessions/current'))).toBe(true)
  })

  it('answers the listing untouched when recording fails', async () => {
    engine.linkResource.mockRejectedValue(new Error('db down'))
    upstream = { status: 200, body: { data: [{ id: 'r_1' }] } }
    const res = await list('/api/tucopramp/direct/deposits')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ data: [{ id: 'r_1' }] })
    await _settleRecordingsForTests()
    expect(mockCaptureMessage).toHaveBeenCalled()
  })

  it('does not record from a single account or other listings', async () => {
    upstream = { status: 200, body: { data: [{ id: 'x_1' }] } }
    await list('/api/tucopramp/direct/deposits/dep_1')
    await list('/api/tucopramp/direct/destinations')
    await _settleRecordingsForTests()
    expect(engine.linkResource).not.toHaveBeenCalled()
  })
})

describe('P2P orders', () => {
  it('holds the amount, forwards, then confirms with the order id and links the wallet', async () => {
    upstream = {
      status: 200,
      body: { order_id: 'o1', gross_amount_cop: 300000, status: 'AWAITING_PROOF' },
    }
    const res = await postOrder()
    expect(res.status).toBe(200)
    expect(res.body.order_id).toBe('o1')
    const [, key, service, amount] = engine.reserve.mock.calls[0]
    expect(key).toMatch(/^doc:[0-9a-f]{64}$/)
    expect(key).not.toContain('1020304050')
    expect(service).toBe('p2p_onramp')
    expect(amount).toBe(300000n)
    expect(engine.confirm).toHaveBeenCalledWith(
      expect.anything(),
      'pending:1',
      'o1',
      300000n,
      'AWAITING_PROOF',
      null,
    )
    expect(engine.linkWallet).toHaveBeenCalledWith(expect.anything(), WALLET, key)
  })

  it('answers 409 client_limit_exceeded without calling upstream', async () => {
    engine.reserve.mockResolvedValue({ ok: false, violation: VIOLATION })
    const res = await postOrder()
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'client_limit_exceeded', ...VIOLATION })
    expect(res.body).toMatchObject({ category: 'limit', retryable: false })
    expect(calls).toHaveLength(0)
  })

  it('releases the hold when upstream refuses the order', async () => {
    upstream = { status: 409, body: { code: 'integrator_limit_exceeded' } }
    const res = await postOrder('/api/tucopramp/p2p/offramp/orders')
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('integrator_limit_exceeded')
    expect(engine.release).toHaveBeenCalledWith(expect.anything(), 'pending:1')
    expect(engine.confirm).not.toHaveBeenCalled()
    expect(engine.keepUnconfirmed).not.toHaveBeenCalled()
  })

  it.each([
    [409, { code: 'person_limit_exceeded', limit: null }],
    [409, { code: 'deposit_locked_by_admin' }],
    [409, { code: 'client_order_not_available' }],
    [409, { code: 'integrator_limit_exceeded', limit: { amount: null } }],
    [503, { code: 'person_check_unavailable' }],
  ])('releases the hold on %s %j and answers it as upstream sent it', async (status, body) => {
    upstream = { status, body }
    const res = await postOrder('/api/tucopramp/p2p/offramp/orders')
    expect(res.status).toBe(status)
    expect(res.body).toEqual(body)
    expect(engine.release).toHaveBeenCalledWith(expect.anything(), 'pending:1')
    expect(engine.confirm).not.toHaveBeenCalled()
    expect(engine.keepUnconfirmed).not.toHaveBeenCalled()
  })

  it('keeps the hold when upstream is unreachable, since the order may exist', async () => {
    global.fetch = (async () => {
      throw new Error('ECONNRESET')
    }) as typeof global.fetch
    const res = await postOrder()
    expect(res.status).toBe(502)
    expect(engine.release).not.toHaveBeenCalled()
    expect(engine.confirm).not.toHaveBeenCalled()
    expect(engine.keepUnconfirmed).toHaveBeenCalledWith(expect.anything(), 'pending:1')
  })

  it('keeps the hold when upstream answers 5xx', async () => {
    upstream = { status: 503, body: { code: 'unavailable' } }
    const res = await postOrder()
    expect(res.status).toBe(503)
    expect(engine.release).not.toHaveBeenCalled()
    expect(engine.confirm).not.toHaveBeenCalled()
    expect(engine.keepUnconfirmed).toHaveBeenCalledWith(expect.anything(), 'pending:1')
  })

  it('releases the hold when the service is paused, which creates nothing', async () => {
    upstream = { status: 503, body: { code: 'service_paused' } }
    const res = await postOrder('/api/tucopramp/p2p/offramp/orders')
    expect(res.status).toBe(503)
    expect(res.body.code).toBe('service_paused')
    expect(engine.release).toHaveBeenCalledWith(expect.anything(), 'pending:1')
    expect(engine.keepUnconfirmed).not.toHaveBeenCalled()
  })

  it('releases the hold on 502 provider_unavailable, so a retry does not hold it twice', async () => {
    upstream = { status: 502, body: { code: 'provider_unavailable', retry_after_seconds: 30 } }
    const res = await postOrder()
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('provider_unavailable')
    expect(engine.release).toHaveBeenCalledWith(expect.anything(), 'pending:1')
    expect(engine.keepUnconfirmed).not.toHaveBeenCalled()
  })

  it('keeps the hold on any other 502, which may still have created the order', async () => {
    upstream = { status: 502, body: { code: 'provider_error' } }
    const res = await postOrder()
    expect(res.status).toBe(502)
    expect(engine.release).not.toHaveBeenCalled()
    expect(engine.keepUnconfirmed).toHaveBeenCalledWith(expect.anything(), 'pending:1')
  })

  it('keeps the hold on an upstream 408, which may still have created the order', async () => {
    upstream = { status: 408, body: { code: 'request_timeout' } }
    const res = await postOrder()
    expect(res.status).toBe(408)
    expect(engine.release).not.toHaveBeenCalled()
    expect(engine.keepUnconfirmed).toHaveBeenCalledWith(expect.anything(), 'pending:1')
  })

  it('confirms with the status time upstream reported', async () => {
    upstream = {
      status: 200,
      body: {
        order_id: 'o2',
        gross_amount_cop: 300000,
        status: 'AWAITING_PROOF',
        created_at: '2026-12-10T05:00:00.000Z',
        updated_at: '2026-12-10T05:00:03.000Z',
      },
    }
    expect((await postOrder()).status).toBe(200)
    expect(engine.confirm.mock.calls[0][5]).toEqual(new Date('2026-12-10T05:00:03.000Z'))
  })

  it('checks quotes without holding anything', async () => {
    engine.check.mockResolvedValue(VIOLATION)
    const res = await postOrder('/api/tucopramp/p2p/onramp/quote')
    expect(res.status).toBe(409)
    expect(engine.reserve).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it.each([
    ['a string amount', { gross_amount_cop: '300000' }, 'invalid_amount'],
    ['a missing amount', { gross_amount_cop: undefined }, 'invalid_amount'],
    ['a zero amount', { gross_amount_cop: 0 }, 'invalid_amount'],
    ['a negative amount', { gross_amount_cop: -5 }, 'invalid_amount'],
    ['an amount past the safe range', { gross_amount_cop: 1e300 }, 'invalid_amount'],
    ['a numeric document', { cedula: 1020304050 }, 'invalid_document'],
    ['an empty document', { cedula: ' ' }, 'invalid_document'],
    ['a numeric document type', { document_type: 1 }, 'invalid_document'],
  ])('refuses %s before upstream, quote and order', async (_name, patch, code) => {
    const body = JSON.stringify({ ...JSON.parse(order), ...patch })
    for (const path of ['/api/tucopramp/p2p/onramp/quote', '/api/tucopramp/p2p/offramp/orders']) {
      const res = await postOrder(path, body)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe(code)
    }
    expect(calls).toHaveLength(0)
    expect(engine.check).not.toHaveBeenCalled()
    expect(engine.reserve).not.toHaveBeenCalled()
  })

  it('counts a fractional amount rounded up', async () => {
    const res = await postOrder('/api/tucopramp/p2p/onramp/quote', JSON.stringify({ ...JSON.parse(order), gross_amount_cop: 300000.4 }))
    expect(res.status).toBe(200)
    expect(engine.check.mock.calls[0][3]).toBe(300001n)
  })

  it('leaves a body without a document to upstream', async () => {
    const res = await postOrder('/api/tucopramp/p2p/offramp/orders', JSON.stringify({ gross_amount_cop: 1 }))
    expect(res.status).toBe(200)
    expect(engine.reserve).not.toHaveBeenCalled()
  })

  it('fails closed with 503 when the limits store errors', async () => {
    engine.reserve.mockRejectedValue(new Error('pool exhausted'))
    const res = await postOrder()
    expect(res.status).toBe(503)
    expect(res.body.code).toBe('client_limits_unavailable')
    expect(calls).toHaveLength(0)
  })

  it('still answers the upstream result when accounting fails afterwards', async () => {
    upstream = { status: 200, body: { order_id: 'o1', gross_amount_cop: 300000, status: 'AWAITING_PROOF' } }
    engine.confirm.mockRejectedValue(new Error('db down'))
    const res = await postOrder()
    expect(res.status).toBe(200)
    expect(res.body.order_id).toBe('o1')
  })
})

describe('P2P limit answers and the document they name', () => {
  const DETAIL = ['check', 'service', 'currency', 'level', 'limit', 'remaining', 'resets_at']

  it.each([
    ['quote', '/api/tucopramp/p2p/onramp/quote'],
    ['order', '/api/tucopramp/p2p/onramp/orders'],
  ])('%s: only the code to a wallet not proven for the document', async (_kind, path) => {
    engine.check.mockResolvedValue(VIOLATION)
    engine.reserve.mockResolvedValue({ ok: false, violation: VIOLATION })
    engine.walletProven.mockResolvedValue(false)
    const res = await postOrder(path)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('client_limit_exceeded')
    for (const k of DETAIL) expect(res.body).not.toHaveProperty(k)
    expect(engine.walletProven.mock.calls[0][2]).toBe(WALLET)
    expect(calls).toHaveLength(0)
  })

  it.each([
    ['quote', '/api/tucopramp/p2p/onramp/quote'],
    ['order', '/api/tucopramp/p2p/onramp/orders'],
  ])('%s: the full answer to the wallet proven for the document', async (_kind, path) => {
    engine.check.mockResolvedValue(VIOLATION)
    engine.reserve.mockResolvedValue({ ok: false, violation: VIOLATION })
    const res = await postOrder(path)
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ level: 1, limit: '1000000', remaining: '200000', resets_at: VIOLATION.resets_at })
  })
})

describe('bodies the limits cannot read', () => {
  const plain = JSON.stringify({ ...JSON.parse(order), wallet_address: WALLET })
  // Sent as strings: superagent turns a Buffer with a JSON type into JSON of
  // the Buffer. A string goes out as its UTF-8 bytes, so U+FEFF is the mark.
  const cases: Array<[string, string, string]> = [
    ['a byte order mark', `\uFEFF${plain}`, 'application/json'],
    ['a body labelled UTF-16LE', plain, 'application/json; charset=utf-16le'],
    ['a body labelled UTF-16BE', plain, 'application/json; charset="UTF-16BE"'],
    ['trailing text', `${plain} x`, 'application/json'],
    ['an array', `[${plain}]`, 'application/json'],
  ]

  it.each(cases)('P2P: refuses %s before upstream', async (_name, body, type) => {
    for (const path of ['/api/tucopramp/p2p/offramp/orders', '/api/tucopramp/p2p/onramp/quote']) {
      const signed = await walletHeaders(path.replace('/api/tucopramp', ''), body)
      const res = await request(app).post(path).set('Content-Type', type).set(signed).send(body)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('invalid_body')
    }
    expect(calls).toHaveLength(0)
    expect(engine.check).not.toHaveBeenCalled()
    expect(engine.reserve).not.toHaveBeenCalled()
  })

  it.each(cases)('Direct: refuses %s before upstream', async (_name, body, type) => {
    for (const path of ['/api/tucopramp/direct/payments', '/api/tucopramp/direct/quotes', '/api/tucopramp/direct/deposits']) {
      const res = await request(app)
        .post(path)
        .set('X-TuCOPRamp-Party-Session', 'tps_1')
        .set('Content-Type', type)
        .send(body)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('invalid_body')
    }
    expect(calls).toHaveLength(0)
  })

  it.each(cases)('limits off: still refuses %s before upstream', async (_name, body, type) => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    const p2p = '/api/tucopramp/p2p/offramp/orders'
    const signed = await walletHeaders('/p2p/offramp/orders', body)
    const first = await request(app).post(p2p).set('Content-Type', type).set(signed).send(body)
    expect(first.status).toBe(400)
    expect(first.body.code).toBe('invalid_body')
    for (const path of ['/api/tucopramp/direct/payments', '/api/tucopramp/direct/deposits']) {
      const res = await request(app)
        .post(path)
        .set('X-TuCOPRamp-Party-Session', 'tps_1')
        .set('Content-Type', type)
        .send(body)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('invalid_body')
    }
    expect(calls).toHaveLength(0)
  })

  it('takes a body labelled UTF-8', async () => {
    const res = await request(app)
      .post('/api/tucopramp/p2p/onramp/quote')
      .set('Content-Type', 'application/json; charset=UTF-8')
      .set(await walletHeaders('/p2p/onramp/quote', order))
      .send(order)
    expect(res.status).toBe(200)
    expect(engine.check).toHaveBeenCalledTimes(1)
  })
})

describe('Direct pay', () => {
  const quoteBody = JSON.stringify({ product: 'pay', destination_id: 'dst_1', amount_cop: { amount: '100000', asset: 'COP' } })

  function quote() {
    return request(app)
      .post('/api/tucopramp/direct/quotes')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .set('Content-Type', 'application/json')
      .send(quoteBody)
  }
  function pay(quoteId = 'qte_1') {
    return request(app)
      .post('/api/tucopramp/direct/payments')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ quote_id: quoteId, source_chain: 'celo' }))
  }

  it('checks the quoted total against the party limits and replaces the quote when over', async () => {
    upstream = { status: 201, body: { id: 'qte_1', total_amount: { amount: '25.10', asset: 'USDC' } } }
    engine.check.mockResolvedValue({ ...VIOLATION, service: 'pay', currency: 'USDC' })
    const res = await quote()
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('client_limit_exceeded')
    expect(engine.check.mock.calls[0][1]).toBe('party:pty_1')
    expect(engine.check.mock.calls[0][3]).toBe(25_100_000n)
  })

  it('charges the payment with the remembered quote amount', async () => {
    upstream = { status: 201, body: { id: 'qte_1', total_amount: { amount: '25.10', asset: 'USDC' } } }
    expect((await quote()).status).toBe(201)
    upstream = { status: 201, body: { id: 'op_1', status: 'awaiting_funds', deposit: { amount: '25.10' } } }
    const res = await pay()
    expect(res.status).toBe(201)
    expect(engine.reserve.mock.calls[0].slice(1, 4)).toEqual(['party:pty_1', 'pay', 25_100_000n])
    expect(engine.confirm).toHaveBeenCalledWith(
      expect.anything(),
      'pending:1',
      'op_1',
      25_100_000n,
      'awaiting_funds',
      null,
      // Neither answer named the amount: the one the app asked for is kept.
      { amount: '100000', currency: 'COP' },
    )
    // One session lookup for both calls.
    expect(calls.filter((c) => c.url.endsWith('/sessions/current'))).toHaveLength(1)
  })

  it("keeps the payout's peso amount for the history, from the payment or else the quote", async () => {
    upstream = {
      status: 201,
      body: {
        id: 'qte_1',
        total_amount: { amount: '25.10', asset: 'USDC' },
        destination_amount: { amount: '100000.00', asset: 'COP' },
      },
    }
    expect((await quote()).status).toBe(201)
    upstream = { status: 201, body: { id: 'op_1', status: 'awaiting_funds', deposit: { amount: '25.10' } } }
    expect((await pay()).status).toBe(201)
    expect(engine.confirm.mock.calls[0][6]).toEqual({ amount: '100000.00', currency: 'COP' })

    engine.confirm.mockClear()
    upstream = { status: 201, body: { id: 'qte_2', total_amount: { amount: '5.00', asset: 'USDC' } } }
    expect((await quote()).status).toBe(201)
    upstream = {
      status: 201,
      body: { id: 'op_2', status: 'awaiting_funds', destination_amount: { amount: '20000', asset: 'COP' } },
    }
    expect((await pay('qte_2')).status).toBe(201)
    expect(engine.confirm.mock.calls[0][6]).toEqual({ amount: '20000', currency: 'COP' })
  })

  it('reads the amount from amount_cop when an answer still names it so', async () => {
    upstream = {
      status: 201,
      body: { id: 'qte_1', total_amount: { amount: '25.10', asset: 'USDC' }, amount_cop: { amount: '99000.00', asset: 'COP' } },
    }
    expect((await quote()).status).toBe(201)
    upstream = { status: 201, body: { id: 'op_1', status: 'awaiting_funds', deposit: { amount: '25.10' } } }
    expect((await pay()).status).toBe(201)
    expect(engine.confirm.mock.calls[0][6]).toEqual({ amount: '99000.00', currency: 'COP' })

    engine.confirm.mockClear()
    upstream = { status: 201, body: { id: 'qte_2', total_amount: { amount: '5.00', asset: 'USDC' } } }
    expect((await quote()).status).toBe(201)
    upstream = {
      status: 201,
      body: { id: 'op_2', status: 'awaiting_funds', amount_cop: { amount: '21000.00', asset: 'COP' } },
    }
    expect((await pay('qte_2')).status).toBe(201)
    expect(engine.confirm.mock.calls[0][6]).toEqual({ amount: '21000.00', currency: 'COP' })
  })

  it('frees the payment hold on 502 provider_unavailable and holds it once on the retry', async () => {
    upstream = { status: 201, body: { id: 'qte_1', total_amount: { amount: '25.10', asset: 'USDC' } } }
    expect((await quote()).status).toBe(201)
    upstream = { status: 502, body: { code: 'provider_unavailable' } }
    expect((await pay()).status).toBe(502)
    expect(engine.release).toHaveBeenCalledTimes(1)
    expect(engine.keepUnconfirmed).not.toHaveBeenCalled()
    upstream = { status: 201, body: { id: 'op_1', status: 'awaiting_funds', deposit: { amount: '25.10' } } }
    expect((await pay()).status).toBe(201)
    expect(engine.reserve).toHaveBeenCalledTimes(2)
    expect(engine.release).toHaveBeenCalledTimes(1)
    expect(engine.confirm).toHaveBeenCalledTimes(1)
  })

  it('ties the payment hold key to the session that sent it', async () => {
    upstream = { status: 201, body: { id: 'qte_1', total_amount: { amount: '25.10', asset: 'USDC' } } }
    expect((await quote()).status).toBe(201)
    upstream = { status: 201, body: { id: 'op_1', status: 'awaiting_funds', deposit: { amount: '25.10' } } }
    const res = await request(app)
      .post('/api/tucopramp/direct/payments')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .set('Idempotency-Key', 'k1')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ quote_id: 'qte_1', source_chain: 'celo' }))
    expect(res.status).toBe(201)
    const scope = createHash('sha256').update('tps_1').digest('hex').slice(0, 16)
    expect(engine.reserve.mock.calls[0][5]).toEqual({ idempotencyKey: `${scope}:k1` })
  })

  it('still charges the payment when removing the used quote fails', async () => {
    upstream = { status: 201, body: { id: 'qte_1', total_amount: { amount: '25.10', asset: 'USDC' } } }
    expect((await quote()).status).toBe(201)
    mockQuoteFaults.forget = true
    try {
      upstream = { status: 201, body: { id: 'op_1', status: 'awaiting_funds', deposit: { amount: '25.10' } } }
      expect((await pay()).status).toBe(201)
      await _settleRecordingsForTests()
      expect(engine.confirm).toHaveBeenCalledTimes(1)
      expect(engine.confirm.mock.calls[0][2]).toBe('op_1')
      expect(engine.confirm.mock.calls[0][3]).toBe(25_100_000n)
    } finally {
      mockQuoteFaults.forget = false
    }
  })

  it('refuses a payment on a quote this backend did not answer', async () => {
    const res = await pay('qte_unknown')
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('quote_expired')
    expect(calls.filter((c) => c.url.endsWith('/direct/payments'))).toHaveLength(0)
  })

  it('leaves a session without a party to upstream', async () => {
    session = { status: 200, body: { party_id: null } }
    upstream = { status: 403, body: { code: 'party_required' } }
    const res = await quote()
    expect(res.status).toBe(403)
    expect(engine.check).not.toHaveBeenCalled()
  })
})

describe('Direct addresses', () => {
  it('blocks a new withdrawal address when the client has nothing left', async () => {
    engine.check.mockResolvedValue({ ...VIOLATION, service: 'withdraw', currency: 'USDC' })
    const res = await request(app)
      .post('/api/tucopramp/direct/withdrawals')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .set('Content-Type', 'application/json')
      .send('{}')
    expect(res.status).toBe(409)
    expect(engine.check.mock.calls[0].slice(1, 4)).toEqual(['party:pty_1', 'withdraw', null])
  })

  it('remembers who owns a deposit address', async () => {
    upstream = { status: 201, body: { id: 'dep_1', status: 'active' } }
    const res = await request(app)
      .post('/api/tucopramp/direct/deposits')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ chain: 'celo', wallet_address: WALLET, currency: 'COP' }))
    expect(res.status).toBe(201)
    expect(engine.linkResource).toHaveBeenCalledWith(expect.anything(), 'dep_1', 'party:pty_1', 'deposit')
    expect(calls.at(-1)?.url).toBe('https://api.ramp.tucop.xyz/direct/deposits')
  })

  const PAUSE = { period: 'month', pausedUntil: new Date('2027-01-01T05:00:00.000Z') }

  it.each([
    ['/api/tucopramp/direct/deposits', 'deposit'],
    ['/api/tucopramp/direct/withdrawals', 'withdraw'],
  ])('refuses %s while the client is paused, with paused_until', async (path, service) => {
    engine.loadActivePause.mockResolvedValue(PAUSE)
    const res = await request(app)
      .post(path)
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .set('Content-Type', 'application/json')
      .send('{}')
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({
      code: 'client_limit_exceeded',
      check: 'month',
      service,
      currency: 'USDC',
      level: 2,
      remaining: '0',
      resets_at: '2027-01-01T05:00:00.000Z',
      paused_until: '2027-01-01T05:00:00.000Z',
    })
    expect(engine.loadActivePause.mock.calls[0].slice(1, 3)).toEqual(['party:pty_1', service])
    expect(engine.check).not.toHaveBeenCalled()
    expect(calls.some((c) => !c.url.endsWith('/direct/sessions/current'))).toBe(false)
  })

  it('refuses to turn a deposit account back on while its owner is paused', async () => {
    engine.clientForResource.mockResolvedValue('party:pty_9')
    engine.loadActivePause.mockResolvedValue(PAUSE)
    const res = await request(app)
      .post('/api/tucopramp/direct/deposits/dep_9/reactivate')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .send()
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'client_limit_exceeded', service: 'deposit', paused_until: '2027-01-01T05:00:00.000Z' })
    expect(engine.clientForResource.mock.calls[0][1]).toBe('dep_9')
    expect(calls).toHaveLength(0)
  })

  it('lets a reactivation through when not paused', async () => {
    engine.clientForResource.mockResolvedValue('party:pty_9')
    upstream = { status: 200, body: { id: 'dep_9', status: 'active' } }
    const res = await request(app)
      .post('/api/tucopramp/direct/deposits/dep_9/reactivate')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .send()
    expect(res.status).toBe(200)
    expect(calls.at(-1)?.url).toBe('https://api.ramp.tucop.xyz/direct/deposits/dep_9/reactivate')
    expect(engine.loadActivePause.mock.calls[0].slice(1, 3)).toEqual(['party:pty_9', 'deposit'])
  })

  it('leaves the reactivation of an account it does not know to upstream', async () => {
    upstream = { status: 200, body: { id: 'dep_x', status: 'active' } }
    const res = await request(app)
      .post('/api/tucopramp/direct/deposits/dep_x/reactivate')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
      .send()
    expect(res.status).toBe(200)
    expect(engine.loadActivePause).not.toHaveBeenCalled()
  })
})

describe('GET /api/tucopramp/client-limits', () => {
  it('says limits are off when the flag is off', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    const res = await request(app).get('/api/tucopramp/client-limits')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ enabled: false, p2p: null, direct: null })
  })

  it('asks for a credential', async () => {
    const res = await request(app).get('/api/tucopramp/client-limits')
    expect(res.status).toBe(401)
    expect(res.body.code).toBe('credentials_required')
  })

  it('rejects a bad wallet signature', async () => {
    const res = await request(app)
      .get('/api/tucopramp/client-limits')
      .set('X-Wallet-Address', WALLET)
      .set('X-Wallet-Timestamp', String(Math.floor(Date.now() / 1000)))
      .set('X-Wallet-Nonce', 'abcdefghijklmnop')
      .set('X-Wallet-Signature', '0x1234')
    expect(res.status).toBe(401)
    expect(res.body.code).toBe('signature_invalid')
  })
})

describe('P2P signing wallet', () => {
  it('passes the signing wallet to reserve on orders', async () => {
    upstream = { status: 200, body: { order_id: 'o1', gross_amount_cop: 300000, status: 'AWAITING_PROOF' } }
    await postOrder()
    expect(engine.reserve.mock.calls[0][5]).toEqual({ wallet: WALLET })
  })

  it('passes the signing wallet to check on quotes', async () => {
    await postOrder('/api/tucopramp/p2p/offramp/quote')
    const [, , service, amount, , opts] = engine.check.mock.calls[0]
    expect(service).toBe('p2p_offramp')
    expect(amount).toBe(300000n)
    expect(opts).toEqual({ wallet: WALLET })
  })

  it('answers an unsigned quote 401 without reading any limit', async () => {
    const res = await postOrder('/api/tucopramp/p2p/offramp/quote', order, {})
    expect(res.status).toBe(401)
    expect(res.body).toMatchObject({ code: 'signature_invalid' })
    expect(engine.check).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('answers an unsigned order 401 without holding anything', async () => {
    const res = await postOrder('/api/tucopramp/p2p/onramp/orders', order, { 'X-Wallet-Address': ACCOUNT.address })
    expect(res.status).toBe(401)
    expect(res.body).toMatchObject({ code: 'signature_invalid' })
    expect(engine.reserve).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it('refuses a signature over another body', async () => {
    const other = JSON.stringify({ ...JSON.parse(order), gross_amount_cop: 100000 })
    const res = await postOrder('/api/tucopramp/p2p/offramp/quote', order, await walletHeaders('/p2p/offramp/quote', other))
    expect(res.status).toBe(401)
    expect(engine.check).not.toHaveBeenCalled()
  })

  it('refuses a signature over another path', async () => {
    const res = await postOrder('/api/tucopramp/p2p/offramp/quote', order, await walletHeaders('/p2p/onramp/quote', order))
    expect(res.status).toBe(401)
    expect(engine.check).not.toHaveBeenCalled()
  })

  it('refuses a replayed nonce with signature_replayed', async () => {
    const headers = await walletHeaders('/p2p/offramp/quote', order)
    expect((await postOrder('/api/tucopramp/p2p/offramp/quote', order, headers)).status).toBe(200)
    const again = await postOrder('/api/tucopramp/p2p/offramp/quote', order, headers)
    expect(again.status).toBe(401)
    expect(again.body).toMatchObject({ code: 'signature_replayed' })
    expect(engine.check).toHaveBeenCalledTimes(1)
  })

  it('forwards the signed headers unchanged', async () => {
    const headers = await walletHeaders('/p2p/offramp/quote', order)
    await postOrder('/api/tucopramp/p2p/offramp/quote', order, headers)
    expect(calls).toHaveLength(1)
  })
})

describe('Sentry on limits failures', () => {
  it('pages when the limits cannot be checked', async () => {
    engine.reserve.mockRejectedValue(new Error('pool exhausted'))
    const res = await postOrder()
    expect(res.status).toBe(503)
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1)
    const [event, ctx] = mockCaptureMessage.mock.calls[0]
    expect(event).toBe('tucopramp_client_limits_unavailable')
    expect(ctx).toEqual({
      level: 'error',
      tags: { event: 'tucopramp_client_limits_unavailable', error: 'Error', config_error: 'false' },
      extra: { method: 'POST', p2p_path: '/p2p/onramp/orders', platform_path: null },
    })
    expect(JSON.stringify(mockCaptureMessage.mock.calls)).not.toContain('pool exhausted')
  })

  it('tags a bad levels config as a config error', async () => {
    engine.check.mockRejectedValue(new ClientLevelsConfigError('RAMP_CLIENT_LEVELS_JSON is not valid JSON'))
    const res = await postOrder('/api/tucopramp/p2p/onramp/quote')
    expect(res.status).toBe(503)
    expect(mockCaptureMessage.mock.calls[0][1].tags).toEqual({
      event: 'tucopramp_client_limits_unavailable',
      error: 'ClientLevelsConfigError',
      config_error: 'true',
    })
  })

  it('reports an operation that went through upstream but was not counted', async () => {
    upstream = { status: 200, body: { order_id: 'o1', gross_amount_cop: 300000, status: 'AWAITING_PROOF' } }
    engine.confirm.mockRejectedValue(new Error('db down'))
    const res = await postOrder()
    expect(res.status).toBe(200)
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1)
    const [event, ctx] = mockCaptureMessage.mock.calls[0]
    expect(event).toBe('tucopramp_client_limits_accounting_failed')
    expect(ctx).toEqual({
      level: 'error',
      tags: { event: 'tucopramp_client_limits_accounting_failed', error: 'Error' },
      extra: { upstream_status: 200 },
    })
    expect(JSON.stringify(mockCaptureMessage.mock.calls)).not.toContain('db down')
  })

  it('does not page on a normal refusal', async () => {
    engine.reserve.mockResolvedValue({ ok: false, violation: VIOLATION })
    expect((await postOrder()).status).toBe(409)
    expect(mockCaptureException).not.toHaveBeenCalled()
    expect(mockCaptureMessage).not.toHaveBeenCalled()
  })
})

describe('POST /api/admin/ramp-clients', () => {
  const TOKEN = 'admin-token-for-tests'

  beforeEach(() => {
    setEnv({ TX_ADMIN_TOKEN: TOKEN })
    engine.summarize.mockResolvedValue({ level: 2, level_name: 'basico', services: {} })
    mockRefreshPauses.mockReset()
    mockRefreshPauses.mockResolvedValue(undefined)
    mockDbQuery.mockReset()
    mockDbQuery.mockResolvedValue({ rows: [], rowCount: 0 })
    engine.clientForWallet.mockReset()
    engine.unlinkWallet.mockReset()
  })

  afterEach(() => setEnv({ TX_ADMIN_TOKEN: undefined }))

  function admin(body: unknown) {
    return request(app)
      .post('/api/admin/ramp-clients')
      .set('Authorization', `Bearer ${TOKEN}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(body))
  }

  it('creates an unseen party as verified, as the proxy would', async () => {
    const res = await admin({ party_id: 'party_x', blocked: true })
    expect(res.status).toBe(200)
    expect(res.body.client_key).toBe('party:party_x')
    expect(engine.ensureClient).toHaveBeenCalledWith(expect.anything(), 'party:party_x', { verified: true })
  })

  describe('unlinking a wallet', () => {
    const OTHER = '0x1111111111111111111111111111111111111111'

    it('needs the person making the change', async () => {
      const res = await admin({ document_number: '1020304050', unlink_wallet: OTHER })
      expect(res.status).toBe(400)
      expect(engine.unlinkWallet).not.toHaveBeenCalled()
    })

    it('refuses a wallet that is not linked to that client', async () => {
      engine.clientForWallet.mockResolvedValue('doc:someone-else')
      const res = await admin({ document_number: '1020304050', unlink_wallet: OTHER, actor: 'support-1' })
      expect(res.status).toBe(404)
      expect(engine.unlinkWallet).not.toHaveBeenCalled()
    })

    it('unlinks and keeps who did it and what changed', async () => {
      const key = (await admin({ document_number: '1020304050', manual_level: 2 })).body.client_key as string
      mockDbQuery.mockClear()
      engine.clientForWallet.mockResolvedValue(key)
      engine.unlinkWallet.mockResolvedValue(true)
      const res = await admin({ document_number: '1020304050', unlink_wallet: OTHER.toUpperCase().replace('0X', '0x'), actor: 'support-1' })
      expect(res.status).toBe(200)
      expect(engine.unlinkWallet).toHaveBeenCalledWith(expect.anything(), OTHER, key)
      const log = mockDbQuery.mock.calls.find((c) => String(c[0]).includes('ramp_client_admin_log'))
      expect(log?.[1]?.[0]).toMatch(/^[0-9a-f]{16}$/)
      expect(log?.[1]?.[1]).toBe('support-1')
      expect(JSON.parse(log?.[1]?.[2] as string)).toEqual({ unlink_wallet: OTHER })
      expect(JSON.stringify(log)).not.toContain('1020304050')
    })
  })

  it('writes the change, the unlink and the log in one transaction', async () => {
    const key = (await admin({ document_number: '1020304050', manual_level: 2 })).body.client_key as string
    mockDbQuery.mockClear()
    engine.clientForWallet.mockResolvedValue(key)
    engine.unlinkWallet.mockResolvedValue(true)
    await admin({ document_number: '1020304050', manual_level: 3, unlink_wallet: '0x1111111111111111111111111111111111111111', actor: 'support-1' })
    const sql = mockDbQuery.mock.calls.map((c) => String(c[0]))
    const begin = sql.indexOf('BEGIN')
    const commit = sql.indexOf('COMMIT')
    expect(begin).toBeGreaterThanOrEqual(0)
    expect(sql.findIndex((q) => q.startsWith('UPDATE ramp_clients'))).toBeGreaterThan(begin)
    expect(sql.findIndex((q) => q.includes('ramp_client_admin_log'))).toBeLessThan(commit)
    expect(engine.unlinkWallet).toHaveBeenCalled()
  })

  it('rolls everything back when the log cannot be written', async () => {
    mockDbQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('ramp_client_admin_log')) throw new Error('disk full')
      return { rows: [], rowCount: 0 }
    })
    const res = await admin({ party_id: 'party_w', manual_level: 3 })
    expect(res.status).toBe(503)
    const sql = mockDbQuery.mock.calls.map((c) => String(c[0]))
    expect(sql).toContain('ROLLBACK')
    expect(sql).not.toContain('COMMIT')
    expect(mockRefreshPauses).not.toHaveBeenCalled()
  })

  it('logs the new values of every change', async () => {
    await admin({ party_id: 'party_z', manual_level: 3, blocked: false })
    const log = mockDbQuery.mock.calls.find((c) => String(c[0]).includes('ramp_client_admin_log'))
    expect(JSON.parse(log?.[1]?.[2] as string)).toEqual({ manual_level: 3, blocked: false })
    expect(log?.[1]?.[1]).toBeNull()
  })

  it('recomputes the pauses right after the change', async () => {
    const res = await admin({ party_id: 'party_y', manual_level: 4 })
    expect(res.status).toBe(200)
    expect(mockRefreshPauses).toHaveBeenCalledWith(expect.anything(), 'party:party_y')
  })

  it('creates a document client unverified', async () => {
    const res = await admin({ document_number: '1020304050', manual_level: 3 })
    expect(res.status).toBe(200)
    expect(engine.ensureClient).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^doc:/), {
      verified: false,
    })
  })
})

describe('GET /api/tucopramp/client-payments', () => {
  const ROW = {
    operation_id: 'op_2',
    created_us: '1765466400000000',
    created_at: new Date('2026-12-11T15:20:00.000Z'),
    status: 'completed',
    status_at: new Date('2026-12-11T15:25:00.000Z'),
    amount_units: '12340000',
    amount_cop: '50000.00',
    fiat_amount: '50000.00',
    fiat_currency: 'COP',
  }

  function list(query = '', token: string | null = 'tps_1') {
    const r = request(app).get(`/api/tucopramp/client-payments${query}`)
    return token === null ? r : r.set('X-TuCOPRamp-Party-Session', token)
  }

  it("lists the party's payments without forwarding the call", async () => {
    mockDbQuery.mockResolvedValue({
      rows: [ROW, { ...ROW, operation_id: 'op_1', status_at: null, amount_cop: null, fiat_amount: null, fiat_currency: null }],
    })
    const res = await list()
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body).toEqual({
      items: [
        {
          id: 'op_2',
          created_at: '2026-12-11T15:20:00.000Z',
          status: 'completed',
          status_at: '2026-12-11T15:25:00.000Z',
          amount_usdc: '12.34',
          amount_cop: '50000.00',
          destination_amount: { amount: '50000.00', asset: 'COP' },
        },
        {
          id: 'op_1',
          created_at: '2026-12-11T15:20:00.000Z',
          status: 'completed',
          status_at: null,
          amount_usdc: '12.34',
          amount_cop: null,
          destination_amount: null,
        },
      ],
      next_cursor: null,
    })
    const [sql, params] = mockDbQuery.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain("service = 'pay'")
    expect(params).toEqual(['party:pty_1', 21])
    expect(calls.map((c) => c.url)).toEqual(['https://api.ramp.tucop.xyz/direct/sessions/current'])
  })

  it('pages with an opaque cursor', async () => {
    mockDbQuery.mockResolvedValue({ rows: [ROW, { ...ROW, operation_id: 'op_1' }] })
    const first = await list('?limit=1')
    expect(first.body.items).toHaveLength(1)
    expect(typeof first.body.next_cursor).toBe('string')
    mockDbQuery.mockClear()
    mockDbQuery.mockResolvedValue({ rows: [] })
    const next = await list(`?limit=1&before=${first.body.next_cursor}`)
    expect(next.status).toBe(200)
    expect((mockDbQuery.mock.calls[0] as [string, unknown[]])[1]).toEqual(['party:pty_1', 2, ROW.created_us, 'op_2'])
  })

  it('answers with the limits flag off', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    expect((await list()).status).toBe(200)
  })

  it('needs a party session, and a live one', async () => {
    const none = await list('', null)
    expect(none.status).toBe(401)
    expect(none.body.code).toBe('party_session_required')
    session = { status: 401, body: { code: 'session_invalid' } }
    const dead = await list()
    expect(dead.status).toBe(401)
    expect(dead.body.code).toBe('party_session_invalid')
    expect(mockDbQuery).not.toHaveBeenCalled()
  })

  it('is empty for a session without a party yet', async () => {
    session = { status: 200, body: { party_id: null } }
    const res = await list()
    expect(res.body).toEqual({ items: [], next_cursor: null })
    expect(mockDbQuery).not.toHaveBeenCalled()
  })

  it('round-trips a cursor for any id shape', () => {
    for (const id of ['op_1', 'pay.a', 'pay:b', '0b8f-uuid', 'pago \u00f1/1']) {
      expect(decodeCursor(encodeCursor({ createdUs: '1765400000000001', id }))).toEqual({ createdUs: '1765400000000001', id })
    }
  })

  it('refuses a bad limit or cursor', async () => {
    for (const q of ['?limit=0', '?limit=51', '?limit=abc', '?limit=1&limit=2']) {
      const res = await list(q)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('invalid_limit')
    }
    const bad = ['1:op\u0000x', `1:${'a'.repeat(201)}`, 'x:op_1', '1:'].map((v) => Buffer.from(v).toString('base64url'))
    for (const c of ['x', '%2e%2e', ...bad]) {
      const res = await list(`?before=${c}`)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('invalid_cursor')
    }
    expect(calls).toHaveLength(0)
  })

  it('says unavailable with a request id when the database fails', async () => {
    mockDbQuery.mockRejectedValue(new Error('connection lost'))
    const res = await list()
    expect(res.status).toBe(503)
    expect(res.body).toMatchObject({ code: 'client_payments_unavailable', retryable: true })
  })
})
