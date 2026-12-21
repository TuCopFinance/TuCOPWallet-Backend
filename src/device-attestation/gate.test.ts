// The device check through the real router, with Google's answer and the ramp
// faked. The order limits run on a real Postgres in orders.test.ts.
import { createHash, generateKeyPairSync, randomBytes } from 'crypto'
import request from 'supertest'
import { privateKeyToAccount } from 'viem/accounts'
import { _resetParsedEnvForTests } from '../lib/env'
import { bindingHash, issueSession, readSession } from './tokens'

const spent = new Set<string>()
const mockDb = {
  query: jest.fn(async (sql: string, params?: unknown[]) => {
    if (!sql.startsWith('INSERT INTO device_attest_challenges')) return { rows: [], rowCount: 0 }
    const id = String(params?.[0])
    const isNew = !spent.has(id)
    spent.add(id)
    return { rows: [], rowCount: isNew ? 1 : 0 }
  }),
}
jest.mock('../lib/db', () => ({ getDb: () => mockDb }))

const mockHold = jest.fn()
const mockConfirm = jest.fn()
const mockRelease = jest.fn()
const mockClose = jest.fn()
jest.mock('./orders', () => ({
  holdOrder: (...a: unknown[]) => mockHold(...a),
  confirmOrder: (...a: unknown[]) => mockConfirm(...a),
  releaseOrder: (...a: unknown[]) => mockRelease(...a),
  closeOrders: (...a: unknown[]) => mockClose(...a),
}))

const mockCaptureMessage = jest.fn()
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return { ...actual, Sentry: { ...actual.Sentry, captureMessage: (...a: unknown[]) => mockCaptureMessage(...a) } }
})

import { app } from '../app'
import { _resetGoogleTokenForTests } from './google'
import { _resetRejectionsForTests } from './rejections'

const SECRET = 's'.repeat(40)
const ACCOUNT = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const WALLET = ACCOUNT.address.toLowerCase()
const OTHER = '0x' + '1'.repeat(40)
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
const ENV: Record<string, string | undefined> = {
  TUCOPRAMP_PROXY_ENABLED: 'true',
  TUCOPRAMP_UPSTREAM_URL: 'https://api.ramp.tucop.xyz',
  TUCOPRAMP_CONSUMER_KEY_PROD: 'tcr_prod_test_key_cafebabe',
  DATABASE_URL: 'postgres://test/test',
  DEVICE_ATTESTATION_MODE: 'enforce',
  DEVICE_SESSION_SECRET: SECRET,
  PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: 'svc@example.iam.gserviceaccount.com',
    private_key: rsa.export({ format: 'pem', type: 'pkcs8' }),
  }),
  P2P_ORDERS_PER_WALLET_DAY: '50',
  P2P_ORDERS_PER_DEVICE_DAY: '50',
  P2P_ORDERS_PER_IP_HOUR: '50',
  P2P_OPEN_ORDERS_MAX: '50',
  DEVICE_REQUESTS_PER_IP_MINUTE: '1000',
  RAMP_LISTS_PER_IP_MINUTE: '1000',
  DEVICE_REJECTIONS_ALERT_AT: '2',
}

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  _resetParsedEnvForTests()
}

const realFetch = global.fetch
let forwarded: Array<{ url: string; headers: Headers }> = []
let upstream: { status: number; body: unknown }
let device: string[]
let requestHash = ''

beforeEach(() => {
  setEnv(ENV)
  jest.clearAllMocks()
  _resetGoogleTokenForTests()
  _resetRejectionsForTests()
  forwarded = []
  upstream = { status: 201, body: { order_id: 'ord_1', status: 'CREATED' } }
  device = ['MEETS_DEVICE_INTEGRITY']
  mockHold.mockResolvedValue({ ok: true, id: '7', replay: false })
  mockClose.mockResolvedValue(undefined)
  global.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://oauth2.googleapis.com')) return Response.json({ access_token: 'ya29', expires_in: 3600 })
    if (url.startsWith('https://playintegrity.googleapis.com')) {
      return Response.json({
        tokenPayloadExternal: {
          requestDetails: { requestPackageName: 'org.tucop', requestHash, timestampMillis: String(Date.now()) },
          appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', packageName: 'org.tucop' },
          deviceIntegrity: { deviceRecognitionVerdict: device },
        },
      })
    }
    forwarded.push({ url, headers: new Headers(init?.headers) })
    return Response.json(upstream.body, { status: upstream.status })
  }) as typeof fetch
})
afterAll(() => {
  global.fetch = realFetch
  setEnv(Object.fromEntries(Object.keys(ENV).map((k) => [k, undefined])))
})

