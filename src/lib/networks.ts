// EVM-style native-token sentinel used by Squid (and most aggregators).
// Substituted on the request to upstream when the wallet sets `*IsNative=true`.
export const NATIVE_TOKEN_SENTINEL = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'

// Canonical chain ID for Celo mainnet. Imported by routes/wri.ts, routes/events.ts,
// and anywhere else that talks to Celo. Single source of truth so a future
// chain-id change does not require a multi-file sweep.
export const CELO_MAINNET_CHAIN_ID = 42220

// TuCop's own BatchExecutor on Celo, the first EIP-7702 delegate. No wallet is
// delegated to it any more; the ones that already are count as 'legacy'.
export const BATCH_EXECUTOR_ADDRESS =
  '0xaE6a87E88b55644Eda54C3AA55B11944eE5E1DFe' as const
export const BATCH_EXECUTOR_ADDRESS_LOWER = BATCH_EXECUTOR_ADDRESS.toLowerCase()

// The contract new EIP-7702 delegations go to: eth-infinitism's
// Simple7702Account v0.9.0, and the keccak256 of its runtime code on Celo.
export const DELEGATION_TARGET_ADDRESS =
  '0xa46cc63eBF4Bd77888AA327837d20b23A63a56B5' as const
export const DELEGATION_TARGET_CODE_HASH =
  '0xc443c078781889c491bf2b29230504c029e910018b6be8ee67f4e36422b9d8cb' as const

// EIP-7702 delegated-code prefix. When an EOA has accepted a delegation, its
// runtime code starts with `0xef0100` + the 20-byte delegate address.
export const EIP_7702_DELEGATED_CODE_PREFIX = '0xef0100'

// Mapping from the wallet's `NetworkId` slugs to numeric EVM chain IDs that
// Squid expects on /v2/route. Mirrors the keys in TuCopWallet
// `src/web3/networkConfig.ts` (`NetworkId` enum).
const NETWORK_ID_TO_CHAIN_ID: Record<string, number> = {
  'celo-mainnet': CELO_MAINNET_CHAIN_ID,
  'ethereum-mainnet': 1,
  'arbitrum-one': 42161,
  'op-mainnet': 10,
  'polygon-pos-mainnet': 137,
  'base-mainnet': 8453,
}

export function networkIdToChainId(networkId: string): number | undefined {
  return NETWORK_ID_TO_CHAIN_ID[networkId]
}
