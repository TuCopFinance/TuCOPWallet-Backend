import type { Pool } from 'pg'
import {
  CONTRACT_ADDRESS,
  FN,
  READ_ABI as INDEXER_READ_ABI,
} from '../../neeru-indexer/abi'
import { isNeeruCategory } from '../../neeru-indexer/parser'
import type { NeeruIndexerRpcClient } from '../../neeru-indexer/rpc'
import { getIndexerState } from '../../neeru-indexer/state'
import { decimalString } from '../../lib/decimal'
import { createLogger } from '../../lib/logger'
import {
  ERC20_READ_ABI,
  READ_B_FN_ABI,
  READ_C_FN_ABI,
  CATEGORY_READ_FN_ABI,
} from '../neeru-abi'
import { NEERU_DEPOSIT_TOKEN_ADDRESS, NEERU_FREE_WINDOW_SECS } from '../config'
import { annualEffectivePercent, monthlyYieldPercent } from './positions'
import { markClosedFromChain } from './trigger'

const log = createLogger('hooks-api:neeru:detail')

const SECONDS_PER_DAY = 86_400
const CACHE_TTL_MS = 30_000
const BPS_DENOM = 10_000n

interface MulticallContract {
  address: `0x${string}`
  abi: readonly unknown[]
  functionName: string
  args: readonly unknown[]
}

type MulticallResult =
  | { status: 'success'; result: unknown }
  | { status: 'failure'; error: unknown }

interface OpenRow {
  position_id: string
  category: number
  amount: string
  start_ts: string
  end_ts: string
  deposit_block: string
  deposit_tx_hash: string
  renewed_from_id: string | null
  previous_amount: string | null
}

type HistoryRow = Pick<OpenRow, 'position_id' | 'amount' | 'renewed_from_id'>

// What the person first put in and what every renewal since then added. All
// three are null when the chain of renewals cannot be fully resolved.
interface PositionOrigin {
  originalAmount: string | null
  capitalizedInterestTotal: string | null
  renewalCount: number | null
}

export type NeeruTermStatus = 'active' | 'claimable' | 'pending'

export interface CurrentPayoutIfClosed {
  amount: string
  interest: string | null
  // Null when the live read failed. The two amounts that depend on it are then
  // null too, but only while isEarly. All three amounts are null when the
  // interest itself could not be read.
  penaltyBps: number | null
  interestAfterPenalty: string | null
  total: string | null
  isEarly: boolean
}

export interface NeeruPositionDetail extends Partial<PositionOrigin> {
  positionId: string
  category: number
  categoryLabel: string
  amount: string
  // Null when it could not be read, like every payout amount that needs it.
  accruedInterest: string | null
  monthlyRatePercentage: number
  annualEffectivePercentage: number
  startTs: number
  endTs: number
  depositBlock: number
  depositTxHash: string
  renewedFromPositionId: string | null
  currentPayoutIfClosed: CurrentPayoutIfClosed
  status?: NeeruTermStatus
  freeUntilTs?: number
  previousAmount?: string
  renewalInterestAdded?: string
}

export interface NeeruDetailResponse {
  address: string
  positions: NeeruPositionDetail[]
  lastSyncedBlock: number | null
  lastSyncedAt: string | null
}

interface PenaltyCacheEntry {
  fetchedAtMs: number
  bps: number
}

interface SecsCacheEntry {
  fetchedAtMs: number
  secs: bigint
}

interface DecimalsCacheEntry {
  fetchedAtMs: number
  decimals: number
}

let penaltyCache: PenaltyCacheEntry | null = null
const secsCache: Map<number, SecsCacheEntry> = new Map()
let decimalsCache: DecimalsCacheEntry | null = null

export function _resetHooksApiNeeruDetailCacheForTests(): void {
  penaltyCache = null
  secsCache.clear()
  decimalsCache = null
}

// decimalString moved to src/lib/decimal.ts (Fase 4 PR 28).

function categoryLabelFor(secs: bigint): string {
  if (secs === 0n) return 'Flexible'
  const days = Number(secs) / SECONDS_PER_DAY
  return `${days} dias`
}

export interface GetNeeruPositionDetailArgs {
  address: string
  db: Pool
  rpc: NeeruIndexerRpcClient
  now?: () => number
  nowSeconds?: () => number
  freeWindowSecs?: number | null
}

