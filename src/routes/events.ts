import { Router, Request, Response } from 'express'
import { HEX_ADDRESS_RE, HEX_BYTES32_RE } from '../lib/hex'
import { markCaptured, reportUpstreamFailure, setErrorTags } from '../lib/errorReporting'
import { fetchWithTimeout, redactUpstreamString } from '../lib/http'
import { requestIdFor, sendError } from '../lib/httpError'
import { createLogger } from '../lib/logger'
import { CELO_MAINNET_CHAIN_ID } from '../lib/networks'

const router = Router()
const log = createLogger('routes:events')

const ETHERSCAN_API_URL = 'https://api.etherscan.io/v2/api'

// Decimal block number or the literal `latest`. Forwarded raw to Etherscan
// only after this validates; anything else is rejected at the boundary.
const BLOCK_RE = /^(?:\d{1,12}|latest)$/

// Lowercase 40-hex addresses only. The handler lower-cases incoming addresses
// before lookup, so do NOT add checksummed entries here.
export const ALLOWED_CONTRACTS = new Set<string>([
  '0x947c6db1569edc9fd37b017b791ca0f008ab4946', // ReFi Colombia Subsidies
])

// Answers per validated query (contract + topics + range). The beneficiary
// lives in topic1, so this is effectively per wallet.
const FRESH_MS = 60_000
const STALE_MAX_MS = 6 * 60 * 60_000
const CACHE_MAX = 500
const RETRY_DELAY_MS = 300
const DETAIL_MAX = 200

interface CachedLogs {
  events: unknown[]
  at: number
}

const cache = new Map<string, CachedLogs>()

