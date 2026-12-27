import { parseAbi } from 'viem'
import { getCeloPublicClient } from './celoClient'
import { createLogger } from './logger'

const log = createLogger('lib:mentoMarket')

// Mento's view of the COP/USD feed the COPm pool prices from, and the
// breaker that refuses oracle reports outside FX market hours (fixed UTC
// schedule, accepts future timestamps).
const ORACLE_ADAPTER = '0xa472fBBF4b890A54381977ac392BdF82EeC4383a' as const
const MARKET_HOURS_BREAKER = '0x0A18B8e7338eF8d6025529257aA5CCd5A14e0DAF' as const
const COPM_RATE_FEED = '0x0196D1F4FdA21fA442e53EaF18Bf31282F6139F1' as const
const ADAPTER_ABI = parseAbi([
  'function getRate(address) view returns ((uint256 numerator, uint256 denominator, uint8 tradingMode, bool isRecent, bool isFXMarketOpen))',
])
const BREAKER_ABI = parseAbi(['function isFXMarketOpen(uint256) view returns (bool)'])
const TTL_MS = 60_000
const HOUR = 3600
// Longest closure the schedule allows is 75 h.
const MAX_SEARCH_HOURS = 96
const STEP_HOURS = 6

export interface MentoCopmState {
  open: boolean | null
  // Earliest time the FX schedule allows a new COP/USD report, ISO; the pool
  // reopens on the first report after it. null when open or unknown.
  nextOpenAt: string | null
}

// USD per COP = numerator / denominator.
export interface CopUsdRate {
  numerator: bigint
  denominator: bigint
}

let cached: { state: MentoCopmState; at: number } | null = null
let refreshing: Promise<void> | null = null
let cachedRate: { rate: CopUsdRate; at: number } | null = null

export function _resetMentoMarketForTests(): void {
  cached = null
  refreshing = null
  cachedRate = null
}

function readRate() {
  return getCeloPublicClient().readContract({
    address: ORACLE_ADAPTER,
    abi: ADAPTER_ABI,
    functionName: 'getRate',
    args: [COPM_RATE_FEED],
  })
}

// Last COP/USD report, also outside market hours. The official rate sits
// several points from what COPm trades at: a sanity band only, never the
// reference a loss is measured against.
export async function copUsdRate(now: number = Date.now()): Promise<CopUsdRate | null> {
  if (cachedRate && now - cachedRate.at < TTL_MS) return cachedRate.rate
  try {
    const { numerator, denominator } = await readRate()
    if (numerator <= 0n || denominator <= 0n) return null
    cachedRate = { rate: { numerator, denominator }, at: now }
    return cachedRate.rate
  } catch (err) {
    log.warn('COP/USD rate read failed:', err instanceof Error ? err.message.split('\n')[0] : err)
    return null
  }
}

async function scheduleOpen(ts: number): Promise<boolean> {
  return getCeloPublicClient().readContract({
    address: MARKET_HOURS_BREAKER,
    abi: BREAKER_ABI,
    functionName: 'isFXMarketOpen',
    args: [BigInt(ts)],
  })
}

async function nextScheduledOpen(fromTs: number): Promise<number | null> {
  let closedAt = fromTs
  let openAt: number | null = null
  for (let h = STEP_HOURS; h <= MAX_SEARCH_HOURS; h += STEP_HOURS) {
    const t = fromTs + h * HOUR
    if (await scheduleOpen(t)) {
      openAt = t
      break
    }
    closedAt = t
  }
  if (openAt === null) return null
  while (openAt - closedAt > 1) {
    const mid = Math.floor((closedAt + openAt) / 2)
    if (await scheduleOpen(mid)) openAt = mid
    else closedAt = mid
  }
  return openAt
}

async function readState(now: number): Promise<MentoCopmState> {
  let state: MentoCopmState
  try {
    const rate = await readRate()
    const open = rate.tradingMode === 0 && rate.isRecent && rate.isFXMarketOpen
    let nextOpenAt: string | null = null
    if (!open && !rate.isFXMarketOpen) {
      const ts = await nextScheduledOpen(Math.floor(now / 1000))
      nextOpenAt = ts === null ? null : new Date(ts * 1000).toISOString()
    }
    state = { open, nextOpenAt }
  } catch (err) {
    log.warn('mento COPm state read failed:', err instanceof Error ? err.message.split('\n')[0] : err)
    state = { open: null, nextOpenAt: null }
  }
  return state
}

// Informational only, never a reason to refuse: Mento prices COPm when the
// feed is recent, the FX schedule is open and no breaker tripped. Read off
// the request path: a quote gets the last known state (unknown until the
// first read lands) and a stale one starts a refresh.
export function mentoCopmState(now: number = Date.now()): MentoCopmState {
  if ((!cached || now - cached.at >= TTL_MS) && !refreshing) {
    refreshing = readState(now)
      .then((state) => {
        cached = { state, at: now }
      })
      .finally(() => {
        refreshing = null
      })
  }
  return cached?.state ?? { open: null, nextOpenAt: null }
}

export function _mentoRefreshForTests(): Promise<void> | null {
  return refreshing
}
