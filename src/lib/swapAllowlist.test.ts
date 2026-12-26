import { quoteTargetsAllowed } from './swapAllowlist'
import { buildErc20ApproveCalldata, PERMIT2_ADDRESS, UNIVERSAL_ROUTER_ADDRESS } from './uniswapV4Executor'
import { V3_SWAP_ROUTER_02_ADDRESS } from './uniswapV3'
import { buildErc20TransferCalldata, MENTO_ROUTER_ADDRESS } from './mento'

const SQUID_ROUTER = '0xce16F69375520ab01377ce7B88f5BA8C48F8D666'
const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const OTHER = '0x1111111111111111111111111111111111111111' as `0x${string}`

function tx(to: string, allowanceTarget = to): unknown {
  return { unvalidatedSwapTransaction: { to, allowanceTarget }, details: {} }
}

describe('quoteTargetsAllowed', () => {
  it('accepts the Squid router in any case', () => {
    expect(quoteTargetsAllowed('squid', tx(SQUID_ROUTER), USDT)).toBe(true)
    expect(quoteTargetsAllowed('squid', tx(SQUID_ROUTER.toLowerCase()), USDT)).toBe(true)
  })

  it('rejects an unknown to or allowanceTarget', () => {
    expect(quoteTargetsAllowed('squid', tx(OTHER), USDT)).toBe(false)
    expect(quoteTargetsAllowed('squid', tx(SQUID_ROUTER, OTHER), USDT)).toBe(false)
    expect(quoteTargetsAllowed('squid', { details: {} }, USDT)).toBe(false)
  })

  it('does not mix providers', () => {
    expect(quoteTargetsAllowed('uniswap-v3', tx(SQUID_ROUTER), USDT)).toBe(false)
    expect(quoteTargetsAllowed('squid', tx(V3_SWAP_ROUTER_02_ADDRESS), USDT)).toBe(false)
    expect(quoteTargetsAllowed('mento', tx(SQUID_ROUTER), USDT)).toBe(false)
  })

  it('accepts V4 batchCalls: sell-token approve to Permit2, Permit2, router', () => {
    const payload = {
      unvalidatedSwapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, allowanceTarget: PERMIT2_ADDRESS },
      details: {
        batchCalls: [
          { to: USDT, data: buildErc20ApproveCalldata(PERMIT2_ADDRESS, 5n) },
          { to: PERMIT2_ADDRESS, data: '0x' },
          { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x' },
        ],
      },
    }
    expect(quoteTargetsAllowed('uniswap-v4', payload, USDT)).toBe(true)
  })

  it('rejects a sell-token call that is not an approve to an allowed spender', () => {
    const base = { to: V3_SWAP_ROUTER_02_ADDRESS, allowanceTarget: V3_SWAP_ROUTER_02_ADDRESS }
    const approveOther = {
      unvalidatedSwapTransaction: base,
      details: { batchCalls: [{ to: USDT, data: buildErc20ApproveCalldata(OTHER, 5n) }] },
    }
    const transfer = {
      unvalidatedSwapTransaction: base,
      details: {
        batchCalls: [{ to: USDT, data: '0xa9059cbb' + buildErc20ApproveCalldata(OTHER, 5n).slice(10) }],
      },
    }
    const otherToken = {
      unvalidatedSwapTransaction: base,
      details: {
        batchCalls: [{ to: OTHER, data: buildErc20ApproveCalldata(V3_SWAP_ROUTER_02_ADDRESS, 5n) }],
      },
    }
    expect(quoteTargetsAllowed('uniswap-v3', approveOther, USDT)).toBe(false)
    expect(quoteTargetsAllowed('uniswap-v3', transfer, USDT)).toBe(false)
    expect(quoteTargetsAllowed('uniswap-v3', otherToken, USDT)).toBe(false)
  })

  it('mento: Router only, plus a sell-token transfer to the fee recipient', () => {
    const COLLECTOR = '0x17CD032F61998cD0E8e9AF87c8390b98496b9354'
    const withFee = (payee: `0x${string}`): unknown => ({
      unvalidatedSwapTransaction: { to: MENTO_ROUTER_ADDRESS, allowanceTarget: MENTO_ROUTER_ADDRESS },
      details: {
        batchCalls: [
          { to: USDT, data: buildErc20TransferCalldata(payee, 5n) },
          { to: USDT, data: buildErc20ApproveCalldata(MENTO_ROUTER_ADDRESS, 5n) },
          { to: MENTO_ROUTER_ADDRESS, data: '0x' },
        ],
      },
    })
    expect(quoteTargetsAllowed('mento', withFee(COLLECTOR), USDT, COLLECTOR)).toBe(true)
    expect(quoteTargetsAllowed('mento', withFee(OTHER), USDT, COLLECTOR)).toBe(false)
    expect(quoteTargetsAllowed('mento', withFee(COLLECTOR), USDT)).toBe(false)
    expect(quoteTargetsAllowed('uniswap-v3', withFee(COLLECTOR), USDT, COLLECTOR)).toBe(false)
    expect(quoteTargetsAllowed('mento', tx(SQUID_ROUTER), USDT)).toBe(false)
  })
})
