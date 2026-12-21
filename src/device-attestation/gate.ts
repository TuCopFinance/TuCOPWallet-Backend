import type { Pool } from 'pg'
import { clientIpBucket } from '../lib/clientIp'
import { env } from '../lib/env'
import { deviceGateTotal } from '../lib/metrics'
import { reportLimitsFailure } from '../tucopramp-limits/report'
import { closeOrders, confirmOrder, holdOrder, releaseOrder } from './orders'
import { recordRejection } from './rejections'
import { pseudonym, readSession, type DeviceSession } from './tokens'

export const DEVICE_SESSION_HEADER = 'X-TuCOP-Device-Session'
// Creating an order needs a session this recent, so the phone is checked again
// at the moment that matters and not only when the app was opened.
export const FRESH_SESSION_SECONDS = 10 * 60

// Lists that are the same for everybody and that the app shows before the
// person unlocks it, when it cannot sign for a session yet.
export const PUBLIC_CATALOGUE: ReadonlyArray<string> = ['/p2p/limits', '/p2p/banks', '/document-types']
const CREATE_ORDER: ReadonlyArray<string> = ['/p2p/onramp/orders', '/p2p/offramp/orders']

export interface GateRejection {
  status: number
  code: string
  extra?: Record<string, unknown>
  retryAfterSeconds?: number
}

export interface GateRequest {
  method: string
  p2pPath: string | null
  platformPath: string | null
  header: (name: string) => string | undefined
  ip: string | null
  db: Pool | null
  now: Date
}

export interface DeviceGate {
  reject?: GateRejection
  // Exactly once per call that was let through: with what upstream answered,
  // or null when the call never went out.
  settle: (upstream: { status: number; body: Buffer } | null) => Promise<void>
}

const PASS: DeviceGate = { settle: async () => {} }

function parse(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    return null
  }
}

function ordersIn(value: unknown, depth = 0): Array<{ orderId: string; status: string }> {
  if (typeof value !== 'object' || value === null || depth > 3) return []
  if (Array.isArray(value)) return value.flatMap((item) => ordersIn(item, depth + 1))
  const { order_id: orderId, status } = value as { order_id?: unknown; status?: unknown }
  const own = typeof orderId === 'string' && typeof status === 'string' ? [{ orderId, status }] : []
  return [...own, ...Object.values(value).flatMap((item) => ordersIn(item, depth + 1))]
}

function checkSession(req: GateRequest, secret: string, creates: boolean): DeviceSession | GateRejection {
  const token = req.header(DEVICE_SESSION_HEADER)?.trim()
  if (!token) return { status: 401, code: 'device_session_required' }
  const session = readSession(secret, token)
  if (!session) return { status: 401, code: 'device_session_invalid' }
  const nowSec = Math.floor(req.now.getTime() / 1000)
  if (session.expiresAt <= nowSec) return { status: 401, code: 'device_session_expired' }
  // Some calls name no wallet. The ones that act for a wallet do, and the ramp
  // verifies that signature.
  const wallet = req.header('X-Wallet-Address')?.trim().toLowerCase()
  if (wallet && wallet !== session.wallet) return { status: 401, code: 'device_session_invalid' }
  if (creates && nowSec - session.issuedAt > FRESH_SESSION_SECONDS) return { status: 401, code: 'device_session_stale' }
  return session
}

const UNAVAILABLE: GateRejection = { status: 503, code: 'device_check_unavailable' }

export async function deviceGateFor(req: GateRequest): Promise<DeviceGate> {
  const mode = env.DEVICE_ATTESTATION_MODE
  const secret = env.DEVICE_SESSION_SECRET
  if (mode === 'off' || !secret) return PASS
  const enforced = mode === 'enforce'
  const path = req.p2pPath ?? req.platformPath ?? ''
  if (req.method === 'GET' && PUBLIC_CATALOGUE.includes(path)) return PASS

  const creates = req.method === 'POST' && CREATE_ORDER.includes(path)
  const checked = checkSession(req, secret, creates)
  const session = 'code' in checked ? null : checked
  const wallet = session?.wallet ?? req.header('X-Wallet-Address')?.trim().toLowerCase() ?? null
  const deviceRef = session?.device ?? null
  const ipBucket = clientIpBucket(req.ip)
  const ipRef = ipBucket ? pseudonym(secret, 'ip', ipBucket) : null

  const refuse = (rejection: GateRejection): DeviceGate => {
    // An hour passing is not an attack; the app renews and carries on.
    if (rejection.code !== 'device_session_expired' && rejection.code !== 'device_session_stale') {
      recordRejection({ reason: rejection.code, enforced, wallet, deviceRef, ipRef })
    }
    return enforced ? { ...PASS, reject: rejection } : PASS
  }

  if ('code' in checked) {
    const refused = refuse(checked)
    if (refused.reject) return refused
  } else {
    deviceGateTotal.inc({ outcome: 'passed', reason: 'session' })
  }

  const db = req.db
  if (!db) return enforced && creates ? { ...PASS, reject: UNAVAILABLE } : PASS

  const observe = async (upstream: { status: number; body: Buffer }): Promise<void> => {
    if (req.p2pPath && upstream.status >= 200 && upstream.status < 300) await closeOrders(db, ordersIn(parse(upstream.body)))
  }
  const quietly = (work: (upstream: { status: number; body: Buffer } | null) => Promise<void>): DeviceGate => ({
    settle: async (upstream) => {
      try {
        await work(upstream)
      } catch (err) {
        reportLimitsFailure('tucopramp_device_orders_failed', err)
      }
    },
  })

  if (!creates || !wallet) return quietly(async (upstream) => (upstream ? observe(upstream) : undefined))

  try {
    const hold = await holdOrder(
      db,
      { wallet, deviceRef, ipRef },
      {
        perWalletDay: env.P2P_ORDERS_PER_WALLET_DAY,
        perDeviceDay: env.P2P_ORDERS_PER_DEVICE_DAY,
        perIpHour: env.P2P_ORDERS_PER_IP_HOUR,
        open: env.P2P_OPEN_ORDERS_MAX,
      },
      req.header('Idempotency-Key')?.trim() || null,
      req.now,
    )
    if (!hold.ok) {
      return refuse(
        hold.check === 'open_order'
          ? { status: 409, code: 'order_already_open' }
          : {
              status: 429,
              code: 'order_limit_reached',
              extra: { check: hold.check },
              ...(hold.retryAfterSeconds ? { retryAfterSeconds: hold.retryAfterSeconds } : {}),
            },
      )
    }
    return quietly(async (upstream) => {
      const order = upstream && upstream.status >= 200 && upstream.status < 300 ? ordersIn(parse(upstream.body))[0] : undefined
      if (order) return confirmOrder(db, hold.id, order.orderId, order.status)
      // Only a clear refusal frees the place. After a timeout or a 5xx the
      // ramp may have created the order anyway.
      const refused = !upstream || (upstream.status >= 400 && upstream.status < 500 && upstream.status !== 408)
      if (refused && !hold.replay) await releaseOrder(db, hold.id)
    })
  } catch (err) {
    reportLimitsFailure('tucopramp_device_orders_failed', err)
    return enforced ? { ...PASS, reject: UNAVAILABLE } : PASS
  }
}
