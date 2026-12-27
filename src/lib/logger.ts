import { pseudonymizeAddresses } from './pii'
import { getRequestContext } from './requestContext'

type Level = 'debug' | 'info' | 'warn' | 'error'
type LogFn = (msg: string, data?: unknown) => void

const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const minLevel = process.env.NODE_ENV === 'production' ? LEVELS.warn : LEVELS.debug

export type Logger = Record<Level, LogFn>

const noop: LogFn = () => {}

const MAX_SCRUB_DEPTH = 6

// Error text from RPC libraries often embeds call params, including user
// wallets, so addresses are pseudonymised here rather than at each call site.
// Data args are rebuilt as plain values: whatever console would print of them
// goes through the same scrub.
function scrubArg(arg: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof arg === 'string') return pseudonymizeAddresses(arg)
  if (typeof arg !== 'object' || arg === null) return arg
  if (seen.has(arg)) return '[circular]'
  if (depth >= MAX_SCRUB_DEPTH) return '[nested]'
  // Only the current path is tracked, so an object shared by two branches
  // prints both times and only a real cycle is cut.
  seen.add(arg)
  try {
    return scrubObject(arg, depth, seen)
  } catch {
    // A throwing getter or proxy trap must not make logging throw, and its
    // error text is never printed.
    return '[unreadable]'
  } finally {
    seen.delete(arg)
  }
}

function scrubObject(arg: object, depth: number, seen: WeakSet<object>): unknown {
  if (arg instanceof Error) return scrubError(arg, depth, seen)
  if (arg instanceof Date) return arg
  if (ArrayBuffer.isView(arg)) return `[binary ${arg.byteLength} bytes]`
  if (Array.isArray(arg)) return arg.map((v) => scrubArg(v, depth + 1, seen))
  if (arg instanceof Map) return [...arg.entries()].map((e) => scrubArg(e, depth + 1, seen))
  if (arg instanceof Set) return [...arg.values()].map((v) => scrubArg(v, depth + 1, seen))
  const proto = Object.getPrototypeOf(arg) as unknown
  if (proto !== Object.prototype && proto !== null) return pseudonymizeAddresses(String(arg))
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(arg)) {
    let value: unknown
    try {
      value = (arg as Record<string, unknown>)[key]
    } catch {
      value = '[unreadable]'
    }
    out[pseudonymizeAddresses(key)] = scrubArg(value, depth + 1, seen)
  }
  return out
}

function scrubError(err: Error, depth: number, seen: WeakSet<object>): string {
  const text = pseudonymizeAddresses(err.stack ?? `${err.name}: ${err.message}`)
  if (err.cause === undefined) return text
  const cause = scrubArg(err.cause, depth + 1, seen)
  return `${text}\nCaused by: ${typeof cause === 'string' ? cause : JSON.stringify(cause)}`
}

export function createLogger(namespace: string): Logger {
  const tag = `[${namespace}]`
  const make = (level: Level): LogFn => {
    if (LEVELS[level] < minLevel) return noop
    // Resolved once at creation, like the previous bind(), so test spies
    // installed after module load keep the same semantics.
    const target =
      level === 'warn' ? console.warn : level === 'error' ? console.error : console.log
    return ((...rawArgs: unknown[]) => {
      const args = rawArgs.map((arg) => scrubArg(arg))
      const ctx = getRequestContext()
      if (ctx?.requestId) {
        const ids = ctx.edgeRequestId
          ? `[request_id=${ctx.requestId} edge_request_id=${ctx.edgeRequestId}]`
          : `[request_id=${ctx.requestId}]`
        target.call(console, tag, ids, ...args)
      } else {
        target.call(console, tag, ...args)
      }
    }) as LogFn
  }
  return {
    debug: make('debug'),
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
  }
}
