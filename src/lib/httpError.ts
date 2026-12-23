import type { Response } from 'express'
import { getRequestId } from './requestContext'

export type ErrorCategory =
  | 'validation'
  | 'auth'
  | 'not_found'
  | 'conflict'
  | 'limit'
  | 'rate_limited'
  | 'unavailable'
  | 'upstream'
  | 'internal'

export interface ErrorEnvelope {
  error: string
  code: string
  category: ErrorCategory
  retryable: boolean
  request_id?: string
  [extra: string]: unknown
}

export interface HttpErrorOptions {
  category?: ErrorCategory
  retryable?: boolean
  message?: string
  extra?: Record<string, unknown>
}

export class HttpError extends Error {
  readonly status: number
  readonly code: string
  readonly category: ErrorCategory
  readonly retryable: boolean
  readonly extra: Record<string, unknown>

  constructor(status: number, code: string, options: HttpErrorOptions = {}) {
    super(options.message ?? code)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.category = options.category ?? categoryForStatus(status)
    this.retryable = options.retryable ?? retryableForStatus(status)
    this.extra = options.extra ?? {}
  }
}

export function categoryForStatus(status: number): ErrorCategory {
  if (status === 401 || status === 403) return 'auth'
  if (status === 404 || status === 410) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 429) return 'rate_limited'
  if (status === 502 || status === 504) return 'upstream'
  if (status === 503) return 'unavailable'
  if (status >= 500) return 'internal'
  return 'validation'
}

export function retryableForStatus(status: number): boolean {
  return status === 429 || status === 503
}

// Prefer the id the middleware stored on res.locals: it survives code paths
// that run outside the async context (e.g. 'finish' listeners).
export function requestIdFor(res: Response): string | undefined {
  const fromLocals = res.locals?.requestId
  return typeof fromLocals === 'string' ? fromLocals : getRequestId()
}

export function errorEnvelope(
  res: Response,
  status: number,
  code: string,
  options: HttpErrorOptions = {},
): ErrorEnvelope {
  const requestId = requestIdFor(res)
  return {
    ...options.extra,
    error: options.message ?? code,
    code,
    category: options.category ?? categoryForStatus(status),
    retryable: options.retryable ?? retryableForStatus(status),
    ...(requestId ? { request_id: requestId } : {}),
  }
}

export function sendError(
  res: Response,
  status: number,
  code: string,
  options: HttpErrorOptions = {},
): Response {
  // Same merge as setErrorTags (errorReporting imports this module, so it is
  // done here directly): the generic 5xx capture tags the event with it.
  res.locals.errorTags = { ...(res.locals.errorTags as Record<string, string> | undefined), error_code: code }
  return res.status(status).json(errorEnvelope(res, status, code, options))
}
