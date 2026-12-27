import { createHmac } from 'crypto'
import { readSession } from '../device-attestation/tokens'
import { env } from '../lib/env'
import { createLogger } from '../lib/logger'
import { rampIdentityEventsTotal } from '../lib/metrics'
import { getRedis } from '../lib/redis'
import { isDisposableEmailDomain } from './disposable-domains'

const log = createLogger('tucopramp:identity-limits')

type Scope = 'email' | 'wallet' | 'device' | 'party' | 'global'

interface Rule {
  scope: Scope
  windowSec: number
  max: number
}

interface RouteRules {
  tag: string
  path: RegExp
  event: string
  rules: ReadonlyArray<Rule>
}

const HOUR = 3600
const DAY = 86400

// Real people retry a code a few times; these leave room for that. The
// global rows see identities that rotate (new wallet, new email, new IP).
const ROUTES: ReadonlyArray<RouteRules> = [
  {
    tag: 'otp_send',
    path: /^\/direct\/sessions\/email-otp$/,
    event: 'otp_sent',
    rules: [
      { scope: 'email', windowSec: HOUR, max: 5 },
      { scope: 'email', windowSec: DAY, max: 10 },
      { scope: 'device', windowSec: HOUR, max: 20 },
      { scope: 'global', windowSec: HOUR, max: 300 },
    ],
  },
  {
    tag: 'otp_verify',
    path: /^\/direct\/sessions\/email-otp\/verify$/,
    event: 'otp_verified',
    rules: [{ scope: 'email', windowSec: HOUR, max: 10 }],
  },
  {
    tag: 'party_create',
    path: /^\/direct\/parties$/,
    event: 'party_created',
    rules: [
      { scope: 'wallet', windowSec: DAY, max: 3 },
      { scope: 'device', windowSec: DAY, max: 3 },
      { scope: 'global', windowSec: HOUR, max: 100 },
    ],
  },
  {
    tag: 'p2p_order',
    path: /^\/p2p\/(onramp|offramp)\/orders$/,
    event: 'order_created',
    rules: [{ scope: 'wallet', windowSec: DAY, max: 10 }],
  },
  {
    tag: 'direct_money',
    path: /^\/direct\/(deposits|withdrawals|payments)$/,
    event: 'direct_money_created',
    rules: [{ scope: 'party', windowSec: DAY, max: 20 }],
  },
]

export const OTP_SEND_PATH = /^\/direct\/sessions\/email-otp$/
const REDIS_TIMEOUT_MS = 300
const FAIL_OPEN_LOG_EVERY_MS = 60_000
let lastFailOpenLog = 0

// Each piece has its own switch. Unset means log: count and report what
// would be refused, never refuse. Only an explicit "enforce" refuses.
export type LimitMode = 'off' | 'log' | 'enforce'

function modeOf(name: string): LimitMode {
  const v = process.env[name]
  return v === 'off' || v === 'enforce' ? v : 'log'
}

export const identityMode = (): LimitMode => modeOf('RAMP_IDENTITY_LIMITS_MODE')
export const globalMode = (): LimitMode => modeOf('RAMP_IDENTITY_GLOBAL_MODE')
export const disposableMode = (): LimitMode => modeOf('RAMP_DISPOSABLE_EMAIL_MODE')

// Same mailbox, one key: case, spaces, +tags, and dots on Gmail.
export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase()
  const at = email.lastIndexOf('@')
  if (at <= 0 || at === email.length - 1) return null
  let local = email.slice(0, at)
  let domain = email.slice(at + 1).replace(/\.+$/, '')
  const plus = local.indexOf('+')
  if (plus >= 0) local = local.slice(0, plus)
  if (domain === 'googlemail.com') domain = 'gmail.com'
  if (domain === 'gmail.com') local = local.replace(/\./g, '')
  if (!local || !domain.includes('.')) return null
  return `${local}@${domain}`
}

export function hashId(value: string): string {
  return createHmac('sha256', env.PII_HASH_SALT ?? 'tucop-dev-salt').update(value).digest('hex').slice(0, 32)
}

export function emailFromBody(body: Buffer | undefined): string | null {
  if (!body || body.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'))
    const value = typeof parsed === 'object' && parsed !== null ? (parsed as { email?: unknown }).email : undefined
    return typeof value === 'string' ? normalizeEmail(value) : null
  } catch {
    return null
  }
}

export function walletFrom(header: (name: string) => string | undefined): string | null {
  const w = header('X-Wallet-Address')?.trim().toLowerCase()
  return w && /^0x[0-9a-f]{40}$/.test(w) ? w : null
}

export function deviceFrom(header: (name: string) => string | undefined): string | null {
  const token = header('X-TuCOP-Device-Session')?.trim()
  const secret = env.DEVICE_SESSION_SECRET
  if (!token || !secret || token.length > 2048) return null
  try {
    return readSession(secret, token)?.device ?? null
  } catch {
    return null
  }
}

export interface IdentityRequest {
  method: string
  path: string
  body: Buffer | undefined
  header: (name: string) => string | undefined
  // Party behind the party session as upstream knows it, never the raw header.
  // askUpstream false: answer from what is already known, never wait on upstream.
  partyFor: (sessionToken: string, askUpstream: boolean) => Promise<string | null>
  now: number
}

export type IdentityDecision =
  | { kind: 'allow' }
  | { kind: 'reject'; status: 400; code: 'email_domain_not_allowed' }
  | { kind: 'reject'; status: 429; code: 'identity_rate_limited'; retryAfterSec: number }

function routeFor(method: string, path: string): RouteRules | null {
  if (method !== 'POST') return null
  return ROUTES.find((r) => r.path.test(path)) ?? null
}

