import { toFunctionSelector } from 'viem'
import type {
  NeeruCallOutcome,
  NeeruIndexerRpcClient,
} from '../../neeru-indexer/rpc'
import {
  _resetHooksApiNeeruTriggerCacheForTests,
  buildDepositTxs,
  buildWithdrawAmountOnlyTxs,
  buildWithdrawTxs,
} from './trigger'
import { TriggerUserError } from '../trigger-error'

const USER = '0x1111111111111111111111111111111111111111'
const TOKEN_DECIMALS = 18

const APPROVE_SELECTOR = toFunctionSelector('approve(address,uint256)')
const DEPOSIT_SELECTOR = toFunctionSelector('deposit(uint256,uint8)')
const CLOSE_POSITION_SELECTOR = toFunctionSelector('closePosition(uint256)')
const CLOSE_POSITION_PO_SELECTOR = toFunctionSelector(
  'closePositionPrincipalOnly(uint256)',
)

const RAY = 10n ** 27n

interface PreflightReads {
  depositsPaused?: boolean
  globalTvl?: bigint
  globalCap?: bigint
  catR0?: bigint
  catR2?: bigint
  catR3?: bigint
  minDeposit?: bigint
  allowance?: bigint
}

function buildDepositRpc(opts: {
  preflight: PreflightReads
  decimals?: number
}): NeeruIndexerRpcClient {
  const decimals = opts.decimals ?? TOKEN_DECIMALS
  const reads: Required<PreflightReads> = {
    depositsPaused: false,
    globalTvl: 0n,
    globalCap: 10n ** 30n,
    catR0: RAY,
    catR2: 0n,
    catR3: 10n ** 30n,
    minDeposit: 1n,
    allowance: 10n ** 30n,
    ...opts.preflight,
  }

  const rpc: NeeruIndexerRpcClient = {
    getBlockNumber: async () => 1n,
    getBlock: async () => ({ number: 1n, timestamp: 0n }),
    getLogs: async () => [],
    multicall: (async (args: {
      contracts: ReadonlyArray<{
        functionName: string
        args: readonly unknown[]
      }>
      allowFailure: boolean
    }) => {
      const first = args.contracts[0]?.functionName
      if (first === 'decimals') {
        return [decimals]
      }
      if (first === 'depositsPaused') {
        return [
          reads.depositsPaused,
          reads.globalTvl,
          reads.globalCap,
          [reads.catR0, 0n, reads.catR2, reads.catR3],
          reads.minDeposit,
          reads.allowance,
        ]
      }
      throw new Error(`unexpected multicall: ${String(first)}`)
    }) as never,
    readContract: (async () => {
      throw new Error('readContract not expected in buildDepositTxs')
    }) as never,
    call: (async () => {
      throw new Error('call not expected in buildDepositTxs')
    }) as never,
  }
  return rpc
}

interface WithdrawRpcReads {
  owner?: string
  closed?: boolean
  simulate?: (data: `0x${string}`) => Promise<NeeruCallOutcome>
}

function buildWithdrawRpc(reads: WithdrawRpcReads): NeeruIndexerRpcClient {
  const owner = reads.owner ?? USER
  const closed = reads.closed ?? false
  return {
    getBlockNumber: async () => 1n,
    getBlock: async () => ({ number: 1n, timestamp: 0n }),
    getLogs: async () => [],
    multicall: (async () => {
      throw new Error('multicall not expected for withdraw preflight')
    }) as never,
    readContract: (async () => {
      return [owner, 0, closed, 0n, 0n, 0n, 0n, 0n]
    }) as never,
    call: (async (
      args: { from: `0x${string}`; to: `0x${string}`; data: `0x${string}` },
    ) => {
      if (reads.simulate) return reads.simulate(args.data)
      return { status: 'ok', data: '0x' } as NeeruCallOutcome
    }) as never,
  }
}

function buildDb(rows: ReadonlyArray<{ position_id: string }>) {
  const queries: { sql: string; params: readonly unknown[] }[] = []
  return {
    db: {
      query: async (sql: string, params: readonly unknown[] = []) => {
        queries.push({ sql, params })
        return { rows, rowCount: rows.length }
      },
    } as never,
    queries,
  }
}

