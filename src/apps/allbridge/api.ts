// Ported from valora-inc/hooks (Apache-2.0).
// Original: https://github.com/valora-inc/hooks/blob/main/src/apps/allbridge/api.ts
// License: Apache-2.0 - see LICENSES/allbridge.md at repo root.
//
// Upstream fetched pool data from the Allbridge Core token-info API. That
// API no longer lists Celo and the Celo pool takes no new deposits, so the
// one pool this backend reads is described statically and every live
// value comes from the pool contract itself.

import type { Address } from 'viem'

export interface TokenInfo {
  name: string
  poolAddress: Address
  tokenAddress: Address
  decimals: number
  symbol: string
}

export const CELO_POOL: TokenInfo = {
  name: 'Tether USD',
  poolAddress: '0xfb2C7c10e731EBe96Dabdf4A96D656Bfe8e2b5Af',
  tokenAddress: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e',
  decimals: 6,
  symbol: 'USDT',
}
