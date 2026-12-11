// Inbound TuCOPRamp notices for the Direct ramp and parties
// (`POST /api/tucopramp/webhooks/direct`).
//
// Same signature scheme and status-code policy as the P2P receiver in
// tucopramp-webhooks.ts (read its header): 401 for anything not authentic,
// 503 only when we cannot do our job, 200 for everything authentic, never
// 410.
//
// These events exist here for the per-client limits: the Direct notices carry
// no party, so withdrawals and deposits are charged to the client through the
// resource ids the proxy recorded when it created them.

import express from 'express'
import { Router, type Request, type Response } from 'express'
import type { Pool } from 'pg'
import { Webhook } from 'standardwebhooks'
import { getDb } from '../lib/db'
import { isTransientDbError } from '../lib/db-errors'
import { env } from '../lib/env'
import { markCaptured } from '../lib/errorReporting'
import { createLogger } from '../lib/logger'
import { tucoprampWebhookEventsTotal } from '../lib/metrics'
import { Sentry } from '../lib/sentry'
import { toUnits } from '../tucopramp-limits/config'
import { describeError, recordDeadLetter } from '../tucopramp-limits/dead-letters'
import { schedulePause } from '../tucopramp-limits/pauses'
import { accountBestEffort } from '../tucopramp-limits/report'
import {
  convertPendingFiat,
  fiatPerUsdc,
  fiatToUnits,
  isFiat,
  type FxRate,
} from '../tucopramp-limits/rates'
import {
  clientForResource,
  ensureClient,
  partyClientKey,
  recordIncident,
  recordOperation,
  updateOperationStatus,
  withTransaction,
} from '../tucopramp-limits/engine'

const log = createLogger('routes:tucopramp-webhooks-direct')

const router = Router()

export const DIRECT_WEBHOOK_PATH = '/api/tucopramp/webhooks/direct'

const MAX_BODY_BYTES = 10 * 1024 * 1024

type Db = Pick<Pool, 'query'>
type Data = Record<string, unknown>

// The client and service a notice charged, so a used-up limit can pause them
// once the transaction committed.
interface Charged {
  clientKey: string
  service: 'deposit' | 'withdraw'
}

function str(source: Data, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function date(value: string | null): Date | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : new Date(ms)
}

// `amount` comes either as a decimal string or as a Money object.
function money(value: unknown): { amount: string; asset: string | null } | null {
  if (typeof value === 'string' && value.trim().length > 0) return { amount: value, asset: null }
  if (typeof value === 'object' && value !== null) {
    const m = value as Data
    const amount = str(m, 'amount')
    if (!amount) return null
    return { amount, asset: str(m, 'asset') }
  }
  return null
}

async function onOperationUpdated(db: Db, data: Data): Promise<Charged | void> {
  const id = str(data, 'operation_id')
  const status = str(data, 'status')
  const at = date(str(data, 'updated_at'))
  if (!id || !status || !at) return
  await updateOperationStatus(db, id, status, at)
}

async function onWithdrawDrained(db: Db, data: Data): Promise<Charged | void> {
  const withdrawalId = str(data, 'withdrawal_id')
  const payoutId = str(data, 'payout_id')
  const status = str(data, 'status')
  const amount = money(data.amount)
  if (!withdrawalId || !payoutId || !status || !amount) return
  const clientKey = await clientForResource(db, withdrawalId)
  if (!clientKey) return
  await recordOperation(db, {
    operationId: payoutId,
    clientKey,
    service: 'withdraw',
    amount: toUnits(amount.amount, 'withdraw'),
    status,
    at: date(str(data, 'created_at')) ?? undefined,
    statusAt: date(str(data, 'updated_at')) ?? date(str(data, 'created_at')) ?? undefined,
  })
  // Already recorded by an earlier notice for the same payout: move its status.
  const updatedAt = date(str(data, 'updated_at')) ?? date(str(data, 'created_at'))
  if (updatedAt) await updateOperationStatus(db, payoutId, status, updatedAt)
  return { clientKey, service: 'withdraw' }
}

