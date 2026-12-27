import type { Pool } from 'pg'
import { erc20Abi, type Hex, type PublicClient } from 'viem'
import { env } from './env'
import { fetchSingleTokenPrice } from './priceProviders'

// What stops a stranger from spending the relay's CELO: every delegation it
// pays for is recorded, and the limits are counted from those records.

export type ActivationRefusal = 'already_used' | 'ip_limit' | 'hourly_limit' | 'daily_budget'

export type ActivationOutcome = 'sent' | 'not_sent' | 'reverted' | 'unverified' | 'delegated'

export async function reserveActivation(
  db: Pool,
  input: { userAddress: string; executor: string; ipRef: string; maxCostWei: bigint },
): Promise<{ id: string } | { refused: ActivationRefusal }> {
  const user = input.userAddress.toLowerCase()
  const executor = input.executor.toLowerCase()
  const conn = await db.connect()
  let broken: Error | undefined
  try {
    await conn.query('BEGIN')
    // One reservation at a time, or two requests could both see the last slot.
    await conn.query("SELECT pg_advisory_xact_lock(hashtext('wri_activations'))")
    const { rows } = await conn.query<{ used: boolean; by_ip: number; last_hour: number; spent: string }>(
      `SELECT
         EXISTS (SELECT 1 FROM wri_activations
                 WHERE user_address = $1 AND executor = $2 AND status <> 'not_sent') AS used,
         count(*) FILTER (WHERE ip_ref = $3)::int AS by_ip,
         count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS last_hour,
         coalesce(sum(cost_wei), 0)::text AS spent
       FROM wri_activations WHERE created_at > now() - interval '24 hours'`,
      [user, executor, input.ipRef],
    )
    const seen = rows[0]!
    let refused: ActivationRefusal | null = null
    if (seen.used) refused = 'already_used'
    else if (seen.by_ip >= env.WRI_ACTIVATIONS_PER_IP_DAY) refused = 'ip_limit'
    else if (seen.last_hour >= env.WRI_ACTIVATIONS_PER_HOUR) refused = 'hourly_limit'
    else if (BigInt(seen.spent) + input.maxCostWei > env.WRI_ACTIVATIONS_DAILY_BUDGET_WEI) refused = 'daily_budget'
    if (refused) {
      await conn.query('ROLLBACK')
      return { refused }
    }
    const inserted = await conn.query<{ id: string }>(
      `INSERT INTO wri_activations (user_address, executor, ip_ref, cost_wei)
       VALUES ($1, $2, $3, $4) RETURNING id::text`,
      [user, executor, input.ipRef, input.maxCostWei.toString()],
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

// Without costWei the reserved maximum stays counted.
export async function settleActivation(
  db: Pool,
  id: string,
  outcome: { status: ActivationOutcome; txHash?: Hex; costWei?: bigint },
): Promise<void> {
  await db.query(
    `UPDATE wri_activations
     SET status = $2, tx_hash = coalesce($3, tx_hash), cost_wei = coalesce($4::numeric, cost_wei), updated_at = now()
     WHERE id = $1`,
    [id, outcome.status, outcome.txHash ?? null, outcome.costWei?.toString() ?? null],
  )
}

const DOLLARS: ReadonlyArray<{ token: Hex; decimals: number }> = [
  { token: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', decimals: 6 }, // USDC
  { token: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e', decimals: 6 }, // USDT
  { token: '0x765DE816845861e75A25fCA122bb6898B8B1282a', decimals: 18 }, // USDm
]
const XAUT0: Hex = '0xaf37E8B6C9ED7f6318979f56Fc287d76c30847ff'
const XAUT0_DECIMALS = 6

// Whether the wallet holds enough to be worth activating. Throws when a
// balance or a needed gold price can't be read.
export async function holdsMinimum(client: Pick<PublicClient, 'readContract'>, user: Hex): Promise<boolean> {
  const balanceOf = (token: Hex) =>
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [user] })
  const [gold, ...dollars] = await Promise.all([balanceOf(XAUT0), ...DOLLARS.map((d) => balanceOf(d.token))])
  let usd = 0
  DOLLARS.forEach((d, i) => {
    usd += Number(dollars[i]!) / 10 ** d.decimals
  })
  const min = env.WRI_ACTIVATIONS_MIN_USD
  if (usd >= min) return true
  if (gold === 0n) return false
  const price = await fetchSingleTokenPrice('XAUt')
  if (!price) throw new Error('no gold price')
  return usd + (Number(gold) / 10 ** XAUT0_DECIMALS) * price.priceUsd >= min
}
