import { Router, Request, Response } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import type { Pool } from 'pg'
import { keccak256, type Hex } from 'viem'
import { recoverAuthorizationAddress } from 'viem/utils'
import { DEVICE_SESSION_HEADER } from '../device-attestation/gate'
import { pseudonym, readSession, type DeviceSession } from '../device-attestation/tokens'
import { activationOpen, delegationOf } from '../lib/batchExecutor'
import { publicClientIp } from '../lib/clientIp'
import { getDb } from '../lib/db'
import { env, parseEnvBigInt } from '../lib/env'
import { markCaptured } from '../lib/errorReporting'
import { HEX_ADDRESS_RE, HEX_BYTES32_RE } from '../lib/hex'
import { createLogger } from '../lib/logger'
import {
  BATCH_EXECUTOR_ADDRESS,
  CELO_MAINNET_CHAIN_ID,
  DELEGATION_TARGET_ADDRESS,
  DELEGATION_TARGET_CODE_HASH,
} from '../lib/networks'
import { getRedis } from '../lib/redis'
import { Sentry } from '../lib/sentry'
import { wriRelayTxOutcomeTotal } from '../lib/metrics'
import { logStatsigEvent } from '../lib/statsig'
import {
  holdsMinimum,
  isUnknownToNetwork,
  nextRelayNonce,
  recordSigned,
  releaseDropped,
  reserveActivation,
  settleActivation,
  settleLate,
  withSendLock,
  type ActivationRefusal,
} from '../lib/wriActivations'
import { getRelayClients } from '../lib/wriRelay'
import {
  releaseDelegateRelaySlot,
  tryAcquireDelegateRelaySlot,
  tryAcquireGlobalRelaySlot,
  WRI_GLOBAL_LIMIT_DEFAULT,
  WRI_GLOBAL_LIMIT_WINDOW_SECONDS,
  WRI_RATE_LIMIT_WINDOW_SECONDS,
} from '../lib/wriRateLimit'
import { hashWalletAddress } from '../lib/pii'
import { describeError } from '../tucopramp-limits/dead-letters'

const router = Router()
const log = createLogger('routes:wri')

// Re-exports kept for the small number of tests that import these from the
// route module rather than from `lib/networks`.
export const CELO_CHAIN_ID = CELO_MAINNET_CHAIN_ID
export { BATCH_EXECUTOR_ADDRESS }

const DEFAULT_MIN_BALANCE_WEI = 500000000000000000n
// Still pays below this, but asks for a top-up.
const DEFAULT_LOW_BALANCE_WEI = 1000000000000000000n
// Second threshold for Sentry alert level escalation. Below this the
// hot wallet is close enough to empty that an operator page is
// justified even if the relay is still (barely) serving requests.
// Kept below the min-balance gate so the primary 503 fires first; this
// const is only for Sentry level classification.
const DEFAULT_CRITICAL_BALANCE_WEI = 100000000000000000n // 0.1 CELO
// Sentry captureMessage throttle window. The balance-low branch fires
// on every blocked request; without a throttle a sustained low-balance
// window emits one event per request and burns Sentry quota during the
// exact incident the alert is meant to page on. Keyed by level: an
// escalation from warning -> critical crosses the throttle.
const RELAY_ALERT_THROTTLE_MS = 5 * 60 * 1000
const relayAlertLastFiredAt = new Map<string, number>()

export function _resetRelayAlertThrottleForTests(): void {
  relayAlertLastFiredAt.clear()
}
const DEFAULT_MAX_GAS = 1000000n
const RECEIPT_TIMEOUT_MS = 30_000
const POST_MINING_MAX_ATTEMPTS = 4
const POST_MINING_RETRY_DELAY_MS = 500

// Per-IP tier: 20 relays per IP per minute. The global 300 req/min/IP ceiling
// in app.ts is shared across every endpoint; this tighter route-specific
// limit blocks address-spraying from a single source. Tunable via env so the
// number can be calibrated against real prod traffic. Setting the env var to
// 0 disables the limiter (used in tests via jest.setup.ts).
const DEFAULT_PER_IP_LIMIT = 20n
const PER_IP_WINDOW_MS = 60_000

