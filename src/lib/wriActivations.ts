import type { Pool, PoolClient } from 'pg'
import {
  erc20Abi,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Hex,
  type PublicClient,
} from 'viem'
import { env } from './env'
import { fetchSingleTokenPrice } from './priceProviders'

// What stops a stranger from spending the relay's CELO: every delegation it
// pays for is recorded, and the limits are counted from those records.

export type ActivationRefusal = 'already_used' | 'ip_limit' | 'device_limit' | 'hourly_limit' | 'daily_budget'

export type ActivationOutcome = 'not_sent' | 'reverted' | 'unverified' | 'delegated'

const SEND_LOCK = 'wri_relay_send'
const SEND_LOCK_ATTEMPTS = 60
const SEND_LOCK_RETRY_MS = 250
const LOOKUP_ATTEMPTS = 3
const LOOKUP_DELAY_MS = 1_000
const LATE_BATCH = 20

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function reserveActivation(
  db: Pool,
  input: { userAddress: string; executor: string; ipRef: string; deviceRef: string; maxCostWei: bigint },
): Promise<{ id: string } | { refused: ActivationRefusal }> {
  const user = input.userAddress.toLowerCase()
  const executor = input.executor.toLowerCase()
  const conn = await db.connect()
  let broken: Error | undefined
  try {
    await conn.query('BEGIN')
    // One reservation at a time, or two requests could both see the last slot.
    await conn.query("SELECT pg_advisory_xact_lock(hashtext('wri_activations'))")
    // A row gets its hash before the transaction goes out, so an old one
    // without a hash is a request that died before sending anything.
    await conn.query(
      `UPDATE wri_activations SET status = 'not_sent', cost_wei = 0, updated_at = now()
       WHERE status = 'pending' AND tx_hash IS NULL AND created_at < now() - interval '10 minutes'`,
    )
    const { rows } = await conn.query<{
      used: boolean
      by_ip: number
      by_device: number
      last_hour: number
      spent: string
    }>(
      `SELECT
         EXISTS (SELECT 1 FROM wri_activations
                 WHERE user_address = $1 AND executor = $2 AND status <> 'not_sent') AS used,
         count(*) FILTER (WHERE ip_ref = $3)::int AS by_ip,
         count(*) FILTER (WHERE device_ref = $4)::int AS by_device,
         count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS last_hour,
         coalesce(sum(cost_wei), 0)::text AS spent
       FROM wri_activations WHERE created_at > now() - interval '24 hours'`,
      [user, executor, input.ipRef, input.deviceRef],
    )
    const seen = rows[0]!
    let refused: ActivationRefusal | null = null
    if (seen.used) refused = 'already_used'
    else if (seen.by_ip >= env.WRI_ACTIVATIONS_PER_IP_DAY) refused = 'ip_limit'
    else if (seen.by_device >= env.WRI_ACTIVATIONS_PER_DEVICE_DAY) refused = 'device_limit'
    else if (seen.last_hour >= env.WRI_ACTIVATIONS_PER_HOUR) refused = 'hourly_limit'
    else if (BigInt(seen.spent) + input.maxCostWei > env.WRI_ACTIVATIONS_DAILY_BUDGET_WEI) refused = 'daily_budget'
    if (refused) {
      await conn.query('COMMIT')
      return { refused }
    }
    const inserted = await conn.query<{ id: string }>(
      `INSERT INTO wri_activations (user_address, executor, ip_ref, device_ref, cost_wei)
       VALUES ($1, $2, $3, $4, $5) RETURNING id::text`,
      [user, executor, input.ipRef, input.deviceRef, input.maxCostWei.toString()],
    )
    await conn.query('COMMIT')
    return { id: inserted.rows[0]!.id }
  } catch (err) {
    await conn.query('ROLLBACK').catch((e: Error) => {
      broken = e
    })
    throw err
  } finally {
    conn.release(broken)
  }
}

