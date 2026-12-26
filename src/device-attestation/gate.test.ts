// The device check through the real router, with Google's answer and the ramp
// faked.
import { createHash, generateKeyPairSync, randomBytes } from 'crypto'
import request from 'supertest'
import { privateKeyToAccount } from 'viem/accounts'
import { _resetParsedEnvForTests, parseEnv } from '../lib/env'
import { _resetErrorReportingForTests } from '../lib/errorReporting'
import { metricsRegistry } from '../lib/metrics'
import { bindingHash, issueSession, readSession } from './tokens'

const spent = new Set<string>()
const boundParties = new Map<string, string>()
let walletOwner: { owner: string | null; others: boolean } = { owner: null, others: false }
const mockDb = {
  query: jest.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith('INSERT INTO device_session_parties')) {
      const [ref, party] = params as string[]
      if (!boundParties.has(ref!)) boundParties.set(ref!, party!)
      return { rows: [{ party_ref: boundParties.get(ref!) }], rowCount: 1 }
    }
    if (sql.includes('FROM ramp_client_wallets WHERE wallet_address = $1) AS owner')) {
      return { rows: [walletOwner], rowCount: 1 }
    }
    if (!sql.startsWith('INSERT INTO device_attest_challenges')) return { rows: [], rowCount: 0 }
    const id = String(params?.[0])
    const isNew = !spent.has(id)
    spent.add(id)
    return { rows: [], rowCount: isNew ? 1 : 0 }
  }),
}
jest.mock('../lib/db', () => ({ getDb: () => mockDb }))

const mockCaptureMessage = jest.fn()
const mockCaptureException = jest.fn()
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return {
    ...actual,
    Sentry: {
      ...actual.Sentry,
      captureMessage: (...a: unknown[]) => mockCaptureMessage(...a),
      captureException: (...a: unknown[]) => mockCaptureException(...a),
    },
  }
})

import { app } from '../app'
import { _resetPartyCacheForTests } from '../tucopramp-limits/party'
import { _resetGoogleTokenForTests } from './google'

const SECRET = 's'.repeat(40)
const ACCOUNT = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const WALLET = ACCOUNT.address.toLowerCase()
const OTHER = '0x' + '1'.repeat(40)
const DEVICE_ID = 'android_id_secret_1'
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
let forwarded: Array<{ url: string; headers: Headers }> = []
let device: string[]
let requestHash = ''
let partiesDown = false

