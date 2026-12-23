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
  'api_key_scope_missing',
])

// TuCOP answers api_key_scope_missing only when a key without wallet.write
// sends a write; the body does not name the scope.
export function missingScope(code: string | null): string | null {
  return code === 'api_key_scope_missing' ? 'wallet.write' : null
}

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

export type MoneyOperation = 'quote' | 'payment' | 'withdrawal' | 'deposit' | 'p2p_quote' | 'p2p_order' | 'p2p_order_action'

// The calls that move or price money, from the platform path (without
// /direct or /ramp) or the /p2p path. Reads and everything else are null.
export function moneyOperation(method: string, platformPath: string | null, path: string): MoneyOperation | null {
  if (method !== 'POST') return null
  if (platformPath !== null) {
    if (platformPath === '/quotes') return 'quote'
    if (platformPath === '/payments') return 'payment'
    if (platformPath === '/withdrawals') return 'withdrawal'
    if (platformPath === '/deposits' || /^\/deposits\/[^/]+\/reactivate$/.test(platformPath)) return 'deposit'
    return null
  }
  if (/^\/p2p\/(onramp|offramp)\/quote$/.test(path)) return 'p2p_quote'
  if (/^\/p2p\/(onramp|offramp)\/orders$/.test(path)) return 'p2p_order'
  if (/^\/p2p\/orders\/[^/]+\/[a-z_-]+$/.test(path)) return 'p2p_order_action'
  return null
}

// Proof links carry a bearer signature in their query, so their query never
// reaches a log; exp and sig are masked on any other path too.
export function logSafePath(path: string): string {
  const q = path.indexOf('?')
  if (q === -1) return path
  const bare = path.slice(0, q)
  if (/\/p2p\/proofs(\/|$)/.test(bare)) return bare
  return bare + path.slice(q).replace(/([?&](?:exp|sig)=)[^&#]*/gi, '$1<redacted>')
}