async function onDepositReceived(db: Db, data: Data, pre: Prefetched): Promise<Charged | void> {
  const depositId = str(data, 'deposit_id')
  const eventId = str(data, 'event_id')
  if (!depositId || !eventId) return
  const clientKey = await clientForResource(db, depositId)
  if (!clientKey) return
  const amount = money(data.amount)
  const at = date(str(data, 'created_at')) ?? undefined
  if (amount && amount.asset?.toUpperCase() === 'USDC') {
    await recordOperation(db, {
      operationId: eventId,
      clientKey,
      service: 'deposit',
      amount: toUnits(amount.amount, 'deposit'),
      status: 'received',
      at,
      statusAt: at,
    })
    return { clientKey, service: 'deposit' }
  }
  if (amount && isFiat(amount.asset)) {
    // Limits are in USDC. Without a rate right now the fiat amount is kept
    // and converted later, never dropped.
    const currency = amount.asset.toUpperCase()
    const rate = pre.rate ?? null
    if (rate) await convertPendingFiat(db, currency, rate)
    await recordOperation(db, {
      operationId: eventId,
      clientKey,
      service: 'deposit',
      amount: rate ? fiatToUnits(amount.amount, rate.value) : 0n,
      status: 'received',
      at,
      statusAt: at,
      fiat: { amount: amount.amount, currency, rate: rate?.value ?? null, rateAt: rate?.observedAt ?? null },
    })
    if (!rate) {
      log.warn(
        JSON.stringify({ event: 'tucopramp_client_limits_deposit_unconverted', event_id: eventId, currency }),
      )
    }
    return { clientKey, service: 'deposit' }
  }
  log.warn(
    JSON.stringify({
      event: 'tucopramp_client_limits_deposit_unknown_amount',
      deposit_id: depositId,
      event_id: eventId,
      asset: amount?.asset ?? null,
    }),
  )
}

const BAD_KYC = ['suspended', 'rejected']

async function onPartyUpdated(db: Db, data: Data): Promise<Charged | void> {
  const partyId = str(data, 'party_id')
  if (!partyId) return
  const key = partyClientKey(partyId)
  const rawStatus = data.status
  let kyc: string | null = null
  if (typeof rawStatus === 'string') kyc = rawStatus
  else if (typeof rawStatus === 'object' && rawStatus !== null) kyc = str(rawStatus as Data, 'kyc')
  const kycLower = kyc?.toLowerCase() ?? null
  const at = date(str(data, 'updated_at')) ?? new Date()
  if (data.restricted === true || (kycLower !== null && BAD_KYC.includes(kycLower))) {
    await recordIncident(db, key, at)
  }
  if (kycLower === 'approved') {
    await ensureClient(db, key, { verified: true })
  }
}

interface Prefetched {
  rate?: FxRate | null
}

// Anything that waits on the network is fetched before the transaction opens,
// so a slow upstream never holds a database connection and its locks.
async function prefetch(type: string, data: Data): Promise<Prefetched> {
  if (type !== 'deposit.received') return {}
  const amount = money(data.amount)
  if (!amount || !isFiat(amount.asset)) return {}
  return { rate: await fiatPerUsdc(amount.asset.toUpperCase()) }
}

const HANDLERS: Record<string, (db: Db, data: Data, pre: Prefetched) => Promise<Charged | void>> = {
  'operation.updated': onOperationUpdated,
  'withdraw.drained': onWithdrawDrained,
  'deposit.received': onDepositReceived,
  'party.updated': onPartyUpdated,
}

router.use(DIRECT_WEBHOOK_PATH, express.raw({ type: '*/*', limit: MAX_BODY_BYTES }))

