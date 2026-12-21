import { createHash } from 'crypto'
import { Router, type Request, type Response } from 'express'
import rateLimit, { type RateLimitRequestHandler } from 'express-rate-limit'
import type { Pool } from 'pg'
import { z } from 'zod'
import { clientIpBucket } from '../lib/clientIp'
import { getDb } from '../lib/db'
import { env } from '../lib/env'
import { setErrorTags } from '../lib/errorReporting'
import { sendError } from '../lib/httpError'
import { deviceGateTotal } from '../lib/metrics'
import { reportLimitsFailure } from '../tucopramp-limits/report'
import { verifyWalletRequest } from '../tucopramp-limits/wallet-signature'
import {
  AttestationError,
  DEVELOPMENT_DISTRIBUTION,
  STORE_DISTRIBUTION,
  verifyAppleAssertion,
  verifyAppleAttestation,
  type AppleApp,
} from './apple'
import { FRESH_SESSION_SECONDS, PUBLIC_CATALOGUE } from './gate'
import { AttestationUnavailableError, verifyPlayIntegrity } from './google'
import { recordRejection } from './rejections'
import { bindingHash, challengeId, issueChallenge, issueSession, pseudonym, readChallenge } from './tokens'

const PREFIX = '/api/tucopramp'
export const CHALLENGE_PATH = `${PREFIX}/device/challenge`
export const SESSION_PATH = `${PREFIX}/device/session`
const SIGNED_SESSION_PATH = '/device/session'
const SESSION_SECONDS = 60 * 60
// Mobile carriers put many people behind one address.
const MINUTE_MS = 60 * 1000
const PER_IP_MINUTE = 30
const CATALOGUE_PER_IP_MINUTE = 120

function perIp(limit: number, skip: () => boolean): RateLimitRequestHandler {
  return rateLimit({
    windowMs: MINUTE_MS,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    skip,
    keyGenerator: (req) => clientIpBucket(req.ip ?? null) ?? 'unknown',
    handler: (_req, res) => sendError(res, 429, 'too_many_requests'),
  })
}

const router = Router()

router.use([CHALLENGE_PATH, SESSION_PATH], perIp(PER_IP_MINUTE, () => env.DEVICE_ATTESTATION_MODE === 'off'))
// These need no session, so they get a ceiling of their own instead.
router.use(
  PUBLIC_CATALOGUE.flatMap((path) => (path.startsWith('/p2p') ? [path] : [path, `/direct${path}`, `/ramp${path}`])).map(
    (path) => `${PREFIX}${path}`,
  ),
  perIp(CATALOGUE_PER_IP_MINUTE, () => env.DEVICE_ATTESTATION_MODE !== 'enforce'),
)

router.post(CHALLENGE_PATH, (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  const secret = env.DEVICE_SESSION_SECRET
  if (env.DEVICE_ATTESTATION_MODE === 'off' || !secret) return res.json({ required: false })
  const { challenge, expiresAt } = issueChallenge(secret, new Date())
  return res.json({ required: true, challenge, expires_at: expiresAt.toISOString() })
})

const base64 = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9+/]+={0,2}$/)

const bodySchema = z.discriminatedUnion('platform', [
  z.object({
    platform: z.literal('android'),
    challenge: z.string().min(1).max(256),
    device_id: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    integrity_token: z.string().min(1).max(16_384),
  }),
  z.object({
    platform: z.literal('ios'),
    challenge: z.string().min(1).max(256),
    // The App Attest key id: a SHA-256 in base64.
    device_id: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
    attestation: base64(32_768).optional(),
    assertion: base64(4_096).optional(),
  }),
])
type SessionBody = z.infer<typeof bodySchema>

function parseBody(raw: unknown): SessionBody | null {
  try {
    return bodySchema.parse(JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : ''))
  } catch {
    return null
  }
}

// True the first time a challenge is used, false ever after.
async function spendChallenge(db: Pool, challenge: string, expiresAt: Date): Promise<boolean> {
  await db.query('DELETE FROM device_attest_challenges WHERE expires_at < now()')
  const { rowCount } = await db.query(
    'INSERT INTO device_attest_challenges (challenge_id, expires_at) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [challengeId(challenge), expiresAt],
  )
  return rowCount === 1
}

