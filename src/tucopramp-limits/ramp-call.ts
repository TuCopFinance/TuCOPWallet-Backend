import { randomUUID } from 'crypto'
import { isStrictUuid } from '../lib/edgeRequestId'
import { fetchWithTimeout } from '../lib/http'
import { createLogger } from '../lib/logger'
import { tucoprampBackendCallsTotal } from '../lib/metrics'
import { getRequestContext } from '../lib/requestContext'
import { rampRouteTemplate } from './request-trace'

const log = createLogger('tucopramp:call')

export type RampCaller = 'party' | 'direct_op_limits' | 'feed' | 'rates' | 'proof_url'

// TuCOPRamp keeps the X-Request-Id we send when it is a UUID. The call that
// carries the user's own request reuses our id, so both logs share it; any
// other call made while serving that request gets a fresh UUID, because the
// ramp asks for a new value per request.
export function rampRequestId(primary: boolean): string {
  const ours = getRequestContext()?.requestId
  return primary && isStrictUuid(ours) ? ours.toLowerCase() : randomUUID()
}

export interface RampCallInit {
  method: 'GET' | 'POST'
  headers: Record<string, string> | Headers
  redirect?: 'follow' | 'manual' | 'error'
}

// Calls to TuCOPRamp made by this backend itself, outside the proxy. Inside a
// user request the user's public IP goes along (from the request context);
// a background job has no context and sends none. Consumer-level reads such as
// rates and the event feed pass noClientIp: they only fill a shared cache, so
// the ramp must not count them against whichever user triggered the refill.
export async function rampFetch(
  caller: RampCaller,
  url: string,
  init: RampCallInit,
  timeoutMs: number,
  opts: { primary?: boolean; noClientIp?: boolean } = {},
): Promise<Response> {
  const ctx = getRequestContext()
  const headers = new Headers(init.headers)
  const rampId = rampRequestId(opts.primary === true)
  headers.set('X-Request-Id', rampId)
  const clientIp = opts.noClientIp === true ? null : (ctx?.clientIp ?? null)
  if (clientIp) headers.set('X-TuCOPRamp-Client-IP', clientIp)
  else headers.delete('X-TuCOPRamp-Client-IP')
  const startedAt = Date.now()
  let status = 0
  let upstreamId: string | null = null
  try {
    const res = await fetchWithTimeout(url, { method: init.method, headers, redirect: init.redirect }, timeoutMs)
    status = res.status
    upstreamId = res.headers.get('X-Request-Id')
    return res
  } finally {
    const sentIp = clientIp !== null
    tucoprampBackendCallsTotal.inc({
      caller,
      sent_ip: sentIp ? 'yes' : 'no',
      status_class: status === 0 ? 'error' : `${Math.floor(status / 100)}xx`,
    })
    let path = '/'
    try {
      path = new URL(url).pathname
    } catch {
      // Keep the placeholder.
    }
    log.warn(
      JSON.stringify({
        event: 'ramp_call',
        caller,
        method: init.method,
        route: rampRouteTemplate(path),
        status,
        ms: Date.now() - startedAt,
        sent_ip: sentIp,
        request_id: ctx?.requestId ?? null,
        edge_request_id: ctx?.edgeRequestId ?? null,
        ramp_request_id: rampId,
        upstream_request_id: upstreamId,
      }),
    )
  }
}