async function signed(path: string, body: string): Promise<Record<string, string>> {
  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = randomBytes(16).toString('hex')
  const bodyHash = createHash('sha256').update(body).digest('hex')
  return {
    'Content-Type': 'application/json',
    'X-Wallet-Address': WALLET,
    'X-Wallet-Timestamp': String(timestamp),
    'X-Wallet-Nonce': nonce,
    'X-Wallet-Signature': await ACCOUNT.signMessage({
      message: `TuCOPRamp:POST:${path}:${WALLET}:${timestamp}:${bodyHash}:${nonce}`,
    }),
  }
}

async function openSession(challenge: string, deviceId = 'android_id_1') {
  requestHash = bindingHash({ challenge, wallet: WALLET, platform: 'android', deviceId: 'android_id_1' }).toString('hex')
  const body = JSON.stringify({ platform: 'android', challenge, device_id: deviceId, integrity_token: 'tok' })
  return request(app)
    .post('/api/tucopramp/device/session')
    .set(await signed('/device/session', body))
    .send(body)
}

function session(ageSeconds = 0, wallet = WALLET): string {
  const issuedAt = Math.floor(Date.now() / 1000) - ageSeconds
  return issueSession(SECRET, { wallet, device: 'dev', platform: 'ios', issuedAt, expiresAt: issuedAt + 3600 })
}

const order = JSON.stringify({ wallet_address: WALLET, gross_amount_cop: 50000 })
function createOrder(token?: string) {
  const call = request(app)
    .post('/api/tucopramp/p2p/onramp/orders')
    .set({ 'Content-Type': 'application/json', 'X-Wallet-Address': WALLET, 'User-Agent': 'TuCop/1.2 (Android 15)' })
  return (token ? call.set('X-TuCOP-Device-Session', token) : call).send(order)
}

describe('opening a device session', () => {
  it('issues a session tied to the wallet that signed', async () => {
    const { body } = await request(app).post('/api/tucopramp/device/challenge')
    expect(body.required).toBe(true)
    const res = await openSession(body.challenge)
    expect(res.status).toBe(200)
    expect(readSession(SECRET, res.body.session)).toMatchObject({ wallet: WALLET, platform: 'android' })
    expect(readSession(SECRET, res.body.session)?.device).not.toContain('android_id_1')
  })

  it('takes each challenge once and only its own', async () => {
    const { body } = await request(app).post('/api/tucopramp/device/challenge')
    await openSession(body.challenge)
    const again = await openSession(body.challenge)
    expect([again.status, again.body.code]).toEqual([401, 'challenge_invalid'])
    const madeUp = await openSession(`${Math.floor(Date.now() / 1000) + 60}.abc.def`)
    expect([madeUp.status, madeUp.body.code]).toEqual([401, 'challenge_invalid'])
  })

  it('refuses an emulator, and a token obtained for another device, without saying why', async () => {
    device = ['MEETS_VIRTUAL_INTEGRITY']
    const first = await request(app).post('/api/tucopramp/device/challenge')
    const emulator = await openSession(first.body.challenge)
    expect([emulator.status, emulator.body.code]).toEqual([403, 'device_not_trusted'])
    device = ['MEETS_DEVICE_INTEGRITY']
    const second = await request(app).post('/api/tucopramp/device/challenge')
    const moved = await openSession(second.body.challenge, 'android_id_2')
    expect([moved.status, moved.body.code]).toEqual([403, 'device_not_trusted'])
    expect(JSON.stringify(moved.body)).not.toContain('request_hash')
  })

  it('needs the wallet signature', async () => {
    const res = await request(app)
      .post('/api/tucopramp/device/session')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ platform: 'android', challenge: 'c', device_id: 'android_id_1', integrity_token: 't' }))
    expect([res.status, res.body.code]).toEqual([401, 'signature_invalid'])
  })

  it('says it is not needed while the check is off', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'off' })
    const res = await request(app).post('/api/tucopramp/device/challenge')
    expect(res.body).toEqual({ required: false })
  })
})

