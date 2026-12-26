import type { Response } from 'express'
import { env } from '../lib/env'
import { sendError } from '../lib/httpError'
import { deviceMissing, deviceMode, devicePassed, deviceSignal } from './signals'
import { readSession } from './tokens'

export const DEVICE_SESSION_HEADER = 'X-TuCOP-Device-Session'
export const DEVICE_CHECK_HEADER = 'X-TuCOP-Device-Check'

// Creating an order needs a session opened this recently.
export const FRESH_SECONDS = 10 * 60

// The same for everybody, so nothing to prove.
export const PUBLIC_CATALOGUE: ReadonlyArray<string> = ['/p2p/limits', '/p2p/banks', '/document-types', '/client-limits']

const ORDER_CREATES: ReadonlyArray<string> = ['/p2p/onramp/orders', '/p2p/offramp/orders']

// Why the app has no session. Anything else counts as absent.
const MARKERS: ReadonlyArray<string> = ['unsupported', 'locked', 'failed']

export interface GateRejection {
  status: number
  code: string
}

// The app waits this long before it asks again, so a check that is down is
// not retried in a loop.
const DEVICE_RETRY_AFTER_SECONDS = '600'

export function sendDeviceRejection(res: Response, rejection: GateRejection): Response {
  if (rejection.status === 503) res.setHeader('Retry-After', DEVICE_RETRY_AFTER_SECONDS)
  return sendError(res, rejection.status, rejection.code)
}

export interface GateRequest {
  method: string
  path: string
  header: (name: string) => string | undefined
  now: Date
}

function markerOf(req: GateRequest): string {
  const value = req.header(DEVICE_CHECK_HEADER)?.trim().toLowerCase()
  return value && MARKERS.includes(value) ? value : 'absent'
}

// Only enforce mode refuses. In monitor mode every call goes through and what
// enforce would have refused is counted.
export function deviceGateFor(req: GateRequest): GateRejection | null {
  const mode = deviceMode()
  const secret = env.DEVICE_SESSION_SECRET
  if (mode === 'off' || !secret) return null
  if (req.method === 'GET' && PUBLIC_CATALOGUE.includes(req.path)) return null
  const enforced = mode === 'enforce'

  const token = req.header(DEVICE_SESSION_HEADER)?.trim()
  if (!token) {
    deviceMissing(markerOf(req), enforced)
    return enforced ? { status: 401, code: 'device_session_required' } : null
  }
  const refuse = (code: string): GateRejection | null => {
    deviceSignal(code, enforced)
    return enforced ? { status: 401, code } : null
  }
  // The app renews these on its own, so they are not worth a report.
  const renew = (code: string): GateRejection | null => {
    deviceMissing(code, enforced)
    return enforced ? { status: 401, code } : null
  }

  const session = token.length <= 2048 ? readSession(secret, token) : null
  if (!session) return refuse('device_session_invalid')
  const wallet = req.header('X-Wallet-Address')?.trim().toLowerCase()
  if (wallet && wallet !== session.wallet) return refuse('device_session_invalid')
  const now = Math.floor(req.now.getTime() / 1000)
  if (session.expiresAt <= now) return renew('device_session_expired')
  if (req.method === 'POST' && ORDER_CREATES.includes(req.path) && session.issuedAt + FRESH_SECONDS <= now) {
    return renew('device_session_stale')
  }
  devicePassed('session')
  return null
}
