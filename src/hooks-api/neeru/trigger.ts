// Builders that translate a Neeru shortcut request into the ordered
// list of tx calldata the wallet will sign and submit. Each builder:
//
// - reads only opaque positional outputs from the on-chain reads (the
//   contract field semantics never leak into source via comments or
//   names; results are tracked by index, mirroring positions.ts);
// - issues one Multicall3 batch for the preflight checks (allowFailure
//   = false so a revert short-circuits with a clear error);
// - returns a `{ to, data, value, networkId }` tuple per tx.

import { encodeFunctionData } from 'viem'
import type { Pool } from 'pg'
import { CONTRACT_ADDRESS, FN, READ_ABI } from '../../neeru-indexer/abi'
import type {
  NeeruCallOutcome,
  NeeruIndexerRpcClient,
} from '../../neeru-indexer/rpc'
import { createLogger } from '../../lib/logger'
import {
  ERC20_ALLOWANCE_ABI,
  ERC20_READ_ABI,
  ERC20_WRITE_ABI,
  HOOKS_READ_ABI,
  HOOKS_WRITE_ABI,
} from '../neeru-abi'
import {
  NEERU_DEPOSIT_TOKEN_ADDRESS,
  hooksApiConfigured,
} from '../config'
import type { NetworkId } from './types'
import { TriggerUserError } from '../trigger-error'

const log = createLogger('hooks-api:neeru:trigger')

const NETWORK_ID: NetworkId = 'celo-mainnet'
const RAY = 10n ** 27n
const TOKEN_INFO_TTL_MS = 30_000
// Upper bound must mirror CATEGORY_COUNT_MAX in positions.ts. Both live
// as source literals because the deposit path runs before catalogue
// resolution and cannot afford a preflight RPC just for validation.
const CATEGORY_ID_MAX = 31
const POSITION_ID_RE = /^\d+$/

// Selector -> reason mapping used when a simulation-first close call
// reverts. Selectors are 4-byte hex (bytecode-recoverable). Reasons are
// wire-boundary strings the wallet branches on to render UX. Any
// selector not in this map propagates as `UNKNOWN` so the caller still
// gets a hint that simulation failed.
export type SimulationReason =
  | 'INTEREST_POOL_LOW'
  | 'ALREADY_CLOSED'
  | 'NOT_OWNER'
  | 'UNKNOWN'
export const REVERT_SELECTORS: Readonly<
  Record<`0x${string}`, SimulationReason>
> = {
  '0x2648b779': 'INTEREST_POOL_LOW',
  '0x9acb7e52': 'ALREADY_CLOSED',
  '0x30cd7471': 'NOT_OWNER',
}

export interface SimulationRevertInfo {
  selector: `0x${string}` | null
  reason: SimulationReason
}

export interface WithdrawFallbackInfo {
  shortcutId: 'withdraw-amount-only'
  transactions: ShortcutTransaction[]
}

// Neeru withdraw simulation happens against `latest` state via eth_call
// through the same RPC pool the indexer uses. See rpc.ts:call. Fail-open
// on RPC-level errors (network / timeout): the wallet-side receipt check
// stays as safety net.
async function simulateWithdrawCall(
  rpc: NeeruIndexerRpcClient,
  from: `0x${string}`,
  data: `0x${string}`,
): Promise<SimulationRevertInfo | null> {
  let outcome: NeeruCallOutcome
  try {
    outcome = await rpc.call({ from, to: CONTRACT_ADDRESS, data })
  } catch (err) {
    log.warn(
      `withdraw simulation RPC failed - falling through to real send: ${err instanceof Error ? err.message : String(err)}`,
    )
    return null
  }
  if (outcome.status === 'ok') return null
  const raw = outcome.revertData
  if (!raw || raw.length < 10) {
    return { selector: raw, reason: 'UNKNOWN' }
  }
  const selector = raw.slice(0, 10).toLowerCase() as `0x${string}`
  const reason = REVERT_SELECTORS[selector] ?? 'UNKNOWN'
  return { selector, reason }
}

export interface ShortcutTransaction {
  to: `0x${string}`
  data: `0x${string}`
  value: string
  networkId: NetworkId
  gas?: string
  estimatedGasUse?: string
}

