import type { PublicClient } from 'viem'
import {
  createCeloPublicClient,
  getCeloRpcFallbackUrls,
} from './celoClient'
import { createLogger } from './logger'
import { reportUpstreamFailure } from './errorReporting'
import { celoRpcEndpointUsedTotal } from './metrics'
import { redactUrl, scrubString } from './redact'
import { Sentry } from './sentry'

// Shared Celo RPC fallback executor for consumers that need every read to
// survive Cloudflare 1015 / 429s / timeouts against any single endpoint.
//
// Design (mirrors `src/neeru-indexer/rpc.ts` which has been production-proven
// for the Neeru indexer since #19):
//
//   - Endpoints are tried in the canonical order defined by
//     `getCeloRpcFallbackUrls()`. PRIMARY_RPC_URL is tried LAST, not first:
//     see the ordering in celoClient.ts. That is deliberate and load-bearing,
//     because the endpoint configured as "primary" has been observed
//     answering 200 with block=0, which stalled an indexer for three days
//     while every health check looked green. Do not "fix" this by moving it
//     to the front.
//   - Each endpoint has its own consecutive-failure counter per method
//     group (eth_getLogs apart from everything else, because a log range a
//     provider refuses says nothing about its other methods). After
//     `SKIP_AFTER_FAILURES` consecutive failures the endpoint is skipped
//     for that group for `SKIP_DURATION_MS` before being reconsidered. A
//     success at any time resets the counter.
//   - `withFallback` iterates the endpoint list and calls the caller's
//     `invoke(client)` on each until one succeeds. When every endpoint is
//     in its skip window, they are all tried anyway rather than failing
//     without a single attempt.
//
// The tx-indexer backfill consumes this so a long-running scan doesn't die
// on a single provider's rate limit. The Neeru indexer's own copy stays
// intact to avoid churn on the already-shipped indexer; a follow-up can
// migrate it to consume this shared helper.

const log = createLogger('lib:celo-rpc-fallback')

const SKIP_AFTER_FAILURES = 3
const SKIP_DURATION_MS = 5 * 60 * 1000

// Derive a low-cardinality provider name for metrics/spans from a URL so
// per-endpoint outcomes group nicely on Grafana + Sentry without leaking
// full URLs into label values. Unknown URLs fall back to 'other' rather
// than blowing up label cardinality with random hostnames.
export function providerNameFromUrl(url: string): string {
  const lower = url.toLowerCase()
  if (lower.includes('publicnode.com')) return 'publicnode'
  if (lower.includes('alchemy.com')) return 'alchemy'
  if (lower.includes('forno.celo.org')) return 'forno'
  if (lower.includes('blockscout.com')) return 'blockscout'
  if (lower.includes('thirdweb.com')) return 'thirdweb'
  if (lower.includes('ankr.com')) return 'ankr'
  if (lower.includes('drpc.org')) return 'drpc'
  if (lower.includes('celocolombia')) return 'primary'
  return 'other'
}

export interface FallbackExecutor {
  withFallback<T>(
    label: string,
    invoke: (client: PublicClient) => Promise<T>,
  ): Promise<T>
  // Introspection for tests / metrics. Returns endpoints currently in the
  // skip window, keyed by URL.
  getSkippedEndpoints(): ReadonlyArray<{ url: string; skipUntilMs: number }>
}

type MethodGroup = 'logs' | 'other'

function methodGroup(label: string): MethodGroup {
  return /getlogs/i.test(label) ? 'logs' : 'other'
}

export function methodName(label: string): 'getLogs' | 'getBlockNumber' | 'other' {
  if (/getlogs/i.test(label)) return 'getLogs'
  if (/getblocknumber/i.test(label)) return 'getBlockNumber'
  return 'other'
}

const URL_RE = /\b(?:https?|wss?):\/\/\S+/gi
const REASON_MAX = 80