// Keeps the hash of a signed transaction before it goes out, so a send that
// ends in doubt still counts. Throws unless the reservation is still open.
export async function recordSigned(
  db: Pick<Pool, 'query'>,
  id: string,
  signed: { txHash: Hex; relay: string; nonce: number },
): Promise<void> {
  const { rowCount } = await db.query(
    `UPDATE wri_activations
     SET status = 'unverified', tx_hash = $2, relay_address = $3, relay_nonce = $4, updated_at = now()
     WHERE id = $1 AND status = 'pending'`,
    [id, signed.txHash, signed.relay.toLowerCase(), signed.nonce],
  )
  if (rowCount !== 1) throw new Error('reservation is gone')
}

// Runs `work` while no other activation is being signed or sent, or two could
// take the same nonce and one would replace the other. `work` must write
// through the connection it gets: waiting for a second one could deadlock.
// Not a transaction, so what it writes is kept at once.
export async function withSendLock<T>(db: Pool, work: (conn: PoolClient) => Promise<T>): Promise<T> {
  const conn = await db.connect()
  let broken: Error | undefined
  try {
    let locked = false
    for (let attempt = 0; attempt < SEND_LOCK_ATTEMPTS && !locked; attempt++) {
      if (attempt > 0) await sleep(SEND_LOCK_RETRY_MS)
      const { rows } = await conn.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [
        SEND_LOCK,
      ])
      locked = rows[0]!.locked
    }
    if (!locked) throw new Error('relay is busy')
    try {
      return await work(conn)
    } finally {
      // A connection that can't unlock is closed, which unlocks it.
      await conn.query('SELECT pg_advisory_unlock(hashtext($1))', [SEND_LOCK]).catch((e: Error) => {
        broken = e
      })
    }
  } finally {
    conn.release(broken)
  }
}

// The network's own count can miss a transaction sent seconds ago through
// another node, so the recorded ones count too. Only for 2 minutes: a dropped
// one leaves a gap that the next activation has to fill.
export async function nextRelayNonce(
  db: Pick<Pool, 'query'>,
  client: Pick<PublicClient, 'getTransactionCount'>,
  relay: Hex,
): Promise<number> {
  const pending = await client.getTransactionCount({ address: relay, blockTag: 'pending' })
  const { rows } = await db.query<{ last: number | null }>(
    `SELECT max(relay_nonce)::int AS last FROM wri_activations
     WHERE relay_address = $1 AND status <> 'not_sent' AND updated_at > now() - interval '2 minutes'`,
    [relay.toLowerCase()],
  )
  return Math.max(pending, (rows[0]?.last ?? -1) + 1)
}

// True only when the node answers, every time, that it has neither the
// transaction nor its receipt. In doubt it counts as sent.
export async function isUnknownToNetwork(
  client: Pick<PublicClient, 'getTransaction' | 'getTransactionReceipt'>,
  hash: Hex,
): Promise<boolean> {
  for (let attempt = 0; attempt < LOOKUP_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(LOOKUP_DELAY_MS)
    const [tx, receipt] = await Promise.allSettled([
      client.getTransaction({ hash }),
      client.getTransactionReceipt({ hash }),
    ])
    if (tx.status === 'fulfilled' || !(tx.reason instanceof TransactionNotFoundError)) return false
    if (receipt.status === 'fulfilled' || !(receipt.reason instanceof TransactionReceiptNotFoundError)) return false
  }
  return true
}

// Frees a wallet whose transaction was dropped: over an hour old, unknown to
// the network, and with its nonce already used by another, so it can't be mined
// later. The caller has checked that the wallet isn't on this executor.
export async function releaseDropped(
  db: Pool,
  client: Pick<PublicClient, 'getTransactionCount' | 'getTransaction' | 'getTransactionReceipt'>,
  input: { userAddress: string; executor: string; relay: Hex },
): Promise<boolean> {
  const { rows } = await db.query<{ id: string; tx_hash: Hex; relay_nonce: number }>(
    `SELECT id::text, tx_hash, relay_nonce::int FROM wri_activations
     WHERE user_address = $1 AND executor = $2 AND relay_address = $3
       AND status = 'unverified' AND created_at < now() - interval '1 hour'`,
    [input.userAddress.toLowerCase(), input.executor.toLowerCase(), input.relay.toLowerCase()],
  )
  const row = rows[0]
  if (!row) return false
  const confirmed = await client.getTransactionCount({ address: input.relay, blockTag: 'latest' })
  if (confirmed <= row.relay_nonce || !(await isUnknownToNetwork(client, row.tx_hash))) return false
  const { rowCount } = await db.query(
    `UPDATE wri_activations SET status = 'not_sent', cost_wei = 0, updated_at = now()
     WHERE id = $1 AND status = 'unverified'`,
    [row.id],
  )
  return rowCount === 1
}

