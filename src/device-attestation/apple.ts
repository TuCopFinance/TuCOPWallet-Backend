// App Attest verification, step by step as Apple documents it:
// https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server
// https://developer.apple.com/documentation/devicecheck/attestation-object-validation-guide
import { X509Certificate, createHash, createPublicKey, verify } from 'crypto'
import { certificateExtensionOctets, decodeCbor, readCborPrefix, type CborValue } from './encoding'

// https://www.apple.com/certificateauthority/Apple_App_Attestation_Root_CA.pem
const APPLE_ROOT = new X509Certificate(`-----BEGIN CERTIFICATE-----
MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD
-----END CERTIFICATE-----`)

// 1.2.840.113635.100.8.2
const NONCE_OID = Buffer.from('2a864886f763640802', 'hex')
const AAGUID_PRODUCTION = Buffer.concat([Buffer.from('appattest'), Buffer.alloc(7)])
const AAGUID_DEVELOPMENT = Buffer.from('appattestdevelop')

// How the running app was distributed, as Apple numbers it.
export const STORE_DISTRIBUTION: ReadonlyArray<number> = [2, 4] // TestFlight, App Store
export const DEVELOPMENT_DISTRIBUTION = 3

export class AttestationError extends Error {
  constructor(readonly reason: string) {
    super(reason)
    this.name = 'AttestationError'
  }
}

export interface AppleApp {
  // Team id, a period, bundle id.
  appId: string
  allowDevelopment: boolean
  distribution: ReadonlyArray<number>
}

function sha256(...parts: Buffer[]): Buffer {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest()
}

function assert(condition: boolean, reason: string): asserts condition {
  if (!condition) throw new AttestationError(reason)
}

function parse<T>(reason: string, read: () => T): T {
  try {
    return read()
  } catch (err) {
    if (err instanceof AttestationError) throw err
    throw new AttestationError(reason)
  }
}

function field(map: CborValue, key: string): CborValue | undefined {
  return map instanceof Map ? map.get(key) : undefined
}

function verifiedLeaf(x5c: CborValue | undefined, now: Date): X509Certificate {
  assert(Array.isArray(x5c) && x5c.length >= 2 && x5c.length <= 4, 'certificate_chain')
  const chain = parse('certificate_chain', () =>
    x5c.map((der) => {
      assert(Buffer.isBuffer(der), 'certificate_chain')
      return new X509Certificate(der)
    }),
  )
  chain.forEach((cert, i) => {
    const issuer = chain[i + 1] ?? APPLE_ROOT
    const inDate = Date.parse(cert.validFrom) <= now.getTime() && now.getTime() <= Date.parse(cert.validTo)
    assert(inDate, 'certificate_expired')
    assert(issuer.ca && cert.checkIssued(issuer) && cert.verify(issuer.publicKey), 'certificate_chain')
  })
  const leaf = chain[0]!
  assert(!leaf.ca, 'certificate_chain')
  return leaf
}

// Newer iOS versions add how the app was distributed. Older ones send
// nothing, which is accepted: the aaguid still tells development apart.
function checkDistribution(extensions: Buffer, app: AppleApp): void {
  if (extensions.length === 0) return
  const category = field(
    parse('extensions', () => decodeCbor(extensions)),
    'apple_validation_category_01',
  )
  if (category === undefined) return
  const value =
    typeof category === 'number'
      ? category
      : Buffer.isBuffer(category) && category.length === 4
        ? category.readUInt32LE(0)
        : null
  assert(value !== null && app.distribution.includes(value), 'app_distribution')
}

function uncompressedPoint(cert: X509Certificate): Buffer {
  const jwk = cert.publicKey.export({ format: 'jwk' })
  assert(jwk.kty === 'EC' && jwk.crv === 'P-256' && !!jwk.x && !!jwk.y, 'public_key')
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])
}

export interface VerifiedKey {
  publicKeySpki: Buffer
  environment: 'production' | 'development'
}

export function verifyAppleAttestation(args: {
  attestation: Buffer
  keyId: Buffer
  clientDataHash: Buffer
  app: AppleApp
  now: Date
}): VerifiedKey {
  const object = parse('format', () => decodeCbor(args.attestation))
  assert(field(object, 'fmt') === 'apple-appattest', 'format')
  const authData = field(object, 'authData')
  assert(Buffer.isBuffer(authData) && authData.length >= 87, 'format')

  const leaf = verifiedLeaf(field(field(object, 'attStmt') ?? null, 'x5c'), args.now)

  const nonce = parse('nonce', () => certificateExtensionOctets(leaf.raw, NONCE_OID))
  assert(nonce.equals(sha256(authData, args.clientDataHash)), 'nonce')

  assert(sha256(uncompressedPoint(leaf)).equals(args.keyId), 'key_id')
  assert(authData.subarray(0, 32).equals(sha256(Buffer.from(args.app.appId))), 'app_id')
  assert(authData.readUInt32BE(33) === 0, 'counter')

  const aaguid = authData.subarray(37, 53)
  const production = aaguid.equals(AAGUID_PRODUCTION)
  assert(production || (args.app.allowDevelopment && aaguid.equals(AAGUID_DEVELOPMENT)), 'environment')

  assert(authData.readUInt16BE(53) === 32 && authData.subarray(55, 87).equals(args.keyId), 'credential_id')

  const afterKeyId = authData.subarray(87)
  const coseKey = parse('format', () => readCborPrefix(afterKeyId))
  checkDistribution(afterKeyId.subarray(coseKey.end), args.app)

  return {
    publicKeySpki: leaf.publicKey.export({ format: 'der', type: 'spki' }),
    environment: production ? 'production' : 'development',
  }
}

// Returns the new counter, which the caller must store before trusting the
// assertion: it is what makes a copied one useless.
export function verifyAppleAssertion(args: {
  assertion: Buffer
  publicKeySpki: Buffer
  previousCounter: number
  clientDataHash: Buffer
  app: AppleApp
}): number {
  const object = parse('format', () => decodeCbor(args.assertion))
  const signature = field(object, 'signature')
  const authData = field(object, 'authenticatorData')
  assert(Buffer.isBuffer(signature) && Buffer.isBuffer(authData) && authData.length >= 37, 'format')

  const key = createPublicKey({ key: args.publicKeySpki, format: 'der', type: 'spki' })
  const nonce = sha256(authData, args.clientDataHash)
  assert(
    parse('signature', () => verify('sha256', nonce, key, signature)),
    'signature',
  )
  assert(authData.subarray(0, 32).equals(sha256(Buffer.from(args.app.appId))), 'app_id')
  const counter = authData.readUInt32BE(33)
  assert(counter > args.previousCounter, 'counter')
  checkDistribution(authData.subarray(37), args.app)
  return counter
}
