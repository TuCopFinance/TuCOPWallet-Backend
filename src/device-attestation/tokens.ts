import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto'

const CHALLENGE_TTL_SECONDS = 5 * 60

export type Platform = 'android' | 'ios'

export interface DeviceSession {
  wallet: string
  device: string
  platform: Platform
  issuedAt: number
  expiresAt: number
}

// Each use of the secret signs under its own label, so one kind of token can
// never pass as another.
function mac(secret: string, label: string, value: string): Buffer {
  return createHmac('sha256', secret).update(`${label}:${value}`).digest()
}

function sealed(secret: string, label: string, body: string): string {
  return `${body}.${mac(secret, label, body).toString('base64url')}`
}

function opened(secret: string, label: string, token: string): string | null {
  const cut = token.lastIndexOf('.')
  if (cut <= 0) return null
  const body = token.slice(0, cut)
  const given = Buffer.from(token.slice(cut + 1), 'base64url')
  const expected = mac(secret, label, body)
  return given.length === expected.length && timingSafeEqual(given, expected) ? body : null
}

export function issueChallenge(secret: string, now: Date): { challenge: string; expiresAt: Date } {
  const exp = Math.floor(now.getTime() / 1000) + CHALLENGE_TTL_SECONDS
  const body = `${exp}.${randomBytes(24).toString('base64url')}`
  return { challenge: sealed(secret, 'challenge', body), expiresAt: new Date(exp * 1000) }
}

export function readChallenge(secret: string, challenge: string, now: Date): { expiresAt: Date } | null {
  const body = opened(secret, 'challenge', challenge)
  const exp = Number(body?.split('.')[0])
  if (!body || !Number.isSafeInteger(exp) || exp * 1000 <= now.getTime()) return null
  return { expiresAt: new Date(exp * 1000) }
}

export function challengeId(challenge: string): string {
  return createHash('sha256').update(challenge).digest('hex')
}

// What Google and Apple sign on the phone. Naming the wallet and the device
// keeps a token obtained for one from opening a session for another.
export function bindingHash(args: { challenge: string; wallet: string; platform: Platform; deviceId: string }): Buffer {
  return createHash('sha256')
    .update(`TuCOPDevice:${args.challenge}:${args.wallet}:${args.platform}:${args.deviceId}`)
    .digest()
}

// Devices and addresses are stored and logged only in this form.
export function pseudonym(secret: string, kind: 'device' | 'ip' | 'party', value: string): string {
  return mac(secret, kind, value).toString('hex').slice(0, 32)
}

export function issueSession(secret: string, session: DeviceSession): string {
  const body = Buffer.from(
    JSON.stringify([session.wallet, session.device, session.platform, session.issuedAt, session.expiresAt]),
  ).toString('base64url')
  return sealed(secret, 'session', body)
}

export function readSession(secret: string, token: string): DeviceSession | null {
  const body = opened(secret, 'session', token)
  if (!body) return null
  const [wallet, device, platform, issuedAt, expiresAt] = JSON.parse(
    Buffer.from(body, 'base64url').toString('utf8'),
  ) as [string, string, Platform, number, number]
  return { wallet, device, platform, issuedAt, expiresAt }
}
