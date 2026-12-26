import { decodeFunctionData, parseAbi } from 'viem'
import {
  buildV3SwapCalldata,
  encodeV3Path,
  getV3CandidatePaths,
} from './uniswapV3'

const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const USDC = '0xceba9300f2b948710d2653dd7b07f33a8b32118c'
const USDM = '0x765de816845861e75a25fca122bb6898b8b1282a'
const XAUT0 = '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const USER = '0x3333333333333333333333333333333333333333' as `0x${string}`
const COLLECTOR = '0x4444444444444444444444444444444444444444' as `0x${string}`

const ROUTER_ABI = parseAbi([
  'function multicall(uint256 deadline, bytes[] data)',
  'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params)',
  'function sweepTokenWithFee(address token, uint256 amountMinimum, address recipient, uint256 feeBips, address feeRecipient)',
])

describe('encodeV3Path', () => {
  it('packs token, 3-byte fee, token', () => {
    expect(encodeV3Path([USDT, XAUT0], [3000])).toBe(
      '0x' + USDT.slice(2) + '000bb8' + XAUT0.slice(2),
    )
  })
})

describe('getV3CandidatePaths', () => {
  it('gives the direct pool and the USDT two-hop for USDC -> USDm', () => {
    expect(getV3CandidatePaths(USDC, USDM)).toEqual([
      encodeV3Path([USDC, USDM], [100]),
      encodeV3Path([USDC, USDT, USDM], [100, 100]),
    ])
  })

  it('routes USDm -> XAUt0 through USDT only', () => {
    expect(getV3CandidatePaths(USDM, XAUT0)).toEqual([
      encodeV3Path([USDM, USDT, XAUT0], [100, 3000]),
    ])
  })

  it('is case-insensitive', () => {
    expect(getV3CandidatePaths(USDT.toUpperCase().replace('0X', '0x'), USDC)).toEqual([
      encodeV3Path([USDT, USDC], [100]),
    ])
  })

  it('has no route for COPm, unknown tokens or the same token', () => {
    expect(getV3CandidatePaths(COPM, USDC)).toEqual([])
    expect(getV3CandidatePaths(USDC, COPM)).toEqual([])
    expect(getV3CandidatePaths(USDT, USDT)).toEqual([])
    expect(getV3CandidatePaths(USDT, '0x5555555555555555555555555555555555555555')).toEqual([])
  })
})

describe('buildV3SwapCalldata', () => {
  const path = encodeV3Path([USDT, USDC], [100])

  it('with a fee: output stays in the router, then sweepTokenWithFee pays user and collector', () => {
    const data = buildV3SwapCalldata({
      path,
      buyToken: USDC,
      recipient: USER,
      amountIn: 10_000_000n,
      grossMinOut: 9_900_000n,
      deadline: 1_700_000_300n,
      fee: { bips: 50, recipient: COLLECTOR },
    })
    const outer = decodeFunctionData({ abi: ROUTER_ABI, data })
    expect(outer.functionName).toBe('multicall')
    const [deadline, calls] = outer.args as unknown as [bigint, `0x${string}`[]]
    expect(deadline).toBe(1_700_000_300n)
    expect(calls).toHaveLength(2)
    const swap = decodeFunctionData({ abi: ROUTER_ABI, data: calls[0]! })
    expect(swap.functionName).toBe('exactInput')
    const params = (swap.args as unknown as [{ path: string; recipient: string; amountIn: bigint; amountOutMinimum: bigint }])[0]
    expect(params.path).toBe(path)
    expect(params.recipient).toBe('0x0000000000000000000000000000000000000002')
    expect(params.amountIn).toBe(10_000_000n)
    expect(params.amountOutMinimum).toBe(9_900_000n)
    const sweep = decodeFunctionData({ abi: ROUTER_ABI, data: calls[1]! })
    expect(sweep.functionName).toBe('sweepTokenWithFee')
    const [token, minOut, recipient, bips, feeRecipient] = sweep.args as unknown as [string, bigint, string, bigint, string]
    expect(token.toLowerCase()).toBe(USDC)
    expect(minOut).toBe(9_900_000n)
    expect(recipient.toLowerCase()).toBe(USER)
    expect(bips).toBe(50n)
    expect(feeRecipient.toLowerCase()).toBe(COLLECTOR)
  })

  it('without a fee: one exactInput straight to the user', () => {
    const data = buildV3SwapCalldata({
      path,
      buyToken: USDC,
      recipient: USER,
      amountIn: 1n,
      grossMinOut: 1n,
      deadline: 1n,
      fee: null,
    })
    const [, calls] = decodeFunctionData({ abi: ROUTER_ABI, data }).args as unknown as [bigint, `0x${string}`[]]
    expect(calls).toHaveLength(1)
    const params = (decodeFunctionData({ abi: ROUTER_ABI, data: calls[0]! }).args as unknown as [{ recipient: string }])[0]
    expect(params.recipient.toLowerCase()).toBe(USER)
  })

  it('refuses fee bips the router would reject', () => {
    expect(() =>
      buildV3SwapCalldata({
        path,
        buyToken: USDC,
        recipient: USER,
        amountIn: 1n,
        grossMinOut: 1n,
        deadline: 1n,
        fee: { bips: 101, recipient: COLLECTOR },
      }),
    ).toThrow(/fee bips/)
  })
})