beforeEach(() => {
  setEnv(ENV)
  jest.clearAllMocks()
  spent.clear()
  boundParties.clear()
  walletOwner = { owner: null, others: false }
  partiesDown = false
  _resetPartyCacheForTests()
  _resetGoogleTokenForTests()
  _resetErrorReportingForTests()
  forwarded = []
  device = ['MEETS_DEVICE_INTEGRITY']
  global.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://oauth2.googleapis.com')) return Response.json({ access_token: 'ya29', expires_in: 3600 })
    if (url.startsWith('https://playintegrity.googleapis.com')) {
      return Response.json({
        tokenPayloadExternal: {
          requestDetails: { requestPackageName: 'org.example.wallet', requestHash, timestampMillis: String(Date.now()) },
          appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', packageName: 'org.example.wallet' },
          deviceIntegrity: { deviceRecognitionVerdict: device },
        },
      })
    }
    if (url.endsWith('/direct/sessions/current')) {
      if (partiesDown) return Response.json({}, { status: 502 })
      const party = new Headers(init?.headers).get('X-TuCOPRamp-Party-Session')
      return Response.json({ party_id: `pty_${party}`, expires_at: new Date(Date.now() + 3600_000).toISOString() })
    }
    forwarded.push({ url, headers: new Headers(init?.headers) })
    return Response.json({ items: [] }, { status: 200 })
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

async function openSession(challenge: string, deviceId = DEVICE_ID) {
  requestHash = bindingHash({ challenge, wallet: WALLET, platform: 'android', deviceId: DEVICE_ID }).toString('hex')
  const body = JSON.stringify({ platform: 'android', challenge, device_id: deviceId, integrity_token: 'tok_secret' })
  return request(app)
    .post('/api/tucopramp/device/session')
    .set(await signed('/device/session', body))
    .send(body)
}

function session(ageSeconds = 0, wallet = WALLET): string {
  const issuedAt = Math.floor(Date.now() / 1000) - ageSeconds
  return issueSession(SECRET, { wallet, device: 'dev', platform: 'ios', issuedAt, expiresAt: issuedAt + 3600 })
}

function listOrders(token?: string) {
  const call = request(app).get('/api/tucopramp/p2p/orders').set('X-Wallet-Address', WALLET)
  return token ? call.set('X-TuCOP-Device-Session', token) : call
}

async function metric(outcome: string, reason: string): Promise<number> {
  const text = await metricsRegistry.metrics()
  const line = text
    .split('\n')
    .find((l) => l.startsWith('tucopramp_device_gate_total{') && l.includes(`outcome="${outcome}"`) && l.includes(`reason="${reason}"`))
  return line ? Number(line.split(' ').pop()) : 0
}

describe('opening a device session', () => {
  it('issues a session tied to the wallet that signed, naming the device only by a hash', async () => {
    const { body } = await request(app).post('/api/tucopramp/device/challenge')
    expect(body.required).toBe(true)
    const res = await openSession(body.challenge)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ expires_in: 3600, fresh_for: 600 })
    const opened = readSession(SECRET, res.body.session)
    expect(opened).toMatchObject({ wallet: WALLET, platform: 'android' })
    expect(opened?.device).not.toContain(DEVICE_ID)
    const stored = JSON.stringify(mockDb.query.mock.calls)
    expect(stored).not.toContain(body.challenge)
  })

  it('takes each challenge once and only its own', async () => {
    const { body } = await request(app).post('/api/tucopramp/device/challenge')
    await openSession(body.challenge)
    const again = await openSession(body.challenge)
    expect([again.status, again.body.code]).toEqual([401, 'challenge_invalid'])
    const madeUp = await openSession(`${Math.floor(Date.now() / 1000) + 60}.abc.def`)
    expect([madeUp.status, madeUp.body.code]).toEqual([401, 'challenge_invalid'])
  })

  it('refuses an emulator and a token for another device, without saying why or leaking ids', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      device = ['MEETS_VIRTUAL_INTEGRITY']
      const first = await request(app).post('/api/tucopramp/device/challenge')
      const emulator = await openSession(first.body.challenge)
      expect([emulator.status, emulator.body.code]).toEqual([403, 'device_not_trusted'])
      device = ['MEETS_DEVICE_INTEGRITY']
      const second = await request(app).post('/api/tucopramp/device/challenge')
      const moved = await openSession(second.body.challenge, 'android_id_secret_2')
      expect([moved.status, moved.body.code]).toEqual([403, 'device_not_trusted'])
      expect(JSON.stringify(moved.body)).not.toContain('request_hash')
      await new Promise((r) => setImmediate(r))
      const out = JSON.stringify([warn.mock.calls, mockCaptureMessage.mock.calls])
      for (const secret of [DEVICE_ID, 'android_id_secret_2', 'tok_secret', first.body.challenge, second.body.challenge]) {
        expect(out).not.toContain(secret)
      }
      expect(out).toContain('attestation_device_integrity')
    } finally {
      warn.mockRestore()
    }
  })

  it('needs the wallet signature', async () => {
    const res = await request(app)
      .post('/api/tucopramp/device/session')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ platform: 'android', challenge: 'c', device_id: DEVICE_ID, integrity_token: 't' }))
    expect([res.status, res.body.code]).toEqual([401, 'signature_invalid'])
  })

  it('answers unavailable, not untrusted, when Play Integrity is not configured', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor', DEVICE_ATTESTATION_ANDROID_PACKAGE: undefined })
    const { body } = await request(app).post('/api/tucopramp/device/challenge')
    const res = await openSession(body.challenge)
    expect([res.status, res.body.code]).toEqual([503, 'device_check_unavailable'])
    expect(res.headers['retry-after']).toBe('600')
  })

  it('says it is not needed while off or without a secret', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'off' })
    expect((await request(app).post('/api/tucopramp/device/challenge')).body).toEqual({ required: false })
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor', DEVICE_SESSION_SECRET: undefined })
    expect((await request(app).post('/api/tucopramp/device/challenge')).body).toEqual({ required: false })
  })
})

