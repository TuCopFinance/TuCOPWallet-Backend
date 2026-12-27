// Ported from valora-inc/hooks (Apache-2.0).
// Original: https://github.com/valora-inc/hooks/blob/main/src/apps/allbridge/positions.ts
// License: Apache-2.0 - see LICENSES/allbridge.md at repo root.
//
// Differences vs upstream:
//
// - Upstream returns "definitions" that a runtime resolves into the final
//   `Position` shape (symbol/decimals/priceUsd/tokenId resolution, BigNumber
//   conversion). This backend has no such runtime - PR 4 wires the HTTP
//   layer and can layer token-info resolution on top. To keep the public
//   shape exactly the one the wallet expects, this file emits final
//   `AppTokenPosition` and `ContractPosition` JSON directly, with token
//   `symbol`/`decimals` from the static pool entry in ./api and `priceUsd` defaulted
//   to "0" (PR 4 can populate it from the wallet's token-info service).
//
// - `BigNumber.js` dependency dropped. APR is computed with Number; same
//   precision loss the upstream display path already tolerates.
//
// - `t()` (i18next) dependency dropped. Yield-rate label is hardcoded to
//   the English string upstream emits via `t('yieldRates.earningsApr')`,
//   matching the value that ships in Valora's mainnet response today.
//
// - `tokenId`/`positionId` format preserved BYTE-FOR-BYTE:
//     tokenId    = `${networkId}:${address.toLowerCase()}`
//     positionId = same as the position's tokenId for app-token-definition
//                  (per upstream `getPositionId.ts`).
//     reward     = `${networkId}:${address.toLowerCase()}:supply-incentives`
//
// - `shortcutTriggerArgs` shape is preserved verbatim - the wallet's
//   `src/earn/prepareTransactions.ts` keys off these field names.

import type { Address } from 'viem'
import { createLogger } from '../../lib/logger'
import { APP_ID, APP_NAME } from './manifest'
import { CELO_POOL, type TokenInfo } from './api'
import { poolAbi } from './abis/pool'
import {
  ALLBRIDGE_CONTRACT_CREATED_AT,
  ALLBRIDGE_LOGO,
  ALLBRIDGE_POOLS_BASE_URL,
  ALLBRIDGE_TERMS_URL,
  NETWORK_ID_TO_ALLBRIDGE_CHAIN,
} from './constants'
import { getCeloFallbackPublicClient } from './rpc'
import {
  ClaimType,
  type AppTokenPosition,
  type ContractPosition,
  type NetworkId,
  type Position,
  type SerializedDecimalNumber,
} from './types'

const log = createLogger('app:allbridge:positions')

// Matches upstream's i18n key `yieldRates.earningsApr` (English value as
// shipped in Valora's mainnet response today).
const YIELD_RATE_LABEL = 'Earnings APR'
const EARNING_ITEM_LABEL = 'Earnings'

export function getTokenId(args: { networkId: NetworkId; address: string }): string {
  return `${args.networkId}:${args.address.toLowerCase()}`
}

export function getRewardPositionId(args: {
  networkId: NetworkId
  poolAddress: string
}): string {
  // Mirrors upstream `getPositionId.ts` for contract-position-definition:
  // `${tokenId}:${extraId}`. extraId for Allbridge rewards = 'supply-incentives'.
  return `${getTokenId({ networkId: args.networkId, address: args.poolAddress })}:supply-incentives`
}

function toDecimalString(value: bigint, decimals: number): SerializedDecimalNumber {
  // Render a wei-style bigint as a decimal string with `decimals` places,
  // trimmed of trailing zeroes. Mirrors upstream's
  // `toSerializedDecimalNumber(toDecimalNumber(value, decimals))`.
  if (decimals === 0) return value.toString()
  const negative = value < 0n
  const abs = negative ? -value : value
  const asStr = abs.toString().padStart(decimals + 1, '0')
  const whole = asStr.slice(0, asStr.length - decimals)
  const frac = asStr.slice(asStr.length - decimals).replace(/0+$/, '')
  const out = frac.length === 0 ? whole : `${whole}.${frac}`
  return negative ? `-${out}` : out
}


