import {
  concatHex,
  encodeFunctionData,
  numberToHex,
  type PublicClient,
} from 'viem'
import { getSharedCeloFallbackExecutor } from './celoRpcFallback'
import { createLogger } from './logger'

const log = createLogger('lib:uniswap-v3')

// Uniswap V3 Celo deployments:
// https://developers.uniswap.org/docs/protocols/v3/deployments/v3-celo-deployments
export const V3_SWAP_ROUTER_02_ADDRESS =
  '0x5615cdab10dc425a742d643d949a7f474c01abc4' as `0x${string}`
export const V3_QUOTER_V2_ADDRESS =
  '0x82825d0554fa07f7fc52ab63c961f330fdefa8e8' as `0x${string}`

// SwapRouter02 Constants.ADDRESS_THIS: output stays in the router so the
// following sweepTokenWithFee can split it between the user and the fee
// recipient in the same transaction.
const ADDRESS_THIS = '0x0000000000000000000000000000000000000002' as `0x${string}`

// sweepTokenWithFee reverts above 100 bips (PeripheryPaymentsWithFee).
export const V3_MAX_FEE_BIPS = 100

const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const USDC = '0xceba9300f2b948710d2653dd7b07f33a8b32118c'
const USDM = '0x765de816845861e75a25fca122bb6898b8b1282a'
const XAUT0 = '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff'

export const V3_TOKEN_DECIMALS: Readonly<Record<string, number>> = {
  [USDT]: 6,
  [USDC]: 6,
  [USDM]: 18,
  [XAUT0]: 6,
}

// Only pools with usable depth (chain reads, block 86359539). COPm pools on
// V3 are too thin and are deliberately absent.
const V3_POOLS: ReadonlyArray<{ a: string; b: string; fee: number }> = [
  { a: USDT, b: USDC, fee: 100 },
  { a: USDT, b: USDM, fee: 100 },
  { a: USDC, b: USDM, fee: 100 },
  { a: USDT, b: XAUT0, fee: 3000 },
]

function poolFee(x: string, y: string): number | null {
  const p = V3_POOLS.find((q) => (q.a === x && q.b === y) || (q.a === y && q.b === x))
  return p ? p.fee : null
}

export function encodeV3Path(tokens: string[], fees: number[]): `0x${string}` {
  const parts: `0x${string}`[] = []
  tokens.forEach((t, i) => {
    parts.push(t as `0x${string}`)
    if (i < fees.length) parts.push(numberToHex(fees[i]!, { size: 3 }))
  })
  return concatHex(parts)
}

export function v3SingleHopPath(a: string, b: string): `0x${string}` | null {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  const fee = poolFee(x, y)
  return fee === null ? null : encodeV3Path([x, y], [fee])
}

export function getV3CandidatePaths(sellToken: string, buyToken: string): `0x${string}`[] {
  const sell = sellToken.toLowerCase()
  const buy = buyToken.toLowerCase()
  if (sell === buy) return []
  if (V3_TOKEN_DECIMALS[sell] === undefined || V3_TOKEN_DECIMALS[buy] === undefined) return []
  const paths: `0x${string}`[] = []
  const direct = poolFee(sell, buy)
  if (direct !== null) paths.push(encodeV3Path([sell, buy], [direct]))
  if (sell !== USDT && buy !== USDT) {
    const f1 = poolFee(sell, USDT)
    const f2 = poolFee(USDT, buy)
    if (f1 !== null && f2 !== null) paths.push(encodeV3Path([sell, USDT, buy], [f1, f2]))
  }
  return paths
}

const QUOTER_V2_ABI = [
  {
    type: 'function',
    name: 'quoteExactInput',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'path', type: 'bytes' },
      { name: 'amountIn', type: 'uint256' },
    ],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'sqrtPriceX96AfterList', type: 'uint160[]' },
      { name: 'initializedTicksCrossedList', type: 'uint32[]' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
] as const

export interface UniswapV3QuoteResult {
  path: `0x${string}`
  amountOut: bigint
  gasEstimate: bigint
}