describe('buildDepositTxs', () => {
  beforeEach(() => {
    _resetHooksApiNeeruTriggerCacheForTests()
  })

  it('emits a single deposit tx when allowance already covers the amount', async () => {
    const rpc = buildDepositRpc({
      preflight: { allowance: 10n ** 30n },
    })
    const result = await buildDepositTxs({
      address: USER,
      categoryId: 1,
      amount: '100',
      rpc,
    })
    expect(result.transactions).toHaveLength(1)
    const [depositTx] = result.transactions
    expect(depositTx!.networkId).toBe('celo-mainnet')
    expect(depositTx!.value).toBe('0')
    expect(depositTx!.data.slice(0, 10)).toBe(DEPOSIT_SELECTOR)
    // Gas hints let the wallet bypass eth_estimateGas which would
    // revert-simulate against LATEST state on the batched flow.
    expect(depositTx!.gas).toBe('500000')
    expect(depositTx!.estimatedGasUse).toBe('210000')
  })

  it('prepends an approve tx when allowance is insufficient', async () => {
    const rpc = buildDepositRpc({ preflight: { allowance: 0n } })
    const result = await buildDepositTxs({
      address: USER,
      categoryId: 2,
      amount: '50',
      rpc,
    })
    expect(result.transactions).toHaveLength(2)
    const [approveTx, depositTx] = result.transactions
    expect(approveTx!.data.slice(0, 10)).toBe(APPROVE_SELECTOR)
    expect(approveTx!.gas).toBe('65000')
    expect(approveTx!.estimatedGasUse).toBe('47000')
    expect(depositTx!.data.slice(0, 10)).toBe(DEPOSIT_SELECTOR)
    expect(depositTx!.gas).toBe('500000')
    expect(depositTx!.estimatedGasUse).toBe('210000')
  })

  it('rejects an invalid categoryId', async () => {
    const rpc = buildDepositRpc({ preflight: {} })
    await expect(
      buildDepositTxs({
        address: USER,
        categoryId: 99,
        amount: '10',
        rpc,
      }),
    ).rejects.toThrow('INVALID_CATEGORY')
  })

  it('throws DEPOSITS_PAUSED when the contract reports a paused state', async () => {
    const rpc = buildDepositRpc({ preflight: { depositsPaused: true } })
    await expect(
      buildDepositTxs({
        address: USER,
        categoryId: 0,
        amount: '10',
        rpc,
      }),
    ).rejects.toThrow('DEPOSITS_PAUSED')
  })

  it('throws GLOBAL_CAP_EXCEEDED when tvl + amount > globalCap', async () => {
    const rpc = buildDepositRpc({
      preflight: {
        globalTvl: 10n ** 30n,
        globalCap: 10n ** 30n,
      },
    })
    await expect(
      buildDepositTxs({
        address: USER,
        categoryId: 0,
        amount: '1',
        rpc,
      }),
    ).rejects.toThrow('GLOBAL_CAP_EXCEEDED')
  })

  it('throws CATEGORY_CAP_EXCEEDED when cat tvl + amount > cat cap', async () => {
    const rpc = buildDepositRpc({
      preflight: {
        catR2: 5n * 10n ** 18n,
        catR3: 5n * 10n ** 18n,
      },
    })
    await expect(
      buildDepositTxs({
        address: USER,
        categoryId: 1,
        amount: '1',
        rpc,
      }),
    ).rejects.toThrow('CATEGORY_CAP_EXCEEDED')
  })

  it('throws RATE_NOT_SET when r0 < RAY', async () => {
    const rpc = buildDepositRpc({
      preflight: { catR0: RAY - 1n },
    })
    await expect(
      buildDepositTxs({
        address: USER,
        categoryId: 1,
        amount: '10',
        rpc,
      }),
    ).rejects.toThrow('RATE_NOT_SET')
  })

  it('throws AMOUNT_BELOW_MIN when amountWei < minDeposit', async () => {
    const rpc = buildDepositRpc({
      preflight: { minDeposit: 100n * 10n ** 18n },
    })
    await expect(
      buildDepositTxs({
        address: USER,
        categoryId: 1,
        amount: '10',
        rpc,
      }),
    ).rejects.toThrow('AMOUNT_BELOW_MIN')
  })

  it('AMOUNT_BELOW_MIN carries the minimum in base units and the token decimals', async () => {
    const rpc = buildDepositRpc({
      preflight: { minDeposit: 100n * 10n ** 18n },
    })
    const err = await buildDepositTxs({
      address: USER,
      categoryId: 1,
      amount: '10',
      rpc,
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TriggerUserError)
    expect((err as TriggerUserError).details).toEqual({
      minAmount: (100n * 10n ** 18n).toString(),
      decimals: 18,
    })
  })

  it('rejects a non-decimal amount string', async () => {
    const rpc = buildDepositRpc({ preflight: {} })
    await expect(
      buildDepositTxs({
        address: USER,
        categoryId: 0,
        amount: '12.5',
        rpc,
      }),
    ).rejects.toThrow('INVALID_AMOUNT')
  })
})

describe('buildWithdrawTxs', () => {
  it('emits a single closePosition tx on the happy path', async () => {
    const rpc = buildWithdrawRpc({})
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    expect(result.transactions).toHaveLength(1)
    const [withdrawTx] = result.transactions
    expect(withdrawTx!.data.slice(0, 10)).toBe(CLOSE_POSITION_SELECTOR)
    expect(withdrawTx!.gas).toBe('320000')
    expect(withdrawTx!.estimatedGasUse).toBe('180000')
  })

  it('throws POSITION_NOT_FOUND when DB returns zero rows', async () => {
    const rpc = buildWithdrawRpc({})
    const { db } = buildDb([])
    await expect(
      buildWithdrawTxs({
        address: USER,
        positionId: '99',
        rpc,
        db,
      }),
    ).rejects.toThrow('POSITION_NOT_FOUND')
  })

  it('throws POSITION_NOT_OWNED when on-chain owner differs', async () => {
    const rpc = buildWithdrawRpc({
      owner: '0x0000000000000000000000000000000000000001',
    })
    const { db } = buildDb([{ position_id: '42' }])
    await expect(
      buildWithdrawTxs({
        address: USER,
        positionId: '42',
        rpc,
        db,
      }),
    ).rejects.toThrow('POSITION_NOT_OWNED')
  })

  it('throws POSITION_ALREADY_CLOSED when on-chain closed flag is true', async () => {
    const rpc = buildWithdrawRpc({ closed: true })
    const { db, queries } = buildDb([{ position_id: '42' }])
    await expect(
      buildWithdrawTxs({
        address: USER,
        positionId: '42',
        rpc,
        db,
      }),
    ).rejects.toThrow('POSITION_ALREADY_CLOSED')
    const heal = queries.find((q) => q.sql.startsWith('UPDATE neeru_positions SET closed = TRUE'))
    expect(heal?.params).toEqual(['42'])
  })

  it('still answers POSITION_ALREADY_CLOSED when marking the row closed fails', async () => {
    const rpc = buildWithdrawRpc({ closed: true })
    let calls = 0
    const db = {
      query: async () => {
        calls += 1
        if (calls > 1) throw new Error('db down')
        return { rows: [{ position_id: '42' }], rowCount: 1 }
      },
    } as never
    await expect(buildWithdrawTxs({ address: USER, positionId: '42', rpc, db })).rejects.toThrow(
      'POSITION_ALREADY_CLOSED',
    )
  })

  it('rejects a non-numeric positionId', async () => {
    const rpc = buildWithdrawRpc({})
    const { db } = buildDb([{ position_id: '42' }])
    await expect(
      buildWithdrawTxs({
        address: USER,
        positionId: 'abc',
        rpc,
        db,
      }),
    ).rejects.toThrow('POSITION_NOT_FOUND')
  })
})

describe('buildWithdrawAmountOnlyTxs', () => {
  it('emits a single closePositionPrincipalOnly tx on the happy path', async () => {
    const rpc = buildWithdrawRpc({})
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawAmountOnlyTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    expect(result.transactions).toHaveLength(1)
    const [tx0] = result.transactions
    expect(tx0!.data.slice(0, 10)).toBe(CLOSE_POSITION_PO_SELECTOR)
    expect(tx0!.gas).toBe('240000')
    expect(tx0!.estimatedGasUse).toBe('130000')
  })

  it('throws POSITION_NOT_FOUND when DB returns zero rows', async () => {
    const rpc = buildWithdrawRpc({})
    const { db } = buildDb([])
    await expect(
      buildWithdrawAmountOnlyTxs({
        address: USER,
        positionId: '99',
        rpc,
        db,
      }),
    ).rejects.toThrow('POSITION_NOT_FOUND')
  })

  it('throws POSITION_NOT_OWNED when on-chain owner differs', async () => {
    const rpc = buildWithdrawRpc({
      owner: '0x0000000000000000000000000000000000000001',
    })
    const { db } = buildDb([{ position_id: '42' }])
    await expect(
      buildWithdrawAmountOnlyTxs({
        address: USER,
        positionId: '42',
        rpc,
        db,
      }),
    ).rejects.toThrow('POSITION_NOT_OWNED')
  })

  it('throws POSITION_ALREADY_CLOSED when on-chain closed flag is true', async () => {
    const rpc = buildWithdrawRpc({ closed: true })
    const { db } = buildDb([{ position_id: '42' }])
    await expect(
      buildWithdrawAmountOnlyTxs({
        address: USER,
        positionId: '42',
        rpc,
        db,
      }),
    ).rejects.toThrow('POSITION_ALREADY_CLOSED')
  })
})

describe('buildWithdrawTxs simulation', () => {
  it('short-circuits with fallback calldata when simulation reverts INTEREST_POOL_LOW', async () => {
    const rpc = buildWithdrawRpc({
      simulate: async () => ({ status: 'revert', revertData: '0x2648b779' }),
    })
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    // No transactions; wallet reads dataProps to branch UX.
    expect(result.transactions).toHaveLength(0)
    expect(result.dataProps?.simulationRevert).toEqual({
      selector: '0x2648b779',
      reason: 'INTEREST_POOL_LOW',
    })
    // Fallback pre-built so wallet can render emergency close without
    // a second round-trip.
    expect(result.dataProps?.fallback?.shortcutId).toBe('withdraw-amount-only')
    expect(result.dataProps?.fallback?.transactions).toHaveLength(1)
    const fallbackTx = result.dataProps!.fallback!.transactions[0]
    expect(fallbackTx!.data.slice(0, 10)).toBe(CLOSE_POSITION_PO_SELECTOR)
    expect(fallbackTx!.gas).toBe('240000')
  })

  it('surfaces ALREADY_CLOSED without a fallback (fallback would also revert)', async () => {
    const rpc = buildWithdrawRpc({
      simulate: async () => ({ status: 'revert', revertData: '0x9acb7e52' }),
    })
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    expect(result.transactions).toHaveLength(0)
    expect(result.dataProps?.simulationRevert).toEqual({
      selector: '0x9acb7e52',
      reason: 'ALREADY_CLOSED',
    })
    expect(result.dataProps?.fallback).toBeUndefined()
  })

  it('surfaces NOT_OWNER without a fallback', async () => {
    const rpc = buildWithdrawRpc({
      simulate: async () => ({ status: 'revert', revertData: '0x30cd7471' }),
    })
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    expect(result.transactions).toHaveLength(0)
    expect(result.dataProps?.simulationRevert).toEqual({
      selector: '0x30cd7471',
      reason: 'NOT_OWNER',
    })
    expect(result.dataProps?.fallback).toBeUndefined()
  })

  it('propagates UNKNOWN for an unrecognized selector (raw selector still on wire)', async () => {
    const rpc = buildWithdrawRpc({
      simulate: async () => ({ status: 'revert', revertData: '0xdeadbeef' }),
    })
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    expect(result.transactions).toHaveLength(0)
    expect(result.dataProps?.simulationRevert).toEqual({
      selector: '0xdeadbeef',
      reason: 'UNKNOWN',
    })
    expect(result.dataProps?.fallback).toBeUndefined()
  })

  it('propagates UNKNOWN with null selector for a reason-less revert', async () => {
    const rpc = buildWithdrawRpc({
      simulate: async () => ({ status: 'revert', revertData: null }),
    })
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    expect(result.transactions).toHaveLength(0)
    expect(result.dataProps?.simulationRevert).toEqual({
      selector: null,
      reason: 'UNKNOWN',
    })
  })

  it('fails open when the RPC call itself throws (network / timeout)', async () => {
    const rpc = buildWithdrawRpc({
      simulate: async () => {
        throw new Error('rpc timeout')
      },
    })
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    // Fail-open: return the withdraw calldata as if simulation had passed.
    // Wallet-side receipt check remains the safety net.
    expect(result.transactions).toHaveLength(1)
    expect(result.transactions[0]!.data.slice(0, 10)).toBe(CLOSE_POSITION_SELECTOR)
    expect(result.dataProps).toBeUndefined()
  })

  it('emits withdraw calldata when simulation returns ok', async () => {
    const rpc = buildWithdrawRpc({
      simulate: async () => ({ status: 'ok', data: '0x' }),
    })
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    expect(result.transactions).toHaveLength(1)
    expect(result.transactions[0]!.data.slice(0, 10)).toBe(CLOSE_POSITION_SELECTOR)
    expect(result.dataProps).toBeUndefined()
  })
})

describe('buildWithdrawAmountOnlyTxs simulation', () => {
  it('surfaces ALREADY_CLOSED with no fallback (this IS the fallback path)', async () => {
    const rpc = buildWithdrawRpc({
      simulate: async () => ({ status: 'revert', revertData: '0x9acb7e52' }),
    })
    const { db } = buildDb([{ position_id: '42' }])
    const result = await buildWithdrawAmountOnlyTxs({
      address: USER,
      positionId: '42',
      rpc,
      db,
    })
    expect(result.transactions).toHaveLength(0)
    expect(result.dataProps?.simulationRevert).toEqual({
      selector: '0x9acb7e52',
      reason: 'ALREADY_CLOSED',
    })
    expect(result.dataProps?.fallback).toBeUndefined()
  })
})
