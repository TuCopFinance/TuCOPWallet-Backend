import { createHash } from 'crypto'
import type { Pool } from 'pg'
import { env } from '../lib/env'
import { createLogger } from '../lib/logger'
import { Sentry } from '../lib/sentry'
import { isServicePaused, upstreamErrorCode } from '../lib/tucoprampUpstream'
import { ClientLevelsConfigError, toUnits, type Service } from './config'
import {
  check,
  clientForResource,
  confirm,
  loadActivePause,
  loadContext,
  pauseViolation,
  ensureClient,
  keepUnconfirmed,
  linkWallet,
  p2pClientKey,
  walletOwner,
  partyClientKey,
  release,
  reserve,
  type Violation,
} from './engine'
import { recordOwnership, type Charged } from './direct-accounting'
import { resolveParty } from './party'
import { schedulePause } from './pauses'
import { reportLimitsFailure } from './report'
import { verifyWalletRequest } from './wallet-signature'
import { findPayQuote, forgetPayQuote, rememberPayQuote, type FiatAmount } from './pay-quotes'

const log = createLogger('tucopramp-limits:proxy')

export interface HookResponse {
  status: number
  body: Record<string, unknown>
}

export interface ForwardResult {
  status: number
  body: Buffer
}

// What the proxy does around one upstream call. `reject` answers without
// calling upstream; `after` sees the upstream answer and may replace it.
export interface LimitHook {
  reject?: HookResponse
  after?: (upstream: ForwardResult) => Promise<HookResponse | null>
  // Applied to a 2xx body before it goes back to the caller.
  rewrite?: (body: Buffer) => Buffer
}

export interface HookRequest {
  method: string
  // /p2p/... as matched, or the platform path without /direct or /ramp.
  p2pPath: string | null
  platformPath: string | null
  // The path after /api/tucopramp exactly as received, without the query
  // string: what a P2P wallet signature covers.
  rawPath: string
  body: Buffer | undefined
  header: (name: string) => string | undefined
  upstream: string
  consumerKey: string
  db: Pool
  now: Date
}


// A pay destination amount (COP, BRL or MXN), as upstream's Money object.
function fiatAmount(value: unknown): FiatAmount | null {
  if (typeof value !== 'object' || value === null) return null
  const { amount, asset } = value as { amount?: unknown; asset?: unknown }
  if (typeof amount !== 'string' || !/^\d{1,15}(\.\d{1,6})?$/.test(amount)) return null
  if (asset !== 'COP' && asset !== 'BRL' && asset !== 'MXN') return null
  return { amount, currency: asset }
}

export function limitExceeded(v: Violation): HookResponse {
  return {
    status: 409,
    body: {
      code: 'client_limit_exceeded',
      check: v.check,
      service: v.service,
      currency: v.currency,
      level: v.level,
      limit: v.limit,
      remaining: v.remaining,
      resets_at: v.resets_at,
      ...(v.paused_until ? { paused_until: v.paused_until } : {}),
    },
  }
}

const UNAVAILABLE: HookResponse = { status: 503, body: { code: 'client_limits_unavailable' } }

function parseJson(body: Buffer | undefined): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body?.toString('utf8') ?? '')
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function moneyUnits(value: unknown, service: Service): bigint | null {
  const amount =
    typeof value === 'string'
      ? value
      : typeof value === 'object' && value !== null && typeof (value as { amount?: unknown }).amount === 'string'
        ? (value as { amount: string }).amount
        : null
  if (amount === null || !/^\d+(\.\d+)?$/.test(amount)) return null
  const [whole, frac = ''] = amount.split('.')
  // Round up past 6 decimals: never charge less than what was quoted.
  const trimmed = frac.length > 6 ? `${whole}.${frac.slice(0, 6)}` : amount
  const units = toUnits(trimmed, service)
  return frac.length > 6 && /[1-9]/.test(frac.slice(6)) ? units + 1n : units
}

// Upstream's own time for the status it answered, never ours.
function upstreamTime(body: Record<string, unknown> | null): Date | null {
  const raw = body?.updated_at ?? body?.created_at
  if (typeof raw !== 'string') return null
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? null : new Date(ms)
}

