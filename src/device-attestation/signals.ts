import { env } from '../lib/env'
import { reportUpstreamFailure } from '../lib/errorReporting'
import { createLogger } from '../lib/logger'
import { deviceGateTotal } from '../lib/metrics'

const log = createLogger('device-attestation')

export type DeviceMode = 'off' | 'monitor' | 'enforce'

export function deviceMode(): DeviceMode {
  return env.DEVICE_ATTESTATION_MODE
}

// A failed check: counted, logged with its reason only, and sent to Sentry at
// most once a minute per reason. Never the token, key, device id or nonce.
export function deviceSignal(reason: string, enforced: boolean): void {
  deviceGateTotal.inc({ outcome: enforced ? 'rejected' : 'would_reject', reason })
  log.warn(JSON.stringify({ event: 'device_attestation_failed', reason, enforced }))
  reportUpstreamFailure({
    feature: 'ramp',
    provider: 'device',
    action: 'attestation',
    status: reason,
    level: 'warning',
  })
}

// A call without a session: metric only, because store builds send none on
// every call.
export function deviceMissing(reason: string, enforced: boolean): void {
  deviceGateTotal.inc({ outcome: enforced ? 'rejected' : 'would_reject', reason })
}

// Worth watching but never a reason to refuse on its own.
export function deviceNoted(reason: string): void {
  deviceGateTotal.inc({ outcome: 'noted', reason })
}

export function devicePassed(reason: string): void {
  deviceGateTotal.inc({ outcome: 'passed', reason })
}

export function deviceSessionIssued(platform: 'android' | 'ios'): void {
  deviceGateTotal.inc({ outcome: 'session_issued', reason: platform })
}
