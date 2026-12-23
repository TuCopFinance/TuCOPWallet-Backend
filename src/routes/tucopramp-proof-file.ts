// GET /api/tucopramp/p2p/orders/:id/proof-file?kind=...
//
// The wallet cannot open TuCOPRamp's short-lived proof link itself (it is
// fetched with our consumer key), so this asks upstream for the link with the
// wallet's own signed headers, checks that the link points back at upstream,
// downloads the file and answers with its bytes. Nothing is stored. The link
// is a bearer capability for its lifetime, so it never reaches a log, a metric
// or Sentry.

import type { Request, Response as ExpressResponse } from 'express'
import { publicClientIp } from '../lib/clientIp'
import { markCaptured, reportUpstreamFailure, setErrorTags } from '../lib/errorReporting'
import { sendError } from '../lib/httpError'
import { fetchWithTimeout } from '../lib/http'
import { createLogger } from '../lib/logger'
import { clientUserAgent, upstreamErrorCode } from '../lib/tucoprampUpstream'

const log = createLogger('routes:tucopramp-proof-file')

export const PROOF_KINDS: ReadonlySet<string> = new Set(['user_incoming', 'operator_outgoing', 'operator_refund'])
// Lower case only, like every path the proxy accepts (an escape can smuggle
// capitals into a decoded param).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PROOF_PATH_RE = /^\/p2p\/proofs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const PROOF_MAX_BYTES = 10 * 1024 * 1024
export const PROOF_FETCH_TIMEOUT_MS = 15_000
const PROOF_URL_TIMEOUT_MS = 30_000
export const PROOF_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'application/pdf',
])
const WALLET_HEADERS = [
  'X-Wallet-Address',
  'X-Wallet-Timestamp',
  'X-Wallet-Nonce',
  'X-Wallet-Signature',
  'X-Request-Id',
] as const
const FILE_STATUS_CODES: Readonly<Record<number, string>> = {
  403: 'forbidden',
  404: 'proof_not_found',
  410: 'proof_url_expired',
}

export interface ProofUpstream {
  upstream: string
  key: string
}

export function trustedProofUrl(raw: unknown, upstream: string): URL | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null
  let url: URL
  let base: URL
  try {
    url = new URL(raw)
    base = new URL(upstream)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.host !== base.host) return null
  if (url.username || url.password || url.hash) return null
  if (!PROOF_PATH_RE.test(url.pathname)) return null
  const keys = [...url.searchParams.keys()].sort()
  if (keys.length !== 2 || keys[0] !== 'exp' || keys[1] !== 'sig') return null
  return url
}

function proofUrlFromBody(body: Buffer): unknown {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { url?: unknown }
    return parsed.url
  } catch {
    return undefined
  }
}

class TooLarge extends Error {}

async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('Content-Length'))
  if (Number.isFinite(declared) && declared > max) throw new TooLarge()
  if (!res.body) return Buffer.alloc(0)
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => undefined)
      throw new TooLarge()
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

function passUpstreamError(res: ExpressResponse, status: number, body: Buffer): ExpressResponse {
  res.status(status)
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  return res.end(body)
}

function fileFailed(res: ExpressResponse, status: number, code: string): ExpressResponse {
  log.warn(JSON.stringify({ event: 'tucopramp_proof_file_failed', status, code }))
  return sendError(res, status, code)
}

export async function proofFileHandler(
  req: Request,
  res: ExpressResponse,
  cfg: ProofUpstream,
): Promise<ExpressResponse> {
  setErrorTags(res, { feature: 'ramp', action: 'proof_file' })
  const orderId = req.params.id ?? ''
  const kind = req.query.kind
  if (!UUID_RE.test(orderId) || typeof kind !== 'string' || !PROOF_KINDS.has(kind)) {
    return sendError(res, 400, 'invalid_query')
  }

  const headers = new Headers()
  for (const name of WALLET_HEADERS) {
    const value = req.header(name)
    if (value !== undefined) headers.set(name, value)
  }
  headers.set('X-TuCOPRamp-Key', cfg.key)
  const clientIp = publicClientIp(req.ip)
  if (clientIp) headers.set('X-TuCOPRamp-Client-IP', clientIp)
  const userAgent = clientUserAgent(req.header('User-Agent'))
  if (userAgent) headers.set('X-TuCOPRamp-Client-User-Agent', userAgent)

  const base = cfg.upstream.replace(/\/+$/, '')
  let linkRes: Response
  let linkBody: Buffer
  try {
    linkRes = await fetchWithTimeout(
      `${base}/p2p/orders/${orderId}/proof-url?kind=${kind}`,
      { method: 'GET', headers, redirect: 'manual' },
      PROOF_URL_TIMEOUT_MS,
    )
    linkBody = await readCapped(linkRes, 64 * 1024)
  } catch {
    return fileFailed(res, 502, 'upstream_error')
  }
  if (linkRes.status !== 200) {
    if (upstreamErrorCode(linkRes.status, linkBody)) {
      log.warn(JSON.stringify({ event: 'tucopramp_proof_url_refused', status: linkRes.status }))
      return passUpstreamError(res, linkRes.status, linkBody)
    }
    return fileFailed(res, 502, 'upstream_error')
  }

  const url = trustedProofUrl(proofUrlFromBody(linkBody), cfg.upstream)
  if (!url) {
    reportUpstreamFailure({
      feature: 'ramp',
      provider: 'ramp',
      action: 'proof_file',
      status: 'proof_url_untrusted',
      level: 'warning',
    })
    markCaptured(res)
    return fileFailed(res, 502, 'proof_url_untrusted')
  }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), PROOF_FETCH_TIMEOUT_MS)
  try {
    let fileRes: Response
    try {
      fileRes = await fetch(url.toString(), {
        method: 'GET',
        headers: { 'X-TuCOPRamp-Key': cfg.key },
        redirect: 'manual',
        signal: ctrl.signal,
      })
    } catch {
      return fileFailed(res, 502, 'upstream_error')
    }

    if (fileRes.status !== 200) {
      const mapped = FILE_STATUS_CODES[fileRes.status]
      if (!mapped) {
        await fileRes.body?.cancel().catch(() => undefined)
        return fileFailed(res, 502, 'upstream_error')
      }
      const errBody = await readCapped(fileRes, 64 * 1024).catch(() => Buffer.alloc(0))
      return fileFailed(res, fileRes.status, upstreamErrorCode(fileRes.status, errBody) ?? mapped)
    }

    const type = (fileRes.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (!PROOF_CONTENT_TYPES.has(type)) {
      await fileRes.body?.cancel().catch(() => undefined)
      return fileFailed(res, 502, 'proof_type_unsupported')
    }

    let file: Buffer
    try {
      file = await readCapped(fileRes, PROOF_MAX_BYTES)
    } catch (err) {
      return fileFailed(res, 502, err instanceof TooLarge ? 'proof_too_large' : 'upstream_error')
    }

    res.status(200)
    res.setHeader('Content-Type', type)
    res.setHeader('Content-Length', String(file.length))
    res.setHeader('Content-Disposition', 'inline')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    log.warn(JSON.stringify({ event: 'tucopramp_proof_file_served', type, bytes: file.length }))
    return res.end(file)
  } finally {
    clearTimeout(timer)
  }
}