export function termStatus(
  endTs: number,
  flexible: boolean,
  nowTs: number,
  freeWindowSecs: number,
): { status: NeeruTermStatus; freeUntilTs?: number } {
  if (flexible) return { status: 'active' }
  const freeUntilTs = endTs + freeWindowSecs
  if (nowTs < endTs) return { status: 'active', freeUntilTs }
  if (nowTs < freeUntilTs) return { status: 'claimable', freeUntilTs }
  return { status: 'pending', freeUntilTs }
}

async function loadHistory(db: Pool, address: string): Promise<Map<string, HistoryRow>> {
  const { rows } = await db.query<HistoryRow>(
    `SELECT h.position_id::text AS position_id,
            h.amount::text AS amount,
            h.renewed_from_id::text AS renewed_from_id
       FROM neeru_positions h
      WHERE h.user_address = $1`,
    [address],
  )
  return new Map(rows.map((r) => [r.position_id, r]))
}

// Follows renewed_from_id back to the first position. Null when a link is
// missing or the amounts do not add up, so the caller never shows a guess.
export function resolveOrigin(
  row: HistoryRow,
  history: ReadonlyMap<string, HistoryRow>,
): { amount: bigint; renewals: number } | null {
  const seen = new Set([row.position_id])
  let current = row
  while (current.renewed_from_id != null) {
    const previous = history.get(current.renewed_from_id)
    if (!previous || seen.has(previous.position_id)) return null
    if (BigInt(previous.amount) > BigInt(current.amount)) return null
    seen.add(previous.position_id)
    current = previous
  }
  return { amount: BigInt(current.amount), renewals: seen.size - 1 }
}

