import type { Hex } from 'viem'
import { env } from './env'
import { BATCH_EXECUTOR_ADDRESS_LOWER, EIP_7702_DELEGATED_CODE_PREFIX } from './networks'

// The first executor (BATCH_EXECUTOR_ADDRESS) rejects plain CELO transfers and
// safe NFT transfers, so no wallet is delegated to it any more. The few that
// already are keep working and move to the current one on their next use.

// 'other' is a contract, or a wallet delegated to someone else's code.
export type WalletDelegation = 'none' | 'legacy' | 'current' | 'other'

// The executor new delegations go to, or null while there is none.
export function currentExecutor(): Hex | null {
  const configured = env.WRI_BATCH_EXECUTOR_ADDRESS
  if (!configured || configured.toLowerCase() === BATCH_EXECUTOR_ADDRESS_LOWER) return null
  return configured as Hex
}

// Read from process.env on every call, so it can be turned off without a
// restart. Anything but 'true' is off.
export function activationOpen(): boolean {
  return process.env.WRI_DELEGATE_RELAY_ENABLED === 'true' && currentExecutor() !== null
}

export function delegationOf(code: string | undefined): WalletDelegation {
  if (!code || code === '0x') return 'none'
  const lower = code.toLowerCase()
  const current = currentExecutor()
  if (current && lower === EIP_7702_DELEGATED_CODE_PREFIX + current.slice(2).toLowerCase()) return 'current'
  if (lower === EIP_7702_DELEGATED_CODE_PREFIX + BATCH_EXECUTOR_ADDRESS_LOWER.slice(2)) return 'legacy'
  return 'other'
}
