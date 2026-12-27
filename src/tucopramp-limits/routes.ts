import { createHash, timingSafeEqual } from 'crypto'
import express, { Router, type Request, type Response } from 'express'
import { getDb } from '../lib/db'
import { markCaptured, setErrorTags } from '../lib/errorReporting'
import { sendError } from '../lib/httpError'
import { env } from '../lib/env'
import { createLogger } from '../lib/logger'
import { ClientLevelsConfigError, P2P_SERVICES, validateServiceOverrides, type Service } from './config'
import {
  clientForWallet,
  ensureClient,
  p2pClientKey,
  partyClientKey,
  summarize,
  unlinkWallet,
  withTransaction,
  type ClientSummary,
} from './engine'
import { resolveParty } from './party'
import { clientKeyHash, refreshPauses } from './pauses'
import { DEFAULT_PAGE, MAX_PAGE, decodeCursor, listPayments } from './payments'
import { reportLimitsFailure } from './report'
import { verifyWalletRequest } from './wallet-signature'
import directOpLimitsRouter from './direct-op-limits'

const log = createLogger('tucopramp-limits:routes')

const router = Router()
router.use(directOpLimitsRouter)

export const CLIENT_LIMITS_PATH = '/api/tucopramp/client-limits'
export const ADMIN_CLIENTS_PATH = '/api/admin/ramp-clients'
export const CLIENT_PAYMENTS_PATH = '/api/tucopramp/client-payments'
const SIGNED_PATH = '/client-limits'
const DIRECT_SERVICES: ReadonlyArray<Service> = ['pay', 'withdraw', 'deposit']

// GET /api/tucopramp/client-limits
//
// The client's level and what is left per service, for the amount screens.
// Two independent halves, each present only when its credential came:
// - p2p: the P2P client of the signing wallet (the same signed headers as a
//   /p2p call, over GET /client-limits). Before its first order a wallet has
//   no client yet and gets level 1 with nothing used.
// - direct: the party of X-TuCOPRamp-Party-Session.
// These are our limits only; TuCOPRamp still applies the integrator's own.
router.get(CLIENT_LIMITS_PATH, async (req: Request, res: Response) => {
  if (!env.RAMP_CLIENT_LIMITS_ENABLED) {
    return res.json({ enabled: false, p2p: null, direct: null })
  }
  const db = getDb()
  if (!db) {
    setErrorTags(res, { action: 'client_limits', error_code: 'client_limits_unavailable' })
    reportLimitsFailure('tucopramp_client_limits_read_failed', new Error('no database configured'), {
      action: 'client_limits',
    })
    markCaptured(res)
    return res.status(503).json({ code: 'client_limits_unavailable' })
  }

  const hasWallet = req.header('X-Wallet-Signature') !== undefined
  const session = req.header('X-TuCOPRamp-Party-Session')?.trim()
  if (!hasWallet && !session) {
    return res.status(401).json({
      code: 'credentials_required',
      detail: 'Send the signed wallet headers, X-TuCOPRamp-Party-Session, or both.',
    })
  }

  const now = new Date()
  try {
    let p2p: ClientSummary | null = null
    if (hasWallet) {
      const auth = await verifyWalletRequest({
        method: 'GET',
        path: SIGNED_PATH,
        headers: (name) => req.header(name),
      })
      if (!auth.ok) return res.status(401).json({ code: auth.code })
      const key = await clientForWallet(db, auth.wallet)
      p2p = await summarize(db, key, P2P_SERVICES, now, { wallet: auth.wallet })
    }

    let direct: ClientSummary | null = null
    if (session) {
      const upstream = env.TUCOPRAMP_UPSTREAM_URL
      const consumerKey = env.TUCOPRAMP_CONSUMER_KEY_PROD
      if (!upstream || !consumerKey) return res.status(503).json({ code: 'proxy_misconfigured' })
      const party = await resolveParty(session, upstream, consumerKey)
      if (party.kind === 'invalid_session') return res.status(401).json({ code: 'party_session_invalid' })
      if (party.kind === 'party') {
        const key = partyClientKey(party.partyId)
        await ensureClient(db, key, { verified: true })
        direct = await summarize(db, key, DIRECT_SERVICES, now)
      } else {
        direct = await summarize(db, null, DIRECT_SERVICES, now)
      }
    }

    res.setHeader('Cache-Control', 'no-store')
    return res.json({ enabled: true, p2p, direct })
  } catch (err) {
    log.warn(
      `client-limits failed: ${err instanceof ClientLevelsConfigError || err instanceof Error ? err.message : String(err)}`,
    )
    reportLimitsFailure('tucopramp_client_limits_read_failed', err, { action: 'client_limits' })
    markCaptured(res)
    return res.status(503).json({ code: 'client_limits_unavailable' })
  }
})

