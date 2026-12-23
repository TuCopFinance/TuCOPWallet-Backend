import { createHash } from 'crypto'
import type { Pool } from 'pg'
import { env } from '../lib/env'
import { partyClientKey } from '../tucopramp-limits/engine'
import { resolveParty } from '../tucopramp-limits/party'
import { DEVICE_SESSION_HEADER, type GateRejection } from './gate'
import { deviceMissing, deviceMode, deviceNoted, deviceSignal } from './signals'
import { pseudonym, readSession } from './tokens'

export interface PartyGateRequest {
  header: (name: string) => string | undefined
  upstream: string
  consumerKey: string
  db: Pick<Pool, 'query'> | null
  now: Date
}

// A device session is tied to the first party it is used with, so one attested
// phone cannot lend its session to other parties. Runs after deviceGateFor has
// accepted the session, on platform calls only.
export async function devicePartyGateFor(req: PartyGateRequest): Promise<GateRejection | null> {
  const mode = deviceMode()
  const secret = env.DEVICE_SESSION_SECRET
  if (mode === 'off' || !secret) return null
  const token = req.header(DEVICE_SESSION_HEADER)?.trim()
  const partyToken = req.header('X-TuCOPRamp-Party-Session')?.trim()
  if (!token || !partyToken) return null
  const session = token.length <= 2048 ? readSession(secret, token) : null
  if (!session) return null
  const enforced = mode === 'enforce'
  const unavailable = (reason: string): GateRejection | null => {
    deviceMissing(reason, enforced)
    return enforced ? { status: 503, code: 'device_check_unavailable' } : null
  }

  if (!req.db) return unavailable('party_binding_unavailable')
  let partyId: string
  try {
    const party = await resolveParty(partyToken, req.upstream, req.consumerKey)
    // No party yet, or a dead party session: upstream answers that.
    if (party.kind !== 'party') return null
    partyId = party.partyId
  } catch {
    return unavailable('party_lookup_failed')
  }

  const sessionRef = createHash('sha256').update(token).digest('hex')
  const partyRef = pseudonym(secret, 'party', partyId)
  const clientKey = partyClientKey(partyId)
  let bound: string | undefined
  let owner: { owner: string | null; others: boolean } | undefined
  try {
    const { rows } = await req.db.query<{ party_ref: string }>(
      `INSERT INTO device_session_parties (session_ref, party_ref, expires_at)
       VALUES ($1, $2, to_timestamp($3))
       ON CONFLICT (session_ref) DO UPDATE SET session_ref = EXCLUDED.session_ref
       RETURNING party_ref`,
      [sessionRef, partyRef, session.expiresAt],
    )
    bound = rows[0]?.party_ref
    const linked = await req.db.query<{ owner: string | null; others: boolean }>(
      `SELECT (SELECT client_key FROM ramp_client_wallets WHERE wallet_address = $1) AS owner,
              EXISTS (SELECT 1 FROM ramp_client_wallets WHERE client_key = $2 AND wallet_address <> $1) AS others`,
      [session.wallet, clientKey],
    )
    owner = linked.rows[0]
  } catch {
    return unavailable('party_binding_unavailable')
  }

  if (owner && (owner.owner ? owner.owner !== clientKey : owner.others)) {
    deviceNoted('party_wallet_mismatch')
  }
  if (bound !== partyRef) {
    deviceSignal('device_session_invalid', enforced)
    return enforced ? { status: 401, code: 'device_session_invalid' } : null
  }
  return null
}

export async function purgeDeviceSessionParties(db: Pick<Pool, 'query'>): Promise<void> {
  await db.query('DELETE FROM device_session_parties WHERE expires_at < now()')
}
