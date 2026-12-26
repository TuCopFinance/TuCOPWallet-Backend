import { MENTO_ROUTER_ADDRESS } from './mento'
import { V3_SWAP_ROUTER_02_ADDRESS } from './uniswapV3'
import { PERMIT2_ADDRESS, UNIVERSAL_ROUTER_ADDRESS } from './uniswapV4Executor'

export type SwapProvider = 'squid' | 'uniswap-v4' | 'uniswap-v3' | 'mento'

// Contracts a quote may ask the wallet to call or approve, per provider.
// Sources are listed in the wallet contract doc; any target outside this
// list makes the provider count as failed (fail closed).
const ALLOWED_TARGETS: Readonly<Record<SwapProvider, ReadonlySet<string>>> = {
  squid: new Set(['0xce16f69375520ab01377ce7b88f5ba8c48f8d666']),
  'uniswap-v4': new Set([
    UNIVERSAL_ROUTER_ADDRESS.toLowerCase(),
    PERMIT2_ADDRESS.toLowerCase(),
  ]),
  'uniswap-v3': new Set([V3_SWAP_ROUTER_02_ADDRESS.toLowerCase()]),
  mento: new Set([MENTO_ROUTER_ADDRESS.toLowerCase()]),
}

interface QuotePayloadShape {
  unvalidatedSwapTransaction?: { to?: unknown; allowanceTarget?: unknown }
  details?: { batchCalls?: Array<{ to?: unknown; data?: unknown }> }
}

const APPROVE_SELECTOR = '0x095ea7b3'
const TRANSFER_SELECTOR = '0xa9059cbb'

function firstAddressArg(data: unknown, selector: string): string | null {
  if (typeof data !== 'string' || data.length !== 138) return null
  if (data.slice(0, 10).toLowerCase() !== selector) return null
  return '0x' + data.slice(34, 74).toLowerCase()
}

// The sell token itself is allowed only as the target of an approve call
// in batchCalls whose spender is on the same provider's list, or, for
// mento, a transfer to our fee recipient.
export function quoteTargetsAllowed(
  provider: SwapProvider,
  payload: unknown,
  sellToken: string,
  feeRecipient?: string,
): boolean {
  const allowed = ALLOWED_TARGETS[provider]
  const p = payload as QuotePayloadShape
  const tx = p.unvalidatedSwapTransaction
  const isAllowed = (v: unknown): boolean =>
    typeof v === 'string' && allowed.has(v.toLowerCase())
  if (!tx || !isAllowed(tx.to) || !isAllowed(tx.allowanceTarget)) return false
  const sell = sellToken.toLowerCase()
  for (const call of p.details?.batchCalls ?? []) {
    if (isAllowed(call.to)) continue
    if (typeof call.to === 'string' && call.to.toLowerCase() === sell) {
      const spender = firstAddressArg(call.data, APPROVE_SELECTOR)
      if (spender !== null && allowed.has(spender)) continue
      const payee = firstAddressArg(call.data, TRANSFER_SELECTOR)
      if (
        provider === 'mento' &&
        payee !== null &&
        feeRecipient !== undefined &&
        payee === feeRecipient.toLowerCase()
      ) {
        continue
      }
    }
    return false
  }
  return true
}