// Gas hints for shortcut transactions. The wallet-side prepare step runs
// `eth_estimateGas` against LATEST state, which reverts on a batched flow
// where a paired allowance-setting tx has not executed yet. Supplying the
// hint here bypasses the failed simulation without shipping wallet code.
//
// Limits were bumped 2026-07-05 after a production OOG (deposit reverted
// with 3.6k of margin: prior baseline 260k + wallet's 50k CIP-64 padding
// vs 306k actual on-chain usage). Preventive bump 2026-07-20 raised the
// deposit limit again from 400k to 500k after the wallet team flagged
// that the CIP-64 path had ~80% headroom but the native-CELO fee path
// only had ~30% headroom (400k vs 306k with no wallet-side padding).
// New limit gives ~63% headroom on the native-CELO path and ~135% on
// CIP-64. `estimatedGasUse` intentionally stays the user-facing number
// and is not bumped; the wallet applies its own display logic on top.
const APPROVE_GAS_LIMIT = '65000'
const APPROVE_GAS_ESTIMATED = '47000'
const DEPOSIT_GAS_LIMIT = '500000'
const DEPOSIT_GAS_ESTIMATED = '210000'
const WITHDRAW_GAS_LIMIT = '320000'
const WITHDRAW_GAS_ESTIMATED = '180000'
const WITHDRAW_AMOUNT_ONLY_GAS_LIMIT = '240000'
const WITHDRAW_AMOUNT_ONLY_GAS_ESTIMATED = '130000'

interface TokenInfoSnapshot {
  fetchedAtMs: number
  decimals: number
}

let tokenInfoCache: TokenInfoSnapshot | null = null

export function _resetHooksApiNeeruTriggerCacheForTests(): void {
  tokenInfoCache = null
}

interface MulticallContract {
  address: `0x${string}`
  abi: readonly unknown[]
  functionName: string
  args: readonly unknown[]
}

async function getTokenDecimals(
  rpc: NeeruIndexerRpcClient,
  now: () => number,
): Promise<number> {
  if (tokenInfoCache && now() - tokenInfoCache.fetchedAtMs < TOKEN_INFO_TTL_MS) {
    return tokenInfoCache.decimals
  }
  const calls: MulticallContract[] = [
    {
      address: NEERU_DEPOSIT_TOKEN_ADDRESS,
      abi: ERC20_READ_ABI as unknown as readonly unknown[],
      functionName: 'decimals',
      args: [] as const,
    },
  ]
  const results = (await rpc.multicall({
    contracts: calls as unknown as Parameters<
      NeeruIndexerRpcClient['multicall']
    >[0]['contracts'],
    allowFailure: false,
  })) as unknown as readonly unknown[]
  const decimals = Number(results[0] as number | bigint)
  tokenInfoCache = { fetchedAtMs: now(), decimals }
  return decimals
}

function assertConfigured(): void {
  if (!hooksApiConfigured()) {
    throw new Error('NEERU_NOT_CONFIGURED')
  }
}

function lowerAddress(value: string): `0x${string}` {
  return value.toLowerCase() as `0x${string}`
}

function tx(
  to: `0x${string}`,
  data: `0x${string}`,
  gasHints?: { gas: string; estimatedGasUse: string },
): ShortcutTransaction {
  return {
    to,
    data,
    value: '0',
    networkId: NETWORK_ID,
    ...(gasHints && { gas: gasHints.gas, estimatedGasUse: gasHints.estimatedGasUse }),
  }
}

export interface BuildDepositTxsArgs {
  address: string
  categoryId: number
  amount: string
  rpc: NeeruIndexerRpcClient
  now?: () => number
}

export async function readMinAmount(rpc: NeeruIndexerRpcClient): Promise<bigint> {
  const raw = await rpc.readContract({
    address: CONTRACT_ADDRESS,
    abi: HOOKS_READ_ABI,
    functionName: FN.g,
    args: [] as const,
  })
  return BigInt(raw as bigint | number | string)
}

export async function readPenaltyBps(rpc: NeeruIndexerRpcClient): Promise<number> {
  const raw = await rpc.readContract({
    address: CONTRACT_ADDRESS,
    abi: HOOKS_READ_ABI,
    functionName: FN.c,
    args: [] as const,
  })
  const bps = Number(BigInt(raw as bigint | number | string))
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error('out of range')
  return bps
}

