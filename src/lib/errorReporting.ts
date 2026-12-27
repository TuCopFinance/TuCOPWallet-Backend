import { randomUUID } from 'crypto'
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express'
import { publicClientIp } from './clientIp'
import { EDGE_REQUEST_ID_HEADER, edgeRequestIdFrom } from './edgeRequestId'
import { errorEnvelope, HttpError, requestIdFor } from './httpError'
import { createLogger } from './logger'
import { redactAddresses, scrubString } from './redact'
import { type RequestContext, runWithRequestContext } from './requestContext'
import { Sentry } from './sentry'

const log = createLogger('lib:errors')

export const REQUEST_ID_HEADER = 'x-request-id'
const SANE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/

export function resolveRequestId(incoming: string | undefined): string {
  const candidate = incoming?.trim()
  return candidate && SANE_REQUEST_ID.test(candidate) ? candidate : randomUUID()
}

// The app's own id wins; the edge proxy's id stands in only when the app sent
// none, and is kept on its own either way so both logs can be joined.
export const requestIdMiddleware: RequestHandler = (req, res, next) => {
  const appId = req.header(REQUEST_ID_HEADER)?.trim()
  const edgeRequestId = edgeRequestIdFrom(req.header(EDGE_REQUEST_ID_HEADER), req.socket?.remoteAddress)
  const requestId = appId && SANE_REQUEST_ID.test(appId) ? appId : (edgeRequestId ?? randomUUID())
  res.locals.requestId = requestId
  if (edgeRequestId) res.locals.edgeRequestId = edgeRequestId
  res.setHeader(REQUEST_ID_HEADER, requestId)
  Sentry.getIsolationScope().setTag('request_id', requestId)
  if (edgeRequestId) Sentry.getIsolationScope().setTag('edge_request_id', edgeRequestId)
  const ctx: RequestContext = {
    requestId,
    ...(edgeRequestId ? { edgeRequestId } : {}),
    clientIp: publicClientIp(req.ip),
  }
  res.locals.requestContext = ctx
  runWithRequestContext(ctx, () => next())
}

// Body parsers resume the chain from stream callbacks that run outside the
// async context opened above, so handlers after them would lose the id.
export const restoreRequestContext: RequestHandler = (_req, res, next) => {
  const ctx = res.locals.requestContext as RequestContext | undefined
  if (ctx) return runWithRequestContext(ctx, () => next())
  const requestId = res.locals.requestId
  if (typeof requestId !== 'string') return next()
  runWithRequestContext({ requestId }, () => next())
}

export interface ErrorTags {
  feature?: string
  provider?: string
  [tag: string]: string | undefined
}

interface RouteTags {
  feature: string
  provider: string
}

const FEATURE_BY_PREFIX: ReadonlyArray<[string, RouteTags]> = [
  ['/api/tucopramp/webhooks', { feature: 'ramp_webhooks', provider: 'ramp' }],
  ['/api/tucopramp', { feature: 'ramp', provider: 'ramp' }],
  ['/health/tucopramp-proxy', { feature: 'ramp', provider: 'ramp' }],
  ['/api/swap', { feature: 'swap', provider: 'squid' }],
  ['/events', { feature: 'subsidies', provider: 'etherscan' }],
  ['/api/v2/', { feature: 'explorer', provider: 'blockscout' }],
  ['/api/wri', { feature: 'wri_relay', provider: 'rpc' }],
  ['/api/tx/', { feature: 'tx_status', provider: 'rpc' }],
  ['/api/prices', { feature: 'prices', provider: 'price_feed' }],
  ['/api/tokens', { feature: 'tokens', provider: 'price_feed' }],
  ['/api/transactions', { feature: 'tx_feed', provider: 'internal' }],
  ['/hooks-api', { feature: 'hooks_api', provider: 'internal' }],
]

export function tagsForPath(path: string): RouteTags {
  for (const [prefix, tags] of FEATURE_BY_PREFIX) {
    if (path.startsWith(prefix)) return tags
  }
  return { feature: 'api', provider: 'internal' }
}

export function setErrorTags(res: Response, tags: ErrorTags): void {
  res.locals.errorTags = { ...(res.locals.errorTags as ErrorTags | undefined), ...tags }
}

// Call where a route already sent its own dedicated Sentry event, so the
// generic 5xx capture below does not add a second one.
export function markCaptured(res: Response): void {
  res.locals.sentryCaptured = true
}

const THROTTLE_MS = 60_000
const lastSentAt = new Map<string, number>()

function shouldSend(key: string, now = Date.now(), windowMs = THROTTLE_MS): boolean {
  const last = lastSentAt.get(key)
  if (last !== undefined && now - last < windowMs) return false
  lastSentAt.set(key, now)
  return true
}

export function _resetErrorReportingForTests(): void {
  lastSentAt.clear()
}

