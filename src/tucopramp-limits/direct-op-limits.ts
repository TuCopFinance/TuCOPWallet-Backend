import { Router, type Request, type Response } from 'express'
import { env } from '../lib/env'
import { markCaptured, setErrorTags } from '../lib/errorReporting'
import { sendError } from '../lib/httpError'
import { resolveParty } from './party'
import { rampFetch } from './ramp-call'
import { reportLimitsFailure } from './report'

export const DIRECT_OP_LIMITS_PATH = '/api/tucopramp/direct-op-limits'

const TTL_MS = 5 * 60 * 1000
const TIMEOUT_MS = 8000
const PRODUCTS = ['pay', 'withdraw', 'deposit'] as const
const AMOUNT_RE = /^\d{1,12}(\.\d{1,6})?$/
const TIER_RE = /^[a-z_]{1,32}$/

type Product = (typeof PRODUCTS)[number]
interface UsdcMoney {
  amount: string
  asset: 'USDC'
}
interface OperationLimits {
  minimum_per_operation: UsdcMoney
  maximum_per_operation: UsdcMoney
}
export type DirectOpLimits = { tier: string } & Partial<Record<Product, OperationLimits>>

// The per-operation amounts are the same for every party of our consumer,
// so one copy serves everyone; each caller still proves a live session.
let cached: { value: DirectOpLimits; expiresAt: number } | null = null

export function _resetDirectOpLimitsCacheForTests(): void {
  cached = null
}

function readMoney(v: unknown): UsdcMoney | null {
  if (typeof v !== 'object' || v === null) return null
  const { amount, asset } = v as { amount?: unknown; asset?: unknown }
  if (asset !== 'USDC' || typeof amount !== 'string' || !AMOUNT_RE.test(amount)) return null
  return { amount, asset }
}

export function readDirectOpLimits(body: unknown): DirectOpLimits | null {
  if (typeof body !== 'object' || body === null) return null
  const usdc = (body as { usdc?: unknown }).usdc
  if (typeof usdc !== 'object' || usdc === null) return null
  const u = usdc as Record<string, unknown>
  if (typeof u.tier !== 'string' || !TIER_RE.test(u.tier)) return null
  const out: DirectOpLimits = { tier: u.tier }
  for (const product of PRODUCTS) {
    const raw = u[product]
    if (raw === undefined) continue
    if (typeof raw !== 'object' || raw === null) return null
    const r = raw as Record<string, unknown>
    const min = readMoney(r.minimum_per_operation)
    const max = readMoney(r.maximum_per_operation)
    if (!min || !max) return null
    out[product] = { minimum_per_operation: min, maximum_per_operation: max }
  }
  return out
}

const router = Router()

// GET /api/tucopramp/direct-op-limits
//
// Minimum and maximum per operation of pay, withdraw and deposit for our
// consumer, read from TuCOPRamp's GET /direct/limits. The integrator-wide
// day and month usage is left out on purpose.
router.get(DIRECT_OP_LIMITS_PATH, async (req: Request, res: Response) => {
  setErrorTags(res, { action: 'direct_op_limits' })
  res.setHeader('Cache-Control', 'no-store')
  if (!env.TUCOPRAMP_PROXY_ENABLED) return sendError(res, 503, 'proxy_disabled')
  const session = req.header('X-TuCOPRamp-Party-Session')?.trim()
  if (!session) return sendError(res, 401, 'party_session_required')
  const upstream = env.TUCOPRAMP_UPSTREAM_URL
  const consumerKey = env.TUCOPRAMP_CONSUMER_KEY_PROD
  if (!upstream || !consumerKey) return sendError(res, 503, 'proxy_misconfigured')

  try {
    const party = await resolveParty(session, upstream, consumerKey)
    if (party.kind === 'invalid_session') return sendError(res, 401, 'party_session_invalid')
    const now = Date.now()
    if (cached && cached.expiresAt > now) return res.json(cached.value)
    if (party.kind === 'no_party') return sendError(res, 409, 'party_required')

    const up = await rampFetch(
      'direct_op_limits',
      `${upstream.replace(/\/+$/, '')}/direct/limits`,
      { method: 'GET', headers: { 'X-TuCOPRamp-Key': consumerKey, 'X-TuCOPRamp-Party-Session': session } },
      TIMEOUT_MS,
      { primary: true },
    )
    if (up.status === 401) return sendError(res, 401, 'party_session_invalid')
    if (!up.ok) throw new Error(`direct/limits answered ${up.status}`)
    const value = readDirectOpLimits(await up.json())
    if (!value) throw new Error('direct/limits body unreadable')
    cached = { value, expiresAt: now + TTL_MS }
    return res.json(value)
  } catch (err) {
    reportLimitsFailure('tucopramp_direct_op_limits_failed', err, { action: 'direct_op_limits' })
    markCaptured(res)
    return sendError(res, 503, 'direct_op_limits_unavailable')
  }
})

export default router
