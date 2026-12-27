// Ported from valora-inc/hooks (Apache-2.0).
// Inspired by https://github.com/valora-inc/hooks/blob/main/src/apps/allbridge/positions.e2e.ts
// License: Apache-2.0 - see LICENSES/allbridge.md at repo root.
//
// Tests use a hand-built mock viem PublicClient injected via
// `__setCeloPublicClientForTests`. No network is used.

import type { Address } from 'viem'
import { getPositions, getTokenId, getRewardPositionId } from './positions'
import { __setCeloPublicClientForTests } from './rpc'
import type { AppTokenPosition, ContractPosition } from './types'

const FIXTURE_WALLET = '0x2222222222222222222222222222222222222222'
const POOL_ADDRESS_LOWER = '0xfb2c7c10e731ebe96dabdf4a96d656bfe8e2b5af'
const POOL_ADDRESS_CHECKSUM = '0xfb2C7c10e731EBe96Dabdf4A96D656Bfe8e2b5Af'
const USDT_LOWER = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'

interface ReadCall {
  address: Address
  functionName: string
}

function buildMockClient(
  fakeReads: (call: ReadCall) => unknown,
): { readContract: jest.Mock } {
  return {
    readContract: jest.fn(async (call: ReadCall) => fakeReads(call)),
  }
}

function setClient(client: { readContract: jest.Mock }): void {
  __setCeloPublicClientForTests(
    client as unknown as Parameters<typeof __setCeloPublicClientForTests>[0],
  )
}

function holderReads(balance: bigint, pendingReward: bigint, canWithdraw: bigint | Error = 1n) {
  return (call: ReadCall): unknown => {
    switch (call.functionName) {
      case 'balanceOf':
        return balance
      case 'pendingReward':
        return pendingReward
      case 'totalSupply':
        return 47_125_884n
      case 'decimals':
        return 3
      case 'canWithdraw':
        if (canWithdraw instanceof Error) throw canWithdraw
        return canWithdraw
      default:
        throw new Error(`unexpected read: ${call.functionName}`)
    }
  }
}