export async function quoteV3Path(
  path: `0x${string}`,
  amountIn: bigint,
): Promise<UniswapV3QuoteResult> {
  const executor = getSharedCeloFallbackExecutor()
  const result = await executor.withFallback(
    'uniswapV3:quoteExactInput',
    async (client: PublicClient) => {
      const sim = await client.simulateContract({
        address: V3_QUOTER_V2_ADDRESS,
        abi: QUOTER_V2_ABI,
        functionName: 'quoteExactInput',
        args: [path, amountIn],
      })
      return sim.result as readonly [bigint, readonly bigint[], readonly number[], bigint]
    },
  )
  return { path, amountOut: result[0], gasEstimate: result[3] }
}

// Best output across the candidate paths, or null when no path prices.
export async function getUniswapV3Quote(
  sellToken: string,
  buyToken: string,
  amountIn: bigint,
): Promise<UniswapV3QuoteResult | null> {
  const paths = getV3CandidatePaths(sellToken, buyToken)
  if (paths.length === 0 || amountIn <= 0n) return null
  const settled = await Promise.allSettled(paths.map((p) => quoteV3Path(p, amountIn)))
  let best: UniswapV3QuoteResult | null = null
  for (const s of settled) {
    if (s.status === 'rejected') {
      const msg = s.reason instanceof Error ? s.reason.message : String(s.reason)
      log.warn(`V3 QuoterV2 failed: ${msg.slice(0, 200)}`)
      continue
    }
    if (s.value.amountOut > 0n && (best === null || s.value.amountOut > best.amountOut)) {
      best = s.value
    }
  }
  return best
}

const SWAP_ROUTER_02_ABI = [
  {
    type: 'function',
    name: 'multicall',
    stateMutability: 'payable',
    inputs: [
      { name: 'deadline', type: 'uint256' },
      { name: 'data', type: 'bytes[]' },
    ],
    outputs: [{ name: 'results', type: 'bytes[]' }],
  },
  {
    type: 'function',
    name: 'exactInput',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'path', type: 'bytes' },
          { name: 'recipient', type: 'address' },
          { name: 'amountIn', type: 'uint256' },
          { name: 'amountOutMinimum', type: 'uint256' },
        ],
      },
    ],
    outputs: [{ name: 'amountOut', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'sweepTokenWithFee',
    stateMutability: 'payable',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'amountMinimum', type: 'uint256' },
      { name: 'recipient', type: 'address' },
      { name: 'feeBips', type: 'uint256' },
      { name: 'feeRecipient', type: 'address' },
    ],
    outputs: [],
  },
] as const

export interface BuildV3SwapInput {
  path: `0x${string}`
  buyToken: `0x${string}`
  recipient: `0x${string}`
  amountIn: bigint
  // Floor on the gross pool output (before our fee).
  grossMinOut: bigint
  deadline: bigint
  fee: { bips: number; recipient: `0x${string}` } | null
}

export function buildV3SwapCalldata(input: BuildV3SwapInput): `0x${string}` {
  if (input.fee && (input.fee.bips < 1 || input.fee.bips > V3_MAX_FEE_BIPS)) {
    throw new Error('fee bips out of range for sweepTokenWithFee')
  }
  const swap = encodeFunctionData({
    abi: SWAP_ROUTER_02_ABI,
    functionName: 'exactInput',
    args: [
      {
        path: input.path,
        recipient: input.fee ? ADDRESS_THIS : input.recipient,
        amountIn: input.amountIn,
        amountOutMinimum: input.grossMinOut,
      },
    ],
  })
  const calls: `0x${string}`[] = [swap]
  if (input.fee) {
    calls.push(
      encodeFunctionData({
        abi: SWAP_ROUTER_02_ABI,
        functionName: 'sweepTokenWithFee',
        args: [
          input.buyToken,
          input.grossMinOut,
          input.recipient,
          BigInt(input.fee.bips),
          input.fee.recipient,
        ],
      }),
    )
  }
  return encodeFunctionData({
    abi: SWAP_ROUTER_02_ABI,
    functionName: 'multicall',
    args: [input.deadline, calls],
  })
}
