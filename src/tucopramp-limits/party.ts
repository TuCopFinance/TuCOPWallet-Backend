import { createHash } from 'crypto'
import { fetchWithTimeout } from '../lib/http'

// Party behind a party session, from TuCOPRamp's GET /direct/sessions/current.
// Cached by a hash of the token (never the token itself) for a few minutes,
// so a quote followed by a payment costs one lookup, not two.
const TTL_MS = 5 * 60 * 1000
const MAX_ENTRIES = 5000
const TIMEOUT_MS = 8000

export type PartyLookup =
  | { kind: 'party'; partyId: string }
  | { kind: 'no_party' }
  | { kind: 'invalid_session' }

const cache = new Map<string, { value: PartyLookup; expiresAt: number }>()

export function _resetPartyCacheForTests(): void {
  cache.clear()
}

export function peekParty(token: string, now: number = Date.now()): PartyLookup | null {
  const hit = cache.get(createHash('sha256').update(token).digest('hex'))
  return hit && hit.expiresAt > now ? hit.value : null
}

export async function resolveParty(
  token: string,
  upstream: string,
  consumerKey: string,
  now: number = Date.now(),
  timeoutMs: number = TIMEOUT_MS,
): Promise<PartyLookup> {
  const cacheKey = createHash('sha256').update(token).digest('hex')
  const hit = cache.get(cacheKey)
  if (hit && hit.expiresAt > now) return hit.value

  const res = await fetchWithTimeout(
    `${upstream.replace(/\/+$/, '')}/direct/sessions/current`,
    {
      method: 'GET',
      headers: { 'X-TuCOPRamp-Key': consumerKey, 'X-TuCOPRamp-Party-Session': token },
    },
    timeoutMs,
  )
  if (res.status === 401) return { kind: 'invalid_session' }
  if (!res.ok) throw new Error(`sessions/current answered ${res.status}`)
  const body = (await res.json()) as { party_id?: unknown; expires_at?: unknown }
  const value: PartyLookup =
    typeof body.party_id === 'string' && body.party_id.length > 0
      ? { kind: 'party', partyId: body.party_id }
      : { kind: 'no_party' }
  // A session without a party gets one the moment POST /direct/parties
  // succeeds, so that answer is not cached.
  if (value.kind === 'party') {
    const sessionEnd = typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : NaN
    const expiresAt = Math.min(now + TTL_MS, Number.isNaN(sessionEnd) ? Infinity : sessionEnd)
    if (cache.size >= MAX_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(cacheKey, { value, expiresAt })
  }
  return value
}
