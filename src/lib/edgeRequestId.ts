import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { env } from './env'

export const EDGE_REQUEST_ID_HEADER = 'x-edge-request-id'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const REFRESH_MS = 60_000

export function isStrictUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}

let hops = new Set<string>()
let lastResolve = 0
let resolving = false

const normalize = (addr: string): string => (addr.startsWith('::ffff:') ? addr.slice(7) : addr)

// The edge proxy's address can change when its container restarts, so the
// configured names are resolved again every minute. Until the first answer
// nothing is trusted.
function refreshHops(now: number): void {
  const configured = env.EDGE_PROXY_HOST?.trim()
  if (!configured || resolving || now - lastResolve < REFRESH_MS) return
  lastResolve = now
  resolving = true
  const entries = configured.split(',').map((s) => s.trim()).filter(Boolean)
  Promise.all(
    entries.map(async (e) => (isIP(e) ? [e] : (await lookup(e, { all: true })).map((a) => a.address))),
  )
    .then((lists) => {
      hops = new Set(lists.flat().map(normalize))
    })
    .catch(() => {
      // Keep the last known set.
    })
    .finally(() => {
      resolving = false
    })
}

// The edge id is taken only when the TCP peer is the edge proxy itself, so a
// container on the shared network or a client cannot plant one.
export function edgeRequestIdFrom(header: string | undefined, remoteAddress: string | undefined, now: number = Date.now()): string | null {
  refreshHops(now)
  const value = header?.trim()
  if (!isStrictUuid(value) || !remoteAddress) return null
  return hops.has(normalize(remoteAddress)) ? value.toLowerCase() : null
}

export function _setEdgeHopsForTests(addresses: string[]): void {
  hops = new Set(addresses.map(normalize))
  lastResolve = Number.MAX_SAFE_INTEGER
}