interface ReadResults {
  balance?: bigint
  pendingReward?: bigint
  totalSupply: bigint
  lpDecimals: number
  // undefined when the read failed: no claim either way.
  withdrawalsPaused?: boolean
}

async function readPoolMetrics(
  tokenInfo: TokenInfo,
  address: string | undefined,
): Promise<ReadResults> {
  const client = getCeloFallbackPublicClient()
  const pool: Address = tokenInfo.poolAddress

  const reads = await Promise.all([
    address
      ? client.readContract({
          address: pool,
          abi: poolAbi,
          functionName: 'balanceOf',
          args: [address as Address],
        })
      : Promise.resolve(undefined),
    address
      ? client.readContract({
          address: pool,
          abi: poolAbi,
          functionName: 'pendingReward',
          args: [address as Address],
        })
      : Promise.resolve(undefined),
    client.readContract({
      address: pool,
      abi: poolAbi,
      functionName: 'totalSupply',
      args: [],
    }),
    client.readContract({
      address: pool,
      abi: poolAbi,
      functionName: 'decimals',
      args: [],
    }),
    client
      .readContract({
        address: pool,
        abi: poolAbi,
        functionName: 'canWithdraw',
        args: [],
      })
      .catch(() => undefined),
  ])

  return {
    balance: reads[0] as bigint | undefined,
    pendingReward: reads[1] as bigint | undefined,
    totalSupply: reads[2] as bigint,
    lpDecimals: Number(reads[3] as number),
    withdrawalsPaused: reads[4] === undefined ? undefined : (reads[4] as bigint) === 0n,
  }
}

function buildRewardPosition(
  networkId: NetworkId,
  tokenInfo: TokenInfo,
  pendingReward: bigint,
  withdrawalsPaused: boolean | undefined,
): ContractPosition {
  const poolAddr = tokenInfo.poolAddress.toLowerCase()
  const tokenAddr = tokenInfo.tokenAddress.toLowerCase()
  const manageUrl = `${ALLBRIDGE_POOLS_BASE_URL}?chain=${NETWORK_ID_TO_ALLBRIDGE_CHAIN[networkId]}`

  const claimableBalance = toDecimalString(pendingReward, tokenInfo.decimals)

  return {
    type: 'contract-position',
    positionId: getRewardPositionId({ networkId, poolAddress: poolAddr }),
    address: poolAddr,
    networkId,
    appId: APP_ID,
    appName: APP_NAME,
    label: `${tokenInfo.symbol} supply incentives`,
    displayProps: {
      title: `${tokenInfo.symbol} supply incentives`,
      description: withdrawalsPaused === true ? 'Rewards for supplying (withdrawals paused by Allbridge)' : 'Rewards for supplying',
      imageUrl: ALLBRIDGE_LOGO,
      manageUrl,
    },
    tokens: [
      {
        type: 'base-token',
        tokenId: getTokenId({ networkId, address: tokenAddr }),
        address: tokenAddr,
        networkId,
        symbol: tokenInfo.symbol,
        decimals: tokenInfo.decimals,
        priceUsd: '0',
        balance: claimableBalance,
        category: 'claimable',
      },
    ],
    availableShortcutIds: withdrawalsPaused === true ? [] : ['claim-rewards'],
    shortcutTriggerArgs: withdrawalsPaused === true
      ? {}
      : {
          'claim-rewards': {
            positionAddress: poolAddr,
          },
        },
    balanceUsd: '0',
  }
}