// Short reason for a failed call: the HTTP status or RPC code when the
// error (or its cause) carries one, else the first line of the message.
// viem puts the endpoint URL in its detail lines, so only the first line
// is kept and any URL left in it is masked.
export function failureReason(err: unknown): string {
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth++) {
    const o = cur as { status?: unknown; code?: unknown; cause?: unknown }
    if (typeof o.status === 'number') return `status ${o.status}`
    if (typeof o.code === 'number') return `code ${o.code}`
    cur = o.cause
  }
  const short =
    err && typeof err === 'object' && typeof (err as { shortMessage?: unknown }).shortMessage === 'string'
      ? (err as { shortMessage: string }).shortMessage
      : err instanceof Error
        ? err.message
        : String(err)
  const firstLine = short.split('\n')[0]?.trim() ?? ''
  const name = err instanceof Error ? err.name : typeof err
  const text = scrubString((firstLine === '' ? `${name} with no message` : firstLine).replace(URL_RE, '<url>'))
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX)}...` : text
}

interface SkipState {
  consecutiveFailures: number
  skipUntilMs: number | null
}

interface EndpointState {
  url: string
  client: PublicClient
  skip: Record<MethodGroup, SkipState>
}

export interface CreateExecutorOptions {
  urls?: readonly string[]
  now?: () => number
  clientFactory?: (url: string) => PublicClient
}

export function createCeloFallbackExecutor(
  options: CreateExecutorOptions = {},
): FallbackExecutor {
  const now = options.now ?? (() => Date.now())
  const urls = options.urls ?? getCeloRpcFallbackUrls()
  const factory = options.clientFactory ?? ((url) => createCeloPublicClient({ url }))

  const endpoints: EndpointState[] = urls.map((url) => ({
    url,
    client: factory(url),
    skip: {
      logs: { consecutiveFailures: 0, skipUntilMs: null },
      other: { consecutiveFailures: 0, skipUntilMs: null },
    },
  }))

  // Blockscout's eth-rpc answers eth_getLogs with a Cloudflare challenge
  // page, so it only serves the other methods (receipts above all).
  const withoutBlockscout = endpoints.filter((e) => providerNameFromUrl(e.url) !== 'blockscout')
  const logsEndpoints = withoutBlockscout.length > 0 ? withoutBlockscout : endpoints

  function isSkipped(st: SkipState): boolean {
    if (st.skipUntilMs == null) return false
    if (now() >= st.skipUntilMs) {
      st.skipUntilMs = null
      st.consecutiveFailures = 0
      return false
    }
    return true
  }

  function recordFailure(e: EndpointState, group: MethodGroup, reason: string): void {
    const st = e.skip[group]
    st.consecutiveFailures += 1
    if (st.consecutiveFailures >= SKIP_AFTER_FAILURES && st.skipUntilMs == null) {
      st.skipUntilMs = now() + SKIP_DURATION_MS
      log.warn(
        `endpoint skipped for ${group} calls for ${SKIP_DURATION_MS}ms after ${st.consecutiveFailures} consecutive failures: ${providerNameFromUrl(e.url)} (${reason})`,
      )
    }
  }

  function recordSuccess(e: EndpointState, group: MethodGroup): void {
    e.skip[group].consecutiveFailures = 0
    e.skip[group].skipUntilMs = null
  }

  return {
    async withFallback(label, invoke) {
      const group = methodGroup(label)
      const method = methodName(label)
      const errors: Array<{ url: string; error: string }> = []
      const eligible = group === 'logs' ? logsEndpoints : endpoints
      const live = eligible.filter((e) => !isSkipped(e.skip[group]))
      for (const e of eligible) {
        if (!live.includes(e)) {
          celoRpcEndpointUsedTotal
            .labels({ provider: providerNameFromUrl(e.url), method, outcome: 'skip' })
            .inc()
        }
      }
      // Every endpoint in its skip window: try them all instead of failing
      // without a single attempt.
      const candidates = live.length > 0 ? live : eligible
      for (const e of candidates) {
        const provider = providerNameFromUrl(e.url)
        try {
          // Sentry span per endpoint attempt. Nested spans (e.g. the viem
          // http transport internals) attach as children automatically.
          const result = await Sentry.startSpan(
            {
              name: `rpc.${label}`,
              op: 'http.client',
              attributes: {
                provider,
                url: redactUrl(e.url),
                method: label,
              },
            },
            () => invoke(e.client),
          )
          recordSuccess(e, group)
          celoRpcEndpointUsedTotal
            .labels({ provider, method, outcome: 'ok' })
            .inc()
          return result
        } catch (err) {
          const raw = err instanceof Error ? err.message : String(err)
          const name = err instanceof Error ? err.name : typeof err
          const message = scrubString(raw.trim() === '' ? `${name} with no message` : raw)
          const safeUrl = redactUrl(e.url)
          errors.push({ url: safeUrl, error: message })
          recordFailure(e, group, failureReason(err))
          celoRpcEndpointUsedTotal
            .labels({ provider, method, outcome: 'error' })
            .inc()
          log.warn(`RPC ${label} failed on ${provider} (${safeUrl}): ${message} - falling back`)
        }
      }
      const summary =
        errors.length > 0
          ? errors.map((x) => `${x.url}: ${x.error}`).join(' | ')
          : 'no endpoints configured'
      reportUpstreamFailure({ feature: 'rpc', provider: 'celo_rpc', action: label, level: 'error' })
      throw new Error(`all RPC endpoints failed for ${label} - ${summary}`)
    },
    getSkippedEndpoints() {
      return endpoints
        .map((e) => {
          const until = [e.skip.logs.skipUntilMs, e.skip.other.skipUntilMs].filter(
            (v): v is number => v != null,
          )
          return until.length > 0 ? { url: e.url, skipUntilMs: Math.max(...until) } : null
        })
        .filter((v): v is { url: string; skipUntilMs: number } => v !== null)
    },
  }
}

// Process-wide singleton so every consumer (the tick worker AND every
// per-address backfill loop) shares ONE endpoint skip state. Without this
// each backfill creates a fresh executor whose alchemy/forno counters
// start at zero, so 43+ concurrent backfills each pay the "3 initial
// failures then skip" cost independently, measured in prod on
// 2026-08-08 (deploy 70352169) as ~130 wasted alchemy roundtrips over
// 60s of boot burst. Sharing the executor collapses that to a single
// skip cycle per endpoint chain-wide.
let sharedExecutor: FallbackExecutor | null = null

export function getSharedCeloFallbackExecutor(): FallbackExecutor {
  if (!sharedExecutor) sharedExecutor = createCeloFallbackExecutor()
  return sharedExecutor
}

export function _resetSharedCeloFallbackExecutorForTests(): void {
  sharedExecutor = null
}
