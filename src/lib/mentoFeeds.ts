import { parseAbi } from 'viem'
import { getCeloPublicClient } from './celoClient'
import { createLogger } from './logger'

const log = createLogger('lib:mentoFeeds')

// Each rate feed has one reporter and its reports expire after 360 s. Past
// that the Router still quotes a cached price for a while, but the swap
// reverts with "no valid median". Cut a little earlier so a quote has time to
// be signed and sent.
export const MENTO_FEED_MAX_AGE_S = 345

const SORTED_ORACLES = '0xefb84935239dacdecf7c5ba76d8de40b077b7b33' as const
const READ_TIMEOUT_MS = 3_000

// Rate feed of each token Mento prices against USDm. USDm itself has none.
const FEED_OF: Readonly<Record<string, `0x${string}`>> = {
  '0x8a567e2ae79ca692bd748ab832081c45de4041ea': '0x0196d1f4fda21fa442e53eaf18bf31282f6139f1', // COPm, COP/USD
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c': '0xa1a8003936862e7a15092a91898d69fa8bce290c', // USDC/USD
  '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e': '0xe06c10c63377cd098b589c0b90314bfb55751558', // USDT/USD
}

const ORACLES_ABI = parseAbi(['function medianTimestamp(address) view returns (uint256)'])

export function feedsOf(tokens: readonly string[]): `0x${string}`[] {
  const feeds = new Set<`0x${string}`>()
  for (const t of tokens) {
    const feed = FEED_OF[t.toLowerCase()]
    if (feed) feeds.add(feed)
  }
  return [...feeds]
}

async function readTimestamps(feeds: readonly `0x${string}`[]): Promise<bigint[]> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      getCeloPublicClient().multicall({
        contracts: feeds.map((feed) => ({
          address: SORTED_ORACLES,
          abi: ORACLES_ABI,
          functionName: 'medianTimestamp' as const,
          args: [feed] as const,
        })),
        allowFailure: false,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), READ_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// Whether every feed on the route was reported within MENTO_FEED_MAX_AGE_S.
// True when the ages cannot be read: the chain still refuses a stale swap by
// itself, as with the net-flow limit.
export async function mentoFeedsFresh(
  tokens: readonly string[],
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const feeds = feedsOf(tokens)
  if (feeds.length === 0) return true
  try {
    const stamps = await readTimestamps(feeds)
    const oldest = stamps.reduce((min, t) => (t < min ? t : min))
    const age = nowSec - Number(oldest)
    if (age > MENTO_FEED_MAX_AGE_S) {
      log.warn(JSON.stringify({ event: 'mento_feed_stale', ageS: age, maxAgeS: MENTO_FEED_MAX_AGE_S }))
      return false
    }
    return true
  } catch (err) {
    log.warn('mento feed age read failed:', err instanceof Error ? err.message.split('\n')[0] : err)
    return true
  }
}