// Only a clear refusal frees the hold. After a timeout (ours or upstream's
// 408) or a 5xx upstream may have created the operation anyway, so the hold
// stays instead of freeing a limit that is really in use. A paused service
// answers 503 before it creates anything, so that one is a refusal too, and
// so is 502 provider_unavailable: nothing can be funded, and a retry with the
// same Idempotency-Key returns the same operation, which is held again then.
function refused(up: ForwardResult): boolean {
  if (up.status >= 400 && up.status < 500 && up.status !== 408) return true
  const code = upstreamErrorCode(up.status, up.body)
  if (up.status === 502 && code === 'provider_unavailable') return true
  return isServicePaused(up.status, code)
}

// `scope` ties the key to the caller that sent it when the hold carries no
// wallet, so two callers of one client never match each other's retries.
function idempotency(req: HookRequest, scope?: string): { idempotencyKey?: string } {
  const key = req.header('Idempotency-Key')?.trim()
  // A longer key is not kept: such a hold just never matches its retry.
  if (!key || key.length > 200) return {}
  if (!scope) return { idempotencyKey: key }
  return { idempotencyKey: `${createHash('sha256').update(scope).digest('hex').slice(0, 16)}:${key}` }
}

const P2P_ROUTES: Record<string, { service: Service; create: boolean }> = {
  '/p2p/onramp/quote': { service: 'p2p_onramp', create: false },
  '/p2p/onramp/orders': { service: 'p2p_onramp', create: true },
  '/p2p/offramp/quote': { service: 'p2p_offramp', create: false },
  '/p2p/offramp/orders': { service: 'p2p_offramp', create: true },
}

function p2pClient(body: Record<string, unknown> | null): { key: string; amount: bigint } | null {
  if (!body) return null
  const amount = body.gross_amount_cop
  const cedula = body.cedula
  const documentType = typeof body.document_type === 'string' ? body.document_type : 'CC'
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) return null
  if (typeof cedula !== 'string' || cedula.trim().length === 0) return null
  return { key: p2pClientKey(env.RAMP_CLIENT_KEY_SECRET ?? '', documentType, cedula), amount: BigInt(amount) }
}

function p2pDocumentKey(body: Record<string, unknown> | null): string | null {
  const cedula = body?.cedula
  if (typeof cedula !== 'string' || cedula.trim().length === 0) return null
  const documentType = typeof body?.document_type === 'string' ? body.document_type : 'CC'
  return p2pClientKey(env.RAMP_CLIENT_KEY_SECRET ?? '', documentType, cedula)
}

async function signedWallet(req: HookRequest) {
  return verifyWalletRequest({
    method: req.method,
    path: req.rawPath,
    headers: req.header,
    bodyHash: createHash('sha256')
      .update(req.body ?? Buffer.alloc(0))
      .digest('hex'),
  })
}

const QUOTE_REMAINING_FIELDS = new Set(['remaining_daily_cop', 'remaining_monthly_cop'])

function dropRemaining(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropRemaining)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!QUOTE_REMAINING_FIELDS.has(k)) out[k] = dropRemaining(v)
  }
  return out
}

export function withoutRemaining(body: Buffer): Buffer {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return body
  }
  return Buffer.from(JSON.stringify(dropRemaining(parsed)))
}

// A P2P quote answers how much a document has left today and this month, so
// it is only for that document's own wallet. A signed wallet that already
// belongs to another document is refused; one we cannot tie to the document
// gets the quote without those amounts (the client's own level shows them).
async function quoteHook(
  req: HookRequest,
  route: { service: Service; create: boolean },
  enforce: boolean,
): Promise<LimitHook> {
  const auth = await signedWallet(req)
  if (!auth.ok) return { reject: { status: 401, body: { code: auth.code } } }
  const body = parseJson(req.body)
  const documentKey = p2pDocumentKey(body)
  const owner = await walletOwner(req.db, auth.wallet)
  if (documentKey && owner && owner !== documentKey) {
    log.warn(JSON.stringify({ event: 'tucopramp_quote_document_mismatch', service: route.service }))
    return { reject: { status: 403, body: { code: 'quote_document_mismatch' } } }
  }
  if (enforce) {
    const client = p2pClient(body)
    if (client) {
      const violation = await check(req.db, client.key, route.service, client.amount, req.now, {
        wallet: auth.wallet,
      })
      if (violation) return { reject: limitExceeded(violation) }
    }
  }
  return documentKey && owner === documentKey ? {} : { rewrite: withoutRemaining }
}

