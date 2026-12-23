import { createHash, generateKeyPairSync, sign } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { AttestationError, verifyAppleAssertion, verifyAppleAttestation } from './apple'
import { decodeCbor } from './encoding'
import { AttestationUnavailableError, _resetGoogleTokenForTests, judgeVerdict, verifyPlayIntegrity } from './google'

// The worked example Apple publishes to check an implementation against. It is
// an operating system executable (category 1), which no store build ever is.
const SAMPLE = JSON.parse(readFileSync(join(__dirname, 'fixtures/apple-sample.json'), 'utf8')) as Record<
  'app_id' | 'client_data' | 'key_id' | 'valid_at' | 'attestation',
  string
>
const sample = () => ({
  attestation: Buffer.from(SAMPLE.attestation, 'base64'),
  keyId: Buffer.from(SAMPLE.key_id, 'base64'),
  clientDataHash: Buffer.from(SAMPLE.client_data),
  app: { appId: SAMPLE.app_id, allowDevelopment: false, distribution: [1] },
  now: new Date(SAMPLE.valid_at),
})

function reasonOf(run: () => unknown): string {
  try {
    run()
  } catch (err) {
    if (err instanceof AttestationError) return err.reason
    throw err
  }
  return 'accepted'
}

const sha256 = (...parts: Buffer[]) => createHash('sha256').update(Buffer.concat(parts)).digest()

describe('App Attest attestation', () => {
  it("accepts Apple's published example", () => {
    const key = verifyAppleAttestation(sample())
    expect(key.environment).toBe('production')
    expect(key.publicKeySpki.length).toBe(91)
  })

  it.each([
    ['another challenge', { clientDataHash: Buffer.from('other') }, 'nonce'],
    ['another key id', { keyId: Buffer.alloc(32) }, 'key_id'],
    ['another app', { app: { ...sample().app, appId: 'QZUQHFSF4H.org.tucop' } }, 'app_id'],
    ['a build not from a store', { app: { ...sample().app, distribution: [2, 4] } }, 'app_distribution'],
    ['a certificate out of date', { now: new Date('2026-05-21T00:00:00Z') }, 'certificate_expired'],
    ['a body that is not CBOR', { attestation: Buffer.from('hello') }, 'format'],
  ])('refuses %s', (_name, change, reason) => {
    expect(reasonOf(() => verifyAppleAttestation({ ...sample(), ...change }))).toBe(reason)
  })

  it('refuses any changed certificate or authenticator data', () => {
    const { attestation } = sample()
    for (const marker of [Buffer.from('Apple App Attestation CA 1'), Buffer.from('appattest\0\0\0\0\0\0\0', 'latin1')]) {
      const at = attestation.indexOf(marker)
      expect(at).toBeGreaterThan(0)
      const changed = Buffer.from(attestation)
      changed[at] = changed[at]! ^ 1
      expect(reasonOf(() => verifyAppleAttestation({ ...sample(), attestation: changed }))).not.toBe('accepted')
    }
  })
})

describe('App Attest assertion', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const app = { appId: 'QZUQHFSF4H.org.tucop', allowDevelopment: false, distribution: [2, 4] }
  const clientDataHash = sha256(Buffer.from('client data'))

  function assertion(counter: number, appId = app.appId, key = privateKey): Buffer {
    const authData = Buffer.alloc(37)
    sha256(Buffer.from(appId)).copy(authData)
    authData[32] = 0x40
    authData.writeUInt32BE(counter, 33)
    const signature = sign('sha256', sha256(authData, clientDataHash), key)
    const bytes = (b: Buffer) => Buffer.concat([Buffer.from([0x58, b.length]), b])
    const text = (s: string) => Buffer.concat([Buffer.from([0x60 | s.length]), Buffer.from(s)])
    return Buffer.concat([
      Buffer.from([0xa2]),
      text('signature'),
      bytes(signature),
      text('authenticatorData'),
      bytes(authData),
    ])
  }
  const check = (value: Buffer, previousCounter = 4, hash = clientDataHash) =>
    verifyAppleAssertion({
      assertion: value,
      publicKeySpki: publicKey.export({ format: 'der', type: 'spki' }),
      previousCounter,
      clientDataHash: hash,
      app,
    })

  it('accepts a newer counter and returns it', () => {
    expect(check(assertion(5))).toBe(5)
  })

  it('refuses a copied assertion, another request, another app and another key', () => {
    expect(reasonOf(() => check(assertion(4)))).toBe('counter')
    expect(reasonOf(() => check(assertion(5), 4, sha256(Buffer.from('else'))))).toBe('signature')
    expect(reasonOf(() => check(assertion(5, 'QZUQHFSF4H.org.other')))).toBe('app_id')
    const stranger = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    expect(reasonOf(() => check(assertion(5, app.appId, stranger)))).toBe('signature')
  })
})

