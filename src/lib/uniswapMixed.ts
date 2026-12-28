import { encodeAbiParameters, encodeFunctionData } from 'viem'
import { quoteV3Path, v3SingleHopPath } from './uniswapV3'
import { getUniswapV4Quote, POOL_USDT_COPM, type UniswapV4Direction } from './uniswapV4'
import { encodePermit2PermitInput, type Permit2PermitInput } from './uniswapV4Executor'

// COPm <-> USDC / USDm / XAUt0 in one Universal Router call: the V4
// USDT/COPm pool plus one V3 USDT/X pool. Every V3 COPm pool is too thin,
// so USDT is the only bridge with depth.

const USDT = POOL_USDT_COPM.currency0
const COPM = POOL_USDT_COPM.currency1
const MIXED_OTHER_TOKENS = new Set([
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c', // USDC
  '0x765de816845861e75a25fca122bb6898b8b1282a', // USDm
  '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff', // XAUt0
])

// Universal Router commands and V4 actions (v4-periphery Actions.sol,
// universal-router Commands.sol).
const CMD_V3_SWAP_EXACT_IN = 0x00
const CMD_SWEEP = 0x04
const CMD_PAY_PORTION = 0x06
const CMD_V4_SWAP = 0x10
const CMD_PERMIT2_PERMIT = 0x0a
const ACT_SWAP_EXACT_IN_SINGLE = 0x06
const ACT_SETTLE = 0x0b
const ACT_SETTLE_ALL = 0x0c
const ACT_TAKE = 0x0e
const ACT_TAKE_ALL = 0x0f
const ACT_TAKE_PORTION = 0x10

// ActionConstants / Constants: recipient address(2) = the router itself,
// amount 1<<255 = the router's whole balance, amount 0 = the open delta.
const ADDRESS_THIS = '0x0000000000000000000000000000000000000002' as `0x${string}`
const CONTRACT_BALANCE = 1n << 255n
const OPEN_DELTA = 0n

const MAX_U128 = (1n << 128n) - 1n
export const MIXED_MAX_FEE_BIPS = 100

export interface MixedRoute {
  order: 'v4_then_v3' | 'v3_then_v4'
  v4Direction: UniswapV4Direction
  v3Path: `0x${string}`
}

export function getMixedRoute(sellToken: string, buyToken: string): MixedRoute | null {
  const sell = sellToken.toLowerCase()
  const buy = buyToken.toLowerCase()
  if (sell === COPM && MIXED_OTHER_TOKENS.has(buy)) {
    const v3Path = v3SingleHopPath(USDT, buy)
    return v3Path ? { order: 'v4_then_v3', v4Direction: 'COPM_TO_USDT', v3Path } : null
  }
  if (buy === COPM && MIXED_OTHER_TOKENS.has(sell)) {
    const v3Path = v3SingleHopPath(sell, USDT)
    return v3Path ? { order: 'v3_then_v4', v4Direction: 'USDT_TO_COPM', v3Path } : null
  }
  return null
}

export interface MixedQuoteResult {
  amountOut: bigint
  gasEstimate: bigint
}

export async function getMixedQuote(
  route: MixedRoute,
  amountIn: bigint,
): Promise<MixedQuoteResult | null> {
  if (amountIn <= 0n) return null
  if (route.order === 'v4_then_v3') {
    const v4 = await getUniswapV4Quote(route.v4Direction, amountIn)
    if (!v4 || v4.amountOut === 0n) return null
    const v3 = await quoteV3Path(route.v3Path, v4.amountOut)
    if (v3.amountOut === 0n) return null
    return { amountOut: v3.amountOut, gasEstimate: v4.gasEstimate + v3.gasEstimate }
  }
  const v3 = await quoteV3Path(route.v3Path, amountIn)
  if (v3.amountOut === 0n) return null
  const v4 = await getUniswapV4Quote(route.v4Direction, v3.amountOut)
  if (!v4 || v4.amountOut === 0n) return null
  return { amountOut: v4.amountOut, gasEstimate: v3.gasEstimate + v4.gasEstimate }
}

const SWAP_EXACT_IN_SINGLE_PARAMS_TYPE = {
  type: 'tuple',
  components: [
    {
      name: 'poolKey',
      type: 'tuple',
      components: [
        { name: 'currency0', type: 'address' },
        { name: 'currency1', type: 'address' },
        { name: 'fee', type: 'uint24' },
        { name: 'tickSpacing', type: 'int24' },
        { name: 'hooks', type: 'address' },
      ],
    },
    { name: 'zeroForOne', type: 'bool' },
    { name: 'amountIn', type: 'uint128' },
    { name: 'amountOutMinimum', type: 'uint128' },
    { name: 'minHopPriceX36', type: 'uint256' },
    { name: 'hookData', type: 'bytes' },
  ],
} as const

