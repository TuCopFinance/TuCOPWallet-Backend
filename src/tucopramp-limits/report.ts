import { createLogger } from '../lib/logger'
import { Sentry } from '../lib/sentry'
import { describeError } from './dead-letters'

const log = createLogger('tucopramp-limits:report')

const WINDOW_MS = 10 * 60 * 1000
const lastSent = new Map<string, number>()

// For failures that must not affect the user's call or the webhook receipt:
// every one is logged, but Sentry gets one per event and tags every 10 minutes,
// so a database outage does not flood it.
export function reportLimitsFailure(
  event: string,
  err: unknown,
  tags: Record<string, string> = {},
  now: number = Date.now(),
): void {
  log.warn(`${event} ${JSON.stringify(tags)}: ${describeError(err)}`)
  const key = [event, ...Object.keys(tags).sort().map((k) => `${k}=${tags[k]}`)].join('|')
  const last = lastSent.get(key)
  if (last !== undefined && now - last < WINDOW_MS) return
  lastSent.set(key, now)
  Sentry.captureException(err, { tags: { feature: 'ramp', action: 'client_limits', event, ...tags } })
}

export function _resetReportsForTests(): void {
  lastSent.clear()
}

interface Queryable {
  query(text: string): Promise<unknown>
}

// With the flag off the limits must never cost a webhook its receipt: the
// accounting runs under a savepoint and, if it fails, only it is undone and
// reported. A failing savepoint itself still fails the whole transaction.
export async function accountBestEffort(
  q: Queryable,
  fn: () => Promise<unknown>,
  tags: Record<string, string>,
): Promise<void> {
  await q.query('SAVEPOINT limits_accounting')
  try {
    await fn()
  } catch (err) {
    await q.query('ROLLBACK TO SAVEPOINT limits_accounting')
    reportLimitsFailure('tucopramp_client_limits_accounting_failed', err, tags)
    return
  }
  await q.query('RELEASE SAVEPOINT limits_accounting')
}
