import { createLogger } from '../lib/logger'
import { Sentry } from '../lib/sentry'
import type { Pool } from 'pg'

const log = createLogger('tucopramp-limits:dead-letters')

const CATEGORIES: Record<string, string> = {
  '22': 'data_exception',
  '23': 'integrity_violation',
  '42': 'syntax_or_access',
}

// No message is kept: pg messages can quote the offending value (for example
// invalid input syntax for a typed column). Only the SQLSTATE, the names of
// the constraint and column, and a fixed category; for any other error, its
// class name.
export function describeError(err: unknown): string {
  if (typeof err !== 'object' || err === null) return 'unknown'
  const { code, constraint, column } = err as { code?: unknown; constraint?: unknown; column?: unknown }
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    const parts = [code, CATEGORIES[code.slice(0, 2)] ?? 'other']
    if (typeof constraint === 'string') parts.push(`constraint=${constraint}`)
    if (typeof column === 'string') parts.push(`column=${column}`)
    return parts.join(' ')
  }
  return (err as { constructor?: { name?: unknown } }).constructor?.name?.toString() || 'unknown'
}

// Sentry gets the error class or database code only: a raw message can carry
// values from the event or the query.
export function reportSanitized(
  event: string,
  err: unknown,
  tags: Record<string, string> = {},
  extra?: Record<string, unknown>,
): void {
  Sentry.captureMessage(event, { level: 'error', tags: { event, error: describeError(err), ...tags }, extra })
}

// Best effort: a failure here is logged and reported, never thrown, because
// the event has already been acknowledged.
export async function recordDeadLetter(
  db: Pick<Pool, 'query'>,
  entry: { source: 'p2p' | 'direct'; eventId: string; type: string; err: unknown },
): Promise<void> {
  try {
    await db.query(
      `INSERT INTO tucopramp_webhook_dead_letters (source, event_id, type, error)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (source, event_id) DO UPDATE SET error = EXCLUDED.error, received_at = now()`,
      [entry.source, entry.eventId, entry.type, describeError(entry.err)],
    )
  } catch (err) {
    Sentry.captureException(err, {
      tags: { event: 'tucopramp_webhook_dead_letter_failed' },
      extra: { source: entry.source, event_id: entry.eventId, type: entry.type },
    })
    log.error(
      `dead letter not stored for ${entry.source}:${entry.eventId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
}