describe('the proxy gate', () => {
  it.each(['monitor', 'off'])('lets a call with no session through in %s mode', async (mode) => {
    setEnv({ DEVICE_ATTESTATION_MODE: mode })
    const res = await listOrders()
    expect(res.status).toBe(200)
    expect(forwarded).toHaveLength(1)
  })

  it('counts calls without a session in monitor mode by the reason the app gives', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor' })
    const before = {
      absent: await metric('would_reject', 'absent'),
      locked: await metric('would_reject', 'locked'),
    }
    await listOrders()
    await listOrders().set('X-TuCOP-Device-Check', 'locked')
    await listOrders().set('X-TuCOP-Device-Check', 'something <script>')
    expect(forwarded).toHaveLength(3)
    expect(await metric('would_reject', 'locked')).toBe(before.locked + 1)
    expect(await metric('would_reject', 'absent')).toBe(before.absent + 2)
    expect(mockCaptureMessage).not.toHaveBeenCalled()
  })

  it('refuses a call with no session when enforcing, marker or not', async () => {
    for (const marker of [undefined, 'unsupported']) {
      const call = listOrders()
      const res = await (marker ? call.set('X-TuCOP-Device-Check', marker) : call)
      expect([res.status, res.body.code]).toEqual([401, 'device_session_required'])
    }
    expect(forwarded).toHaveLength(0)
  })

  it.each([
    ['a made-up session', () => 'abc.def', 'device_session_invalid'],
    ["another wallet's session", () => session(0, OTHER), 'device_session_invalid'],
    ['an expired session', () => session(4000), 'device_session_expired'],
  ])('refuses %s when enforcing, without calling the ramp', async (_name, token, code) => {
    const res = await listOrders(token())
    expect([res.status, res.body.code]).toEqual([401, code])
    expect(forwarded).toHaveLength(0)
  })

  it('needs a fresh session to create an order, not to read', async () => {
    const old = session(900)
    const create = await request(app)
      .post('/api/tucopramp/p2p/onramp/orders')
      .set('X-Wallet-Address', WALLET)
      .set('X-TuCOP-Device-Session', old)
      .send({ wallet_address: WALLET })
    expect([create.status, create.body.code]).toEqual([401, 'device_session_stale'])
    expect(forwarded).toHaveLength(0)
    expect((await listOrders(old)).status).toBe(200)
    const fresh = await request(app)
      .post('/api/tucopramp/p2p/offramp/orders')
      .set('X-Wallet-Address', WALLET)
      .set('X-TuCOP-Device-Session', session(60))
      .send({})
    expect(fresh.status).toBe(200)
  })

  it('reports a bad session in monitor mode but still forwards the call', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor' })
    const before = await metric('would_reject', 'device_session_invalid')
    for (let i = 0; i < 3; i++) expect((await listOrders('abc.def')).status).toBe(200)
    await new Promise((r) => setImmediate(r))
    expect(forwarded).toHaveLength(3)
    expect(await metric('would_reject', 'device_session_invalid')).toBe(before + 3)
    const sent = mockCaptureMessage.mock.calls.filter(([m]) => m === 'upstream_failure device attestation')
    expect(sent).toHaveLength(1)
    expect(sent[0]![1].tags).toMatchObject({ feature: 'ramp', status: 'device_session_invalid', action: 'attestation' })
  })

  it('forwards a call with a good session and never sends either device header upstream', async () => {
    const res = await listOrders(session()).set('X-TuCOP-Device-Check', 'locked')
    expect(res.status).toBe(200)
    expect(forwarded[0]!.headers.has('X-TuCOP-Device-Session')).toBe(false)
    expect(forwarded[0]!.headers.has('X-TuCOP-Device-Check')).toBe(false)
  })

  it('takes the mode from the server config only, never from the request', async () => {
    const enforced = await request(app)
      .get('/api/tucopramp/p2p/orders?device_mode=off&mode=off')
      .set('X-Wallet-Address', WALLET)
      .set('X-TuCOP-Device-Mode', 'off')
      .set('X-TuCOP-Device-Check', 'off')
    expect([enforced.status, enforced.body.code]).toEqual([401, 'device_session_required'])
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor' })
    const monitored = await request(app)
      .get('/api/tucopramp/p2p/orders?device_mode=enforce&mode=enforce')
      .set('X-Wallet-Address', WALLET)
      .set('X-TuCOP-Device-Mode', 'enforce')
    expect(monitored.status).toBe(200)
  })

  it('leaves the public lists open', async () => {
    const res = await request(app).get('/api/tucopramp/p2p/banks')
    expect(res.status).toBe(200)
  })

  it('covers platform calls', async () => {
    const res = await request(app)
      .get('/api/tucopramp/direct/payments')
      .set('X-TuCOPRamp-Party-Session', 'tps_1')
    expect([res.status, res.body.code]).toEqual([401, 'device_session_required'])
  })
})