async function p2pHook(req: HookRequest, route: { service: Service; create: boolean }): Promise<LimitHook> {
  if (!route.create) return quoteHook(req, route, true)
  const client = p2pClient(parseJson(req.body))
  // A body upstream will reject anyway: let it, its error is the useful one.
  if (!client) return {}
  // Upstream requires the wallet signature on these routes with our key, but
  // only after this hook ran. Checking it here first keeps an unsigned caller
  // from reading anyone's limits by cedula or holding part of them.
  const auth = await signedWallet(req)
  if (!auth.ok) return { reject: { status: 401, body: { code: auth.code } } }
  const signer = auth.wallet
  const held = await reserve(req.db, client.key, route.service, client.amount, req.now, {
    wallet: signer,
    ...idempotency(req),
  })
  if (!held.ok) return { reject: limitExceeded(held.violation) }
  return {
    after: async (up) => {
      const res = up.status >= 200 && up.status < 300 ? parseJson(up.body) : null
      const orderId = typeof res?.order_id === 'string' ? res.order_id : null
      if (!orderId) {
        if (refused(up)) await release(req.db, held.reservationId)
        else await keepUnconfirmed(req.db, held.reservationId)
        return null
      }
      const gross = typeof res?.gross_amount_cop === 'number' ? BigInt(res.gross_amount_cop) : client.amount
      const status = typeof res?.status === 'string' ? res.status : 'CREATED'
      await confirm(req.db, held.reservationId, orderId, gross, status, upstreamTime(res))
      if (signer) await linkWallet(req.db, signer, client.key)
      return null
    },
  }
}

async function partyKey(req: HookRequest): Promise<string | null | HookResponse> {
  const token = req.header('X-TuCOPRamp-Party-Session')?.trim()
  if (!token) return null
  const party = await resolveParty(token, req.upstream, req.consumerKey)
  // No party yet, or a dead session: upstream answers that better than we do.
  if (party.kind !== 'party') return null
  const key = partyClientKey(party.partyId)
  // A party exists only after identity verification started with the
  // provider, which refuses every operation until it is approved.
  await ensureClient(req.db, key, { verified: true })
  return key
}

const REACTIVATE = /^\/deposits\/([^/]+)\/reactivate$/

// Turning a deposit account back on while its client is paused would undo the
// pause. The account's owner is known from when it was made, so the session is
// not looked up.
async function reactivateHook(req: HookRequest, resourceId: string): Promise<LimitHook> {
  const key = await clientForResource(req.db, resourceId)
  if (!key) return {}
  const pause = await loadActivePause(req.db, key, 'deposit', req.now)
  if (pause) {
    const ctx = await loadContext(req.db, key, req.now)
    return { reject: limitExceeded(pauseViolation('deposit', ctx.level.level, pause)) }
  }
  return {}
}