function getPerIpLimit(): number {
  return Number(parseEnvBigInt('WRI_RELAY_PER_IP_LIMIT', DEFAULT_PER_IP_LIMIT))
}

export const perIpLimiter = rateLimit({
  windowMs: PER_IP_WINDOW_MS,
  limit: getPerIpLimit,
  // Skip when the configured limit is 0. Returning true bypasses the limiter
  // for this request without consuming a slot.
  skip: () => getPerIpLimit() === 0,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'ip rate limited' },
})

const Y_PARITY_RE = /^0x[01]$/

interface IncomingSignedAuthorization {
  chainId: unknown
  address: unknown
  nonce: unknown
  yParity: unknown
  r: unknown
  s: unknown
}

interface RequestBody {
  userAddress?: unknown
  signedAuthorization?: unknown
}

interface ParsedAuth {
  chainId: number
  address: Hex
  nonce: number
  yParity: number
  r: Hex
  s: Hex
}

// Hex string of any length, used only to parse small numeric fields (chainId,
// nonce) where r/s would be rejected by the bytes32 check below.
const SHORT_HEX_RE = /^0x[a-fA-F0-9]*$/

function parseHexBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string') return null
  if (!SHORT_HEX_RE.test(value)) return null
  if (value === '0x') return 0n
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

function parseAuthorization(raw: unknown): ParsedAuth | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as IncomingSignedAuthorization

  const chainIdBn = parseHexBigInt(obj.chainId)
  if (chainIdBn === null) return null
  if (chainIdBn > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const chainId = Number(chainIdBn)

  if (typeof obj.address !== 'string' || !HEX_ADDRESS_RE.test(obj.address)) return null
  const address = obj.address as Hex

  const nonceBn = parseHexBigInt(obj.nonce)
  if (nonceBn === null) return null
  if (nonceBn < 0n || nonceBn > BigInt(Number.MAX_SAFE_INTEGER)) return null
  const nonce = Number(nonceBn)

  if (typeof obj.yParity !== 'string' || !Y_PARITY_RE.test(obj.yParity)) return null
  const yParity = obj.yParity === '0x1' ? 1 : 0

  // r/s MUST be exactly 32 bytes. Variable-length hex would let `0x` or other
  // truncated values reach viem's signature recovery with undefined behavior.
  if (typeof obj.r !== 'string' || !HEX_BYTES32_RE.test(obj.r)) return null
  if (typeof obj.s !== 'string' || !HEX_BYTES32_RE.test(obj.s)) return null

  return {
    chainId,
    address,
    nonce,
    yParity,
    r: obj.r as Hex,
    s: obj.s as Hex,
  }
}

// The session proves a genuine app on a real phone, for this wallet: one is
// only issued once Google or Apple vouched for it, in monitor mode too.
// Demanded here whatever DEVICE_ATTESTATION_MODE says.
function readDeviceSession(
  req: Request,
  secret: string,
  userAddressLower: string,
): { device: string } | { problem: string } {
  const token = req.header(DEVICE_SESSION_HEADER)?.trim()
  if (!token) return { problem: 'device session required' }
  let session: DeviceSession | null = null
  try {
    session = token.length <= 2048 ? readSession(secret, token) : null
  } catch {
    return { problem: 'device session invalid' }
  }
  if (!session || session.wallet.toLowerCase() !== userAddressLower) {
    return { problem: 'device session invalid' }
  }
  if (session.expiresAt * 1000 <= Date.now()) return { problem: 'device session expired' }
  return { device: session.device }
}

// One home connection hands out a whole IPv6 /64, so that counts as one client.
function clientRef(req: Request, secret: string): string {
  return pseudonym(secret, 'ip', ipKeyGenerator(publicClientIp(req.ip) ?? req.ip ?? 'unknown', 64))
}

const REFUSALS: Record<ActivationRefusal, { status: number; error: string; retryAfter?: number }> = {
  already_used: { status: 409, error: 'activation already used' },
  ip_limit: { status: 429, error: 'activation limit reached', retryAfter: 24 * 60 * 60 },
  device_limit: { status: 429, error: 'activation limit reached', retryAfter: 24 * 60 * 60 },
  hourly_limit: { status: 429, error: 'activations busy', retryAfter: 60 * 60 },
  daily_budget: { status: 503, error: 'activations paused', retryAfter: 60 * 60 },
}