function buildLpPosition(
  networkId: NetworkId,
  tokenInfo: TokenInfo,
  metrics: ReadResults,
  rewardPositionId: string | undefined,
): AppTokenPosition {
  const poolAddr = tokenInfo.poolAddress.toLowerCase()
  const tokenAddr = tokenInfo.tokenAddress.toLowerCase()
  const poolTokenId = getTokenId({ networkId, address: poolAddr })
  const underlyingTokenId = getTokenId({ networkId, address: tokenAddr })
  const manageUrl = `${ALLBRIDGE_POOLS_BASE_URL}?chain=${NETWORK_ID_TO_ALLBRIDGE_CHAIN[networkId]}`

  const lpDecimals = metrics.lpDecimals
  const lpBalance =
    metrics.balance !== undefined
      ? toDecimalString(metrics.balance, lpDecimals)
      : '0'
  const tvl = toDecimalString(metrics.totalSupply, lpDecimals)

  const earningItems =
    metrics.pendingReward !== undefined && metrics.pendingReward > 0n
      ? [
          {
            amount: toDecimalString(metrics.pendingReward, tokenInfo.decimals),
            label: EARNING_ITEM_LABEL,
            tokenId: underlyingTokenId,
          },
        ]
      : []

  return {
    type: 'app-token',
    positionId: poolTokenId, // upstream `getPositionId` for app-token-definition = tokenId
    address: poolAddr,
    networkId,
    appId: APP_ID,
    appName: APP_NAME,
    label: tokenInfo.symbol,
    displayProps: {
      title: tokenInfo.symbol,
      description: metrics.withdrawalsPaused === true
        ? 'Supplied (withdrawals paused by Allbridge)'
        : 'Supplied (closed to new deposits)',
      imageUrl: ALLBRIDGE_LOGO,
      manageUrl,
    },
    dataProps: {
      manageUrl,
      claimType: ClaimType.Earnings,
      withdrawalIncludesClaim: true,
      termsUrl: ALLBRIDGE_TERMS_URL,
      contractCreatedAt: ALLBRIDGE_CONTRACT_CREATED_AT[poolTokenId],
      tvl,
      yieldRates: [
        {
          percentage: 0,
          label: YIELD_RATE_LABEL,
          tokenId: underlyingTokenId,
        },
      ],
      earningItems,
      depositTokenId: underlyingTokenId,
      withdrawTokenId: poolTokenId,
      rewardsPositionIds: rewardPositionId ? [rewardPositionId] : [],
      ...(metrics.withdrawalsPaused !== undefined ? { withdrawalsPaused: metrics.withdrawalsPaused } : {}),
    },
    tokens: [
      {
        type: 'base-token',
        tokenId: underlyingTokenId,
        address: tokenAddr,
        networkId,
        symbol: tokenInfo.symbol,
        decimals: tokenInfo.decimals,
        priceUsd: '0',
        balance: '0',
      },
    ],
    availableShortcutIds: metrics.withdrawalsPaused === true ? [] : ['withdraw'],
    shortcutTriggerArgs: metrics.withdrawalsPaused === true
      ? {}
      : {
          withdraw: {
            tokenDecimals: lpDecimals,
            positionAddress: poolAddr,
          },
        },
    symbol: tokenInfo.symbol,
    decimals: lpDecimals,
    priceUsd: '0',
    balance: lpBalance,
    supply: tvl,
    pricePerShare: ['1'],
  }
}

export class AllbridgeUnavailableError extends Error {
  constructor(readonly reason: 'pool_reads') {
    super(`allbridge ${reason} unavailable`)
    this.name = 'AllbridgeUnavailableError'
  }
}

export interface GetPositionsArgs {
  networkId: NetworkId
  address?: string
}

export async function getPositions({
  networkId,
  address,
}: GetPositionsArgs): Promise<Position[]> {
  if (!address) return []

  let metrics: ReadResults
  try {
    metrics = await readPoolMetrics(CELO_POOL, address)
  } catch (err) {
    log.warn(`pool read failed: ${err instanceof Error ? err.name : 'unknown'}`)
    throw new AllbridgeUnavailableError('pool_reads')
  }

  const hasBalance = metrics.balance !== undefined && metrics.balance > 0n
  const hasReward = metrics.pendingReward !== undefined && metrics.pendingReward > 0n

  const out: Position[] = []
  let rewardPosition: ContractPosition | undefined
  if (hasReward && metrics.pendingReward !== undefined) {
    rewardPosition = buildRewardPosition(networkId, CELO_POOL, metrics.pendingReward, metrics.withdrawalsPaused)
  }
  if (hasBalance) {
    out.push(buildLpPosition(networkId, CELO_POOL, metrics, rewardPosition?.positionId))
  }
  if (rewardPosition) {
    out.push(rewardPosition)
  }
  return out
}