// GET /api/tucopramp/client-payments?limit=20&before=<cursor>
//
// The party's key payments, newest first, so the history survives a new
// phone or a seed restore. Served from what the proxy recorded, never
// forwarded upstream. Answers with the limits flag off too; payments are
// only recorded while the proxy hooks run. No recipient data is kept.
router.get(CLIENT_PAYMENTS_PATH, async (req: Request, res: Response) => {
  setErrorTags(res, { action: 'client_payments' })
  res.setHeader('Cache-Control', 'no-store')
  const session = req.header('X-TuCOPRamp-Party-Session')?.trim()
  if (!session) return sendError(res, 401, 'party_session_required')

  const rawLimit = req.query.limit
  let limit = DEFAULT_PAGE
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== 'string' || !/^\d{1,3}$/.test(rawLimit) || +rawLimit < 1 || +rawLimit > MAX_PAGE) {
      return sendError(res, 400, 'invalid_limit', { extra: { max: MAX_PAGE } })
    }
    limit = +rawLimit
  }
  const rawBefore = req.query.before
  let before = null
  if (rawBefore !== undefined) {
    before = typeof rawBefore === 'string' ? decodeCursor(rawBefore) : null
    if (!before) return sendError(res, 400, 'invalid_cursor')
  }

  const db = getDb()
  const upstream = env.TUCOPRAMP_UPSTREAM_URL
  const consumerKey = env.TUCOPRAMP_CONSUMER_KEY_PROD
  if (!db || !upstream || !consumerKey) return sendError(res, 503, 'client_payments_unavailable')

  try {
    const party = await resolveParty(session, upstream, consumerKey)
    if (party.kind === 'invalid_session') return sendError(res, 401, 'party_session_invalid')
    if (party.kind === 'no_party') return res.json({ items: [], next_cursor: null })
    return res.json(await listPayments(db, partyClientKey(party.partyId), limit, before))
  } catch (err) {
    log.warn(`client-payments failed: ${err instanceof Error ? err.message : String(err)}`)
    reportLimitsFailure('tucopramp_client_payments_failed', err, { action: 'client_payments' })
    markCaptured(res)
    return sendError(res, 503, 'client_payments_unavailable')
  }
})

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