export async function buildDepositTxs(
  args: BuildDepositTxsArgs,
): Promise<{ transactions: ShortcutTransaction[] }> {
  assertConfigured()
  const { address, categoryId, amount, rpc } = args
  const now = args.now ?? (() => Date.now())

  if (
    !Number.isInteger(categoryId) ||
    categoryId < 0 ||
    categoryId > CATEGORY_ID_MAX
  ) {
    throw new Error('INVALID_CATEGORY')
  }
  if (!POSITION_ID_RE.test(amount)) {
    throw new Error('INVALID_AMOUNT')
  }

  const decimals = await getTokenDecimals(rpc, now)
  const amountWei = BigInt(amount) * 10n ** BigInt(decimals)
  if (amountWei <= 0n) {
    throw new Error('INVALID_AMOUNT')
  }

  const userAddress = lowerAddress(address)

  const preflightCalls: MulticallContract[] = [
    {
      address: CONTRACT_ADDRESS,
      abi: HOOKS_READ_ABI as unknown as readonly unknown[],
      functionName: FN.d,
      args: [] as const,
    },
    {
      address: CONTRACT_ADDRESS,
      abi: HOOKS_READ_ABI as unknown as readonly unknown[],
      functionName: FN.e,
      args: [] as const,
    },
    {
      address: CONTRACT_ADDRESS,
      abi: HOOKS_READ_ABI as unknown as readonly unknown[],
      functionName: FN.f,
      args: [] as const,
    },
    {
      address: CONTRACT_ADDRESS,
      abi: HOOKS_READ_ABI as unknown as readonly unknown[],
      functionName: 'tranches',
      args: [categoryId] as const,
    },
    {
      address: CONTRACT_ADDRESS,
      abi: HOOKS_READ_ABI as unknown as readonly unknown[],
      functionName: FN.g,
      args: [] as const,
    },
    {
      address: NEERU_DEPOSIT_TOKEN_ADDRESS,
      abi: ERC20_ALLOWANCE_ABI as unknown as readonly unknown[],
      functionName: 'allowance',
      args: [userAddress, CONTRACT_ADDRESS] as const,
    },
  ]

  const results = (await rpc.multicall({
    contracts: preflightCalls as unknown as Parameters<
      NeeruIndexerRpcClient['multicall']
    >[0]['contracts'],
    allowFailure: false,
  })) as unknown as readonly unknown[]

  const halted = Boolean(results[0])
  if (halted) {
    throw new Error('DEPOSITS_PAUSED')
  }

  const used = BigInt(results[1] as bigint | number | string)
  const ceiling = BigInt(results[2] as bigint | number | string)
  if (used + amountWei > ceiling) {
    throw new Error('GLOBAL_CAP_EXCEEDED')
  }

  const catReadTuple = results[3] as readonly unknown[]
  const r0 = BigInt(catReadTuple[0] as bigint | number | string)
  const r2 = BigInt(catReadTuple[2] as bigint | number | string)
  const r3 = BigInt(catReadTuple[3] as bigint | number | string)
  if (r2 + amountWei > r3) {
    throw new Error('CATEGORY_CAP_EXCEEDED')
  }
  if (r0 < RAY) {
    throw new Error('RATE_NOT_SET')
  }

  const floor = BigInt(results[4] as bigint | number | string)
  if (amountWei < floor) {
    throw new TriggerUserError('AMOUNT_BELOW_MIN', {
      minAmount: floor.toString(),
      decimals,
    })
  }

  const allowance = BigInt(results[5] as bigint | number | string)

  const out: ShortcutTransaction[] = []
  if (allowance < amountWei) {
    const approveData = encodeFunctionData({
      abi: ERC20_WRITE_ABI,
      functionName: 'approve',
      args: [CONTRACT_ADDRESS, amountWei],
    })
    out.push(
      tx(NEERU_DEPOSIT_TOKEN_ADDRESS, approveData, {
        gas: APPROVE_GAS_LIMIT,
        estimatedGasUse: APPROVE_GAS_ESTIMATED,
      }),
    )
  }

  const depositData = encodeFunctionData({
    abi: HOOKS_WRITE_ABI,
    functionName: FN.i,
    args: [amountWei, categoryId],
  })
  out.push(
    tx(CONTRACT_ADDRESS, depositData, {
      gas: DEPOSIT_GAS_LIMIT,
      estimatedGasUse: DEPOSIT_GAS_ESTIMATED,
    }),
  )

  return { transactions: out }
}

export interface BuildWithdrawTxsArgs {
  address: string
  positionId: string
  rpc: NeeruIndexerRpcClient
  db: Pool
}

interface OpenPositionRow {
  position_id: string
}

