// Reading TuCOPRamp's answers for the signals that matter to this relay as a
// whole, not to the one user who made the call.

const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/
const MAX_ERROR_BODY_BYTES = 64 * 1024
const MAX_USER_AGENT_LENGTH = 300

export function upstreamErrorCode(status: number, body: Buffer | undefined): string | null {
  if (status < 400 || !body || body.length === 0 || body.length > MAX_ERROR_BODY_BYTES) return null
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null) return null
    const code = (parsed as { code?: unknown }).code
    return typeof code === 'string' && CODE_RE.test(code) ? code : null
  } catch {
    return null
  }
}

// A pause TuCOP set on purpose (status page, or a payout method it turned
// off). Nothing was created, and it is not a fault on either side.
export function isServicePaused(status: number, code: string | null): boolean {
  return status === 503 && code === 'service_paused'
}

// Every user gets the same answer to these until someone fixes our key, our
// integrator caps or the client IP we relay.
export const INTEGRATOR_WIDE_CODES: ReadonlySet<string> = new Set([
  'api_key_suspended',
  'integrator_limit_exceeded',
  'client_ip_required',
])

export function warnsClientIpMissing(header: string | null | undefined): boolean {
  if (typeof header !== 'string') return false
  return header.split(',').some((part) => part.trim() === 'client_ip_missing')
}

// Upstream keeps at most 300 characters; anything outside printable ASCII is
// dropped so a header value can never be broken by what the caller sent.
export function clientUserAgent(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, MAX_USER_AGENT_LENGTH)
    .trim()
  return clean.length > 0 ? clean : null
}