describe('the proxy with the check enforced', () => {
  it.each([
    ['no session', () => undefined, 'device_session_required'],
    ['a made-up session', () => 'abc.def', 'device_session_invalid'],
    ["another wallet's session", () => session(0, OTHER), 'device_session_invalid'],
    ['an expired session', () => session(4000), 'device_session_expired'],
    ['a session too old to create an order', () => session(1200), 'device_session_stale'],
  ])('answers 401 to %s and spends nothing on the ramp', async (_name, token, code) => {
    const res = await createOrder(token())
    expect([res.status, res.body.code]).toEqual([401, code])
    expect(forwarded).toHaveLength(0)
    expect(mockHold).not.toHaveBeenCalled()
  })

  it('covers platform calls in every form of their path', async () => {
    for (const path of ['/direct/sessions', '/ramp/sessions', '/sessions']) {
      const res = await request(app).post(`/api/tucopramp${path}`).send('{}')
      expect([path, res.body.code]).toEqual([path, 'device_session_required'])
    }
    expect(forwarded).toHaveLength(0)
  })

  it('leaves the public lists open', async () => {
    upstream = { status: 200, body: {} }
    for (const path of ['/p2p/limits', '/p2p/banks', '/direct/document-types']) {
      expect((await request(app).get(`/api/tucopramp${path}`)).status).toBe(200)
    }
  })

  it('forwards an order with a session, keeps the session here and passes the user agent', async () => {
    const res = await createOrder(session())
    expect(res.status).toBe(201)
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]!.headers.get('X-TuCOP-Device-Session')).toBeNull()
    expect(forwarded[0]!.headers.get('X-TuCOPRamp-Client-User-Agent')).toBe('TuCop/1.2 (Android 15)')
    expect(mockConfirm).toHaveBeenCalledWith(mockDb, '7', 'ord_1', 'CREATED')
  })

  it('gives the place back only when the ramp clearly refused', async () => {
    upstream = { status: 422, body: { code: 'x' } }
    await createOrder(session())
    expect(mockRelease).toHaveBeenCalledTimes(1)
    upstream = { status: 500, body: {} }
    await createOrder(session())
    expect(mockRelease).toHaveBeenCalledTimes(1)
  })

  it('refuses over a limit without calling the ramp', async () => {
    mockHold.mockResolvedValueOnce({ ok: false, check: 'wallet_day', retryAfterSeconds: 90 })
    const limited = await createOrder(session())
    expect(limited.status).toBe(429)
    expect(limited.headers['retry-after']).toBe('90')
    expect(limited.body).toMatchObject({ code: 'order_limit_reached', check: 'wallet_day', retryable: false })
    mockHold.mockResolvedValueOnce({ ok: false, check: 'open_order', retryAfterSeconds: null })
    const open = await createOrder(session())
    expect([open.status, open.body.code]).toEqual([409, 'order_already_open'])
    expect(forwarded).toHaveLength(0)
  })

  it('does not create orders when the limits cannot be checked', async () => {
    mockHold.mockRejectedValueOnce(new Error('db down'))
    const res = await createOrder(session())
    expect([res.status, res.body.code]).toEqual([503, 'device_check_unavailable'])
    expect(forwarded).toHaveLength(0)
  })

  it('learns that an order ended from what the app reads', async () => {
    upstream = { status: 200, body: { orders: [{ order_id: 'ord_1', status: 'EXPIRED' }] } }
    await request(app)
      .get('/api/tucopramp/p2p/orders')
      .set({ 'X-Wallet-Address': WALLET, 'X-TuCOP-Device-Session': session(1200) })
    expect(mockClose).toHaveBeenCalledWith(mockDb, [{ orderId: 'ord_1', status: 'EXPIRED' }])
  })

  it('alerts once when one wallet keeps being refused', async () => {
    for (let i = 0; i < 8; i++) await createOrder()
    const alerts = mockCaptureMessage.mock.calls.filter(([name]) => name === 'tucopramp_device_rejections')
    expect(alerts).toHaveLength(1)
    expect(JSON.stringify(alerts)).not.toContain(WALLET)
  })
})

describe('the proxy without enforcement', () => {
  it('changes nothing while off', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'off' })
    expect((await createOrder()).status).toBe(201)
    expect(mockHold).not.toHaveBeenCalled()
  })

  it('lets everything through while only watching', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor' })
    mockHold.mockResolvedValue({ ok: false, check: 'wallet_day', retryAfterSeconds: 90 })
    expect((await createOrder()).status).toBe(201)
    expect(mockHold).toHaveBeenCalled()
  })

  it('does not boot enforcing without what it needs', () => {
    setEnv({ PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON: undefined, DEVICE_SESSION_SECRET: undefined })
    const { parseEnv } = jest.requireActual('../lib/env') as typeof import('../lib/env')
    expect(() => parseEnv()).toThrow(/DEVICE_SESSION_SECRET, PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON/)
  })

  it('does not boot with a limit missing or at zero, unless it is off', () => {
    const { parseEnv } = jest.requireActual('../lib/env') as typeof import('../lib/env')
    setEnv({ P2P_ORDERS_PER_WALLET_DAY: undefined, DEVICE_REJECTIONS_ALERT_AT: '0' })
    expect(() => parseEnv()).toThrow(/P2P_ORDERS_PER_WALLET_DAY, DEVICE_REJECTIONS_ALERT_AT/)
    setEnv({ DEVICE_ATTESTATION_MODE: 'off' })
    expect(() => parseEnv()).not.toThrow()
  })
})