async function directHook(req: HookRequest, path: string): Promise<LimitHook> {
  const reactivate = REACTIVATE.exec(path)
  if (reactivate) return reactivateHook(req, decodeURIComponent(reactivate[1]!))
  const isQuote = path === '/quotes'
  const isPayment = path === '/payments'
  const isWithdrawal = path === '/withdrawals'
  const isDeposit = path === '/deposits'
  if (!isQuote && !isPayment && !isWithdrawal && !isDeposit) return {}
  const body = parseJson(req.body)
  if (isQuote && body?.product !== 'pay' && body?.product !== 'withdraw') return {}

  const key = await partyKey(req)
  if (key === null) return {}
  if (typeof key !== 'string') return { reject: key }

  if (isQuote && body?.product === 'withdraw') {
    // A withdraw quote is only a price; the limits apply to the address.
    return {}
  }

  if (isQuote) {
    return {
      after: async (up) => {
        if (up.status !== 201 && up.status !== 200) return null
        const quote = parseJson(up.body)
        const id = typeof quote?.id === 'string' ? quote.id : null
        const units = moneyUnits(quote?.total_amount ?? quote?.source_amount, 'pay')
        if (!id || units === null) return null
        const violation = await check(req.db, key, 'pay', units, req.now)
        if (violation) return limitExceeded(violation)
        // Older answers and requests name the amount amount_cop; the
        // answer is preferred, it is what upstream priced.
        const fiat =
          fiatAmount(quote?.destination_amount) ??
          fiatAmount(quote?.amount_cop) ??
          fiatAmount(body?.destination_amount) ??
          fiatAmount(body?.amount_cop)
        await rememberPayQuote(req.db, id, { clientKey: key, units, fiat }, req.now)
        return null
      },
    }
  }

  if (isPayment) {
    const quoteId = typeof body?.quote_id === 'string' ? body.quote_id : null
    const quote = quoteId ? await findPayQuote(req.db, quoteId, req.now) : null
    if (!quoteId || !quote || quote.clientKey !== key) {
      // Not one of our quotes for this client, or expired: a new quote is
      // two minutes away and the only way to know the amount.
      return { reject: { status: 409, body: { code: 'quote_expired' } } }
    }
    const held = await reserve(
      req.db,
      key,
      'pay',
      quote.units,
      req.now,
      idempotency(req, req.header('X-TuCOPRamp-Party-Session')?.trim()),
    )
    if (!held.ok) return { reject: limitExceeded(held.violation) }
    return {
      after: async (up) => {
        const payment = up.status === 201 || up.status === 200 ? parseJson(up.body) : null
        const id = typeof payment?.id === 'string' ? payment.id : null
        if (!id) {
          if (refused(up)) await release(req.db, held.reservationId)
          else await keepUnconfirmed(req.db, held.reservationId)
          return null
        }
        const deposit = payment?.deposit as { amount?: unknown } | undefined
        const units = moneyUnits(deposit?.amount, 'pay') ?? quote.units
        const status = typeof payment?.status === 'string' ? payment.status : 'creating'
        const fiat = fiatAmount(payment?.destination_amount) ?? fiatAmount(payment?.amount_cop) ?? quote.fiat
        await confirm(req.db, held.reservationId, id, units, status, upstreamTime(payment), fiat)
        // The payment is already accounted; a failed cleanup only leaves the
        // quote until its TTL runs out.
        await forgetPayQuote(req.db, quoteId).catch((err: unknown) => {
          log.warn(`pay quote cleanup failed: ${err instanceof Error ? err.message : String(err)}`)
        })
        return null
      },
    }
  }

  // Withdrawal and deposit addresses carry no amount: the money that moves
  // through them is charged from the webhooks. What we can stop is a new or
  // re-enabled address once the client has nothing left this day or month.
  const service = isWithdrawal ? ('withdraw' as const) : ('deposit' as const)
  const pause = await loadActivePause(req.db, key, service, req.now)
  if (pause) {
    const ctx = await loadContext(req.db, key, req.now)
    return { reject: limitExceeded(pauseViolation(service, ctx.level.level, pause)) }
  }
  const violation = await check(req.db, key, service, null, req.now)
  if (violation) return { reject: limitExceeded(violation) }
  return {
    after: async (up) => {
      if (up.status !== 200 && up.status !== 201) return null
      const res = parseJson(up.body)
      if (typeof res?.id === 'string') pauseCharged(req.db, await recordOwnership(req.db, res.id, key, service))
      return null
    },
  }
}

const RECORDING_TIMEOUT_MS = 2000
const pendingRecordings = new Set<Promise<void>>()

// Notices that waited for an owner and were charged now may use up a window.
function pauseCharged(db: HookRequest['db'], charged: Charged[]): void {
  const seen = new Set<string>()
  for (const c of charged) {
    const k = `${c.clientKey}|${c.service}`
    if (seen.has(k)) continue
    seen.add(k)
    schedulePause(db, c.clientKey, c.service)
  }
}

async function recordOwner(
  req: HookRequest,
  token: string,
  ids: ReadonlyArray<string>,
  service: 'deposit' | 'withdraw',
  enforce: boolean,
): Promise<void> {
  const party = await resolveParty(token, req.upstream, req.consumerKey, Date.now(), RECORDING_TIMEOUT_MS)
  if (party.kind !== 'party') return
  const key = partyClientKey(party.partyId)
  await ensureClient(req.db, key, { verified: true })
  // Lists repeat the same ids on every visit: only new ones open a transaction.
  const { rows } = await req.db.query<{ resource_id: string }>(
    'SELECT resource_id FROM ramp_client_resources WHERE resource_id = ANY($1::text[]) AND client_key = $2',
    [ids, key],
  )
  const known = new Set(rows.map((r) => r.resource_id))
  for (const id of ids) {
    if (known.has(id)) continue
    const charged = await recordOwnership(req.db, id, key, service)
    if (enforce) pauseCharged(req.db, charged)
  }
}