const PROBE_PATHS = new Set(['/health', '/api/health', '/ready', '/api/ready', '/metrics'])

// Low-cardinality route label. Routes registered with an array of paths
// (the ramp proxy) expose an array here, so they collapse to their first
// three path segments.
export function routeLabel(req: Request): string {
  const template: unknown = req.route?.path
  if (typeof template === 'string') return `${req.baseUrl ?? ''}${template}`
  if (template !== undefined) return `${req.path.split('/').slice(0, 4).join('/')}*`
  return redactAddresses(req.path).replace(/0x[0-9a-fA-F]{64}/g, ':hash')
}

export const serverErrorCapture: RequestHandler = (req, res, next) => {
  res.on('finish', () => {
    const status = res.statusCode
    if (status < 500 || res.locals.sentryCaptured) return
    if (PROBE_PATHS.has(req.path)) return
    const route = routeLabel(req)
    if (!shouldSend(`http:${route}:${status}`)) return
    const tags: Record<string, string> = { ...tagsForPath(req.path) }
    for (const [k, v] of Object.entries((res.locals.errorTags as ErrorTags | undefined) ?? {})) {
      if (v !== undefined) tags[k] = v
    }
    const requestId = requestIdFor(res)
    Sentry.captureMessage(`http_${status} ${req.method} ${route}`, {
      level: 'error',
      tags: {
        ...tags,
        route,
        status: String(status),
        ...(requestId ? { request_id: requestId } : {}),
      },
      fingerprint: ['http_5xx', req.method, route, String(status)],
    })
  })
  next()
}

export interface UpstreamFailure {
  feature: string
  provider: string
  action: string
  status?: number | string
  err?: unknown
  requestId?: string
  level?: 'warning' | 'error'
  tags?: Record<string, string>
  // For failures that every user hits alike until someone acts on them.
  windowMs?: number
}

// Upstream failures that the route absorbs (fallback served, partial
// response) never surface as a 5xx, so they need their own event. Throttled
// per feature/provider/action/status because these fire on every request
// while an upstream is down.
export function reportUpstreamFailure(f: UpstreamFailure): void {
  const status = f.status !== undefined ? String(f.status) : 'error'
  if (!shouldSend(`upstream:${f.feature}:${f.provider}:${f.action}:${status}`, Date.now(), f.windowMs)) return
  const detail = f.err instanceof Error ? scrubString(f.err.message).slice(0, 500) : undefined
  Sentry.captureMessage(`upstream_failure ${f.provider} ${f.action}`, {
    level: f.level ?? 'warning',
    tags: {
      feature: f.feature,
      provider: f.provider,
      action: f.action,
      status,
      ...(f.requestId ? { request_id: f.requestId } : {}),
      ...f.tags,
    },
    fingerprint: ['upstream', f.provider, f.action, status],
    ...(detail ? { extra: { detail } } : {}),
  })
}

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'not found' })
}

interface StatusCarrier {
  status?: unknown
  statusCode?: unknown
  type?: unknown
}

function statusOf(err: unknown): number {
  if (err instanceof HttpError) return err.status
  const e = err as StatusCarrier | undefined
  const s = typeof e?.status === 'number' ? e.status : e?.statusCode
  return typeof s === 'number' && s >= 400 && s <= 599 ? s : 500
}

function clientErrorCode(err: unknown, status: number): string {
  const type = (err as StatusCarrier | undefined)?.type
  if (type === 'entity.parse.failed') return 'invalid_json'
  if (type === 'entity.too.large' || status === 413) return 'payload_too_large'
  return `http_${status}`
}

// Last middleware in the chain. Replaces Express's default HTML error page
// so every uncaught error reaches the wallet as JSON with a request id.
export const finalErrorHandler: ErrorRequestHandler = (
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (res.headersSent) {
    next(err)
    return
  }
  const status = statusOf(err)
  if (err instanceof HttpError) {
    if (status >= 500) {
      Sentry.captureException(err)
      markCaptured(res)
    }
    res.status(status).json(
      errorEnvelope(res, status, err.code, {
        category: err.category,
        retryable: err.retryable,
        message: err.message,
        extra: err.extra,
      }),
    )
    return
  }
  if (status >= 500) {
    // The SDK dedupes, so this is a no-op when setupExpressErrorHandler
    // already captured the same error.
    Sentry.captureException(err)
    markCaptured(res)
    log.error(
      `unhandled error: ${err instanceof Error ? scrubString(err.message) : 'non-error thrown'}`,
    )
    res
      .status(500)
      .json(errorEnvelope(res, 500, 'internal_error', { category: 'internal', message: 'internal error' }))
    return
  }
  const code = clientErrorCode(err, status)
  res.status(status).json(errorEnvelope(res, status, code))
}
