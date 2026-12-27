// Ported from valora-inc/hooks (Apache-2.0).
// Original: https://github.com/valora-inc/hooks/blob/main/src/apps/allbridge/shortcuts.ts
// License: Apache-2.0 - see LICENSES/allbridge.md at repo root.
//
// Differences vs upstream:
//
// - Upstream wraps shortcuts in zod-validated `createShortcut(...)` from a
//   custom runtime. This backend exposes plain trigger functions with
//   typed args; HTTP-layer validation will live in PR 4. Argument names
//   match upstream's `triggerInputShape` exactly so the wallet does not
//   need to change what it sends.
//
// - `simulateTransactions` (upstream's gas-estimation pre-flight) is
//   dropped. The wallet does its own gas estimate after receiving the
//   txs, and the upstream `DEFAULT_DEPOSIT_GAS` fallback was only ever
//   filled in when simulation failed - removing it surfaces the same
//   "wallet computes gas locally" code path on success.
//
// - `deposit` and `swap-deposit` are not offered: the Celo pool takes no
//   new deposits. Holders keep `withdraw` and `claim-rewards`.
//
// - `categoryof claim-rewards` upstream is `'claim'`; mirrored here.

import { encodeFunctionData, parseUnits, type Address, type Hex } from 'viem'
import { APP_ID } from './manifest'
import { poolAbi } from './abis/pool'
import type {
  ClaimRewardsTriggerArgs,
  PreparedTransaction,
  ShortcutDefinition,
  TriggerResult,
  WithdrawTriggerArgs,
} from './types'

const NETWORK_ID = 'celo-mainnet' as const

const SHORTCUTS: ShortcutDefinition[] = [
  {
    id: 'withdraw',
    appId: APP_ID,
    name: 'Withdraw',
    description: 'Withdraw your assets',
    networkIds: [NETWORK_ID],
    category: 'withdraw',
  },
  {
    id: 'claim-rewards',
    appId: APP_ID,
    name: 'Claim',
    description: 'Claim rewards',
    networkIds: [NETWORK_ID],
    category: 'claim',
  },
]

export function getShortcuts(): ShortcutDefinition[] {
  // Return a shallow copy so callers can mutate without poisoning the
  // module-level array.
  return SHORTCUTS.map((s) => ({ ...s, networkIds: [...s.networkIds] }))
}

function tx(
  to: Address,
  data: Hex,
  value = '0',
): PreparedTransaction {
  return { to, data, value, networkId: NETWORK_ID }
}

export async function triggerWithdraw(args: WithdrawTriggerArgs): Promise<TriggerResult> {
  const { positionAddress, tokenDecimals, tokens } = args
  if (tokens.length !== 1 || tokens[0] === undefined) {
    throw new Error('triggerWithdraw: tokens must have length 1')
  }

  const amount = parseUnits(tokens[0].amount, tokenDecimals)
  const spender = positionAddress as Address

  const data = encodeFunctionData({
    abi: poolAbi,
    functionName: 'withdraw',
    args: [amount],
  })

  return { transactions: [tx(spender, data)] }
}

export async function triggerClaimRewards(
  args: ClaimRewardsTriggerArgs,
): Promise<TriggerResult> {
  const { positionAddress } = args
  const spender = positionAddress as Address

  const data = encodeFunctionData({
    abi: poolAbi,
    functionName: 'claimRewards',
    args: [],
  })

  return { transactions: [tx(spender, data)] }
}