router.post(DIRECT_WEBHOOK_PATH, async (req: Request, res: Response) => {
  const secret = env.TUCOPRAMP_WEBHOOK_SECRET_DIRECT
  if (!secret) {
    Sentry.captureMessage('tucopramp_direct_webhook_secret_missing', {
      level: 'error',
      tags: { event: 'tucopramp_direct_webhook_secret_missing' },
    })
    log.warn('webhook rejected: TUCOPRAMP_WEBHOOK_SECRET_DIRECT is not set')
    markCaptured(res)
    return res.status(503).json({ code: 'webhook_not_configured' })
  }

  let verifier: Webhook
  try {
    verifier = new Webhook(secret)
  } catch {
    Sentry.captureMessage('tucopramp_direct_webhook_secret_unusable', {
      level: 'error',
      tags: { event: 'tucopramp_direct_webhook_secret_unusable' },
    })
    log.warn('webhook rejected: TUCOPRAMP_WEBHOOK_SECRET_DIRECT is not a usable secret')
    markCaptured(res)
    return res.status(503).json({ code: 'webhook_not_configured' })
  }

  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
  try {
    verifier.verify(
      rawBody,
      {
        'webhook-id': req.header('webhook-id') ?? '',
        'webhook-timestamp': req.header('webhook-timestamp') ?? '',
        'webhook-signature': req.header('webhook-signature') ?? '',
      },
      { jsonParse: false },
    )
  } catch {
    log.warn('webhook rejected: signature did not verify')
    return res.status(401).json({ code: 'signature_invalid' })
  }

  let envelope: Data
  try {
    const parsed: unknown = JSON.parse(rawBody.toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object')
    envelope = parsed as Data
  } catch {
    log.warn('webhook accepted but body is not a JSON object')
    tucoprampWebhookEventsTotal.inc({ type: 'unknown', outcome: 'ignored' })
    return res.status(200).json({ received: true })
  }

  const type = str(envelope, 'type') ?? 'unknown'
  const handler = HANDLERS[type]
  const eventId = str(envelope, 'id') ?? req.header('webhook-id') ?? null
  const data = envelope.data
  if (!handler || !eventId || typeof data !== 'object' || data === null) {
    log.info(`webhook accepted, not handled: ${type}`)
    tucoprampWebhookEventsTotal.inc({ type, outcome: 'ignored' })
    return res.status(200).json({ received: true })
  }

  const db = getDb()
  if (!db) {
    Sentry.captureMessage('tucopramp_direct_webhook_storage_unavailable', {
      level: 'error',
      tags: { event: 'tucopramp_direct_webhook_storage_unavailable' },
    })
    log.warn('webhook deferred: no database configured, asking upstream to retry')
    markCaptured(res)
    return res.status(503).json({ code: 'webhook_storage_unavailable' })
  }

  // The receipt and the accounting commit together: a receipt stored without
  // its accounting would turn upstream's retry into a duplicate and lose the
  // event for good. With the flag off the accounting is still kept, so turning
  // limits on finds the usage already counted, but its failure never costs
  // the receipt.
  const pre = await prefetch(type, data as Data)
  let inserted: boolean
  let charged = null as Charged | null
  try {
    const store = async (q: Db): Promise<boolean> => {
      const result = await q.query(
        `INSERT INTO tucopramp_direct_webhook_events (event_id, type)
         VALUES ($1, $2)
         ON CONFLICT (event_id) DO NOTHING`,
        [eventId, type],
      )
      const stored = (result.rowCount ?? 0) > 0
      if (stored) {
        if (env.RAMP_CLIENT_LIMITS_ENABLED) charged = (await handler(q, data as Data, pre)) || null
        else await accountBestEffort(q, () => handler(q, data as Data, pre), { source: 'direct', type })
      }
      return stored
    }
    inserted = await withTransaction(db, store)
  } catch (err) {
    // Nothing was recorded. A retry helps only when the database itself
    // failed; any other error would fail the same way forever, so it is
    // acknowledged and left to Sentry.
    const transient = isTransientDbError(err)
    Sentry.captureException(err, {
      tags: { event: 'tucopramp_direct_webhook_persist_failed', transient: String(transient) },
      extra: { event_id: eventId, type },
    })
    log.error(
      `webhook persist failed for ${eventId} (transient=${transient}): ${
        describeError(err)
      }`,
    )
    markCaptured(res)
    if (transient) return res.status(503).json({ code: 'webhook_storage_unavailable' })
    await recordDeadLetter(db, { source: 'direct', eventId, type, err })
    return res.status(200).json({ received: false })
  }

  log.warn(
    JSON.stringify({
      event: 'tucopramp_direct_webhook_received',
      type,
      event_id: eventId,
      outcome: inserted ? 'stored' : 'duplicate',
    }),
  )
  tucoprampWebhookEventsTotal.inc({ type, outcome: inserted ? 'stored' : 'duplicate' })

  // Pausing calls upstream: it runs after the receipt, never delays it.
  if (charged) schedulePause(db, charged.clientKey, charged.service)

  return res.status(200).json({ received: true })
})

export default router
