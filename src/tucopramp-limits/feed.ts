import { upstreamErrorCode } from '../lib/tucoprampUpstream'
import { rampFetch } from './ramp-call'
import type { FeedPage, FetchPage } from './replay'

const PAGE_SIZE = 200
const TIMEOUT_MS = 15_000
const MAX_RETRIES = 5

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// GET /events for the on/off-ramp category, after a sequence number.
export function eventFeed(upstream: string, key: string): FetchPage {
  const base = upstream.replace(/\/+$/, '')
  return async (after: number): Promise<FeedPage> => {
    const url = `${base}/events?category=on_off_ramp&limit=${PAGE_SIZE}&after=${after}`
    for (let attempt = 0; ; attempt++) {
      const res = await rampFetch('feed', url, { method: 'GET', headers: { 'X-TuCOPRamp-Key': key } }, TIMEOUT_MS, {
        noClientIp: true,
      })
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
