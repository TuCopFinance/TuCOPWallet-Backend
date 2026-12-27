import type { Request, Response } from 'express'
import { readSession } from '../device-attestation/tokens'
import { env } from '../lib/env'
import { geoFor, stripControl } from '../lib/geoip'
import { createLogger } from '../lib/logger'
import { emailFromBody, hashId, OTP_SEND_PATH, walletFrom } from './identity-limits'

const log = createLogger('tucopramp:trace')

const OTP_PATHS = [OTP_SEND_PATH, /^\/direct\/sessions\/email-otp\/verify$/]

// Words of the ramp's own routes. Anything else in a path is an id or
// unknown, and is written as :id so no id ever lands in a log line.
const ROUTE_WORDS = new Set([
  'direct', 'p2p', 'sessions', 'current', 'email-otp', 'verify', 'nonce', 'wallet', 'me',
  'parties', 'destinations', 'quotes', 'quote', 'payments', 'withdrawals', 'deposits', 'reactivate',
  'rates', 'limits', 'document-types', 'banks', 'orders', 'onramp', 'offramp', 'cancel', 'proofs',
  'proof-url', 'events', 'consumer', 'consumers', 'users', 'register', 'tx-hash', 'confirm', 'paid',
  'release', 'dispute', 'status', 'receipt',
])

// Path shape without ids, so the line groups by route and carries no ids.
export function rampRouteTemplate(path: string): string {
  return path
    .split('/')
    .map((s, i) => (i === 0 || s === '' || ROUTE_WORDS.has(s) ? s : ':id'))
    .join('/')
}

function userAgentForLog(raw: string | undefined): string | null {
  const ua = raw === undefined ? undefined : stripControl(raw).trim()
  return ua ? ua.slice(0, 120) : null
}

const MARKERS = new Set(['unsupported', 'locked', 'failed'])

export function deviceState(header: (name: string) => string | undefined): string {
  const token = header('X-TuCOP-Device-Session')?.trim()
  if (!token) {
    const marker = header('X-TuCOP-Device-Check')?.trim().toLowerCase()
    return marker && MARKERS.has(marker) ? `absent_${marker}` : 'absent'
  }
  const secret = env.DEVICE_SESSION_SECRET
  if (!secret) return 'unchecked'
  try {
    return token.length <= 2048 && readSession(secret, token) ? 'valid' : 'invalid'
  } catch {
    return 'invalid'
  }
}

const short = (v: string | null | undefined): string | null => (v ? hashId(v).slice(0, 16) : null)

export function traceEnabled(): boolean {
  return process.env.RAMP_REQUEST_TRACE_MODE !== 'off'
}

// One line per /api/tucopramp call, written when the answer is sent. Every
// identity is a salted hash; `chain` ties the calls of one actor together
// (party session, then device, then wallet, then IP, the first one present).
export function traceRampRequest(req: Request, res: Response, prefix: string, startedAt: number): void {
  const rawPath = (req.originalUrl.split('?')[0] ?? '').toLowerCase()
  const path = rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) || '/' : rawPath
  const header = (name: string): string | undefined => req.header(name)
  const partySession = header('X-TuCOPRamp-Party-Session')?.trim() || null
  const deviceToken = header('X-TuCOP-Device-Session')?.trim() || null
  const wallet = walletFrom(header)
  const ip = req.ip ?? null
  let emailDomain: string | null = null
  if (req.method === 'POST' && OTP_PATHS.some((re) => re.test(path)) && Buffer.isBuffer(req.body)) {
    const email = emailFromBody(req.body)
    emailDomain = email ? email.slice(email.indexOf('@') + 1) : null
  }
  const deviceId = (() => {
    const secret = env.DEVICE_SESSION_SECRET
    if (!deviceToken || !secret || deviceToken.length > 2048) return null
    try {
      return readSession(secret, deviceToken)?.device ?? null
    } catch {
      return null
    }
  })()
  const geo = geoFor(ip)
  log.warn(
    JSON.stringify({
      event: 'ramp_request',
      request_id: (res.locals.requestId as string | undefined) ?? null,
      edge_request_id: (res.locals.edgeRequestId as string | undefined) ?? null,
      method: req.method,
      route: rampRouteTemplate(path),
      status: res.statusCode,
      error_code: ((res.locals.errorTags as Record<string, string> | undefined)?.error_code as string | undefined) ?? null,
      ms: Date.now() - startedAt,
      device: deviceState(header),
      party_session: partySession !== null,
      chain: short(partySession ?? deviceId ?? wallet ?? ip),
      wallet: short(wallet),
      ip: short(ip),
      email_domain: short(emailDomain),
      country: geo.country,
      asn: geo.asn,
      asn_org: geo.asnOrg,
      ua: userAgentForLog(header('User-Agent')),
    }),
  )
}
