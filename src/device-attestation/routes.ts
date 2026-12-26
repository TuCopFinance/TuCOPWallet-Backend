import { createHash } from 'crypto'
import { Router, type Request, type Response } from 'express'
import type { Pool } from 'pg'
import { z } from 'zod'
import { getDb } from '../lib/db'
import { env } from '../lib/env'
import { setErrorTags } from '../lib/errorReporting'
import { sendError } from '../lib/httpError'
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
import { AttestationUnavailableError, verifyPlayIntegrity } from './google'
import { FRESH_SECONDS, sendDeviceRejection } from './gate'
import { purgeDeviceSessionParties } from './party-binding'
import { deviceMode, deviceSessionIssued, deviceSignal } from './signals'
import { bindingHash, challengeId, issueChallenge, issueSession, pseudonym, readChallenge } from './tokens'

const PREFIX = '/api/tucopramp'
export const CHALLENGE_PATH = `${PREFIX}/device/challenge`
export const SESSION_PATH = `${PREFIX}/device/session`
const SIGNED_SESSION_PATH = '/device/session'
export const SESSION_SECONDS = 60 * 60

const router = Router()

function active(): string | null {
  const secret = env.DEVICE_SESSION_SECRET
  return deviceMode() === 'off' || !secret ? null : secret
}

router.post(CHALLENGE_PATH, (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  const secret = active()
  if (!secret) return res.json({ required: false })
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

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex')

// True the first time a challenge is used, false ever after.
async function spendChallenge(db: Pool, challenge: string, expiresAt: Date): Promise<boolean> {
  await db.query('DELETE FROM device_attest_challenges WHERE expires_at < now()')
  await purgeDeviceSessionParties(db)
  const { rowCount } = await db.query(
    'INSERT INTO device_attest_challenges (challenge_ref, expires_at) VALUES ($1, $2) ON CONFLICT DO NOTHING',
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
  const appId = env.DEVICE_ATTESTATION_APPLE_APP_ID
  if (!appId) throw new AttestationUnavailableError('apple app id missing')
  const allowDevelopment = env.DEVICE_ATTESTATION_APPLE_DEVELOPMENT
  const app: AppleApp = {
    appId,
    allowDevelopment,
    distribution: allowDevelopment ? [...STORE_DISTRIBUTION, DEVELOPMENT_DISTRIBUTION] : STORE_DISTRIBUTION,
  }
  const keyRef = sha256Hex(body.device_id)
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
      'INSERT INTO device_attest_keys (key_ref, public_key, environment) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [keyRef, key.publicKeySpki.toString('base64'), key.environment],
    )
    if (rowCount !== 1) throw new AttestationError('key_already_registered')
    return
  }
  if (!body.assertion) throw new AttestationError('format')
  const { rows } = await db.query<{ public_key: string; counter: string; environment: string }>(
    'SELECT public_key, counter, environment FROM device_attest_keys WHERE key_ref = $1',
    [keyRef],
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
    'UPDATE device_attest_keys SET counter = $2, last_used_at = now() WHERE key_ref = $1 AND counter < $2',
    [keyRef, counter],
  )
  if (rowCount !== 1) throw new AttestationError('counter')
}

// The caller proves two things at once: the wallet, with the same signed
// headers as a P2P call, and a genuine app on a real device, with what Google
// or Apple says about it. The answer is the same in report and enforce mode;
// only the proxy gate differs.
router.post(SESSION_PATH, async (req: Request, res: Response) => {
  setErrorTags(res, { feature: 'ramp', action: 'device_session' })
  res.setHeader('Cache-Control', 'no-store')
  const secret = active()
  if (!secret) return res.json({ required: false })
  const enforced = deviceMode() === 'enforce'
  const db = getDb()
  if (!db) return sendDeviceRejection(res, { status: 503, code: 'device_check_unavailable' })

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
      const packageName = env.DEVICE_ATTESTATION_ANDROID_PACKAGE
      if (!serviceAccountJson || !packageName) throw new AttestationUnavailableError('play integrity not configured')
      await verifyPlayIntegrity({
        integrityToken: body.integrity_token,
        requestHash: hash.toString('hex'),
        packageName,
        serviceAccountJson,
        now,
      })
    }
  } catch (err) {
    if (err instanceof AttestationError) {
      if (err.reason === 'key_unknown') return sendError(res, 401, 'device_key_unknown')
      deviceSignal(`attestation_${err.reason}`, enforced)
      // The reason stays in our logs: it would only help someone tune a fake.
      return sendError(res, 403, 'device_not_trusted')
    }
    reportLimitsFailure('device_attestation_unavailable', err, {
      feature: 'ramp',
      action: 'device_session',
      platform: body.platform,
    })
    return sendDeviceRejection(res, { status: 503, code: 'device_check_unavailable' })
  }

  const issuedAt = Math.floor(now.getTime() / 1000)
  const expiresAt = issuedAt + SESSION_SECONDS
  deviceSessionIssued(body.platform)
  return res.json({
    required: true,
    session: issueSession(secret, {
      wallet: auth.wallet,
      device: pseudonym(secret, 'device', `${body.platform}:${body.device_id}`),
      platform: body.platform,
      issuedAt,
      expiresAt,
    }),
    // A length, not a time: a phone's clock can be wrong.
    expires_in: SESSION_SECONDS,
    fresh_for: FRESH_SECONDS,
  })
})

export default router