describe('allbridge positions (Celo pool closed to new deposits)', () => {
  const fetchSpy = jest.spyOn(globalThis, 'fetch')

  beforeEach(() => {
    __setCeloPublicClientForTests(null)
    fetchSpy.mockClear()
  })

  afterAll(() => {
    fetchSpy.mockRestore()
  })

  it('returns nothing for the catalogue (no address) and reads nothing', async () => {
    const client = buildMockClient(() => {
      throw new Error('should not be called')
    })
    setClient(client)

    const positions = await getPositions({ networkId: 'celo-mainnet' })

    expect(positions).toEqual([])
    expect(client.readContract).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('keeps a holder position visible with withdraw only, plus the reward entry', async () => {
    setClient(buildMockClient(holderReads(12_374n, 250_000n)))

    const positions = await getPositions({
      networkId: 'celo-mainnet',
      address: FIXTURE_WALLET,
    })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(positions).toHaveLength(2)

    const lp = positions[0] as AppTokenPosition
    expect(lp.type).toBe('app-token')
    expect(lp.appId).toBe('allbridge')
    expect(lp.positionId).toBe(`celo-mainnet:${POOL_ADDRESS_LOWER}`)
    expect(lp.balance).toBe('12.374')
    expect(lp.supply).toBe('47125.884')
    expect(lp.availableShortcutIds).toEqual(['withdraw'])
    expect(lp.shortcutTriggerArgs).toEqual({
      withdraw: { tokenDecimals: 3, positionAddress: POOL_ADDRESS_LOWER },
    })
    expect(lp.displayProps.description).toBe('Supplied (closed to new deposits)')
    expect(lp.dataProps?.yieldRates?.[0]?.percentage).toBe(0)
    expect(lp.dataProps?.depositTokenId).toBe(`celo-mainnet:${USDT_LOWER}`)
    expect(lp.tokens[0]).toMatchObject({
      tokenId: `celo-mainnet:${USDT_LOWER}`,
      symbol: 'USDT',
      decimals: 6,
    })
    expect(lp.dataProps?.rewardsPositionIds).toEqual([
      `celo-mainnet:${POOL_ADDRESS_LOWER}:supply-incentives`,
    ])
    expect(lp.dataProps?.withdrawalsPaused).toBe(false)

    const reward = positions[1] as ContractPosition
    expect(reward.type).toBe('contract-position')
    expect(reward.availableShortcutIds).toEqual(['claim-rewards'])
    expect(reward.tokens[0]).toMatchObject({ balance: '0.25', category: 'claimable' })
  })

  it('flags paused withdrawals and offers no shortcut while the pool has them off', async () => {
    setClient(buildMockClient(holderReads(24_748n, 2_143_063n, 0n)))

    const positions = await getPositions({
      networkId: 'celo-mainnet',
      address: FIXTURE_WALLET,
    })

    expect(positions).toHaveLength(2)
    const lp = positions[0] as AppTokenPosition
    expect(lp.balance).toBe('24.748')
    expect(lp.dataProps?.withdrawalsPaused).toBe(true)
    expect(lp.availableShortcutIds).toEqual([])
    expect(lp.shortcutTriggerArgs).toEqual({})
    expect(lp.displayProps.description).toBe('Supplied (withdrawals paused by Allbridge)')

    const reward = positions[1] as ContractPosition
    expect(reward.displayProps.description).toBe('Rewards for supplying (withdrawals paused by Allbridge)')
    expect(reward.availableShortcutIds).toEqual([])
    expect(reward.tokens[0]).toMatchObject({ balance: '2.143063', category: 'claimable' })
  })

  it('claims no paused state when the canWithdraw read fails', async () => {
    setClient(buildMockClient(holderReads(24_748n, 1_000n, new Error('rpc hiccup'))))

    const positions = await getPositions({
      networkId: 'celo-mainnet',
      address: FIXTURE_WALLET,
    })

    expect(positions).toHaveLength(2)
    const lp = positions[0] as AppTokenPosition
    expect(lp.dataProps).not.toHaveProperty('withdrawalsPaused')
    expect(lp.availableShortcutIds).toEqual(['withdraw'])
    expect(lp.displayProps.description).toBe('Supplied (closed to new deposits)')
    const reward = positions[1] as ContractPosition
    expect(reward.availableShortcutIds).toEqual(['claim-rewards'])
  })

  it('emits only the reward entry when the holder has rewards but no LP', async () => {
    setClient(buildMockClient(holderReads(0n, 1_000n)))

    const positions = await getPositions({
      networkId: 'celo-mainnet',
      address: FIXTURE_WALLET,
    })

    expect(positions).toHaveLength(1)
    expect(positions[0]?.type).toBe('contract-position')
  })

  it('returns nothing for a wallet with no LP and no rewards', async () => {
    setClient(buildMockClient(holderReads(0n, 0n)))

    const positions = await getPositions({
      networkId: 'celo-mainnet',
      address: FIXTURE_WALLET,
    })

    expect(positions).toEqual([])
  })

  it('throws pool_reads when the pool read fails', async () => {
    setClient(
      buildMockClient(() => {
        throw new Error('rpc down')
      }),
    )
    await expect(
      getPositions({ networkId: 'celo-mainnet', address: FIXTURE_WALLET }),
    ).rejects.toMatchObject({ reason: 'pool_reads' })
  })

  it('tokenId / positionId helpers match upstream byte-for-byte', () => {
    expect(getTokenId({ networkId: 'celo-mainnet', address: POOL_ADDRESS_CHECKSUM })).toBe(
      `celo-mainnet:${POOL_ADDRESS_LOWER}`,
    )
    expect(
      getRewardPositionId({
        networkId: 'celo-mainnet',
        poolAddress: POOL_ADDRESS_CHECKSUM,
      }),
    ).toBe(`celo-mainnet:${POOL_ADDRESS_LOWER}:supply-incentives`)
  })
})
