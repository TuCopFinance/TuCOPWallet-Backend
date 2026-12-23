const URL_RE = /\bhttps?:\/\/[^\s"'<>]+/gi
const ADDRESS_RE = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g
const SECRET_PARAM_RE =
  /\b((?:api[_-]?key|apikey|access_token|token|secret|key|pk|signature|sig|exp)=)[^&\s"']+/gi
// Provider keys travel as path segments (e.g. /v2/<key>), so any long opaque
// segment is treated as a credential.
const KEY_SEGMENT_RE = /^[A-Za-z0-9_-]{16,}$/

export const REDACTED = '<redacted>'

export function redactUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return redactSecretParams(raw)
  }
  const path = url.pathname
    .split('/')
    .map((seg) => (KEY_SEGMENT_RE.test(seg) && /\d/.test(seg) ? REDACTED : seg))
    .join('/')
    .replace(ADDRESS_RE, '0x<address>')
  const query = url.search ? `?${REDACTED}` : ''
  return `${url.protocol}//${url.host}${path === '/' ? '' : path}${query}`
}

export function redactSecretParams(input: string): string {
  return input.replace(SECRET_PARAM_RE, `$1${REDACTED}`)
}

export function redactAddresses(input: string): string {
  return input.replace(ADDRESS_RE, '0x<address>')
}

export function scrubString(input: string): string {
  return redactAddresses(redactSecretParams(input.replace(URL_RE, (u) => redactUrl(u))))
}

export function scrubDeep<T>(value: T, depth = 0): T {
  if (depth > 6 || value == null) return value
  if (typeof value === 'string') return scrubString(value) as unknown as T
  if (Array.isArray(value)) {
    return value.map((v) => scrubDeep(v, depth + 1)) as unknown as T
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubDeep(v, depth + 1)
    }
    return out as T
  }
  return value
}