function refuse(res: Response, status: number, error: string): Response {
  wriRelayTxOutcomeTotal.inc({ outcome: error.replace(/ /g, '_') })
  log.warn(`delegate-relay refused: ${status} ${error}`)
  return res.status(status).json({ error })
}

// At most one event per level and window. No address: there is one relay.
function alertRelayBalance(balance: bigint, min: bigint, critical: bigint): void {
  const severity = balance < critical ? 'critical' : balance < min ? 'warning' : 'low'
  log.warn(`relay balance ${severity}: balance=${balance.toString()} minBalance=${min.toString()}`)
  const nowMs = Date.now()
  const lastFired = relayAlertLastFiredAt.get(severity)
  if (lastFired != null && nowMs - lastFired < RELAY_ALERT_THROTTLE_MS) return
  relayAlertLastFiredAt.set(severity, nowMs)
  Sentry.captureMessage('wri_relay_balance_low', {
    level: severity === 'critical' ? 'error' : 'warning',
    fingerprint: ['wri_relay_balance_low', severity],
    tags: { event: 'wri_relay_balance_low', severity, provider: 'wri_relay' },
    extra: {
      balanceWei: balance.toString(),
      minBalanceWei: min.toString(),
      criticalBalanceWei: critical.toString(),
    },
  })
}

