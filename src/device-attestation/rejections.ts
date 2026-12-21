import { createLogger } from '../lib/logger'
import { deviceGateTotal } from '../lib/metrics'
import { hashWalletAddress } from '../lib/pii'
import { Sentry } from '../lib/sentry'

const log = createLogger('device-attestation')

const WINDOW_MS = 60 * 60 * 1000
const ALERT_AT = 5
const MAX_TRACKED = 10_000

const counts = new Map<string, { count: number; startedAt: number }>()

export function _resetRejectionsForTests(): void {
  counts.clear()
}

export interface Rejection {
  reason: string
  enforced: boolean
  wallet: string | null
  deviceRef: string | null
  ipRef: string | null
}

function prune(now: number): void {
  if (counts.size < MAX_TRACKED) return
  for (const [key, entry] of counts) if (now - entry.startedAt >= WINDOW_MS) counts.delete(key)
  // Still full: a flood of made-up wallets. Start over rather than grow.
  if (counts.size >= MAX_TRACKED) counts.clear()
}

// Every rejection is logged and counted. Sentry hears once per window, when
// one wallet, device or address reaches the threshold.
export function recordRejection(rejection: Rejection, now: number = Date.now()): void {
  const { reason, enforced } = rejection
  const who = {
    wallet: hashWalletAddress(rejection.wallet ?? undefined) ?? null,
    device: rejection.deviceRef,
    ip: rejection.ipRef,
  }
  deviceGateTotal.inc({ outcome: enforced ? 'rejected' : 'would_reject', reason })
  log.warn(JSON.stringify({ event: 'device_gate_rejection', reason, enforced, ...who }))

  prune(now)
  for (const [dimension, value] of Object.entries(who)) {
    if (!value) continue
    const key = `${dimension}:${value}`
    const current = counts.get(key)
    const entry = current && now - current.startedAt < WINDOW_MS ? current : { count: 0, startedAt: now }
    entry.count += 1
    counts.set(key, entry)
    if (entry.count !== ALERT_AT) continue
    Sentry.captureMessage('tucopramp_device_rejections', {
      level: 'warning',
      tags: { event: 'tucopramp_device_rejections', dimension, reason, enforced: String(enforced) },
      extra: who,
    })
  }
}