async function verifyIos(
  db: Pool,
  body: Extract<SessionBody, { platform: 'ios' }>,
  clientDataHash: Buffer,
  now: Date,
): Promise<void> {
  const allowDevelopment = env.DEVICE_ATTESTATION_APPLE_DEVELOPMENT
  const app: AppleApp = {
    appId: env.DEVICE_ATTESTATION_APPLE_APP_ID,
    allowDevelopment,
    distribution: allowDevelopment ? [...STORE_DISTRIBUTION, DEVELOPMENT_DISTRIBUTION] : STORE_DISTRIBUTION,
  }
  if (body.attestation) {
    const key = verifyAppleAttestation({
      attestation: Buffer.from(body.attestation, 'base64'),
      keyId: Buffer.from(body.device_id, 'base64'),
      clientDataHash,
      app,
      now,
    })
    // A key is attested once. Taking it again would put its counter back.
    const { rowCount } = await db.query(
      `INSERT INTO device_attest_keys (key_id, public_key, environment) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [body.device_id, key.publicKeySpki.toString('base64'), key.environment],
    )
    if (rowCount !== 1) throw new AttestationError('key_already_registered')
    return
  }
  if (!body.assertion) throw new AttestationError('format')
  const { rows } = await db.query<{ public_key: string; counter: string; environment: string }>(
    'SELECT public_key, counter, environment FROM device_attest_keys WHERE key_id = $1',
    [body.device_id],
  )
  const key = rows[0]
  if (!key || (key.environment === 'development' && !app.allowDevelopment)) throw new AttestationError('key_unknown')
  const counter = verifyAppleAssertion({
    assertion: Buffer.from(body.assertion, 'base64'),
    publicKeySpki: Buffer.from(key.public_key, 'base64'),
    previousCounter: Number(key.counter),
    clientDataHash,
    app,
  })
  const { rowCount } = await db.query(
    'UPDATE device_attest_keys SET counter = $2, last_used_at = now() WHERE key_id = $1 AND counter < $2',
    [body.device_id, counter],
  )
  if (rowCount !== 1) throw new AttestationError('counter')
}

// The caller proves two things at once: the wallet, with the same signed
// headers as a P2P call, and a genuine app on a real phone, with what Google
// or Apple says about it.
router.post(SESSION_PATH, async (req: Request, res: Response) => {
  setErrorTags(res, { action: 'device_session' })
  res.setHeader('Cache-Control', 'no-store')
  const mode = env.DEVICE_ATTESTATION_MODE
  const secret = env.DEVICE_SESSION_SECRET
  if (mode === 'off' || !secret) return res.json({ required: false })
  const db = getDb()
  if (!db) return sendError(res, 503, 'device_check_unavailable')

  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
  const body = parseBody(rawBody)
  if (!body) return sendError(res, 400, 'invalid_body')
  const auth = await verifyWalletRequest({
    method: 'POST',
    path: SIGNED_SESSION_PATH,
    headers: (name) => req.header(name),
    bodyHash: createHash('sha256').update(rawBody).digest('hex'),
  })
  if (!auth.ok) return sendError(res, 401, auth.code)

  const now = new Date()
  const deviceRef = pseudonym(secret, 'device', `${body.platform}:${body.device_id}`)
  const ipBucket = clientIpBucket(req.ip ?? null)
  try {
    const challenge = readChallenge(secret, body.challenge, now)
    if (!challenge || !(await spendChallenge(db, body.challenge, challenge.expiresAt))) {
      return sendError(res, 401, 'challenge_invalid')
    }
    const hash = bindingHash({
      challenge: body.challenge,
      wallet: auth.wallet,
      platform: body.platform,
      deviceId: body.device_id,
    })
    if (body.platform === 'ios') {
      await verifyIos(db, body, hash, now)
    } else {
      const serviceAccountJson = env.PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON
      if (!serviceAccountJson) throw new AttestationUnavailableError('service account missing')
      await verifyPlayIntegrity({
        integrityToken: body.integrity_token,
        requestHash: hash.toString('hex'),
        packageName: env.DEVICE_ATTESTATION_ANDROID_PACKAGE,
        serviceAccountJson,
        now,
      })
    }
  } catch (err) {
    if (err instanceof AttestationError) {
      if (err.reason === 'key_unknown') return sendError(res, 401, 'device_key_unknown')
      recordRejection({
        reason: `attestation_${err.reason}`,
        enforced: mode === 'enforce',
        wallet: auth.wallet,
        deviceRef,
        ipRef: ipBucket ? pseudonym(secret, 'ip', ipBucket) : null,
      })
      // The reason stays in our logs: it would only help someone tune a fake.
      return sendError(res, 403, 'device_not_trusted')
    }
    reportLimitsFailure('device_attestation_unavailable', err, { platform: body.platform })
    return sendError(res, 503, 'device_check_unavailable')
  }

  const issuedAt = Math.floor(now.getTime() / 1000)
  const expiresAt = issuedAt + SESSION_SECONDS
  deviceGateTotal.inc({ outcome: 'session_issued', reason: body.platform })
  return res.json({
    required: true,
    session: issueSession(secret, {
      wallet: auth.wallet,
      device: deviceRef,
      platform: body.platform,
      issuedAt,
      expiresAt,
    }),
    // Lengths, not times: a phone's clock can be wrong.
    expires_in: SESSION_SECONDS,
    fresh_for: FRESH_SESSION_SECONDS,
  })
})

export default router
