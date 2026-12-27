import * as Sentry from '@sentry/node'
import type { Breadcrumb, ErrorEvent, Event, EventHint } from '@sentry/node'
import { readSentryEnv, type SentryEnv } from './env'
import { createLogger } from './logger'
import { redactUrl, scrubDeep, scrubString } from './redact'

const log = createLogger('lib:sentry')

let initialized = false

// URLs where the SDK should NOT create a session / transaction. Railway
// probes /health and /ready every few seconds; without this filter the
// session data (release health dashboard) is 99%+ health-probe noise and
// any actual user session gets buried. /metrics is similar: Prometheus
// scrape endpoint hit by external monitors, not user traffic.
const PROBE_ROUTES = new Set(['/health', '/api/health', '/ready', '/api/ready', '/metrics'])

const DEFAULT_TRACES_SAMPLE_RATE = 0.02
const DEFAULT_RPC_TRACES_SAMPLE_RATE = 0
const DEFAULT_TIMEOUT_SAMPLE_RATE = 0.1

// Upstream provider errors carry a `.provider` + `.status` tag so Sentry
// fingerprints them into per-provider groups (cmc_500, coingecko_429,
// squid_502, forno_1015) instead of merging into one giant "fetch failed"
// issue. Producers set the fields via `attachUpstreamMeta` below.
interface UpstreamError extends Error {
  provider?: string
  status?: number | string
  code?: string
}

// Attach provider + status to an error before rethrowing so `beforeSend`
// can fingerprint it. Producers (priceProviders, squid, blockscout, ...)
// call this on the caught upstream error path.
export function attachUpstreamMeta<E extends Error>(
  err: E,
  provider: string,
  status: number | string | undefined,
): E {
  const e = err as UpstreamError
  e.provider = provider
  if (status !== undefined) e.status = status
  return err
}

export type DeployTarget = 'railway' | 'vps' | 'local'

export function resolveRelease(e: Partial<SentryEnv>): string | undefined {
  return e.GIT_SHA || e.RAILWAY_GIT_COMMIT_SHA || undefined
}

export function resolveDeployTarget(e: Partial<SentryEnv>): DeployTarget {
  if (e.DEPLOY_TARGET) return e.DEPLOY_TARGET
  if (e.RAILWAY_ENVIRONMENT) return 'railway'
  return e.NODE_ENV === 'production' ? 'vps' : 'local'
}

function isTimeoutLike(err: UpstreamError | undefined): boolean {
  const name = err?.name ?? ''
  return name === 'AbortError' || name === 'TimeoutError' || err?.code === 'ECONNRESET'
}

export function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb {
  if (crumb.message) crumb.message = scrubString(crumb.message)
  if (crumb.data) crumb.data = scrubDeep(crumb.data)
  return crumb
}

// Request bodies carry identity data (documents, names, other people's
// details on ramp orders), and headers carry wallet signatures and session
// tokens, so neither leaves the process. Only these headers are kept.
const KEPT_REQUEST_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'content-length',
  'content-type',
  'host',
  'user-agent',
  'via',
  'x-forwarded-host',
  'x-forwarded-proto',
])

function keptHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (KEPT_REQUEST_HEADERS.has(name.toLowerCase())) out[name] = value
  }
  return out
}

export function scrubEvent<T extends Event>(event: T): T {
  if (event.request) {
    delete event.request.query_string
    delete event.request.cookies
    delete event.request.data
    if (event.request.headers) event.request.headers = keptHeaders(event.request.headers)
    if (event.request.url) event.request.url = redactUrl(event.request.url)
  }
  if (event.message) event.message = scrubString(event.message)
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = scrubString(ex.value)
  }
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb)
  if (event.extra) event.extra = scrubDeep(event.extra)
  if (event.contexts) event.contexts = scrubDeep(event.contexts)
  if (event.tags) event.tags = scrubDeep(event.tags)
  for (const span of event.spans ?? []) {
    if (span.data) span.data = scrubDeep(span.data)
    if (span.description) span.description = scrubString(span.description)
  }
  return event
}

export function makeBeforeSend(
  timeoutSampleRate: number,
  random: () => number = Math.random,
): (event: ErrorEvent, hint: EventHint) => ErrorEvent | null {
  return (event, hint) => {
    const err = hint?.originalException as UpstreamError | undefined
    if (isTimeoutLike(err)) {
      // Fallback tiers usually absorb these, but a provider that times out
      // persistently must still show up, so keep a sample instead of none.
      if (random() >= timeoutSampleRate) return null
      event.tags = { ...event.tags, 'error.kind': 'timeout' }
      event.fingerprint = ['upstream', err?.provider ?? 'unknown', 'timeout']
    } else if (err?.provider && err?.status !== undefined) {
      event.fingerprint = ['upstream', err.provider, String(err.status)]
    }
    return scrubEvent(event)
  }
}

interface SamplingInput {
  name?: string
  parentSampled?: boolean
}

export function makeTracesSampler(
  rate: number,
  rpcRate: number,
): (ctx: SamplingInput) => number | boolean {
  return (ctx) => {
    if (typeof ctx.parentSampled === 'boolean') return ctx.parentSampled
    if (ctx.name?.startsWith('rpc.')) return rpcRate
    return rate
  }
}

// Initialise Sentry exactly once at process boot. No-op when SENTRY_DSN is
// unset, so dev / local runs do not need a real Sentry project.
//
// Called from src/server.ts BEFORE any Express middleware is registered so
// the SDK can patch http and async-context hooks for full request tracing.
export function initSentry(): void {
  if (initialized) return
  const e = readSentryEnv()
  if (!e.SENTRY_DSN) {
    log.info('SENTRY_DSN not set; Sentry disabled')
    initialized = true
    return
  }

  const host = resolveDeployTarget(e)
  Sentry.init({
    dsn: e.SENTRY_DSN,
    environment: e.NODE_ENV ?? 'development',
    release: resolveRelease(e),
    initialScope: { tags: { host } },
    tracesSampler: makeTracesSampler(
      e.SENTRY_TRACES_SAMPLE_RATE ?? DEFAULT_TRACES_SAMPLE_RATE,
      e.SENTRY_RPC_TRACES_SAMPLE_RATE ?? DEFAULT_RPC_TRACES_SAMPLE_RATE,
    ),
    integrations: [
      // Skip session + transaction creation on Railway health probes so
      // /health, /ready, /metrics do not saturate release-health
      // dashboards or push up transaction volume.
      Sentry.httpIntegration({
        maxIncomingRequestBodySize: 'none',
        ignoreIncomingRequests: (url: string): boolean => {
          try {
            const path = new URL(url, 'http://x').pathname
            return PROBE_ROUTES.has(path)
          } catch {
            return false
          }
        },
      }),
    ],
    beforeSend: makeBeforeSend(e.SENTRY_TIMEOUT_SAMPLE_RATE ?? DEFAULT_TIMEOUT_SAMPLE_RATE),
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeBreadcrumb: (crumb: Breadcrumb) => scrubBreadcrumb(crumb),
  })
  initialized = true
  log.info(`Sentry initialized (environment=${e.NODE_ENV ?? 'development'}, host=${host})`)
}

// Re-export the namespace so callers can use `import { Sentry } from
// './lib/sentry'` and call `Sentry.captureException(err)` etc. The
// Sentry SDK no-ops gracefully when not initialized.
export { Sentry }

export function _resetSentryForTests(): void {
  initialized = false
}