// Puts the real cost on transactions that were mined after their request
// stopped waiting. Until then each one holds its maximum in the daily budget.
// Returns how many were found. The dearest go first: those still at their
// maximum.
export async function settleLate(
  db: Pick<Pool, 'query'>,
  client: Pick<PublicClient, 'getTransactionReceipt'>,
): Promise<number> {
  const { rows } = await db.query<{ id: string; tx_hash: Hex; cost_wei: string }>(
    `SELECT id::text, tx_hash, cost_wei::text FROM wri_activations
     WHERE status = 'unverified' AND tx_hash IS NOT NULL
       AND created_at > now() - interval '24 hours' AND updated_at < now() - interval '1 minute'
     ORDER BY cost_wei DESC LIMIT ${LATE_BATCH}`,
  )
  const settled = await Promise.all(
    rows.map(async (row) => {
      const receipt = await client.getTransactionReceipt({ hash: row.tx_hash }).catch(() => null)
      if (!receipt || receipt.transactionHash.toLowerCase() !== row.tx_hash) return false
      const costWei = receipt.gasUsed * receipt.effectiveGasPrice
      if (costWei === BigInt(row.cost_wei)) return false
      const { rowCount } = await db.query(
        `UPDATE wri_activations SET status = $2, cost_wei = $3, updated_at = now()
         WHERE id = $1 AND status = 'unverified'`,
        [row.id, receipt.status === 'success' ? 'unverified' : 'reverted', costWei.toString()],
      )
      return rowCount === 1
    }),
  )
  return settled.filter(Boolean).length
}

// Without costWei the reserved maximum stays counted.
export async function settleActivation(
  db: Pick<Pool, 'query'>,
  id: string,
  outcome: { status: ActivationOutcome; costWei?: bigint },
): Promise<void> {
  await db.query(
    `UPDATE wri_activations
     SET status = $2, cost_wei = coalesce($3::numeric, cost_wei), updated_at = now()
     WHERE id = $1`,
    [id, outcome.status, outcome.costWei?.toString() ?? null],
  )
}

const DOLLARS: ReadonlyArray<{ token: Hex; decimals: number }> = [
  { token: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', decimals: 6 }, // USDC
  { token: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e', decimals: 6 }, // USDT
  { token: '0x765DE816845861e75A25fCA122bb6898B8B1282a', decimals: 18 }, // USDm
]
const XAUT0: Hex = '0xaf37E8B6C9ED7f6318979f56Fc287d76c30847ff'
const XAUT0_DECIMALS = 6
const COPM: Hex = '0x8A567e2aE79CA692Bd748aB832081C45de4041eA'
const COPM_DECIMALS = 18

// Whether the wallet holds enough to be worth activating. Throws when a
// balance or a needed price can't be read.
export async function holdsMinimum(client: Pick<PublicClient, 'readContract'>, user: Hex): Promise<boolean> {
  const balanceOf = (token: Hex) =>
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [user] })
  const [gold, pesos, ...dollars] = await Promise.all([
    balanceOf(XAUT0),
    balanceOf(COPM),
    ...DOLLARS.map((d) => balanceOf(d.token)),
  ])
  let usd = 0
  DOLLARS.forEach((d, i) => {
    usd += Number(dollars[i]!) / 10 ** d.decimals
  })
  const min = env.WRI_ACTIVATIONS_MIN_USD
  if (usd >= min) return true
  let unpriced = false
  for (const [symbol, amount] of [
    ['COPm', Number(pesos) / 10 ** COPM_DECIMALS],
    ['XAUt', Number(gold) / 10 ** XAUT0_DECIMALS],
  ] as const) {
    if (amount === 0) continue
    const price = await fetchSingleTokenPrice(symbol)
    if (price) usd += amount * price.priceUsd
    else unpriced = true
    if (usd >= min) return true
  }
  if (unpriced) throw new Error('no price')
  return false
}
