// Usage: node dist/tucopramp-limits/replay-cli.js [--apply] [--since=ISO] [--after=SEQ]
// Dry run unless --apply. Prints one JSON report with counts and totals only.
import { env } from '../lib/env'
import { getDb } from '../lib/db'
import { eventFeed } from './feed'
import { replayDirectEvents, startOfBogotaMonth } from './replay'

function arg(name: string): string | undefined {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return undefined
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : ''
}

async function main(): Promise<void> {
  const upstream = env.TUCOPRAMP_UPSTREAM_URL
  const key = env.TUCOPRAMP_EVENTS_KEY || env.TUCOPRAMP_CONSUMER_KEY_PROD
  const pool = getDb()
  if (!upstream || !key || !pool) throw new Error('needs the upstream url, an events or consumer key and the database')

  const sinceArg = arg('since')
  const since = sinceArg ? new Date(sinceArg) : startOfBogotaMonth()
  if (Number.isNaN(since.getTime())) throw new Error('--since is not a date')
  const afterArg = arg('after')
  const after = afterArg ? Number(afterArg) : 0
  if (!Number.isInteger(after) || after < 0) throw new Error('--after is not a sequence number')

  try {
    const report = await replayDirectEvents(pool, eventFeed(upstream, key), {
      since,
      after,
      apply: arg('apply') !== undefined,
      enforce: env.RAMP_CLIENT_LIMITS_ENABLED,
    })
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } finally {
    await pool.end()
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`replay failed: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
