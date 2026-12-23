// Play Integrity standard requests, decoded by Google and judged here:
// https://developer.android.com/google/play/integrity/standard
// https://developer.android.com/google/play/integrity/verdicts
import { createPrivateKey, sign, type KeyObject } from 'crypto'
import { z } from 'zod'
import { fetchWithTimeout } from '../lib/http'
import { AttestationError } from './apple'

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/playintegrity'
const TIMEOUT_MS = 8000
const VERDICT_MAX_AGE_MS = 10 * 60 * 1000
const CLOCK_SKEW_MS = 60 * 1000

// Google could not be asked, or our own credentials failed: nothing is known
// about the device, so this is never reported as a rejection.
export class AttestationUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AttestationUnavailableError'
  }
}

const serviceAccountSchema = z.object({ client_email: z.string().min(1), private_key: z.string().min(1) })

const verdictSchema = z.object({
  tokenPayloadExternal: z.object({
    requestDetails: z.object({
      requestPackageName: z.string().optional(),
      requestHash: z.string().optional(),
      timestampMillis: z.coerce.number().optional(),
    }),
    appIntegrity: z
      .object({ appRecognitionVerdict: z.string().optional(), packageName: z.string().optional() })
      .optional(),
    deviceIntegrity: z.object({ deviceRecognitionVerdict: z.array(z.string()).optional() }).optional(),
  }),
})
type Verdict = z.infer<typeof verdictSchema>['tokenPayloadExternal']

export function judgeVerdict(verdict: Verdict, expected: { packageName: string; requestHash: string; now: Date }): void {
  const { requestDetails, appIntegrity, deviceIntegrity } = verdict
  if (requestDetails.requestPackageName !== expected.packageName) throw new AttestationError('package_name')
  if (requestDetails.requestHash !== expected.requestHash) throw new AttestationError('request_hash')
  const age = expected.now.getTime() - (requestDetails.timestampMillis ?? 0)
  if (age > VERDICT_MAX_AGE_MS || age < -CLOCK_SKEW_MS) throw new AttestationError('expired')
  if (appIntegrity?.appRecognitionVerdict !== 'PLAY_RECOGNIZED') throw new AttestationError('app_not_recognized')
  if (appIntegrity.packageName !== expected.packageName) throw new AttestationError('package_name')
  if (!deviceIntegrity?.deviceRecognitionVerdict?.includes('MEETS_DEVICE_INTEGRITY')) {
    throw new AttestationError('device_integrity')
  }
}

let cachedToken: { value: string; account: string; expiresAt: number } | null = null

export function _resetGoogleTokenForTests(): void {
  cachedToken = null
}

async function postJson(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchWithTimeout(url, init, TIMEOUT_MS)
  } catch {
    throw new AttestationUnavailableError('google unreachable')
  }
}

async function accessToken(serviceAccountJson: string, now: Date): Promise<string> {
  let account: z.infer<typeof serviceAccountSchema>
  let key: KeyObject
  try {
    account = serviceAccountSchema.parse(JSON.parse(serviceAccountJson))
    key = createPrivateKey(account.private_key)
  } catch {
    throw new AttestationUnavailableError('service account unusable')
  }
  if (cachedToken && cachedToken.account === account.client_email && cachedToken.expiresAt > now.getTime()) {
    return cachedToken.value
  }
  const iat = Math.floor(now.getTime() / 1000)
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: account.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat,
    exp: iat + 3600,
  })}`
  const assertion = `${unsigned}.${sign('sha256', Buffer.from(unsigned), key).toString('base64url')}`
  const res = await postJson(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  })
  const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null
  if (!res.ok || typeof body?.access_token !== 'string') {
    throw new AttestationUnavailableError(`google token status ${res.status}`)
  }
  const ttl = typeof body.expires_in === 'number' ? body.expires_in : 0
  cachedToken = {
    value: body.access_token,
    account: account.client_email,
    expiresAt: now.getTime() + (ttl - 60) * 1000,
  }
  return body.access_token
}

export async function verifyPlayIntegrity(args: {
  integrityToken: string
  requestHash: string
  packageName: string
  serviceAccountJson: string
  now: Date
}): Promise<void> {
  const token = await accessToken(args.serviceAccountJson, args.now)
  const res = await postJson(
    `https://playintegrity.googleapis.com/v1/${encodeURIComponent(args.packageName)}:decodeIntegrityToken`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ integrity_token: args.integrityToken }),
    },
  )
  // 400 is Google saying the token itself is not valid. Anything else is about
  // our access, our quota or their service.
  if (res.status === 400) throw new AttestationError('token_invalid')
  if (!res.ok) throw new AttestationUnavailableError(`google decode status ${res.status}`)
  const parsed = verdictSchema.safeParse(await res.json().catch(() => null))
  if (!parsed.success) throw new AttestationUnavailableError('google decode body')
  judgeVerdict(parsed.data.tokenPayloadExternal, args)
}