function remember(key: string, events: unknown[], at: number): void {
  cache.delete(key)
  cache.set(key, { events, at })
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export function _resetEventsCacheForTests(): void {
  cache.clear()
}

export type EtherscanFailureReason =
  | 'rate_limit'
  | 'timeout'
  | 'network'
  | 'http_5xx'
  | 'http_4xx'
  | 'bad_response'
  | 'invalid_key'
  | 'plan_unsupported'
  | 'notok_empty'
  | 'notok_other'

const TRANSIENT = new Set<EtherscanFailureReason>([
  'rate_limit',
  'timeout',
  'network',
  'http_5xx',
  'notok_empty',
])

class EtherscanFailure extends Error {
  attempts = 1
  constructor(
    readonly reason: EtherscanFailureReason,
    readonly detail: string,
  ) {
    super(reason)
  }
}

const EMPTY_RE = /no (?:records|transactions|logs) found/i

function truncate(text: string): string {
  const key = process.env.ETHERSCAN_API_KEY
  const unkeyed = key ? text.split(key).join('<redacted>') : text
  return redactUpstreamString(unkeyed).slice(0, DETAIL_MAX)
}

export function classifyNotOk(message: string, result: unknown): EtherscanFailureReason {
  const text = `${message} ${typeof result === 'string' ? result : ''}`
  if (/rate limit|too many/i.test(text)) return 'rate_limit'
  if (/time ?out|timed out/i.test(text)) return 'timeout'
  if (/api ?key/i.test(text)) return 'invalid_key'
  if (/not supported|upgrade|\bplan\b/i.test(text)) return 'plan_unsupported'
  if (result === undefined || result === null || result === '') return 'notok_empty'
  if (Array.isArray(result) && result.length === 0) return 'notok_empty'
  return 'notok_other'
}

async function fetchLogs(url: string): Promise<unknown[]> {
  let upstream: globalThis.Response
  try {
    upstream = await fetchWithTimeout(url)
  } catch (err) {
    const aborted = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')
    throw new EtherscanFailure(aborted ? 'timeout' : 'network', truncate(err instanceof Error ? err.message : String(err)))
  }
  if (!upstream.ok) {
    const reason = upstream.status === 429 ? 'rate_limit' : upstream.status >= 500 ? 'http_5xx' : 'http_4xx'
    throw new EtherscanFailure(reason, `http ${upstream.status}`)
  }
  let data: { status?: unknown; message?: unknown; result?: unknown }
  try {
    data = (await upstream.json()) as typeof data
  } catch {
    throw new EtherscanFailure('bad_response', 'non-json body')
  }
  const message = typeof data.message === 'string' ? data.message : ''
  if (data.status === '1') return Array.isArray(data.result) ? data.result : []
  const resultText = typeof data.result === 'string' ? data.result : ''
  if (EMPTY_RE.test(message) || EMPTY_RE.test(resultText)) return []
  throw new EtherscanFailure(
    classifyNotOk(message, data.result),
    truncate(`${message}${resultText ? `: ${resultText}` : ''}`),
  )
}

async function fetchLogsWithRetry(url: string): Promise<unknown[]> {
  try {
    return await fetchLogs(url)
  } catch (err) {
    if (!(err instanceof EtherscanFailure) || !TRANSIENT.has(err.reason)) throw err
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    try {
      return await fetchLogs(url)
    } catch (second) {
      if (second instanceof EtherscanFailure) second.attempts = 2
      throw second
    }
  }
}

function firstString(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

router.get('/events', async (req: Request, res: Response) => {
  // Read process.env directly (rather than via the zod-frozen env proxy) so
  // tests can flip the value at runtime; zod already required this at boot.
  const apiKey = process.env.ETHERSCAN_API_KEY
  if (!apiKey) {
    return res.status(503).json({ error: 'etherscan key not configured' })
  }

  // Express may surface query params as string | string[] | ParsedQs. Pick the
  // first string per key; arrays/objects become undefined and fail the regex
  // check below instead of getting coerced to "item1,item2".
  const addressRaw = firstString(req.query.address)
  const topic0 = firstString(req.query.topic0)
  const topic1 = firstString(req.query.topic1)
  const fromBlock = firstString(req.query.fromBlock) ?? '0'
  const toBlock = firstString(req.query.toBlock) ?? 'latest'

  const address = (addressRaw ?? '').toLowerCase()
  if (!HEX_ADDRESS_RE.test(address)) {
    return res.status(400).json({ error: 'invalid address' })
  }
  if (!ALLOWED_CONTRACTS.has(address)) {
    return res.status(403).json({ error: 'contract not allowed' })
  }
  if (topic0 !== undefined && !HEX_BYTES32_RE.test(topic0)) {
    return res.status(400).json({ error: 'invalid topic0' })
  }
  if (topic1 !== undefined && !HEX_BYTES32_RE.test(topic1)) {
    return res.status(400).json({ error: 'invalid topic1' })
  }
  if (!BLOCK_RE.test(fromBlock) || !BLOCK_RE.test(toBlock)) {
    return res.status(400).json({ error: 'invalid block range' })
  }

  const cacheKey = [address, topic0?.toLowerCase() ?? '', topic1?.toLowerCase() ?? '', fromBlock, toBlock].join('|')
  const cached = cache.get(cacheKey)
  const now = Date.now()
  if (cached && now - cached.at < FRESH_MS) {
    return res.json({ events: cached.events })
  }

  const params = new URLSearchParams({
    chainid: String(CELO_MAINNET_CHAIN_ID),
    module: 'logs',
    action: 'getLogs',
    address,
    fromBlock,
    toBlock,
    apikey: apiKey,
  })
  if (topic0) params.set('topic0', topic0)
  if (topic1) params.set('topic1', topic1)
  const url = `${ETHERSCAN_API_URL}?${params.toString()}`

  let failure: EtherscanFailure
  try {
    const events = await fetchLogsWithRetry(url)
    remember(cacheKey, events, now)
    return res.json({ events })
  } catch (err) {
    failure = err instanceof EtherscanFailure ? err : new EtherscanFailure('network', truncate(String(err)))
  }

  const detail = failure.detail
  log.warn(
    JSON.stringify({
      event: 'etherscan_failure',
      reason: failure.reason,
      attempts: failure.attempts,
      detail,
      stale: Boolean(cached && now - cached.at < STALE_MAX_MS),
    }),
  )
  setErrorTags(res, { provider: 'etherscan', reason: failure.reason })
  const usable = cached && now - cached.at < STALE_MAX_MS ? cached : undefined
  reportUpstreamFailure({
    feature: 'subsidies',
    provider: 'etherscan',
    action: 'get_logs',
    status: failure.reason,
    err: new Error(detail),
    requestId: requestIdFor(res),
    level: usable ? 'warning' : 'error',
  })
  if (usable) {
    return res.json({ events: usable.events, stale: true })
  }
  markCaptured(res)
  return sendError(res, 502, 'etherscan_error', {
    message: failure.reason === 'network' || failure.reason === 'timeout' ? 'etherscan unreachable' : 'etherscan error',
    retryable: TRANSIENT.has(failure.reason),
  })
})

export default router