describe('binding a session to a party', () => {
  function direct(token: string, party: string) {
    return request(app)
      .get('/api/tucopramp/direct/payments')
      .set('X-TuCOPRamp-Party-Session', party)
      .set('X-TuCOP-Device-Session', token)
  }

  it('keeps a session to the first party it is used with', async () => {
    const token = session()
    expect((await direct(token, 'tps_a')).status).toBe(200)
    expect((await direct(token, 'tps_a')).status).toBe(200)
    const other = await direct(token, 'tps_b')
    expect([other.status, other.body.code]).toEqual([401, 'device_session_invalid'])
    expect(forwarded).toHaveLength(2)
    const stored = JSON.stringify(
      mockDb.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO device_session_parties')),
    )
    expect(stored).not.toContain('pty_tps_a')
    expect(stored).not.toContain(token)
  })

  it('only counts another party in monitor mode', async () => {
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor' })
    const token = session()
    const before = await metric('would_reject', 'device_session_invalid')
    await direct(token, 'tps_a')
    expect((await direct(token, 'tps_b')).status).toBe(200)
    expect(await metric('would_reject', 'device_session_invalid')).toBe(before + 1)
  })

  it('counts a failed party lookup, passing in monitor and answering unavailable in enforce', async () => {
    partiesDown = true
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor' })
    const before = await metric('would_reject', 'party_lookup_failed')
    expect((await direct(session(), 'tps_a')).status).toBe(200)
    expect(await metric('would_reject', 'party_lookup_failed')).toBe(before + 1)
    setEnv({ DEVICE_ATTESTATION_MODE: 'enforce' })
    const res = await direct(session(), 'tps_a')
    expect([res.status, res.body.code]).toEqual([503, 'device_check_unavailable'])
    expect(res.headers['retry-after']).toBe('600')
  })

  it('notes a party whose wallets do not include the session wallet, without refusing', async () => {
    walletOwner = { owner: 'party:pty_someone_else', others: false }
    const before = await metric('noted', 'party_wallet_mismatch')
    expect((await direct(session(), 'tps_a')).status).toBe(200)
    expect(await metric('noted', 'party_wallet_mismatch')).toBe(before + 1)
    walletOwner = { owner: 'party:pty_tps_a', others: true }
    await direct(session(1), 'tps_a')
    expect(await metric('noted', 'party_wallet_mismatch')).toBe(before + 1)
  })
})

describe('configuration', () => {
  it('defaults to off', () => {
    setEnv({ DEVICE_ATTESTATION_MODE: undefined })
    expect(parseEnv().DEVICE_ATTESTATION_MODE).toBe('off')
  })

  it('does not boot enforcing without what it needs', () => {
    setEnv({ DEVICE_ATTESTATION_APPLE_APP_ID: undefined })
    expect(() => parseEnv()).toThrow(/DEVICE_ATTESTATION_APPLE_APP_ID/)
    setEnv({ DEVICE_ATTESTATION_MODE: 'monitor' })
    expect(() => parseEnv()).not.toThrow()
  })
})