// POST /api/admin/ramp-clients
//
// Support: set a client's level by hand (5 = Comercio, only by hand), block or unblock it,
// or give it amounts of its own. Same bearer token as the other admin routes.
// The client is named by its document (hashed here, never stored), by its
// party id, or by a wallet that already placed a P2P order.
//
// Body: { document_type?, document_number? | party_id? | wallet?,
//         manual_level?: 1-5 | null, blocked?: boolean,
//         overrides?: { <service>: limits } | null,
//         unlink_wallet?: address, actor?: string }
// unlink_wallet clears a wallet's link to the document (a squatted one) and
// needs actor, the person making the change. Every change is kept in the
// admin log with what it set and who set it.
router.post(ADMIN_CLIENTS_PATH, express.json({ limit: '16kb' }), async (req: Request, res: Response) => {
  const expected = env.TX_ADMIN_TOKEN
  if (!expected) return res.status(503).json({ error: 'admin not configured' })
  const auth = req.header('authorization') ?? ''
  const provided = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (!provided || !safeEqual(provided, expected)) return res.status(401).json({ error: 'unauthorized' })
  if (!env.RAMP_CLIENT_LIMITS_ENABLED) return res.status(409).json({ error: 'client limits disabled' })
  const db = getDb()
  if (!db) return res.status(503).json({ error: 'database not configured' })

  const body = (req.body ?? {}) as Record<string, unknown>
  let key: string | null = null
  if (typeof body.document_number === 'string' && body.document_number.trim()) {
    const type = typeof body.document_type === 'string' ? body.document_type : 'CC'
    key = p2pClientKey(env.RAMP_CLIENT_KEY_SECRET ?? '', type, body.document_number)
  } else if (typeof body.party_id === 'string' && body.party_id.trim()) {
    key = partyClientKey(body.party_id.trim())
  } else if (typeof body.wallet === 'string' && /^0x[0-9a-fA-F]{40}$/.test(body.wallet)) {
    key = await clientForWallet(db, body.wallet)
    if (!key) return res.status(404).json({ error: 'wallet has no P2P client yet' })
  }
  if (!key) return res.status(400).json({ error: 'name the client by document, party_id or wallet' })

  const sets: string[] = []
  const params: unknown[] = [key]
  if ('manual_level' in body) {
    const level = body.manual_level
    if (level !== null && !(typeof level === 'number' && [1, 2, 3, 4, 5].includes(level))) {
      return res.status(400).json({ error: 'manual_level must be 1-5 or null' })
    }
    params.push(level)
    sets.push(`manual_level = $${params.length}`)
  }
  if ('blocked' in body) {
    if (typeof body.blocked !== 'boolean') return res.status(400).json({ error: 'blocked must be boolean' })
    params.push(body.blocked)
    sets.push(`blocked = $${params.length}`)
  }
  if ('overrides' in body) {
    if (body.overrides === null) {
      sets.push('overrides = NULL')
    } else {
      const parsed = validateServiceOverrides(body.overrides)
      if (!parsed.ok) return res.status(400).json({ error: `overrides: ${parsed.error}` })
      params.push(JSON.stringify(parsed.value))
      sets.push(`overrides = $${params.length}::jsonb`)
    }
  }
  let unlink: string | null = null
  if ('unlink_wallet' in body) {
    if (typeof body.unlink_wallet !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(body.unlink_wallet)) {
      return res.status(400).json({ error: 'unlink_wallet must be a wallet address' })
    }
    unlink = body.unlink_wallet.toLowerCase()
  }
  let actor: string | null = null
  if ('actor' in body) {
    if (typeof body.actor !== 'string' || !body.actor.trim() || body.actor.length > 100) {
      return res.status(400).json({ error: 'actor must be a short text' })
    }
    actor = body.actor.trim()
  }
  if (unlink && !actor) return res.status(400).json({ error: 'unlink_wallet needs actor' })
  if (sets.length === 0 && !unlink) return res.status(400).json({ error: 'nothing to change' })

  const change: Record<string, unknown> = {}
  for (const field of ['manual_level', 'blocked', 'overrides'] as const) {
    if (field in body) change[field] = body[field]
  }
  if (unlink) change.unlink_wallet = unlink

  try {
    const clientKey = key
    const found = await withTransaction(db, async (tx) => {
      if (unlink && (await clientForWallet(tx, unlink)) !== clientKey) return false
      // A party only exists after identity verification started, the same
      // reason the proxy marks it verified on first sight.
      await ensureClient(tx, clientKey, { verified: clientKey.startsWith('party:') })
      if (sets.length > 0) {
        await tx.query(`UPDATE ramp_clients SET ${sets.join(', ')}, updated_at = now() WHERE client_key = $1`, params)
      }
      if (unlink) await unlinkWallet(tx, unlink, clientKey)
      await tx.query('INSERT INTO ramp_client_admin_log (client_hash, actor, change) VALUES ($1, $2, $3::jsonb)', [
        clientKeyHash(clientKey),
        actor,
        JSON.stringify(change),
      ])
      return true
    })
    if (!found) return res.status(404).json({ error: 'wallet not linked to this client' })
    await refreshPauses(db, key)
    log.warn(
      JSON.stringify({
        event: 'ramp_client_admin_update',
        client_kind: key.split(':')[0],
        client: clientKeyHash(key),
        actor,
        change,
      }),
    )
    const summary = await summarize(
      db,
      key,
      key.startsWith('party:') ? DIRECT_SERVICES : P2P_SERVICES,
      new Date(),
    )
    return res.json({ client_key: key, ...summary })
  } catch (err) {
    log.warn(`admin update failed: ${err instanceof Error ? err.message : String(err)}`)
    reportLimitsFailure('tucopramp_client_limits_admin_failed', err, { action: 'client_admin' })
    markCaptured(res)
    return res.status(503).json({ error: 'update failed' })
  }
})

export default router
