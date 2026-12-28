import { decodeFunctionResult, encodeFunctionData } from 'viem'
import { createLogger } from './logger'
import { getCeloPublicClient } from './celoClient'
import { mentoFeedsFresh } from './mentoFeeds'
import { fitsMentoNetFlow } from './mentoLimits'

const log = createLogger('mento')

// Mento v3 on Celo, from https://docs.mento.org/mento-v3/build/deployments/addresses
// (Router, FPMMFactory, VirtualPoolFactory), checked on-chain with
// Router.poolFor. The virtual pool wraps the v2 COPm/USDm exchange, so one
// Router call covers every pair below.
export const MENTO_ROUTER_ADDRESS = '0x4861840C2EfB2b98312B0aE34d86fD73E8f9B6f6' as const
const FPMM_FACTORY = '0xa849b475FE5a4B5C9C3280152c7a1945b907613b' as const
const VIRTUAL_POOL_FACTORY = '0x22abd4ADF6aab38aC1022352d496A07Acee5aCB3' as const

const USDM = '0x765de816845861e75a25fca122bb6898b8b1282a'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'

export const MENTO_TOKEN_DECIMALS: Readonly<Record<string, number>> = {
  [USDM]: 18,
  [COPM]: 18,
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c': 6,
  '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e': 6,
}

export const MENTO_MAX_FEE_BIPS = 100

export interface MentoHop {
  from: `0x${string}`
  to: `0x${string}`
  factory: `0x${string}`
}

const ROUTE_COMPONENTS = [
  { name: 'from', type: 'address' },
  { name: 'to', type: 'address' },
  { name: 'factory', type: 'address' },
] as const

const ROUTER_ABI = [
  {
    name: 'getAmountsOut',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'routes', type: 'tuple[]', components: ROUTE_COMPONENTS },
    ],
    outputs: [{ name: 'amounts', type: 'uint256[]' }],
  },
  {
    name: 'swapExactTokensForTokens',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'amountOutMin', type: 'uint256' },
      { name: 'routes', type: 'tuple[]', components: ROUTE_COMPONENTS },
      { name: 'to', type: 'address' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [{ name: 'amounts', type: 'uint256[]' }],
  },
] as const

function hop(from: string, to: string): MentoHop {
  return {
    from: from as `0x${string}`,
    to: to as `0x${string}`,
    factory: from === COPM || to === COPM ? VIRTUAL_POOL_FACTORY : FPMM_FACTORY,
  }
}

export function getMentoRoute(sellToken: string, buyToken: string): MentoHop[] | null {
  const a = sellToken.toLowerCase()
  const b = buyToken.toLowerCase()
  if (a === b) return null
  if (MENTO_TOKEN_DECIMALS[a] === undefined || MENTO_TOKEN_DECIMALS[b] === undefined) return null
  if (a === USDM || b === USDM) return [hop(a, b)]
  return [hop(a, USDM), hop(USDM, b)]
}

export interface MentoQuoteResult {
  amountOut: bigint
}

// Returns null when the Router cannot price the route, when a rate feed on it
// is about to expire (the swap would revert with no valid median) or, for a
// swap that will be sent, when it would
// revert on the Broker's net-flow limit; any other failure throws. Price probes
// leave toExecute out, since a full limit does not make the price wrong.
export async function getMentoQuote(
  route: readonly MentoHop[],
  amountIn: bigint,
  { toExecute = false }: { toExecute?: boolean } = {},
): Promise<MentoQuoteResult | null> {
  if (amountIn <= 0n) return null
  const data = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: 'getAmountsOut',
    args: [amountIn, route],
  })
  const fresh = mentoFeedsFresh(route.flatMap((h) => [h.from, h.to]))
  let result: `0x${string}` | undefined
  try {
    const res = await getCeloPublicClient().call({ to: MENTO_ROUTER_ADDRESS, data })
    result = res.data
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/revert/i.test(message)) {
      log.info('mento route not priced:', message.split('\n')[0])
      return null
    }
    throw err
  }
  if (!result || result === '0x') return null
  const amounts = decodeFunctionResult({
    abi: ROUTER_ABI,
    functionName: 'getAmountsOut',
    data: result,
  })
  const amountOut = amounts[amounts.length - 1]
  if (amountOut === undefined || amountOut === 0n) return null
  if (!(await fresh)) return null
  const limited = toExecute ? route.findIndex((h) => h.factory === VIRTUAL_POOL_FACTORY) : -1
  if (limited !== -1) {
    const fits = await fitsMentoNetFlow({
      tokenIn: route[limited]!.from,
      tokenOut: route[limited]!.to,
      amountIn: amounts[limited]!,
      amountOut: amounts[limited + 1]!,
    })
    if (!fits) {
      log.warn('mento route over the net-flow limit')
      return null
    }
  }
  return { amountOut }
}

export function buildMentoSwapCalldata(input: {
  route: readonly MentoHop[]
  amountIn: bigint
  minOut: bigint
  recipient: `0x${string}`
  deadline: bigint
}): `0x${string}` {
  return encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: 'swapExactTokensForTokens',
    args: [input.amountIn, input.minOut, input.route, input.recipient, input.deadline],
  })
}

export function buildErc20TransferCalldata(to: `0x${string}`, amount: bigint): `0x${string}` {
  return encodeFunctionData({
    abi: [
      {
        name: 'transfer',
        type: 'function',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'to', type: 'address' },
          { name: 'amount', type: 'uint256' },
        ],
        outputs: [{ name: '', type: 'bool' }],
      },
    ],
    functionName: 'transfer',
    args: [to, amount],
  })
}
