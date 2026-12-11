import { createLogger } from '../lib/logger'
import { Sentry } from '../lib/sentry'
import type { Pool } from 'pg'

const log = createLogger('tucopramp-limits:dead-letters')

const MAX_ERROR_LENGTH = 300

// The error is reduced to its code and message: pg puts row values in
// `detail`, never in `message`, so no payload or personal data lands here.
function describe(err: unknown): string {
  if (typeof err !== 'object' || err === null) return 'unknown error'
  const code = (err as { code?: unknown }).code
  const message = (err as { message?: unknown }).message
  const text = `${typeof code === 'string' ? `${code} ` : ''}${typeof message === 'string' ? message : ''}`
  return (text.trim() || 'unknown error').slice(0, MAX_ERROR_LENGTH)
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
      [entry.source, entry.eventId, entry.type, describe(entry.err)],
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