export async function getNeeruPositionDetail(
  args: GetNeeruPositionDetailArgs,
): Promise<NeeruDetailResponse> {
  const now = args.now ?? (() => Date.now())
  const nowSeconds =
    args.nowSeconds ?? (() => Math.floor((args.now ?? Date.now)() / 1000))
  const address = args.address.toLowerCase()

  const { rows } = await args.db.query<OpenRow>(
    `SELECT p.position_id::text AS position_id,
            p.category,
            p.amount::text AS amount,
            p.start_ts::text AS start_ts,
            p.end_ts::text AS end_ts,
            p.deposit_block::text AS deposit_block,
            p.deposit_tx_hash,
            p.renewed_from_id::text AS renewed_from_id,
            prev.amount::text AS previous_amount
       FROM neeru_positions p
       LEFT JOIN neeru_positions prev ON prev.position_id = p.renewed_from_id
      WHERE p.user_address = $1
        AND p.closed = FALSE
      ORDER BY p.position_id ASC`,
    [address],
  )

  const state = await getIndexerState(args.db)
  const lastSyncedBlock = state ? Number(state.lastScannedBlock) : null
  const lastSyncedAt =
    state && state.lastScanAt ? new Date(state.lastScanAt).toISOString() : null

  if (rows.length === 0) {
    return {
      address,
      positions: [],
      lastSyncedBlock,
      lastSyncedAt,
    }
  }

  const distinctCategories = new Set<number>()
  for (const row of rows) {
    if (isNeeruCategory(row.category)) {
      distinctCategories.add(row.category)
    }
  }

  // Build the batched multicall. Order:
  const uncachedCategories: number[] = []
  for (const c of distinctCategories) {
    const cached = secsCache.get(c)
    if (!cached || now() - cached.fetchedAtMs >= CACHE_TTL_MS) {
      uncachedCategories.push(c)
    }
  }

  const penaltyCached =
    penaltyCache && now() - penaltyCache.fetchedAtMs < CACHE_TTL_MS
  const decimalsCached =
    decimalsCache && now() - decimalsCache.fetchedAtMs < CACHE_TTL_MS

  const calls: MulticallContract[] = []

  const accruedRange: [number, number] = [calls.length, calls.length + rows.length]
  for (const row of rows) {
    calls.push({
      address: CONTRACT_ADDRESS,
      abi: [READ_B_FN_ABI] as unknown as readonly unknown[],
      functionName: FN.b,
      args: [BigInt(row.position_id)] as const,
    })
  }

  const catReadRange: [number, number] = [
    calls.length,
    calls.length + uncachedCategories.length,
  ]
  for (const c of uncachedCategories) {
    calls.push({
      address: CONTRACT_ADDRESS,
      abi: [CATEGORY_READ_FN_ABI] as unknown as readonly unknown[],
      functionName: 'tranches',
      args: [c] as const,
    })
  }

  const positionsRange: [number, number] = [
    calls.length,
    calls.length + rows.length,
  ]
  for (const row of rows) {
    calls.push({
      address: CONTRACT_ADDRESS,
      abi: INDEXER_READ_ABI as unknown as readonly unknown[],
      functionName: FN.a,
      args: [BigInt(row.position_id)] as const,
    })
  }

  let penaltyIdx: number | null = null
  if (!penaltyCached) {
    penaltyIdx = calls.length
    calls.push({
      address: CONTRACT_ADDRESS,
      abi: [READ_C_FN_ABI] as unknown as readonly unknown[],
      functionName: FN.c,
      args: [] as const,
    })
  }

  let decimalsIdx: number | null = null
  if (!decimalsCached) {
    decimalsIdx = calls.length
    calls.push({
      address: NEERU_DEPOSIT_TOKEN_ADDRESS,
      abi: ERC20_READ_ABI as unknown as readonly unknown[],
      functionName: 'decimals',
      args: [] as const,
    })
  }

  const results = (await args.rpc.multicall({
    contracts: calls as unknown as Parameters<
      NeeruIndexerRpcClient['multicall']
    >[0]['contracts'],
    allowFailure: true,
  })) as ReadonlyArray<MulticallResult>

  // Fold cached + fresh per-category values into a single lookup.
  const secsByCategory = new Map<number, bigint>()
  for (const c of distinctCategories) {
    const cached = secsCache.get(c)
    if (cached && now() - cached.fetchedAtMs < CACHE_TTL_MS) {
      secsByCategory.set(c, cached.secs)
    }
  }
  for (let i = 0; i < uncachedCategories.length; i++) {
    const c = uncachedCategories[i]!
    const r = results[catReadRange[0] + i]
    if (!r || r.status !== 'success') {
      log.warn(`cat read (${c}) failed - defaulting to 0`)
      secsByCategory.set(c, 0n)
      continue
    }
    const tuple = r.result as readonly unknown[]
    const secs = BigInt(tuple[1] as bigint | number | string)
    secsCache.set(c, { fetchedAtMs: now(), secs })
    secsByCategory.set(c, secs)
  }

  let penaltyBps: number | null = null
  if (penaltyCached && penaltyCache) {
    penaltyBps = penaltyCache.bps
  } else if (penaltyIdx !== null) {
    const r = results[penaltyIdx]
    if (r && r.status === 'success') {
      penaltyBps = Number(BigInt(r.result as bigint | number | string))
      penaltyCache = { fetchedAtMs: now(), bps: penaltyBps }
    } else {
      log.warn('read c failed - payout left unknown')
    }
  }

  // `decimals` MUST come from the live token or a fresh cache. Defaulting to
  // 18 silently misformatted payouts by orders of magnitude if the deposit
  // token used a different scale; fail-loud now so callers return 502 instead
  // of returning wrong numbers to the wallet.
  let decimals: number
  if (decimalsCached && decimalsCache) {
    decimals = decimalsCache.decimals
  } else if (decimalsIdx !== null) {
    const r = results[decimalsIdx]
    if (!r || r.status !== 'success') {
      throw new Error('erc20.decimals read failed - refusing to format payouts')
    }
    decimals = Number(r.result as number | bigint)
    decimalsCache = { fetchedAtMs: now(), decimals }
  } else {
    throw new Error(
      'erc20.decimals missing from call results - indexer config inconsistency',
    )
  }

  // ERC20.decimals is a uint8 (range 0-255), but real tokens are 6-18. An
  // upgradable contract returning a wildly out-of-range value (or a non-
  // numeric type that Number() coerces to NaN) would propagate through
  // decimalString and produce wrong user-facing numbers. Reject anything
  // outside a sane range so the route 502s instead of returning garbage.
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error(
      `erc20.decimals returned an out-of-range value (${decimals}); refusing to format payouts`,
    )
  }

  const history = rows.some((r) => r.renewed_from_id != null)
    ? await loadHistory(args.db, address)
    : new Map<string, HistoryRow>()
  const originOf = (row: OpenRow, tokenDecimals: number): PositionOrigin => {
    const origin = resolveOrigin(row, history)
    if (origin === null) {
      return { originalAmount: null, capitalizedInterestTotal: null, renewalCount: null }
    }
    return {
      originalAmount: decimalString(origin.amount, tokenDecimals),
      capitalizedInterestTotal: decimalString(BigInt(row.amount) - origin.amount, tokenDecimals),
      renewalCount: origin.renewals,
    }
  }

  const positions: NeeruPositionDetail[] = []
  const tsNow = nowSeconds()
  const freeWindowSecs =
    args.freeWindowSecs !== undefined ? args.freeWindowSecs : NEERU_FREE_WINDOW_SECS

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const accruedR = results[accruedRange[0] + i]
    const positionsR = results[positionsRange[0] + i]

    const accruedWei =
      accruedR && accruedR.status === 'success'
        ? BigInt(accruedR.result as bigint | number | string)
        : null
    if (accruedWei === null) log.warn('read b failed - interest left unknown')

    const endTs = Number(row.end_ts)

    let rateRaw = 0n
    if (positionsR && positionsR.status === 'success') {
      const tuple = positionsR.result as readonly unknown[]
      // Past the window the row that follows this one may not be indexed yet,
      // so a closed row stays listed until the indexer catches up.
      const awaitingIndexer =
        row.category !== 0 && endTs !== 0 && tsNow >= endTs + (freeWindowSecs ?? 0)
      if (tuple[2] === true && !awaitingIndexer) {
        await markClosedFromChain(args.db, row.position_id)
        continue
      }
      rateRaw = BigInt(tuple[7] as bigint | number | string)
    } else {
      log.warn(
        'row read failed - monthly rate defaulting to 0',
      )
    }

    const amountWei = BigInt(row.amount)
    const amountStr = decimalString(amountWei, decimals)
    const accruedStr = accruedWei === null ? null : decimalString(accruedWei, decimals)
    const secs = secsByCategory.get(row.category) ?? 0n
    const isEarly = row.category !== 0 && tsNow < endTs

    let interestAfterPenaltyWei: bigint | null = accruedWei
    if (isEarly && accruedWei !== null) {
      interestAfterPenaltyWei =
        penaltyBps === null ? null : (accruedWei * (BPS_DENOM - BigInt(penaltyBps))) / BPS_DENOM
    }

    const monthlyPct = monthlyYieldPercent(rateRaw)
    const term =
      freeWindowSecs != null
        ? termStatus(endTs, row.category === 0 || endTs === 0, tsNow, freeWindowSecs)
        : {}
    const previousWei = row.previous_amount != null ? BigInt(row.previous_amount) : null

    positions.push({
      positionId: row.position_id,
      category: row.category,
      categoryLabel: categoryLabelFor(secs),
      amount: amountStr,
      accruedInterest: accruedStr,
      monthlyRatePercentage: monthlyPct,
      annualEffectivePercentage: annualEffectivePercent(monthlyPct),
      startTs: Number(row.start_ts),
      endTs,
      depositBlock: Number(row.deposit_block),
      depositTxHash: row.deposit_tx_hash,
      renewedFromPositionId: row.renewed_from_id ?? null,
      ...term,
      ...(previousWei !== null
        ? {
            previousAmount: decimalString(previousWei, decimals),
            renewalInterestAdded: decimalString(
              amountWei > previousWei ? amountWei - previousWei : 0n,
              decimals,
            ),
          }
        : {}),
      ...originOf(row, decimals),
      currentPayoutIfClosed: {
        amount: amountStr,
        interest: accruedStr,
        penaltyBps,
        interestAfterPenalty:
          interestAfterPenaltyWei === null ? null : decimalString(interestAfterPenaltyWei, decimals),
        total:
          interestAfterPenaltyWei === null
            ? null
            : decimalString(amountWei + interestAfterPenaltyWei, decimals),
        isEarly,
      },
    })
  }

  return {
    address,
    positions,
    lastSyncedBlock,
    lastSyncedAt,
  }
}