// The chain is the source of truth: a row it shows closed would otherwise
// keep being listed as open. The indexer fills in the close details if it
// reaches that block later.
export async function markClosedFromChain(db: Pool, positionId: string): Promise<void> {
  try {
    const { rowCount } = await db.query(
      'UPDATE neeru_positions SET closed = TRUE, updated_at = now() WHERE position_id = $1 AND closed = FALSE',
      [positionId],
    )
    if ((rowCount ?? 0) > 0) {
      log.warn(JSON.stringify({ event: 'neeru_position_closed_from_chain', position_id: positionId }))
    }
  } catch (err) {
    log.warn(`position close from chain not saved: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function preflightWithdraw(
  args: BuildWithdrawTxsArgs,
): Promise<{ positionIdBn: bigint }> {
  assertConfigured()
  const { address, positionId, rpc, db } = args

  if (!POSITION_ID_RE.test(positionId)) {
    throw new Error('POSITION_NOT_FOUND')
  }
  const positionIdBn = BigInt(positionId)
  const userAddress = lowerAddress(address)

  const { rows } = await db.query<OpenPositionRow>(
    `SELECT 1 AS position_id
       FROM neeru_positions
      WHERE position_id = $1
        AND user_address = $2
        AND closed = FALSE`,
    [positionId, userAddress],
  )
  if (rows.length === 0) {
    throw new Error('POSITION_NOT_FOUND')
  }

  const tuple = (await rpc.readContract({
    address: CONTRACT_ADDRESS,
    abi: READ_ABI,
    functionName: FN.a,
    args: [positionIdBn],
  })) as readonly unknown[]

  const owner = String(tuple[0] as string).toLowerCase()
  const closedFlag = Boolean(tuple[2])
  if (owner !== userAddress) {
    throw new Error('POSITION_NOT_OWNED')
  }
  if (closedFlag) {
    await markClosedFromChain(db, positionId)
    throw new Error('POSITION_ALREADY_CLOSED')
  }

  return { positionIdBn }
}

// Building blocks shared between withdraw and withdraw-amount-only. The
// preflight + calldata computation is the same; the differentiators are
// which selector the tx targets and whether we want the fallback bundled.

function encodeWriteJ(positionIdBn: bigint): `0x${string}` {
  return encodeFunctionData({
    abi: HOOKS_WRITE_ABI,
    functionName: FN.j,
    args: [positionIdBn],
  })
}

function encodeWriteK(positionIdBn: bigint): `0x${string}` {
  return encodeFunctionData({
    abi: HOOKS_WRITE_ABI,
    functionName: 'closePositionPrincipalOnly',
    args: [positionIdBn],
  })
}

function withdrawTx(data: `0x${string}`): ShortcutTransaction {
  return tx(CONTRACT_ADDRESS, data, {
    gas: WITHDRAW_GAS_LIMIT,
    estimatedGasUse: WITHDRAW_GAS_ESTIMATED,
  })
}

function withdrawAmountOnlyTx(data: `0x${string}`): ShortcutTransaction {
  return tx(CONTRACT_ADDRESS, data, {
    gas: WITHDRAW_AMOUNT_ONLY_GAS_LIMIT,
    estimatedGasUse: WITHDRAW_AMOUNT_ONLY_GAS_ESTIMATED,
  })
}

export interface WithdrawBuildResult {
  transactions: ShortcutTransaction[]
  dataProps?: {
    simulationRevert?: SimulationRevertInfo
    fallback?: WithdrawFallbackInfo
  }
}

export async function buildWithdrawTxs(
  args: BuildWithdrawTxsArgs,
): Promise<WithdrawBuildResult> {
  const { positionIdBn } = await preflightWithdraw(args)
  const from = lowerAddress(args.address)
  const withdrawData = encodeWriteJ(positionIdBn)

  const simulation = await simulateWithdrawCall(args.rpc, from, withdrawData)
  if (!simulation) {
    // Simulation OK (or RPC fail-open) - return the calldata as before.
    return { transactions: [withdrawTx(withdrawData)] }
  }

  // Simulation revert. Build the fallback (amount-only) calldata inline so
  // the wallet can skip a round-trip when we know INTEREST_POOL_LOW.
  // ALREADY_CLOSED / NOT_OWNER would fail on the fallback path too, so we
  // omit the fallback for those reasons and let the wallet render a
  // terminal error.
  const dataProps: WithdrawBuildResult['dataProps'] = {
    simulationRevert: simulation,
  }
  if (simulation.reason === 'INTEREST_POOL_LOW') {
    const fallbackData = encodeWriteK(positionIdBn)
    dataProps.fallback = {
      shortcutId: 'withdraw-amount-only',
      transactions: [withdrawAmountOnlyTx(fallbackData)],
    }
  }
  return { transactions: [], dataProps }
}

export async function buildWithdrawAmountOnlyTxs(
  args: BuildWithdrawTxsArgs,
): Promise<WithdrawBuildResult> {
  const { positionIdBn } = await preflightWithdraw(args)
  const from = lowerAddress(args.address)
  const data = encodeWriteK(positionIdBn)

  // Same simulation on the amount-only path. There is no further fallback
  // (this IS the fallback); a revert here is terminal and surfaces to the
  // wallet as `simulationRevert` with no `fallback` entry.
  const simulation = await simulateWithdrawCall(args.rpc, from, data)
  if (!simulation) {
    return { transactions: [withdrawAmountOnlyTx(data)] }
  }
  return {
    transactions: [],
    dataProps: { simulationRevert: simulation },
  }
}