function recordInBackground(
  req: HookRequest,
  token: string,
  ids: ReadonlyArray<string>,
  service: 'deposit' | 'withdraw',
  enforce: boolean,
): void {
  if (ids.length === 0) return
  const task: Promise<void> = recordOwner(req, token, ids, service, enforce)
    .catch((err) => reportLimitsFailure('tucopramp_client_limits_recording_failed', err, { service }))
    .finally(() => {
      pendingRecordings.delete(task)
    })
  pendingRecordings.add(task)
}

const MAX_LISTED_IDS = 100

// The app lists the person's deposit accounts and withdrawal addresses with
// their own session. Each id in that answer is recorded as theirs, so
// accounts made before this backend recorded ownership get an owner too. Only
// the answer already in hand is read; no call is added.
function listHook(req: HookRequest, enforce: boolean): LimitHook {
  const path = req.platformPath
  if (req.method !== 'GET' || (path !== '/deposits' && path !== '/withdrawals')) return {}
  const service = path === '/withdrawals' ? 'withdraw' : 'deposit'
  const token = req.header('X-TuCOPRamp-Party-Session')?.trim()
  if (!token) return {}
  return {
    after: async (up) => {
      if (up.status !== 200) return null
      const list = parseJson(up.body)?.data
      if (!Array.isArray(list)) return null
      const ids = list
        .map((item: unknown) => (typeof item === 'object' && item !== null ? (item as { id?: unknown }).id : null))
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .slice(0, MAX_LISTED_IDS)
      recordInBackground(req, token, ids, service, enforce)
      return null
    },
  }
}

// With the flag off nothing is refused, but who owns each new withdrawal or
// deposit address is still recorded, so turning limits on later finds every
// address made meanwhile. It runs in the background once upstream answered:
// the call waits on nothing new, and a failure is only reported.
export async function recordHookFor(req: HookRequest): Promise<LimitHook> {
  if (req.method === 'GET') return listHook(req, false)
  if (req.method !== 'POST') return {}
  const p2pRoute = req.p2pPath ? P2P_ROUTES[req.p2pPath] : undefined
  if (p2pRoute && !p2pRoute.create) return quoteHook(req, p2pRoute, false)
  const path = req.platformPath
  if (path !== '/withdrawals' && path !== '/deposits') return {}
  const service = path === '/withdrawals' ? 'withdraw' : 'deposit'
  const token = req.header('X-TuCOPRamp-Party-Session')?.trim()
  if (!token) return {}
  return {
    after: async (up) => {
      if (up.status !== 200 && up.status !== 201) return null
      const res = parseJson(up.body)
      if (typeof res?.id !== 'string') return null
      recordInBackground(req, token, [res.id], service, false)
      return null
    },
  }
}

export async function _settleRecordingsForTests(): Promise<void> {
  await Promise.all([...pendingRecordings])
}

// Fails closed: when the limits cannot be checked, the call does not go out.
export async function limitHookFor(req: HookRequest): Promise<LimitHook> {
  if (req.method === 'GET') return listHook(req, true)
  if (req.method !== 'POST') return {}
  try {
    if (req.p2pPath && P2P_ROUTES[req.p2pPath]) return await p2pHook(req, P2P_ROUTES[req.p2pPath]!)
    if (req.platformPath) return await directHook(req, req.platformPath)
    return {}
  } catch (err) {
    // Every ramp order is refused while this lasts, so it must page, not just log.
    Sentry.captureException(err, {
      tags: { event: 'tucopramp_client_limits_unavailable', config_error: String(err instanceof ClientLevelsConfigError) },
      extra: { method: req.method, p2p_path: req.p2pPath, platform_path: req.platformPath },
    })
    log.warn(
      `client limits unavailable: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { reject: UNAVAILABLE }
  }
}

// After-hooks run once upstream already acted, so a failure here must not
// turn a done operation into an error for the user. It is logged instead.
export async function runAfter(hook: LimitHook, upstream: ForwardResult): Promise<HookResponse | null> {
  if (!hook.after) return null
  try {
    return await hook.after(upstream)
  } catch (err) {
    // The operation went through upstream but was not counted, so the client
    // has more room than they should until support looks.
    Sentry.captureException(err, {
      tags: { event: 'tucopramp_client_limits_accounting_failed' },
      extra: { upstream_status: upstream.status },
    })
    log.warn(`client limits accounting failed: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}
