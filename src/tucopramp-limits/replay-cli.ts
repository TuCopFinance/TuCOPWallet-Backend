// Usage: node dist/tucopramp-limits/replay-cli.js [--apply] [--since=ISO] [--after=SEQ]
// Dry run unless --apply. Prints one JSON report with counts and totals only.
import { env } from '../lib/env'
import { fetchWithTimeout } from '../lib/http'
import { getDb } from '../lib/db'
import { upstreamErrorCode } from '../lib/tucoprampUpstream'
import { replayDirectEvents, startOfBogotaMonth, type FeedPage } from './replay'

const PAGE_SIZE = 200
const TIMEOUT_MS = 15_000
const MAX_RETRIES = 5

function arg(name: string): string | undefined {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return undefined
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : ''
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function feed(upstream: string, key: string) {
  const base = upstream.replace(/\/+$/, '')
  return async (after: number): Promise<FeedPage> => {
    const url = `${base}/events?category=on_off_ramp&limit=${PAGE_SIZE}&after=${after}`
    for (let attempt = 0; ; attempt++) {
      const res = await fetchWithTimeout(url, { method: 'GET', headers: { 'X-TuCOPRamp-Key': key } }, TIMEOUT_MS)
      if (res.status === 429 && attempt < MAX_RETRIES) {
        const wait = Number(res.headers.get('retry-after'))
        await sleep(Number.isFinite(wait) && wait > 0 ? wait * 1000 : 2000 * (attempt + 1))
        continue
      }
      if (!res.ok) {
        const code = upstreamErrorCode(res.status, Buffer.from(await res.arrayBuffer()))
        throw new Error(`events answered ${res.status}${code ? ` ${code}` : ''}`)
      }
      return (await res.json()) as FeedPage
    }
  }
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
    const report = await replayDirectEvents(pool, feed(upstream, key), {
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