describe('decodeCbor', () => {
  it.each([
    ['truncated', '4401'],
    ['trailing bytes', '0101'],
    ['indefinite length', '9fff'],
    ['a repeated key', 'a2616101616102'],
    ['nesting without end', '81'.repeat(20) + '01'],
    ['a huge length', '5affffffff'],
  ])('refuses %s', (_name, hex) => {
    expect(() => decodeCbor(Buffer.from(hex, 'hex'))).toThrow(/cbor/)
  })
})

describe('Play Integrity', () => {
  const now = new Date('2026-12-21T15:00:00Z')
  const expected = { packageName: 'org.tucop', requestHash: 'abc', now }
  const verdict = () => ({
    requestDetails: { requestPackageName: 'org.tucop', requestHash: 'abc', timestampMillis: now.getTime() - 1000 },
    appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED', packageName: 'org.tucop' },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_BASIC_INTEGRITY', 'MEETS_DEVICE_INTEGRITY'] },
  })

  it('accepts the store app on a real phone', () => {
    expect(reasonOf(() => judgeVerdict(verdict(), expected))).toBe('accepted')
  })

  it.each([
    ['another app', { requestDetails: { ...verdict().requestDetails, requestPackageName: 'org.fake' } }, 'package_name'],
    ['a token for another request', { requestDetails: { ...verdict().requestDetails, requestHash: 'x' } }, 'request_hash'],
    [
      'an old token',
      { requestDetails: { ...verdict().requestDetails, timestampMillis: now.getTime() - 3_600_000 } },
      'expired',
    ],
    [
      'a modified app',
      { appIntegrity: { appRecognitionVerdict: 'UNRECOGNIZED_VERSION', packageName: 'org.tucop' } },
      'app_not_recognized',
    ],
    [
      'an emulator',
      { deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_VIRTUAL_INTEGRITY'] } },
      'device_integrity',
    ],
    ['no device verdict', { deviceIntegrity: {} }, 'device_integrity'],
  ])('refuses %s', (_name, change, reason) => {
    expect(reasonOf(() => judgeVerdict({ ...verdict(), ...change }, expected))).toBe(reason)
  })

  describe('against Google', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const serviceAccountJson = JSON.stringify({
      client_email: 'svc@example.iam.gserviceaccount.com',
      private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    })
    const realFetch = global.fetch
    let calls: Array<{ url: string; init: RequestInit | undefined }> = []
    let decode: () => Response
    beforeEach(() => {
      calls = []
      _resetGoogleTokenForTests()
      decode = () => Response.json({ tokenPayloadExternal: verdict() })
      global.fetch = (async (input: unknown, init?: RequestInit) => {
        calls.push({ url: String(input), init })
        return String(input).includes('oauth2') ? Response.json({ access_token: 'ya29', expires_in: 3600 }) : decode()
      }) as typeof fetch
    })
    afterAll(() => {
      global.fetch = realFetch
    })
    const run = (account = serviceAccountJson) =>
      verifyPlayIntegrity({ integrityToken: 'tok', serviceAccountJson: account, ...expected })

    it('decodes the token and reuses the access token', async () => {
      await run()
      await run()
      expect(calls.map((c) => c.url)).toEqual([
        'https://oauth2.googleapis.com/token',
        'https://playintegrity.googleapis.com/v1/org.tucop:decodeIntegrityToken',
        'https://playintegrity.googleapis.com/v1/org.tucop:decodeIntegrityToken',
      ])
      expect(calls[1]!.init?.body).toBe(JSON.stringify({ integrity_token: 'tok' }))
    })

    it('tells a bad token apart from Google being unavailable', async () => {
      decode = () => new Response('{}', { status: 400 })
      await expect(run()).rejects.toBeInstanceOf(AttestationError)
      for (const status of [403, 429, 500]) {
        decode = () => new Response('{}', { status })
        await expect(run()).rejects.toBeInstanceOf(AttestationUnavailableError)
      }
      await expect(run('not json')).rejects.toBeInstanceOf(AttestationUnavailableError)
    })
  })
})
