export const LAST_GOOD_MAX_AGE_MS = 6 * 60 * 60_000
const LAST_GOOD_MAX_ENTRIES = 1000

interface Entry<T> {
  value: T
  at: number
}

const store = new Map<string, Entry<unknown>>()

export function rememberLastGood<T>(key: string, value: T, now = Date.now()): void {
  store.delete(key)
  store.set(key, { value, at: now })
  while (store.size > LAST_GOOD_MAX_ENTRIES) {
    const oldest = store.keys().next().value
    if (oldest === undefined) break
    store.delete(oldest)
  }
}

export function recallLastGood<T>(key: string, now = Date.now()): T | undefined {
  const entry = store.get(key)
  if (!entry) return undefined
  if (now - entry.at > LAST_GOOD_MAX_AGE_MS) {
    store.delete(key)
    return undefined
  }
  return entry.value as T
}

export function upstreamReason(err: unknown): string {
  const reason = (err as { reason?: unknown } | null)?.reason
  if (typeof reason === 'string' && /^[a-z_]{1,32}$/.test(reason)) return reason
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError' || /timed? ?out/i.test(err.message)) {
      return 'timeout'
    }
    if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket/i.test(err.message)) {
      return 'network'
    }
  }
  return 'error'
}

export function _resetLastGoodForTests(): void {
  store.clear()
}