const EXECUTE_ABI = [
  {
    type: 'function',
    name: 'execute',
    stateMutability: 'payable',
    inputs: [
      { name: 'commands', type: 'bytes' },
      { name: 'inputs', type: 'bytes[]' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
] as const

function pack(bytes: readonly number[]): `0x${string}` {
  return `0x${bytes.map((b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`
}

function v4SwapSingle(zeroForOne: boolean, amountIn: bigint, amountOutMinimum: bigint): `0x${string}` {
  return encodeAbiParameters(
    [SWAP_EXACT_IN_SINGLE_PARAMS_TYPE],
    [
      {
        poolKey: {
          currency0: POOL_USDT_COPM.currency0,
          currency1: POOL_USDT_COPM.currency1,
          fee: POOL_USDT_COPM.fee,
          tickSpacing: POOL_USDT_COPM.tickSpacing,
          hooks: POOL_USDT_COPM.hooks,
        },
        zeroForOne,
        amountIn,
        amountOutMinimum,
        minHopPriceX36: 0n,
        hookData: '0x' as `0x${string}`,
      } as unknown as never,
    ],
  )
}

function v3SwapInput(
  recipient: `0x${string}`,
  amountIn: bigint,
  amountOutMin: bigint,
  path: `0x${string}`,
  payerIsUser: boolean,
): `0x${string}` {
  // Router 2.1+ layout: a sixth field, per-hop minimum prices (uint256[]);
  // empty disables the per-hop check, amountOutMin stays the bound.
  return encodeAbiParameters(
    [
      { type: 'address' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'bytes' },
      { type: 'bool' },
      { type: 'uint256[]' },
    ],
    [recipient, amountIn, amountOutMin, path, payerIsUser, []],
  )
}

const addrUint = (a: `0x${string}`, n: bigint): `0x${string}` =>
  encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, n])
const addrAddrUint = (a: `0x${string}`, b: `0x${string}`, n: bigint): `0x${string}` =>
  encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], [a, b, n])

export interface BuildMixedSwapInput {
  route: MixedRoute
  buyToken: `0x${string}`
  recipient: `0x${string}`
  amountIn: bigint
  // Floor on the gross output of the last pool (before our fee).
  grossMinOut: bigint
  deadline: bigint
  fee: { bips: number; recipient: `0x${string}` } | null
  // A wallet without code signs a Permit2 permit instead of approving the
  // router from a batch; it goes first in the same call.
  permit?: Permit2PermitInput
}

// UniversalRouter.execute calldata. Without a permit the caller's batch must
// give Permit2 an allowance to the router first. Only the first hop pulls
// from the user; the hop in between stays inside the router.
export function buildMixedSwapCalldata(input: BuildMixedSwapInput): `0x${string}` {
  if (input.fee && (input.fee.bips < 1 || input.fee.bips > MIXED_MAX_FEE_BIPS)) {
    throw new Error('fee bips out of range')
  }
  if (input.amountIn > MAX_U128) throw new Error('amountIn exceeds uint128')
  if (input.grossMinOut > MAX_U128) throw new Error('grossMinOut exceeds uint128')
  const keep = BigInt(10000 - (input.fee?.bips ?? 0))
  const netMinOut = (input.grossMinOut * keep) / 10000n
  const commands: number[] = []
  const inputs: `0x${string}`[] = []
  if (input.permit) {
    commands.push(CMD_PERMIT2_PERMIT)
    inputs.push(encodePermit2PermitInput(input.permit))
  }

  if (input.route.order === 'v4_then_v3') {
    commands.push(CMD_V4_SWAP)
    inputs.push(
      encodeAbiParameters(
        [{ type: 'bytes' }, { type: 'bytes[]' }],
        [
          pack([ACT_SWAP_EXACT_IN_SINGLE, ACT_SETTLE_ALL, ACT_TAKE]),
          [
            v4SwapSingle(false, input.amountIn, 0n),
            addrUint(COPM, input.amountIn),
            addrAddrUint(USDT, ADDRESS_THIS, OPEN_DELTA),
          ],
        ],
      ),
    )
    commands.push(CMD_V3_SWAP_EXACT_IN)
    inputs.push(
      v3SwapInput(
        input.fee ? ADDRESS_THIS : input.recipient,
        CONTRACT_BALANCE,
        input.grossMinOut,
        input.route.v3Path,
        false,
      ),
    )
    if (input.fee) {
      commands.push(CMD_PAY_PORTION, CMD_SWEEP)
      inputs.push(
        addrAddrUint(input.buyToken, input.fee.recipient, BigInt(input.fee.bips)),
        addrAddrUint(input.buyToken, input.recipient, netMinOut),
      )
    }
  } else {
    commands.push(CMD_V3_SWAP_EXACT_IN, CMD_V4_SWAP)
    inputs.push(v3SwapInput(ADDRESS_THIS, input.amountIn, 0n, input.route.v3Path, true))
    const actions = input.fee
      ? [ACT_SETTLE, ACT_SWAP_EXACT_IN_SINGLE, ACT_TAKE_PORTION, ACT_TAKE_ALL]
      : [ACT_SETTLE, ACT_SWAP_EXACT_IN_SINGLE, ACT_TAKE_ALL]
    const settle = encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'bool' }],
      [USDT, CONTRACT_BALANCE, false],
    )
    const params: `0x${string}`[] = [settle, v4SwapSingle(true, OPEN_DELTA, input.grossMinOut)]
    if (input.fee) params.push(addrAddrUint(COPM, input.fee.recipient, BigInt(input.fee.bips)))
    params.push(addrUint(COPM, netMinOut))
    inputs.push(encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [pack(actions), params]))
  }

  return encodeFunctionData({
    abi: EXECUTE_ABI,
    functionName: 'execute',
    args: [pack(commands), inputs, input.deadline],
  })
}