async function identityFor(scope: Scope, mode: LimitMode, req: IdentityRequest): Promise<string | null> {
  switch (scope) {
    case 'global':
      return 'all'
    case 'email':
      return emailFromBody(req.body)
    case 'wallet':
      return walletFrom(req.header)
    case 'device':
      return deviceFrom(req.header)
    case 'party': {
      const token = req.header('X-TuCOPRamp-Party-Session')?.trim()
      if (!token) return null
      try {
        return await req.partyFor(token, mode === 'enforce')
      } catch {
        return null
      }
    }
  }
}

function failOpen(reason: string, now: number): IdentityDecision {
  rampIdentityEventsTotal.inc({ event: 'fail_open' })
  if (now - lastFailOpenLog >= FAIL_OPEN_LOG_EVERY_MS) {
    lastFailOpenLog = now
    log.warn(JSON.stringify({ event: 'identity_limits_fail_open', reason }))
  }
  return { kind: 'allow' }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('redis timeout')), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

const reportedWindows = new Set<string>()

function wouldBlock(piece: string, route: string, scope: string, key: string, count: number, max: number, windowSec: number, once?: string): void {
  rampIdentityEventsTotal.inc({ event: 'would_block' })
  if (once !== undefined) {
    if (reportedWindows.has(once)) return
    if (reportedWindows.size >= 5000) reportedWindows.clear()
    reportedWindows.add(once)
  }
  log.warn(JSON.stringify({ event: 'identity_would_block', piece, route, scope, key: key.slice(0, 16), count, max, window_sec: windowSec }))
}

// Runs right before the upstream call: counts and checks in one atomic step
// per key, so concurrent calls at the limit cannot both pass. A refused call
// gives every count back, so hammering while refused never extends the
// window; a call that goes through keeps all its counts, whatever the mode.
// Log mode reports each call past a limit and logs once per key and window.
export async function checkIdentityLimits(req: IdentityRequest): Promise<IdentityDecision> {
  const dMode = disposableMode()
  if (dMode !== 'off' && req.method === 'POST' && OTP_SEND_PATH.test(req.path)) {
    const email = emailFromBody(req.body)
    const domain = email ? email.slice(email.indexOf('@') + 1) : null
    if (domain && isDisposableEmailDomain(domain)) {
      if (dMode === 'enforce') {
        rampIdentityEventsTotal.inc({ event: 'disposable_refused' })
        return { kind: 'reject', status: 400, code: 'email_domain_not_allowed' }
      }
      wouldBlock('disposable_email', 'otp_send', 'email_domain', hashId(domain), 1, 0, 0)
    }
  }

  const iMode = identityMode()
  const gMode = globalMode()
  const route = routeFor(req.method, req.path)
  if (!route) return { kind: 'allow' }

  const keyed: Array<{ rule: Rule; mode: LimitMode; key: string; idHash: string; windowEnd: number }> = []
  for (const rule of route.rules) {
    const mode = rule.scope === 'global' ? gMode : iMode
    if (mode === 'off') continue
    const id = await identityFor(rule.scope, mode, req)
    if (id === null) continue
    const idHash = hashId(id)
    const windowIdx = Math.floor(req.now / 1000 / rule.windowSec)
    keyed.push({
      rule,
      mode,
      idHash,
      key: `ril:v1:${route.tag}:${rule.scope}:${rule.windowSec}:${idHash}:${windowIdx}`,
      windowEnd: (windowIdx + 1) * rule.windowSec,
    })
  }
  if (keyed.length === 0) return { kind: 'allow' }

  const redis = getRedis()
  if (!redis) return failOpen('no_redis', req.now)

  let counts: number[]
  try {
    const multi = redis.multi()
    for (const k of keyed) multi.incr(k.key).expire(k.key, k.rule.windowSec * 2)
    const out = await withTimeout(multi.exec(), REDIS_TIMEOUT_MS)
    if (!out) return failOpen('exec_null', req.now)
    counts = keyed.map((_, i) => {
      const entry = out[i * 2]
      if (!entry || entry[0]) throw entry?.[0] ?? new Error('missing reply')
      return Number(entry[1])
    })
  } catch (err) {
    return failOpen(err instanceof Error ? err.message : 'redis_error', req.now)
  }

  const nowSec = req.now / 1000
  let retryAfterSec = 0
  let over = false
  keyed.forEach((k, i) => {
    const count = counts[i] ?? 0
    if (count <= k.rule.max) return
    over = true
    if (k.mode === 'enforce') {
      retryAfterSec = Math.max(retryAfterSec, Math.ceil(k.windowEnd - nowSec))
      return
    }
    wouldBlock(k.rule.scope === 'global' ? 'global_budget' : 'identity', route.tag, k.rule.scope, k.idHash, count, k.rule.max, k.rule.windowSec, k.key)
  })
  if (!over || retryAfterSec === 0) return { kind: 'allow' }

  rampIdentityEventsTotal.inc({ event: 'limited' })
  try {
    const undo = redis.multi()
    for (const k of keyed) undo.decr(k.key)
    await withTimeout(undo.exec(), REDIS_TIMEOUT_MS)
  } catch {
    // The window still ends; a lost give-back only delays the next call.
  }
  return { kind: 'reject', status: 429, code: 'identity_rate_limited', retryAfterSec: Math.max(1, retryAfterSec) }
}

export function noteIdentityEvent(method: string, path: string, status: number): void {
  if (status < 200 || status >= 300) return
  const route = routeFor(method, path)
  if (route) rampIdentityEventsTotal.inc({ event: route.event })
}

export function _resetIdentityLimitsForTests(): void {
  lastFailOpenLog = 0
  reportedWindows.clear()
}