router.post('/api/wri/delegate-relay', perIpLimiter, async (req: Request, res: Response) => {
  const executor = DELEGATION_TARGET_ADDRESS
  if (!activationOpen()) return refuse(res, 503, 'activation disabled')

  const body = (req.body ?? {}) as RequestBody

  if (typeof body.userAddress !== 'string' || !HEX_ADDRESS_RE.test(body.userAddress)) {
    return refuse(res, 400, 'invalid userAddress')
  }
  const userAddress = body.userAddress as Hex
  const userAddressLower = userAddress.toLowerCase()

  const auth = parseAuthorization(body.signedAuthorization)
  if (!auth) {
    return refuse(res, 400, 'invalid signedAuthorization')
  }

  if (auth.chainId !== CELO_MAINNET_CHAIN_ID) {
    return refuse(res, 400, 'invalid chainId')
  }

  if (auth.address.toLowerCase() !== executor.toLowerCase()) {
    return refuse(res, 400, 'invalid delegation target')
  }

  const deviceSecret = env.DEVICE_SESSION_SECRET
  const db = getDb()
  if (!deviceSecret || !db) {
    log.error('delegate-relay needs DEVICE_SESSION_SECRET and DATABASE_URL')
    return refuse(res, 503, 'relay temporarily unavailable')
  }
  const session = readDeviceSession(req, deviceSecret, userAddressLower)
  if ('problem' in session) return refuse(res, 401, session.problem)

  const relay = getRelayClients()
  if (!relay) {
    log.error('relay hot wallet not configured (WRI_RELAY_PK missing or invalid)')
    return refuse(res, 503, 'relay temporarily unavailable')
  }

  // Global token bucket: caps total relay submissions across ALL addresses + IPs
  // per minute. Defense in depth against address-spraying that bypasses the
  // per-IP tier (e.g. attacker distributed across many source IPs).
  // Fail-closed when Redis is unavailable - the bucket needs shared state.
  // Setting WRI_RELAY_GLOBAL_LIMIT=0 disables the tier (used in tests).
  const redis = getRedis()
  const globalLimit = Number(parseEnvBigInt('WRI_RELAY_GLOBAL_LIMIT', BigInt(WRI_GLOBAL_LIMIT_DEFAULT)))
  if (globalLimit > 0) {
    let globalSlot: { acquired: boolean; ttlSeconds?: number; count?: number }
    try {
      globalSlot = await tryAcquireGlobalRelaySlot(redis, globalLimit)
    } catch (err) {
      log.error('global rate-limit error:', err instanceof Error ? err.message : err)
      return refuse(res, 503, 'rate limiter unavailable')
    }
    if (!globalSlot.acquired) {
      res.setHeader(
        'Retry-After',
        String(globalSlot.ttlSeconds ?? WRI_GLOBAL_LIMIT_WINDOW_SECONDS),
      )
      log.warn(
        `global relay bucket exhausted: count=${globalSlot.count ?? 'unknown'} limit=${globalLimit}`,
      )
      return refuse(res, 429, 'relay globally rate limited')
    }
  }

  let recovered: string
  try {
    recovered = await recoverAuthorizationAddress({
      authorization: {
        address: auth.address,
        chainId: auth.chainId,
        nonce: auth.nonce,
        yParity: auth.yParity,
        r: auth.r,
        s: auth.s,
      },
    })
  } catch (err) {
    log.warn(
      'signature recovery failed:',
      err instanceof Error ? err.message : err,
    )
    return refuse(res, 400, 'invalid signature')
  }
  if (recovered.toLowerCase() !== userAddressLower) {
    log.warn(
      `recovered signer mismatch: recovered=${hashWalletAddress(recovered)} userAddress=${hashWalletAddress(userAddress)}`,
    )
    return refuse(res, 400, 'invalid signature')
  }

  let onChainNonce: bigint
  try {
    onChainNonce = BigInt(
      await relay.publicClient.getTransactionCount({ address: userAddress, blockTag: 'latest' }),
    )
  } catch (err) {
    log.warn('getTransactionCount failed:', err instanceof Error ? err.message : err)
    return refuse(res, 502, 'rpc unavailable')
  }
  // Nonce MUST equal the on-chain nonce exactly. The previous window of
  // [-1, +1] admitted two ambiguous cases without payoff:
  //   - delta = -1: stale auth (lower than chain) - tx submission would
  //     always fail with "nonce too low"; we may as well reject up front.
  //   - delta = +1: future-nonce auth - the wallet would need to submit a
  //     prior tx before this one anyway; relaying it would either revert
  //     (nonce gap) or burn relay gas on a redundant delegation after the
  //     prior one already delegated the EOA. The already_delegated short-
  //     circuit + the post-mining getCode poll downstream already cover
  //     the propagation-lag case that motivated the original window.
  const submittedNonce = BigInt(auth.nonce)
  if (submittedNonce !== onChainNonce) {
    return refuse(res, 400, 'nonce mismatch')
  }

  let userCode: Hex
  try {
    const fetched = await relay.publicClient.getCode({ address: userAddress })
    userCode = (fetched ?? '0x') as Hex
  } catch (err) {
    log.warn('getCode failed:', err instanceof Error ? err.message : err)
    return refuse(res, 502, 'rpc unavailable')
  }
  const delegation = delegationOf(userCode)
  if (delegation === 'other') return refuse(res, 409, 'wallet has other code')
  if (delegation === 'current') {
    wriRelayTxOutcomeTotal.inc({ outcome: 'already_delegated' })
    return res.json({
      status: 'already_delegated',
      userAddress,
      delegatedTo: executor,
    })
  }

  let targetCode: Hex | undefined
  try {
    targetCode = await relay.publicClient.getCode({ address: executor })
  } catch (err) {
    log.warn('target getCode failed:', describeError(err))
    return refuse(res, 502, 'rpc unavailable')
  }
  if (!targetCode || keccak256(targetCode) !== DELEGATION_TARGET_CODE_HASH) {
    log.error(`delegation target ${executor} does not have the expected code`)
    return refuse(res, 503, 'delegation target unverified')
  }

  let relayBalance: bigint
  try {
    relayBalance = await relay.publicClient.getBalance({ address: relay.account.address })
  } catch (err) {
    log.warn('getBalance failed:', err instanceof Error ? err.message : err)
    return refuse(res, 502, 'rpc unavailable')
  }
  const minBalance = parseEnvBigInt('WRI_RELAY_MIN_CELO_BALANCE', DEFAULT_MIN_BALANCE_WEI)
  const criticalBalance = parseEnvBigInt(
    'WRI_RELAY_CRITICAL_CELO_BALANCE',
    DEFAULT_CRITICAL_BALANCE_WEI,
  )
  const lowBalance = parseEnvBigInt('WRI_RELAY_LOW_CELO_BALANCE', DEFAULT_LOW_BALANCE_WEI)
  if (relayBalance < minBalance || relayBalance < lowBalance) {
    alertRelayBalance(relayBalance, minBalance, criticalBalance)
  }
  if (relayBalance < minBalance) {
    markCaptured(res)
    return refuse(res, 503, 'relay balance too low')
  }

  try {
    if (!(await holdsMinimum(relay.publicClient, userAddress))) {
      return refuse(res, 403, 'wallet balance too low')
    }
  } catch (err) {
    log.warn('minimum balance check failed:', describeError(err))
    return refuse(res, 503, 'wallet balance unavailable')
  }

  // Fail-closed: a Redis outage previously fell back to `acquired: true` so an
  // attacker could drain the relay hot wallet during downtime. The library now
  // falls back to a bounded in-memory store when Redis is absent (passing `null`),
  // and any unexpected Redis error returns 503 instead of bypassing the limit.
  let slot: { acquired: boolean; ttlSeconds?: number }
  try {
    slot = await tryAcquireDelegateRelaySlot(redis, userAddressLower)
  } catch (err) {
    log.error('rate-limit store error:', err instanceof Error ? err.message : err)
    return refuse(res, 503, 'rate limiter unavailable')
  }
  if (!slot.acquired) {
    res.setHeader('Retry-After', String(slot.ttlSeconds ?? WRI_RATE_LIMIT_WINDOW_SECONDS))
    return refuse(res, 429, 'address rate limited')
  }

  const maxGas = parseEnvBigInt('WRI_RELAY_MAX_GAS', DEFAULT_MAX_GAS)
  let fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
  try {
    fees = await relay.publicClient.estimateFeesPerGas()
  } catch (err) {
    log.warn('estimateFeesPerGas failed:', describeError(err))
    return refuse(res, 502, 'rpc unavailable')
  }

  const wanted = {
    userAddress,
    executor,
    ipRef: clientRef(req, deviceSecret),
    deviceRef: session.device,
    maxCostWei: maxGas * fees.maxFeePerGas,
  }
  let reservation: Awaited<ReturnType<typeof reserveActivation>>
  try {
    reservation = await reserveActivation(db, wanted)
    if ('refused' in reservation && reservation.refused === 'already_used') {
      const freed = await releaseDropped(db, relay.publicClient, {
        userAddress,
        executor,
        relay: relay.account.address,
      })
      if (freed) reservation = await reserveActivation(db, wanted)
    }
    if ('refused' in reservation && reservation.refused === 'daily_budget') {
      const settled = await settleLate(db, relay.publicClient)
      if (settled > 0) reservation = await reserveActivation(db, wanted)
    }
  } catch (err) {
    log.error('activation reserve failed:', describeError(err))
    return refuse(res, 503, 'activation store unavailable')
  }
  if ('refused' in reservation) {
    const { status, error, retryAfter } = REFUSALS[reservation.refused]
    if (retryAfter) res.setHeader('Retry-After', String(retryAfter))
    return refuse(res, status, error)
  }
  const { id } = reservation
  // A record that can't be updated keeps counting at its maximum cost.
  const settle = (outcome: Parameters<typeof settleActivation>[2], conn: Pick<Pool, 'query'> = db) =>
    settleActivation(conn, id, outcome).catch((err) => {
      log.error('activation settle failed:', describeError(err))
    })

  // Asking again at once is safe: the record above still counts toward the
  // limits per phone and per network.
  const refuseUnsent = async () => {
    await releaseDelegateRelaySlot(redis, userAddressLower).catch((err) => {
      log.warn('address slot not released:', describeError(err))
    })
    return refuse(res, 502, 'relay tx submission failed')
  }

  // Signed here and recorded before it goes out: if the answer to the send is
  // lost, the hash tells whether it has to be paid for.
  let sent: { txHash: Hex; lost: boolean }
  try {
    sent = await withSendLock(db, async (conn) => {
      const nonce = await nextRelayNonce(conn, relay.publicClient, relay.account.address)
      const request = await relay.walletClient.prepareTransactionRequest({
        account: relay.account,
        chain: relay.walletClient.chain,
        to: relay.account.address,
        value: 0n,
        nonce,
        gas: maxGas,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        authorizationList: [
          {
            address: auth.address,
            chainId: auth.chainId,
            nonce: auth.nonce,
            yParity: auth.yParity,
            r: auth.r,
            s: auth.s,
          },
        ],
      })
      const signed = await relay.walletClient.signTransaction(request)
      const txHash = keccak256(signed)
      await recordSigned(conn, id, { txHash, relay: relay.account.address, nonce })
      try {
        await relay.publicClient.sendRawTransaction({ serializedTransaction: signed })
        return { txHash, lost: false }
      } catch (err) {
        log.error('send failed:', err instanceof Error ? err.message : err)
        const lost = await isUnknownToNetwork(relay.publicClient, txHash)
        // Settled before the next one picks its nonce, so it takes this one.
        if (lost) await settle({ status: 'not_sent', costWei: 0n }, conn)
        return { txHash, lost }
      }
    })
  } catch (err) {
    log.error('activation not signed or not recorded:', describeError(err))
    await settle({ status: 'not_sent', costWei: 0n })
    return refuseUnsent()
  }
  if (sent.lost) return refuseUnsent()
  const { txHash } = sent

  let costWei: bigint | undefined
  try {
    const receipt = await relay.publicClient.waitForTransactionReceipt({
      hash: txHash,
      timeout: RECEIPT_TIMEOUT_MS,
    })
    // Another service can spend from the same relay wallet. If it took this
    // nonce, viem answers with the receipt of that transaction: this one can
    // never be mined, so it cost nothing and the wallet can ask again.
    if (receipt.transactionHash.toLowerCase() !== txHash) {
      await settle({ status: 'not_sent', costWei: 0n })
      log.error(`relay nonce taken by another transaction: hash=${txHash} minedHash=${receipt.transactionHash}`)
      return refuseUnsent()
    }
    costWei = receipt.gasUsed * receipt.effectiveGasPrice
    if (receipt.status !== 'success') {
      await settle({ status: 'reverted', costWei })
      // Log only the receipt fields useful for diagnosis. JSON.stringify on the
      // full receipt also serialises receipt.logs which may include event data
      // from attacker-influenced contracts; trimming caps log volume and avoids
      // log-injection / log-shipping leakage on a hot relay-revert path.
      log.error(
        `relay tx reverted: hash=${txHash} status=${receipt.status} blockNumber=${receipt.blockNumber?.toString() ?? 'unknown'} gasUsed=${receipt.gasUsed?.toString() ?? 'unknown'}`,
      )
      return refuse(res, 502, 'relay tx reverted')
    }
  } catch (err) {
    log.error('waitForTransactionReceipt failed:', err instanceof Error ? err.message : err)
    return refuse(res, 502, 'relay tx unconfirmed')
  }

  // Forno occasionally lags state propagation behind receipt availability; the
  // receipt is already SUCCESS at this point, so a short retry loop absorbs
  // the gap without changing semantics.
  let postCode: Hex = '0x' as Hex
  for (let attempt = 0; attempt < POST_MINING_MAX_ATTEMPTS; attempt++) {
    try {
      const fetched = await relay.publicClient.getCode({ address: userAddress })
      postCode = (fetched ?? '0x') as Hex
    } catch (err) {
      log.warn('post-mining getCode failed:', err instanceof Error ? err.message : err)
      await settle({ status: 'unverified', costWei })
      return refuse(res, 502, 'relay tx unverified')
    }
    if (delegationOf(postCode) === 'current') break
    if (attempt < POST_MINING_MAX_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, POST_MINING_RETRY_DELAY_MS))
    }
  }
  if (delegationOf(postCode) !== 'current') {
    await settle({ status: 'unverified', costWei })
    log.error(
      `post-mining delegation not detected after ${POST_MINING_MAX_ATTEMPTS} attempts: hash=${txHash} userAddress=${hashWalletAddress(userAddress)} code=${postCode}`,
    )
    return refuse(res, 502, 'relay tx unverified')
  }

  await settle({ status: 'delegated', costWei })
  wriRelayTxOutcomeTotal.inc({ outcome: 'delegated' })
  logStatsigEvent({
    walletAddress: userAddress.toLowerCase(),
    event: 'wri_delegate_relay_ok',
    metadata: {
      txHash,
      delegatedTo: executor,
    },
  })

  return res.json({
    status: 'delegated',
    txHash,
    userAddress,
    delegatedTo: executor,
  })
})

export default router
