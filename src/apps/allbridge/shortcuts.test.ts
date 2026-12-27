// Ported from valora-inc/hooks (Apache-2.0).
// License: Apache-2.0 - see LICENSES/allbridge.md at repo root.
//
// Selector decoding uses viem's `toFunctionSelector` to derive the
// expected 4-byte signature for each function name and compares against
// `data.slice(0, 10)`.

import { toFunctionSelector, type Address } from 'viem'
import { __setCeloPublicClientForTests } from './rpc'
import {
  getShortcuts,
  triggerClaimRewards,
  triggerWithdraw,
} from './shortcuts'

const USER: Address = '0x2222222222222222222222222222222222222222'
const POOL: Address = '0xfb2c7c10e731ebe96dabdf4a96d656bfe8e2b5af'

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const HEX_RE = /^0x[0-9a-fA-F]*$/

const WITHDRAW_SELECTOR = toFunctionSelector('withdraw(uint256)')
const CLAIM_REWARDS_SELECTOR = toFunctionSelector('claimRewards()')

function assertValidTx(tx: { to: string; data: string; value: string; networkId: string }): void {
  expect(tx.to).toMatch(ADDRESS_RE)
  expect(tx.data).toMatch(HEX_RE)
  expect(tx.value).toMatch(/^\d+$/) // "0" or any unsigned decimal int string
  expect(tx.networkId).toBe('celo-mainnet')
}

describe('allbridge shortcuts', () => {
  beforeEach(() => {
    __setCeloPublicClientForTests(null)
  })

  describe('getShortcuts', () => {
    it('offers only withdraw and claim-rewards (pool closed to new deposits)', () => {
      const shortcuts = getShortcuts()
      expect(shortcuts).toHaveLength(2)
      const ids = shortcuts.map((s) => s.id).sort()
      expect(ids).toEqual(['claim-rewards', 'withdraw'])
      for (const s of shortcuts) {
        expect(s.appId).toBe('allbridge')
        expect(s.networkIds).toEqual(['celo-mainnet'])
      }
    })

    it('returns a fresh array each call (no shared mutable state)', () => {
      const a = getShortcuts()
      const b = getShortcuts()
      a[0]!.name = 'tampered'
      expect(b[0]!.name).not.toBe('tampered')
    })
  })

  describe('triggerWithdraw', () => {
    it('emits a single withdraw tx to the pool', async () => {
      const result = await triggerWithdraw({
        address: USER,
        networkId: 'celo-mainnet',
        positionAddress: POOL,
        tokenDecimals: 3,
        tokens: [{ amount: '1.5' }],
      })

      expect(result.transactions).toHaveLength(1)
      const [withdrawTx] = result.transactions
      assertValidTx(withdrawTx!)
      expect(withdrawTx!.to).toBe(POOL)
      expect(withdrawTx!.data.slice(0, 10)).toBe(WITHDRAW_SELECTOR)
    })
  })

  describe('triggerClaimRewards', () => {
    it('emits a single claimRewards tx to the pool', async () => {
      const result = await triggerClaimRewards({
        address: USER,
        networkId: 'celo-mainnet',
        positionAddress: POOL,
      })

      expect(result.transactions).toHaveLength(1)
      const [claimTx] = result.transactions
      assertValidTx(claimTx!)
      expect(claimTx!.to).toBe(POOL)
      expect(claimTx!.data.slice(0, 10)).toBe(CLAIM_REWARDS_SELECTOR)
      // claimRewards() has no args, so the calldata is exactly the selector.
      expect(claimTx!.data).toBe(CLAIM_REWARDS_SELECTOR)
    })
  })
})
