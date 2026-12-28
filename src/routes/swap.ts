// Wallet spec: `tasks/specs/wallet-consumer-spec.md` section "Squid quote proxy".
// Public docs: `docs/api.md` section "GET /api/swap/quote". Any change to wire
// shape or kill switches here must update both.
import { Router, Request, Response } from 'express'
import { reportUpstreamFailure } from '../lib/errorReporting'
import { activationOpen } from '../lib/batchExecutor'
import { createLogger } from '../lib/logger'
import { NATIVE_TOKEN_SENTINEL, networkIdToChainId } from '../lib/networks'
import { buildCacheKey } from '../lib/query'
import { hasTwoStepParams, runTwoStepQuote, type TwoStepQuoteOptions } from '../lib/swapTwoStep'
import { getRedis } from '../lib/redis'
import { swapQuoteRefusalsTotal, swapQuoteRouteTotal } from '../lib/metrics'
import { logStatsigEvent } from '../lib/statsig'
import { Sentry } from '../lib/sentry'
import {
  squidRoute,
  SquidCollectFees,
  SquidRouteResponse,
  SquidUpstreamError,
} from '../lib/squid'
import {
  buildErc20TransferCalldata,
  buildMentoSwapCalldata,
  getMentoQuote,
  getMentoRoute,
  MENTO_MAX_FEE_BIPS,
  MENTO_ROUTER_ADDRESS,
  MENTO_TOKEN_DECIMALS,
  type MentoHop,
} from '../lib/mento'
import { quoteTargetsAllowed, type SwapProvider } from '../lib/swapAllowlist'
import {
  approxUsd,
  assessPriceImpact,
  formatImpactPercent,
  assessMeasuredLoss,
  lossAgainstMarket,
  isSquidPriceImpactRefusal,
  maxImpactBps,
  OFF_MARKET_MAX_BPS,
  type LossReference,
  type MarketLoss,
  type PriceImpactAssessment,
  type RefusalReason,
} from '../lib/swapPriceImpact'
import { isPesosDollarPair, marketReference, officialGapBps } from '../lib/swapPesosReference'
import { mentoCopmState } from '../lib/mentoMarket'
import {
  buildMixedSwapCalldata,
  getMixedQuote,
  getMixedRoute,
  MIXED_MAX_FEE_BIPS,
  type MixedQuoteResult,
  type MixedRoute,
} from '../lib/uniswapMixed'
import {
  buildV3SwapCalldata,
  getUniswapV3Quote,
  getV3CandidatePaths,
  quoteV3Path,
  V3_MAX_FEE_BIPS,
  V3_SWAP_ROUTER_02_ADDRESS,
  V3_TOKEN_DECIMALS,
  type UniswapV3QuoteResult,
} from '../lib/uniswapV3'
import {
  getUniswapV4Quote,
  isUsdtCopmPair,
  type UniswapV4Direction,
} from '../lib/uniswapV4'
import {
  buildEip7702BatchedSwapCalls,
  buildPermit2ApproveCalldata,
  buildPermit2TypedData,
  buildSafeErc20ApproveCalls,
  CELO_CHAIN_ID,
  getErc20Allowance,
  getPermit2AllowanceInfo,
  isEip7702Delegated,
  readWalletDelegation,
  PERMIT2_ADDRESS,
  readIntegratorFee,
  UNIVERSAL_ROUTER_ADDRESS,
} from '../lib/uniswapV4Executor'
import { firstZodIssueAsError } from './schemas/common'
import {
  swapQuoteExactOutQuerySchema,
  swapQuoteQuerySchema,
  type SwapQuoteInput,
} from './schemas/swap'
import buildTxRouter from './swap/build-tx'
import { computeExchangeRate, computeGuaranteedPrice } from './swap/pricing'

const router = Router()
const log = createLogger('routes:swap')

const CACHE_TTL_SECONDS = 30

// Internal validated input. Same as zod-inferred type plus the resolved
// fromChainId / toChainId derived after the schema parse.
interface ValidatedInput extends SwapQuoteInput {
  fromChainId: number
  toChainId: number
}

function validate(query: unknown): { ok: true; input: ValidatedInput } | { ok: false; error: string } {
  // zod strict() rejects unknown query params. Convert "Unrecognized key"
  // issues to the canonical "unknown param" message so the response shape
  // matches the pre-zod behaviour (no echo of param name).
  const parsed = swapQuoteQuerySchema.safeParse(query)
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]
    if (firstIssue?.code === 'unrecognized_keys') {
      return { ok: false, error: 'unknown param' }
    }
    return { ok: false, error: firstZodIssueAsError(parsed.error) }
  }

  const fromChainId = networkIdToChainId(parsed.data.sellNetworkId)
  const toChainId = networkIdToChainId(parsed.data.buyNetworkId)
  // Same rationale as unknown-param: don't echo the slug in the error.
  if (fromChainId === undefined) return { ok: false, error: 'unsupported sellNetworkId' }
  if (toChainId === undefined) return { ok: false, error: 'unsupported buyNetworkId' }

  return {
    ok: true,
    input: { ...parsed.data, fromChainId, toChainId },
  }
}

// Same fee reading as the V4 calldata (readIntegratorFee), so the fee
// requested from Squid, the fee shown and the fee V4 takes never differ.
// Read per call so tests can flip the env without a module reset.
export function mixedServerFeeBips(): number {
  const fee = readIntegratorFee()
  return fee ? Math.max(0, Math.round(fee.percentage * 100)) : 0
}

function resolveCollectFeesFromEnv(): SquidCollectFees | undefined {
  const fee = readIntegratorFee()
  if (!fee) return undefined
  return {
    integratorAddress: fee.address,
    feeType: 'percentage',
    feeValue: fee.percentage,
  }
}

// Minimum the user receives (after slippage and our fee), keyed by the
// quote's unvalidatedSwapTransaction object. Chain mode echoes it as
// details.guaranteedBuyAmount; exact-out sizing reads it from there.
const guaranteedOut = new WeakMap<object, bigint>()

function noteGuaranteed(swapTx: object, minOut: bigint): void {
  guaranteedOut.set(swapTx, minOut)
}

// Squid answers quoteOnly requests without a transactionRequest: nothing
// in them can be executed, so there is no target to check.
function hasNoTransaction(payload: unknown): boolean {
  const p = payload as {
    unvalidatedSwapTransaction?: { to?: unknown; allowanceTarget?: unknown; data?: unknown }
    details?: { batchCalls?: unknown; permit2?: unknown }
  }
  const tx = p.unvalidatedSwapTransaction
  return (
    !!tx &&
    !tx.to &&
    !tx.allowanceTarget &&
    (tx.data === undefined || tx.data === '' || tx.data === '0x') &&
    p.details?.batchCalls == null &&
    p.details?.permit2 == null
  )
}

function swapChainEnabled(): boolean {
  return process.env.SWAP_CHAIN_ENABLED === 'true'
}

class SwapTargetNotAllowedError extends Error {
  constructor(readonly provider: SwapProvider) {
    super(`swap target not allowed for ${provider}`)
  }
}

// Thrown when a pinned quote skips Squid; not an upstream failure.
class SquidSkippedError extends Error {}
// Squid priced the swap, but at a loss over the ceiling that applies.
class SquidLossTooHighError extends Error {}

const METRIC_ROUTE: Readonly<Record<SwapProvider, string>> = {
  squid: 'squid',
  'uniswap-v4': 'uniswap_v4',
  'uniswap-v3': 'uniswap_v3',
  mento: 'mento',
}

function reportTargetNotAllowed(provider: SwapProvider): void {
  swapQuoteRouteTotal.inc({ route: METRIC_ROUTE[provider], outcome: 'skipped_allowlist' })
  log.warn(JSON.stringify({ event: 'swap_target_not_allowed', provider }))
  Sentry.captureMessage('swap_target_not_allowed', {
    level: 'warning',
    tags: { event: 'swap_target_not_allowed', provider },
  })
}

// Chain-mode additions on top of the provider payload: request echo and
// how our fee is charged. Read from the payload itself so the block always
// matches the fee field the wallet already renders.
function withChainDetails(
  payload: unknown,
  input: ValidatedInput,
  collectFees: SquidCollectFees | undefined,
): unknown {
  const p = payload as {
    unvalidatedSwapTransaction: { appFeePercentageIncludedInPrice?: string }
    details: Record<string, unknown>
  }
  const guaranteed = guaranteedOut.get(p.unvalidatedSwapTransaction)
  const percentage = p.unvalidatedSwapTransaction.appFeePercentageIncludedInPrice ?? '0'
  const charged = Number(percentage) > 0 && collectFees !== undefined
  const chargedAs = p.details.swapProvider === 'mento' ? 'separate_call' : 'in_swap'
  return {
    ...p,
    details: {
      ...p.details,
      sellToken: input.sellToken,
      buyToken: input.buyToken,
      userAddress: input.userAddress,
      guaranteedBuyAmount: guaranteed === undefined ? null : guaranteed.toString(),
      fee: {
        percentage: charged ? percentage : '0',
        collection: charged ? chargedAs : 'none',
        recipient: charged ? collectFees.integratorAddress : null,
      },
    },
  }
}

function shapeResponse(
  upstream: SquidRouteResponse,
  input: ValidatedInput,
  collectFees: SquidCollectFees | undefined,
): unknown {
  const swapType: 'same-chain' | 'cross-chain' =
    input.sellNetworkId === input.buyNetworkId ? 'same-chain' : 'cross-chain'

  const est = upstream.route?.estimate ?? {}
  const tx = upstream.route?.transactionRequest ?? {}

  const fromAmount = est.fromAmount ?? input.sellAmount
  const toAmount = est.toAmount ?? '0'
  const toAmountMin = est.toAmountMin

  const price = est.exchangeRate ?? '0'
  const guaranteedPrice = computeGuaranteedPrice(toAmountMin, toAmount, price)

  const swapTx: Record<string, unknown> = {
    swapType,
    chainId: input.fromChainId,
    buyAmount: toAmount,
    sellAmount: fromAmount,
    buyTokenAddress: input.buyToken,
    sellTokenAddress: input.sellToken,
    price,
    guaranteedPrice,
    estimatedPriceImpact: est.aggregatePriceImpact ?? null,
    gas: tx.gasLimit ?? '0',
    estimatedGasUse: est.gasCosts?.[0]?.limit ?? null,
    to: tx.target ?? '',
    value: tx.value ?? '0',
    data: tx.data ?? '0x',
    from: tx.from ?? input.userAddress,
    allowanceTarget: tx.target ?? '',
  }

  if (swapType === 'cross-chain') {
    const totalFees = (est.feeCosts ?? []).reduce(
      (sum, fc) => sum + (fc.amount ? BigInt(fc.amount) : 0n),
      0n,
    )
    swapTx.estimatedDuration = est.estimatedRouteDuration ?? 0
    swapTx.estimatedCrossChainFee = totalFees.toString()
    swapTx.maxCrossChainFee = totalFees.toString()
  }

  // Only surface the integrator-fee percentage to the wallet when the flag
  // is ON. Prefer Squid's echo (source of truth for what actually got applied
  // to the route) over our request-side config (what we ASKED for); if
  // Squid did not echo but we know the fee was requested, fall back to our
  // config value so the wallet still renders a fee line and matches what the
  // user will be charged. Absent field when flag off = wire shape identical
  // to today, backwards compatible.
  if (collectFees) {
    const echoed = est.appFeePercentageIncludedInPrice
    swapTx.appFeePercentageIncludedInPrice =
      echoed ?? collectFees.feeValue.toString()
  }

  // Pre-computed max wei of sell token the router might pull for this
  // quote. Always sourced from the CALLER-supplied `input.sellAmount`
  // (not Squid's echoed `est.fromAmount`) so the value reflects the
  // user's committed maximum regardless of any upstream fee model
  // that might otherwise skew the echoed amount. In sell-mode (which
  // is how we always call Squid) the router never pulls more than
  // this. Exposed as a dedicated field so wallets do NOT have to
  // derive it from `buyAmount * guaranteedPrice`, a formula that only
  // holds for same-decimal pairs and breaks by 10^(sellDec - buyDec)
  // on cross-decimal pairs. Wallet-side approve() should size on this
  // field.
  if (toAmountMin && /^\d+$/.test(toAmountMin)) noteGuaranteed(swapTx, BigInt(toAmountMin))
  return {
    unvalidatedSwapTransaction: swapTx,
    details: {
      swapProvider: 'squid',
      worstCaseSellAmount: input.sellAmount,
    },
  }
}

function squidFeeCost(
  upstream: SquidRouteResponse,
  kind: 'integrator' | 'service',
): { amount: string; symbol: string | null; decimals: number | null } | null {
  const cost = (upstream.route?.estimate?.feeCosts ?? []).find((c) =>
    (c.name ?? '').toLowerCase().startsWith(kind),
  )
  if (!cost?.amount) return null
  return {
    amount: cost.amount,
    symbol: cost.token?.symbol ?? null,
    decimals: typeof cost.token?.decimals === 'number' ? cost.token.decimals : null,
  }
}

// Shapes the Fase 2 Uniswap V4 response returned when the executor flag is
// on and either (a) Uniswap wins price on the USDT<->COPm pair, or (b) Squid
// upstream failed. The wire shape preserves the Squid `unvalidatedSwapTransaction`
// fields wallets already read (buyAmount, sellAmount, price, guaranteedPrice,
// gas, to, from, value, allowanceTarget) plus a `data: '0x'` sentinel + a new
// `details.permit2` bundle instructing the wallet to sign + POST /build-tx.
//
// `data === '0x'` is intentional: with the Uniswap path the final calldata
// cannot be built until the user signs the Permit2 typed data. Wallets that
// blindly submit the response without signing/posting to /build-tx will
// bounce with an on-chain revert (execute() rejects an empty payload). This
// keeps the wire delta minimal (one extra field) without silently allowing
// non-integrated wallets to submit broken transactions.
async function shapeUniswapV4Response(input: {
  direction: UniswapV4Direction
  userAddress: `0x${string}`
  sellAmount: string // uint256 decimal string
  sellToken: `0x${string}`
  buyToken: `0x${string}`
  slippagePercentage: number // 0..100
  uniswapAmountOut: bigint
  uniswapGasEstimate: bigint
  collectFees: SquidCollectFees | undefined
  quoteOnly: boolean
}): Promise<unknown> {
  const sellAmountBn = BigInt(input.sellAmount)
  // Slippage-adjusted floor for the OUTPUT token. Same convention as
  // Squid's toAmountMin (subtract slippage% from the quoted amountOut).
  const slippageBps = Math.max(0, Math.round(input.slippagePercentage * 100))
  const grossAmountOut = input.uniswapAmountOut
  const grossMinOut = (grossAmountOut * BigInt(10000 - slippageBps)) / 10000n
  // Fee comes off the OUTPUT token via TAKE_PORTION. The user's floor
  // after the fee is (grossMinOut * (10000 - feeBips) / 10000).
  const feeBips =
    input.collectFees && input.collectFees.feeType === 'percentage'
      ? Math.max(0, Math.round(input.collectFees.feeValue * 100))
      : 0
  const minBuyAmount =
    feeBips > 0
      ? (grossMinOut * BigInt(10000 - feeBips)) / 10000n
      : grossMinOut
  const netAmountOut =
    feeBips > 0
      ? (grossAmountOut * BigInt(10000 - feeBips)) / 10000n
      : grossAmountOut

  // Permit2 nonce for this (user, sellToken, UniversalRouter) triple.
  // If the allowance is fresh AND large enough AND not expired, the wallet
  // MAY skip signing and just submit the swap through a shortened path.
  // We surface `existingAllowance` so the wallet can decide; either way
  // we hand the wallet a typed data to sign for the safe path (fresh nonce
  // is always valid to sign since Permit2 rejects reuse anyway).
  let existingAllowance = { amount: '0', expiration: 0, nonce: 0 }
  let nonce = 0
  try {
    const info = await getPermit2AllowanceInfo(
      input.userAddress,
      input.sellToken,
    )
    existingAllowance = {
      amount: info.amount.toString(),
      expiration: info.expiration,
      nonce: info.nonce,
    }
    nonce = info.nonce
  } catch (err) {
    log.warn(
      'permit2 allowance read failed, using nonce=0 fallback:',
      err instanceof Error ? err.message : err,
    )
  }

  // sigDeadline: give the user 5 minutes to sign the typed data.
  // permitExpiration: 1 year (matches Uniswap Interface convention;
  // the allowance is reusable during this window).
  const nowSec = BigInt(Math.floor(Date.now() / 1000))
  const sigDeadline = nowSec + 300n // 5 min
  const permitExpiration = Number(nowSec + 365n * 24n * 3600n)
  // permitAmount: exact sellAmount. Bounds user's exposure to precisely
  // this trade even if the signature leaks. NOT MAX_UINT160 by design.
  const permitAmount = sellAmountBn

  const typedData = buildPermit2TypedData({
    token: input.sellToken,
    amount: permitAmount,
    expiration: permitExpiration,
    nonce,
    sigDeadline,
  })

  // Token decimals for the USDT<->COPm pair. USDT is 6, COPm is 18. The
  // `price` field must be human-readable (whole/whole), NOT wei/wei; the
  // wallet renderer bails on magnitudes that do not match the sellToken
  // amount in whole units.
  const [sellDecimals, buyDecimals] =
    input.direction === 'USDT_TO_COPM' ? [6, 18] : [18, 6]
  const price =
    grossAmountOut === 0n
      ? '0'
      : computeExchangeRate(
          grossAmountOut,
          buyDecimals,
          sellAmountBn,
          sellDecimals,
        )
  const guaranteedPrice =
    minBuyAmount === 0n
      ? '0'
      : computeExchangeRate(
          minBuyAmount,
          buyDecimals,
          sellAmountBn,
          sellDecimals,
        )

  // EIP-7702 delegation detection. Some TuCop wallets are still delegated
  // to the first BatchExecutor, which does NOT implement ERC1271
  // isValidSignature. Permit2's SignatureVerification.verify switches
  // to the ERC1271 path when the caller's `code.length > 0` and reverts
  // silently. To avoid that whole class of failures we skip the Permit2
  // signature flow entirely for delegated users and return an explicit
  // batchCalls array the wallet's BatchExecutor executes atomically
  // (approve to Permit2 + swap through UniversalRouter without
  // PERMIT2_PERMIT). This matches the wallet's existing pattern for
  // Neeru approve+deposit and requires no BatchExecutor contract
  // upgrade. Non-delegated users (unusual for TuCop but possible for
  // third-party consumers of the same API) keep the Permit2 signature
  // flow.
  const isDelegated = await isEip7702Delegated(input.userAddress)

  // Swap tx envelope. Common fields for both branches.
  const swapTx: Record<string, unknown> = {
    swapType: 'same-chain',
    chainId: CELO_CHAIN_ID,
    buyAmount: netAmountOut.toString(),
    sellAmount: input.sellAmount,
    buyTokenAddress: input.buyToken,
    sellTokenAddress: input.sellToken,
    price,
    guaranteedPrice,
    estimatedPriceImpact: null,
    gas: input.uniswapGasEstimate.toString(),
    estimatedGasUse: input.uniswapGasEstimate.toString(),
    to: UNIVERSAL_ROUTER_ADDRESS,
    value: '0',
    // `data: '0x'` is intentional. In BOTH branches the wallet does NOT
    // submit the top-level `unvalidatedSwapTransaction` directly. Delegated
    // users iterate `details.batchCalls`. Non-delegated users sign the
    // typed data + POST `/api/swap/build-tx` to get the final data.
    // Any wallet that blindly submits data:'0x' will revert on-chain.
    data: '0x',
    from: input.userAddress,
    // User approves this address (Permit2) with a standard ERC20 approve.
    // Same for both branches; the difference is in what happens AFTER
    // the ERC20 approve to Permit2 lands.
    allowanceTarget: PERMIT2_ADDRESS,
  }
  if (feeBips > 0) {
    swapTx.appFeePercentageIncludedInPrice = (feeBips / 100).toString()
  }

  // -----------------------------------------------------------------
  // Delegated branch: return batchCalls, no Permit2 signature needed.
  // -----------------------------------------------------------------
  if (isDelegated) {
    // Deadline for the on-chain execute() call. 5 min is plenty for the
    // wallet to sign + submit; also matches the sigDeadline convention
    // from the non-delegated branch.
    const execDeadline = nowSec + 300n
    // Permit2.approve expiration: 1 year, same as the non-delegated
    // `permitExpiration`. This lets the allowance be reused across
    // subsequent swaps in the same window (wallet can skip the approve
    // call on subsequent batches if it detects an unexpired allowance).
    const approveExpiration = Number(nowSec + 365n * 24n * 3600n)

    const batched = buildEip7702BatchedSwapCalls({
      direction: input.direction,
      sellToken: input.sellToken,
      sellAmount: sellAmountBn,
      minBuyAmount,
      deadline: execDeadline,
      approveExpiration,
    })

    // Prepend ERC20 approve to Permit2 when the user's on-chain allowance
    // is insufficient. Without this, batchCall[swap] reverts empty inside
    // SETTLE_ALL because USDT.transferFrom (called by Permit2.transferFrom)
    // requires ERC20 allowance >= sellAmount. Tether-style tokens revert
    // with no error string, which looks like an empty ExecutionFailed
    // inside the BatchExecutor wrap.
    //
    // Bug 3 (2026-08-10): wallet team caught this during first EIP-7702
    // batched smoke test on prod-shaped local backend. Root cause: spec
    // v1 assumed wallet would prepend the ERC20 approve, but that broke
    // the "consume batchCalls verbatim" contract. Fix: backend does the
    // detection + prepend so batchCalls is truly the exact list of calls
    // the wallet's BatchExecutor forwards.
    let erc20Allowance = 0n
    try {
      erc20Allowance = await getErc20Allowance(
        input.sellToken,
        input.userAddress,
        PERMIT2_ADDRESS,
      )
    } catch (err) {
      log.warn(
        'ERC20 allowance read failed, prepending approve defensively:',
        err instanceof Error ? err.message : err,
      )
    }
    const erc20ApproveCalls = buildSafeErc20ApproveCalls(
      input.sellToken,
      PERMIT2_ADDRESS,
      erc20Allowance,
      sellAmountBn,
    )

    noteGuaranteed(swapTx, minBuyAmount)
  return {
      unvalidatedSwapTransaction: swapTx,
      details: {
        swapProvider: 'uniswap-v4',
        worstCaseSellAmount: input.sellAmount,
        // BatchExecutor.execute() consumes THIS array as-is. The wallet
        // does NOT need to prepend anything, check allowances, or split
        // by concern - just forward each entry as a call. The array
        // varies in length based on current on-chain state:
        //   - 2 items: user already has USDT.allowance(user, Permit2) >= sellAmount
        //     -> [Permit2.approve, UniversalRouter.execute]
        //   - 3 items: user has zero ERC20 allowance to Permit2
        //     -> [USDT.approve(Permit2, sellAmount), Permit2.approve, UniversalRouter.execute]
        //   - 4 items: user has non-zero-but-insufficient ERC20 allowance
        //     -> [USDT.approve(Permit2, 0), USDT.approve(Permit2, sellAmount),
        //         Permit2.approve, UniversalRouter.execute]
        //     (Tether-style tokens require the reset-to-zero step.)
        batchCalls: [
          ...erc20ApproveCalls.map((call) => ({
            to: call.to,
            data: call.data,
            value: call.value.toString(),
          })),
          {
            to: batched.approve.to,
            data: batched.approve.data,
            value: batched.approve.value.toString(),
          },
          {
            to: batched.swap.to,
            data: batched.swap.data,
            value: batched.swap.value.toString(),
          },
        ],
      },
    }
  }

  // -----------------------------------------------------------------
  // Non-delegated branch: Permit2 signature + /api/swap/build-tx flow.
  // -----------------------------------------------------------------
  noteGuaranteed(swapTx, minBuyAmount)
  return {
    unvalidatedSwapTransaction: swapTx,
    details: {
      swapProvider: 'uniswap-v4',
      worstCaseSellAmount: input.sellAmount,
      // The wallet MUST:
      //   1. eth_signTypedData_v4 on `permit2.typedData`.
      //   2. If `existingAllowance.amount < sellAmount` OR
      //      `existingAllowance.expiration <= now`, the user first needs to
      //      approve sellToken -> Permit2 (allowanceTarget). Standard ERC20.
      //   3. POST `permit2.buildTxRequest` to `/api/swap/build-tx` filled with
      //      the values below + `permit2Signature: <sig>`. Response is the
      //      final `{to, data, value}` to submit.
      permit2: {
        typedData,
        existingAllowance,
        buildTxUrl: '/api/swap/build-tx',
        // Concrete request body template the wallet fills the signature into.
        buildTxRequest: {
          direction: input.direction,
          userAddress: input.userAddress,
          sellAmount: input.sellAmount,
          minBuyAmount: minBuyAmount.toString(),
          deadline: sigDeadline.toString(),
          permitToken: input.sellToken,
          permitAmount: permitAmount.toString(),
          permitExpiration,
          permitNonce: nonce,
          permitSigDeadline: sigDeadline.toString(),
          // permit2Signature: '<0x + 130 hex from eth_signTypedData_v4>'
        },
      },
    },
  }
}

// Uniswap V3 through SwapRouter02: multicall(deadline, [exactInput, and
// with a fee, sweepTokenWithFee]). Plain ERC20 approve to the router, so
// the wallet executes it like a Squid quote (approve allowanceTarget, then
// to/data/value). Returns null when our fee cannot be charged on this
// route exactly as shown.
async function shapeUniswapV3Response(input: {
  quote: UniswapV3QuoteResult
  userAddress: `0x${string}`
  sellToken: `0x${string}`
  buyToken: `0x${string}`
  sellAmount: string
  slippagePercentage: number
  collectFees: SquidCollectFees | undefined
}): Promise<unknown | null> {
  const feeBips =
    input.collectFees && input.collectFees.feeType === 'percentage'
      ? Math.max(0, Math.round(input.collectFees.feeValue * 100))
      : 0
  if (feeBips > V3_MAX_FEE_BIPS) return null
  const sellAmountBn = BigInt(input.sellAmount)
  const slippageBps = Math.max(0, Math.round(input.slippagePercentage * 100))
  const gross = input.quote.amountOut
  const grossMinOut = (gross * BigInt(10000 - slippageBps)) / 10000n
  const keep = BigInt(10000 - feeBips)
  const netOut = (gross * keep) / 10000n
  const minBuyAmount = (grossMinOut * keep) / 10000n
  const deadline = BigInt(Math.floor(Date.now() / 1000)) + 300n

  const data = buildV3SwapCalldata({
    path: input.quote.path,
    buyToken: input.buyToken,
    recipient: input.userAddress,
    amountIn: sellAmountBn,
    grossMinOut,
    deadline,
    fee:
      feeBips > 0 && input.collectFees
        ? {
            bips: feeBips,
            recipient: input.collectFees.integratorAddress.toLowerCase() as `0x${string}`,
          }
        : null,
  })

  const sellDecimals = V3_TOKEN_DECIMALS[input.sellToken.toLowerCase()]!
  const buyDecimals = V3_TOKEN_DECIMALS[input.buyToken.toLowerCase()]!
  const price =
    gross === 0n ? '0' : computeExchangeRate(gross, buyDecimals, sellAmountBn, sellDecimals)
  const guaranteedPrice =
    minBuyAmount === 0n
      ? '0'
      : computeExchangeRate(minBuyAmount, buyDecimals, sellAmountBn, sellDecimals)
  // QuoterV2 gas covers the pool hops only; the margin covers multicall,
  // the token pull and the sweep.
  const gas = (input.quote.gasEstimate + 120000n).toString()

  const swapTx: Record<string, unknown> = {
    swapType: 'same-chain',
    chainId: CELO_CHAIN_ID,
    buyAmount: netOut.toString(),
    sellAmount: input.sellAmount,
    buyTokenAddress: input.buyToken,
    sellTokenAddress: input.sellToken,
    price,
    guaranteedPrice,
    estimatedPriceImpact: null,
    gas,
    estimatedGasUse: gas,
    to: V3_SWAP_ROUTER_02_ADDRESS,
    value: '0',
    data,
    from: input.userAddress,
    allowanceTarget: V3_SWAP_ROUTER_02_ADDRESS,
  }
  if (feeBips > 0) {
    swapTx.appFeePercentageIncludedInPrice = (feeBips / 100).toString()
  }

  const details: Record<string, unknown> = {
    swapProvider: 'uniswap-v3',
    worstCaseSellAmount: input.sellAmount,
  }

  let isDelegated = false
  try {
    isDelegated = await isEip7702Delegated(input.userAddress)
  } catch (err) {
    log.warn('7702 delegation read failed:', err instanceof Error ? err.message : err)
  }
  if (isDelegated) {
    let allowance = 0n
    try {
      allowance = await getErc20Allowance(
        input.sellToken,
        input.userAddress,
        V3_SWAP_ROUTER_02_ADDRESS,
      )
    } catch (err) {
      log.warn(
        'ERC20 allowance read failed, prepending approve defensively:',
        err instanceof Error ? err.message : err,
      )
    }
    details.batchCalls = [
      ...buildSafeErc20ApproveCalls(
        input.sellToken,
        V3_SWAP_ROUTER_02_ADDRESS,
        allowance,
        sellAmountBn,
      ).map((call) => ({ to: call.to, data: call.data, value: call.value.toString() })),
      { to: V3_SWAP_ROUTER_02_ADDRESS, data, value: '0' },
    ]
    // Same sentinel as V4: the wallet runs batchCalls, never `data`.
    swapTx.data = '0x'
  }

  noteGuaranteed(swapTx, minBuyAmount)
  return { unvalidatedSwapTransaction: swapTx, details }
}

// Mento Router swaps (USDm, USDC, USDT, COPm). Mento has no fee hook, so our
// fee is a transfer of the sell token to the fee recipient, and it is only
// charged when the wallet asks for an atomic batch (atomicBatch=true) and
// is EIP-7702 delegated: the transfer and the swap then succeed or revert
// together. Otherwise the quote carries no fee.
// A planning quote (quoteOnly) with activateFirst is priced as if the wallet
// were already delegated, because the quote it signs later will be. An
// executable one isn't: this swap also runs without delegating.
async function shapeMentoResponse(input: {
  route: readonly MentoHop[]
  userAddress: `0x${string}`
  sellToken: `0x${string}`
  buyToken: `0x${string}`
  sellAmount: string
  slippagePercentage: number
  collectFees: SquidCollectFees | undefined
  atomicBatch: boolean
  activateFirst: boolean
  quoteOnly: boolean
}): Promise<unknown | null> {
  const sellAmountBn = BigInt(input.sellAmount)
  const feeBips =
    input.collectFees && input.collectFees.feeType === 'percentage'
      ? Math.max(0, Math.round(input.collectFees.feeValue * 100))
      : 0

  let isDelegated = false
  try {
    isDelegated = await isEip7702Delegated(input.userAddress)
  } catch (err) {
    log.warn('7702 delegation read failed:', err instanceof Error ? err.message : err)
  }
  const needsActivation =
    !isDelegated &&
    input.quoteOnly &&
    input.activateFirst &&
    input.atomicBatch &&
    activationOpen() &&
    (await readWalletDelegation(input.userAddress)) === 'none'
  const runsBatch = isDelegated || needsActivation
  const chargeFee =
    input.atomicBatch &&
    runsBatch &&
    input.collectFees !== undefined &&
    feeBips > 0 &&
    feeBips <= MENTO_MAX_FEE_BIPS
  const feeAmount = chargeFee ? (sellAmountBn * BigInt(feeBips)) / 10000n : 0n
  const swapIn = sellAmountBn - feeAmount
  if (swapIn <= 0n) return null

  const quote = await getMentoQuote(input.route, swapIn, { toExecute: true })
  if (!quote) return null
  const slippageBps = Math.max(0, Math.round(input.slippagePercentage * 100))
  const minOut = (quote.amountOut * BigInt(10000 - slippageBps)) / 10000n
  const deadline = BigInt(Math.floor(Date.now() / 1000)) + 300n
  const data = buildMentoSwapCalldata({
    route: input.route,
    amountIn: swapIn,
    minOut,
    recipient: input.userAddress,
    deadline,
  })

  const sellDecimals = MENTO_TOKEN_DECIMALS[input.sellToken.toLowerCase()]!
  const buyDecimals = MENTO_TOKEN_DECIMALS[input.buyToken.toLowerCase()]!
  const price = computeExchangeRate(quote.amountOut, buyDecimals, sellAmountBn, sellDecimals)
  const guaranteedPrice =
    minOut === 0n ? '0' : computeExchangeRate(minOut, buyDecimals, sellAmountBn, sellDecimals)
  const impact = await assessPriceImpact({
    sellToken: input.sellToken,
    buyToken: input.buyToken,
    sellAmount: swapIn,
    amountOut: quote.amountOut,
    routeKey: `mento:${input.route.map((h) => `${h.from}>${h.to}`).join(',').toLowerCase()}`,
    quoteAt: async (amountIn) => (await getMentoQuote(input.route, amountIn))?.amountOut ?? null,
    isMarket: 'mento',
    feeBps: feeBips,
    chargedFeeBps: chargeFee ? feeBips : 0,
  })
  // getAmountsOut has no gas figure; measured swaps cost well under this.
  const gas = (220000n * BigInt(input.route.length) + 60000n).toString()

  const swapTx: Record<string, unknown> = {
    swapType: 'same-chain',
    chainId: CELO_CHAIN_ID,
    buyAmount: quote.amountOut.toString(),
    sellAmount: input.sellAmount,
    buyTokenAddress: input.buyToken,
    sellTokenAddress: input.sellToken,
    price,
    guaranteedPrice,
    estimatedPriceImpact: null,
    gas,
    estimatedGasUse: gas,
    to: MENTO_ROUTER_ADDRESS,
    value: '0',
    data,
    from: input.userAddress,
    allowanceTarget: MENTO_ROUTER_ADDRESS,
  }
  const details: Record<string, unknown> = {
    swapProvider: 'mento',
    worstCaseSellAmount: input.sellAmount,
    feeCall: null,
    ...(needsActivation ? { needsActivation: true } : {}),
  }

  const feeCall =
    chargeFee && input.collectFees
      ? {
          to: input.sellToken,
          data: buildErc20TransferCalldata(
            input.collectFees.integratorAddress as `0x${string}`,
            feeAmount,
          ),
          value: '0',
        }
      : null
  if (feeCall) {
    swapTx.appFeePercentageIncludedInPrice = (feeBips / 100).toString()
    details.feeCall = feeCall
  }

  if (runsBatch) {
    let allowance = 0n
    try {
      allowance = await getErc20Allowance(input.sellToken, input.userAddress, MENTO_ROUTER_ADDRESS)
    } catch (err) {
      log.warn(
        'ERC20 allowance read failed, prepending approve defensively:',
        err instanceof Error ? err.message : err,
      )
    }
    details.batchCalls = [
      ...(feeCall ? [feeCall] : []),
      ...buildSafeErc20ApproveCalls(input.sellToken, MENTO_ROUTER_ADDRESS, allowance, swapIn).map(
        (call) => ({ to: call.to, data: call.data, value: call.value.toString() }),
      ),
      { to: MENTO_ROUTER_ADDRESS, data, value: '0' },
    ]
    swapTx.data = '0x'
  }

  swapTx.estimatedPriceImpact = formatImpactPercent(impact.impactBps)
  noteGuaranteed(swapTx, minOut)
  servedImpact.set(swapTx, impact)
  return { unvalidatedSwapTransaction: swapTx, details }
}

const COPM_ADDRESS = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'

// COPm <-> USDC/USDm/XAUt0 through the V4 USDT/COPm pool and one V3 USDT
// pool in a single Universal Router call. Offered to EIP-7702 wallets
// only, or to one about to delegate (batchCalls with Permit2.approve, no
// typed-data signature); returns null when the fee can't be charged as shown.
async function shapeMixedResponse(input: {
  route: MixedRoute
  quote: MixedQuoteResult
  userAddress: `0x${string}`
  sellToken: `0x${string}`
  buyToken: `0x${string}`
  sellAmount: string
  slippagePercentage: number
  collectFees: SquidCollectFees | undefined
  needsActivation: boolean
  // A wallet without code: one Permit2 signature plus /api/swap/build-tx,
  // the same flow as the single V4 pool, instead of a 7702 batch.
  viaPermit2?: boolean
}): Promise<unknown | null> {
  const feeBips =
    input.collectFees && input.collectFees.feeType === 'percentage'
      ? Math.max(0, Math.round(input.collectFees.feeValue * 100))
      : 0
  if (feeBips > MIXED_MAX_FEE_BIPS) return null
  // build-tx always charges the configured fee, so the quote must show it.
  if (input.viaPermit2 && feeBips !== mixedServerFeeBips()) return null

  const sellAmountBn = BigInt(input.sellAmount)
  const slippageBps = Math.max(0, Math.round(input.slippagePercentage * 100))
  const gross = input.quote.amountOut
  const grossMinOut = (gross * BigInt(10000 - slippageBps)) / 10000n
  const keep = BigInt(10000 - feeBips)
  const netOut = (gross * keep) / 10000n
  const minBuyAmount = (grossMinOut * keep) / 10000n
  const nowSec = BigInt(Math.floor(Date.now() / 1000))

  const execDeadline = nowSec + 300n
  const data = buildMixedSwapCalldata({
    route: input.route,
    buyToken: input.buyToken,
    recipient: input.userAddress,
    amountIn: sellAmountBn,
    grossMinOut,
    deadline: execDeadline,
    fee:
      feeBips > 0 && input.collectFees
        ? {
            bips: feeBips,
            recipient: input.collectFees.integratorAddress.toLowerCase() as `0x${string}`,
          }
        : null,
  })

  const decimalsOf = (t: string): number =>
    t.toLowerCase() === COPM_ADDRESS ? 18 : V3_TOKEN_DECIMALS[t.toLowerCase()]!
  const sellDecimals = decimalsOf(input.sellToken)
  const buyDecimals = decimalsOf(input.buyToken)
  const price =
    gross === 0n ? '0' : computeExchangeRate(gross, buyDecimals, sellAmountBn, sellDecimals)
  const guaranteedPrice =
    minBuyAmount === 0n
      ? '0'
      : computeExchangeRate(minBuyAmount, buyDecimals, sellAmountBn, sellDecimals)
  const gas = (input.quote.gasEstimate + 150000n).toString()

  if (input.viaPermit2) {
    let existingAllowance = { amount: '0', expiration: 0, nonce: 0 }
    try {
      const info = await getPermit2AllowanceInfo(input.userAddress, input.sellToken)
      existingAllowance = { amount: info.amount.toString(), expiration: info.expiration, nonce: info.nonce }
    } catch (err) {
      log.warn('permit2 allowance read failed, using nonce=0 fallback:', err instanceof Error ? err.message : err)
    }
    const sigDeadline = execDeadline
    const permitExpiration = Number(nowSec + 365n * 24n * 3600n)
    const swapTx: Record<string, unknown> = {
      swapType: 'same-chain',
      chainId: CELO_CHAIN_ID,
      buyAmount: netOut.toString(),
      sellAmount: input.sellAmount,
      buyTokenAddress: input.buyToken,
      sellTokenAddress: input.sellToken,
      price,
      guaranteedPrice,
      estimatedPriceImpact: null,
      gas,
      estimatedGasUse: gas,
      to: UNIVERSAL_ROUTER_ADDRESS,
      value: '0',
      // Sentinel: the real calldata comes from build-tx after signing.
      data: '0x',
      from: input.userAddress,
      allowanceTarget: PERMIT2_ADDRESS,
    }
    if (feeBips > 0) swapTx.appFeePercentageIncludedInPrice = (feeBips / 100).toString()
    noteGuaranteed(swapTx, minBuyAmount)
    return {
      unvalidatedSwapTransaction: swapTx,
      details: {
        swapProvider: 'uniswap-v4',
        worstCaseSellAmount: input.sellAmount,
        permit2: {
          typedData: buildPermit2TypedData({
            token: input.sellToken,
            amount: sellAmountBn,
            expiration: permitExpiration,
            nonce: existingAllowance.nonce,
            sigDeadline,
          }),
          existingAllowance,
          buildTxUrl: '/api/swap/build-tx',
          buildTxRequest: {
            route: 'v4_v3',
            sellToken: input.sellToken.toLowerCase(),
            buyToken: input.buyToken.toLowerCase(),
            userAddress: input.userAddress.toLowerCase(),
            sellAmount: input.sellAmount,
            minBuyAmount: minBuyAmount.toString(),
            deadline: sigDeadline.toString(),
            permitToken: input.sellToken.toLowerCase(),
            permitAmount: sellAmountBn.toString(),
            permitExpiration,
            permitNonce: existingAllowance.nonce,
            permitSigDeadline: sigDeadline.toString(),
          },
        },
      },
    }
  }

  let erc20Allowance = 0n
  try {
    erc20Allowance = await getErc20Allowance(input.sellToken, input.userAddress, PERMIT2_ADDRESS)
  } catch (err) {
    log.warn(
      'ERC20 allowance read failed, prepending approve defensively:',
      err instanceof Error ? err.message : err,
    )
  }
  // The batch is atomic, so the Permit2 allowance only has to outlive the
  // router deadline.
  const approveExpiration = Number(execDeadline + 300n)

  const swapTx: Record<string, unknown> = {
    swapType: 'same-chain',
    chainId: CELO_CHAIN_ID,
    buyAmount: netOut.toString(),
    sellAmount: input.sellAmount,
    buyTokenAddress: input.buyToken,
    sellTokenAddress: input.sellToken,
    price,
    guaranteedPrice,
    estimatedPriceImpact: null,
    gas,
    estimatedGasUse: gas,
    to: UNIVERSAL_ROUTER_ADDRESS,
    value: '0',
    // Same sentinel as the V4 delegated branch: execute details.batchCalls.
    data: '0x',
    from: input.userAddress,
    allowanceTarget: PERMIT2_ADDRESS,
  }
  if (feeBips > 0) {
    swapTx.appFeePercentageIncludedInPrice = (feeBips / 100).toString()
  }

  noteGuaranteed(swapTx, minBuyAmount)
  return {
    unvalidatedSwapTransaction: swapTx,
    details: {
      swapProvider: 'uniswap-v4',
      worstCaseSellAmount: input.sellAmount,
      ...(input.needsActivation ? { needsActivation: true } : {}),
      batchCalls: [
        ...buildSafeErc20ApproveCalls(
          input.sellToken,
          PERMIT2_ADDRESS,
          erc20Allowance,
          sellAmountBn,
        ).map((call) => ({ to: call.to, data: call.data, value: call.value.toString() })),
        {
          to: PERMIT2_ADDRESS,
          data: buildPermit2ApproveCalldata(
            input.sellToken,
            UNIVERSAL_ROUTER_ADDRESS,
            sellAmountBn,
            approveExpiration,
          ),
          value: '0',
        },
        { to: UNIVERSAL_ROUTER_ADDRESS, data, value: '0' },
      ],
    },
  }
}

interface QuoteOutcome {
  status: number
  body: unknown
  retryAfter?: string
}

interface PriceImpactRejection {
  provider: SwapProvider
  impactBps: number | null
  maxBps: number
  offMarketBps: number | null
  totalLossBps: number | null
  reference: LossReference
  reason: RefusalReason
  // What the user would get if they accepted this loss: output after our
  // fee and slippage, before the accepted re-quote.
  guaranteedBuyAmount: bigint | null
  maxSellAmountEstimate: bigint | null
}

// Assessment behind a served quote, keyed like guaranteedOut.
const servedImpact = new WeakMap<object, PriceImpactAssessment>()

function minAfter(amountOut: bigint, feeBps: number, slippagePercentage: number): bigint {
  const slip = BigInt(Math.max(0, Math.round(slippagePercentage * 100)))
  const fee = BigInt(Math.max(0, Math.round(feeBps)))
  return (amountOut * (10000n - fee) * (10000n - slip)) / 100_000_000n
}

// Cost of a Squid quote, shown to the user as cost_bps. It is also its
// total_loss_bps when the price it is measured against could be checked.
const squidLoss = new WeakMap<object, { totalLossBps: number; reference: LossReference }>()

// Longest a ready Squid quote waits for the figure above.
const COST_WAIT_MS = 1_000
// The same when the loss may decide: the user accepted one, or the impact
// Squid reports is already close to the 5% ceiling.
const DECIDING_WAIT_MS = 4_000
const DECIDING_IMPACT_BPS = 300

async function within<T>(ms: number, work: Promise<T | null>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

function noteServedImpact(payload: unknown, impact: PriceImpactAssessment): void {
  const tx = (payload as { unvalidatedSwapTransaction?: unknown } | null)?.unvalidatedSwapTransaction
  if (tx && typeof tx === 'object') servedImpact.set(tx, impact)
}

function noteSquidLoss(
  payload: unknown,
  loss: { totalLossBps: number; reference: LossReference },
): void {
  const tx = (payload as { unvalidatedSwapTransaction?: unknown } | null)?.unvalidatedSwapTransaction
  if (tx && typeof tx === 'object') squidLoss.set(tx, loss)
}

// The loss of a Squid quote, held to the ceilings the other providers have.
// Only for COPm against a dollar token, and only when the small-amount price
// comes from Mento, or from Squid itself and sits within the official rate's
// band. null when it can't be held to one.
async function assessSquidLoss(input: {
  sellToken: string
  buyToken: string
  loss: MarketLoss
  impactBps: number | null
  acceptedBps?: number
}): Promise<PriceImpactAssessment | null> {
  const { sellToken, buyToken, loss } = input
  if (!isPesosDollarPair(sellToken, buyToken)) return null
  const ownPrice = loss.reference === 'squid'
  if (!ownPrice && loss.reference !== 'mento' && loss.reference !== 'squid_reverse') return null
  const gapBps = ownPrice ? await officialGapBps(sellToken, buyToken, loss.smallIn, loss.smallOut) : null
  if (ownPrice && gapBps === null) return null
  if (gapBps !== null && gapBps > OFF_MARKET_MAX_BPS) {
    log.warn(
      JSON.stringify({ event: 'squid_reference_off_market', pair: pairLabel(sellToken, buyToken), gapBps }),
    )
    return null
  }
  return assessMeasuredLoss({
    // Squid may leave the impact out; it is never above the total.
    impactBps: input.impactBps ?? loss.totalLossBps,
    totalLossBps: loss.totalLossBps,
    offMarketBps: gapBps,
    reference: ownPrice ? 'squid_small' : loss.reference,
    acceptedBps: input.acceptedBps,
  })
}

// details.price_impact on a served chain quote. A value that could not be
// measured is null, never 0.
async function withImpactDetails(payload: unknown, sellToken: string, buyToken: string): Promise<unknown> {
  const p = payload as {
    unvalidatedSwapTransaction?: { estimatedPriceImpact?: unknown }
    details?: Record<string, unknown>
  } | null
  if (!p?.details || !p.unvalidatedSwapTransaction) return payload
  const a = servedImpact.get(p.unvalidatedSwapTransaction)
  const cost = a ?? squidLoss.get(p.unvalidatedSwapTransaction)
  const raw = p.unvalidatedSwapTransaction.estimatedPriceImpact
  const pct = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  const touchesCopm = sellToken.toLowerCase() === COPM_ADDRESS || buyToken.toLowerCase() === COPM_ADDRESS
  return {
    ...p,
    details: {
      ...p.details,
      price_impact: {
        impact_bps: a ? a.impactBps : Number.isFinite(pct) ? Math.round(pct * 100) : null,
        total_loss_bps: a?.totalLossBps ?? null,
        off_market_bps: a?.offMarketBps ?? null,
        reference: a && a.totalLossBps !== null ? a.reference : null,
        guaranteed_buy_amount: (p.details.guaranteedBuyAmount as string | null | undefined) ?? null,
        provider: (p.details.swapProvider as string | undefined) ?? null,
        cost_bps: cost?.totalLossBps ?? null,
        cost_reference: cost && cost.totalLossBps !== null ? cost.reference : null,
      },
      ...(touchesCopm
        ? (() => {
            const m = mentoCopmState()
            return { mentoOpen: m.open, ...(m.nextOpenAt ? { mentoNextOpenAt: m.nextOpenAt } : {}) }
          })()
        : {}),
    },
  }
}

// Percent string (Squid's unit) -> integer bps, for clients that compare numbers.
function withImpactBps(body: unknown): unknown {
  const b = body as {
    unvalidatedSwapTransaction?: { estimatedPriceImpact?: unknown }
    details?: Record<string, unknown>
  } | null
  if (!b?.details || typeof b.details !== 'object') return body
  const raw = b.unvalidatedSwapTransaction?.estimatedPriceImpact
  const pct = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  return {
    ...b,
    details: { ...b.details, estimatedPriceImpactBps: Number.isFinite(pct) ? Math.round(pct * 100) : null },
  }
}

function setEstimatedImpact(payload: unknown, impact: PriceImpactAssessment | null): void {
  const tx = (payload as { unvalidatedSwapTransaction?: unknown } | null)?.unvalidatedSwapTransaction
  if (tx && typeof tx === 'object') {
    const target = tx as Record<string, unknown>
    target.estimatedPriceImpact = formatImpactPercent(impact?.impactBps ?? null)
    if (impact) servedImpact.set(tx, impact)
  }
}

async function isDelegatedWallet(address: string): Promise<boolean> {
  try {
    return await isEip7702Delegated(address as `0x${string}`)
  } catch (err) {
    log.warn('7702 delegation read failed:', err instanceof Error ? err.message : err)
    return false
  }
}

function withoutTotal(a: PriceImpactAssessment | null): PriceImpactAssessment | null {
  return a && { ...a, totalLossBps: null, reference: 'none' }
}

async function runQuote(
  query: Record<string, string>,
  opts: {
    emitEvents?: boolean
    only?: SwapProvider
    skip?: readonly SwapProvider[]
  } & TwoStepQuoteOptions = {},
): Promise<QuoteOutcome> {
  const emitEvents = opts.emitEvents !== false
  // Squid takes the fee tied to our integrator id even when the request asks
  // for none, so a quote without our fee can't come from it.
  const allows = (provider: SwapProvider): boolean =>
    (!opts.only || opts.only === provider) &&
    !(opts.skip ?? []).includes(provider) &&
    !(opts.withoutFee && provider === 'squid')
  // Read process.env directly (rather than via the zod-frozen env proxy) so
  // tests can flip the value at runtime; zod already validated at boot.
  const integratorId = process.env.SQUID_INTEGRATOR_ID
  if (!integratorId) {
    return { status: 503, body: { error: 'squid integrator id not configured' } }
  }

  const v = validate(query)
  if (!v.ok) {
    return { status: 400, body: { error: v.error } }
  }
  const { input } = v

  const cache = getRedis()
  // Include the integrator-fee flag state in the cache key so a Railway
  // env flip does NOT serve stale responses across the transition. Without
  // this, a cached quote taken with the flag OFF (no fee applied, no
  // appFeePercentageIncludedInPrice field) could be served for 30s after
  // the flag flipped ON, so the wallet would show no fee line but the user
  // would actually be charged. Same failure in reverse when flipping off.
  // Two suffixes keep the two states in separate cache buckets.
  const feesOn = process.env.ENABLE_SQUID_INTEGRATOR_FEES === 'true'
  const chainOn = swapChainEnabled()
  const cacheKey = buildCacheKey('squid', '/api/swap/quote', {
    ...query,
    _fees: feesOn && !opts.withoutFee ? '1' : '0',
    ...(chainOn ? { _chain: '1' } : {}),
    ...(opts.marketAt ? { _ref: '1' } : {}),
  })

  try {
    const cached = await cache?.get(cacheKey)
    if (cached) {
      const cachedPayload = JSON.parse(cached) as {
        unvalidatedSwapTransaction?: { buyAmount?: string }
        details?: { swapProvider?: string }
      }
      // Fire the business event on the cache-hit branch too. Without
      // this, the swap-volume dashboard reflects only fresh-quote
      // volume (understated by the cache-hit ratio, ~30s TTL). The
      // `cached: 'true'` metadata field lets the Statsig console
      // segment fresh vs cached volume.
      if (emitEvents) logStatsigEvent({
        walletAddress: input.userAddress,
        event: 'swap_quote_returned',
        value: cachedPayload.unvalidatedSwapTransaction?.buyAmount ?? '0',
        metadata: {
          provider: cachedPayload.details?.swapProvider ?? 'unknown',
          fromChain: String(input.fromChainId),
          toChain: String(input.toChainId),
          sellToken: input.sellToken,
          buyToken: input.buyToken,
          sellAmount: input.sellAmount,
          quoteOnly: input.quoteOnly,
          cached: 'true',
        },
      })
      return { status: 200, body: cachedPayload }
    }
  } catch (err) {
    log.warn('redis read failed:', err instanceof Error ? err.message : err)
  }

  const fromToken = input.sellIsNative ? NATIVE_TOKEN_SENTINEL : input.sellToken
  const toToken = input.buyIsNative ? NATIVE_TOKEN_SENTINEL : input.buyToken
  const collectFees = opts.withoutFee ? undefined : resolveCollectFeesFromEnv()

  // Fase 1 (shadow only): when the pair is USDT<->COPm AND the fallback flag
  // is on, fetch Uniswap V4 Quoter in parallel with Squid so we can log
  // both and see the gap in production data. Nothing user-visible changes:
  // response is still the Squid payload (or the Squid failure). Fase 2 will
  // switch this to actually route via Uniswap V4 when it wins or when Squid
  // fails (needs Permit2 + UniversalRouter calldata construction).
  const uniswapDirection = isUsdtCopmPair(input.sellToken, input.buyToken)
  const uniswapShadowActive =
    uniswapDirection !== null &&
    process.env.SWAP_FALLBACK_UNISWAP_V4_ENABLED === 'true'
  // Fase 2 activation flag: when true AND the pair matches AND the
  // shadow flag is on, we may return a Uniswap-V4-flavored response
  // (uniswap-v4 provider + permit2 typed data) instead of the Squid
  // payload. Env refinement rejects active=true without shadow=true, so
  // both preconditions collapse to a single boolean.
  const uniswapExecuteActive =
    uniswapShadowActive &&
    process.env.SWAP_FALLBACK_UNISWAP_V4_ACTIVE === 'true'
  const uniswapQuotePromise: Promise<
    { amountOut: bigint; gasEstimate: bigint } | null | Error
  > | null = uniswapShadowActive
    ? getUniswapV4Quote(uniswapDirection, BigInt(input.sellAmount)).catch(
        (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
      )
    : null

  const impactFeeBps = opts.withoutFee ? 0 : (readIntegratorFee()?.bips ?? 0)
  const chargedFeeBps =
    collectFees && collectFees.feeType === 'percentage' ? Math.max(0, Math.round(collectFees.feeValue * 100)) : 0
  const impactRejections: PriceImpactRejection[] = []
  const noteImpact = (
    provider: SwapProvider,
    a: PriceImpactAssessment | null,
    amountOut?: bigint,
    guaranteed?: bigint | null,
  ): boolean => {
    if (!a?.tooHigh || a.impactBps === null) return false
    if (!impactRejections.some((r) => r.provider === provider)) {
      impactRejections.push({
        provider,
        impactBps: a.impactBps,
        maxBps: a.maxBps,
        offMarketBps: a.offMarketBps,
        totalLossBps: a.totalLossBps ?? null,
        reference: a.reference ?? 'none',
        reason: a.reason ?? 'amount_too_large',
        guaranteedBuyAmount:
          guaranteed ??
          (amountOut === undefined ? null : minAfter(amountOut, impactFeeBps, input.slippagePercentage)),
        maxSellAmountEstimate: a.maxSellAmountEstimate,
      })
      log.warn(
        JSON.stringify({
          event: 'swap_price_impact_rejected',
          provider,
          pair: pairLabel(input.sellToken, input.buyToken),
          impactBps: a.impactBps,
          maxBps: a.maxBps,
          offMarketBps: a.offMarketBps,
          totalLossBps: a.totalLossBps,
          reason: a.reason,
        }),
      )
    }
    return true
  }
  const marketAt =
    opts.marketAt ?? ((amountIn: bigint) => marketReference(input.sellToken, input.buyToken, amountIn))
  const acceptedBps = input.acceptedImpactBps
  let providerFailed = false
  let v4Assessment: Promise<PriceImpactAssessment> | null = null
  const assessV4 = (direction: UniswapV4Direction, amountOut: bigint): Promise<PriceImpactAssessment> =>
    (v4Assessment ??= assessPriceImpact({
      sellToken: input.sellToken,
      buyToken: input.buyToken,
      sellAmount: BigInt(input.sellAmount),
      amountOut,
      routeKey: `uniswap-v4:${direction}`,
      quoteAt: async (amountIn) => (await getUniswapV4Quote(direction, amountIn))?.amountOut ?? null,
      marketAt,
      acceptedBps,
      feeBps: impactFeeBps,
      chargedFeeBps,
    }))

  // Asked for next to the Squid request, so the two waits overlap.
  const marketLoss =
    chainOn &&
    allows('squid') &&
    !input.sellIsNative &&
    !input.buyIsNative &&
    input.sellNetworkId === input.buyNetworkId &&
    input.fromChainId === CELO_CHAIN_ID
      ? lossAgainstMarket({
          sellToken: input.sellToken,
          sellAmount: BigInt(input.sellAmount),
          marketAt,
        })
      : null

  try {
    if (!allows('squid')) throw new SquidSkippedError()
    const upstream = await squidRoute(
      {
        fromAddress: input.userAddress,
        fromChain: String(input.fromChainId),
        fromToken,
        fromAmount: input.sellAmount,
        toChain: String(input.toChainId),
        toToken,
        toAddress: input.userAddress,
        slippage: input.slippagePercentage,
        quoteOnly: input.quoteOnly,
        ...(collectFees ? { collectFees } : {}),
      },
      integratorId,
    )

    // Resolve the Uniswap quote alongside the Squid upstream so decision +
    // shadow log share the same result. `uniswapQuotePromise` was launched
    // in parallel with the Squid request above.
    const uniswapResultForDecision = uniswapQuotePromise
      ? await uniswapQuotePromise
      : null

    // Squid serves whenever it prices the route; Uniswap V4 only when it
    // does not. No price comparison: V4's amountOut is before our fee while
    // Squid's toAmount is after it, so comparing them favours V4.
    const squidToAmount = upstream.route?.estimate?.toAmount
    const squidPriced =
      typeof squidToAmount === 'string' &&
      /^\d+$/.test(squidToAmount) &&
      BigInt(squidToAmount) > 0n
    const v4Candidate =
      uniswapExecuteActive &&
      allows('uniswap-v4') &&
      uniswapResultForDecision !== null &&
      !(uniswapResultForDecision instanceof Error) &&
      uniswapDirection !== null &&
      !squidPriced
    const v4Impact = v4Candidate
      ? await assessV4(uniswapDirection as UniswapV4Direction, (uniswapResultForDecision as { amountOut: bigint }).amountOut)
      : null
    const shouldRouteUniswap = v4Candidate && !noteImpact('uniswap-v4', v4Impact)
    if (!squidPriced && !shouldRouteUniswap) {
      throw new Error('squid returned no price')
    }

    const providerPayload = shouldRouteUniswap
      ? await shapeUniswapV4Response({
          direction: uniswapDirection!,
          userAddress: input.userAddress as `0x${string}`,
          sellAmount: input.sellAmount,
          sellToken: input.sellToken as `0x${string}`,
          buyToken: input.buyToken as `0x${string}`,
          slippagePercentage: input.slippagePercentage,
          uniswapAmountOut: (
            uniswapResultForDecision as { amountOut: bigint; gasEstimate: bigint }
          ).amountOut,
          uniswapGasEstimate: (
            uniswapResultForDecision as { amountOut: bigint; gasEstimate: bigint }
          ).gasEstimate,
          collectFees,
          quoteOnly: input.quoteOnly,
        })
      : shapeResponse(upstream, input, collectFees)
    if (shouldRouteUniswap) setEstimatedImpact(providerPayload, v4Impact)
    else if (squidPriced && marketLoss) {
      const reported = Number(upstream.route?.estimate?.aggregatePriceImpact ?? NaN)
      const impactBps = Number.isFinite(reported) ? Math.round(reported * 100) : null
      const deciding =
        isPesosDollarPair(input.sellToken, input.buyToken) &&
        (acceptedBps !== undefined || impactBps === null || impactBps >= DECIDING_IMPACT_BPS)
      const lossOf = await within(deciding ? DECIDING_WAIT_MS : COST_WAIT_MS, marketLoss)
      if (lossOf) {
        const loss = lossOf(BigInt(squidToAmount))
        noteSquidLoss(providerPayload, loss)
        // The two-step quote holds the total of both steps itself.
        const held = opts.marketAt
          ? null
          : await assessSquidLoss({
              sellToken: input.sellToken,
              buyToken: input.buyToken,
              loss,
              impactBps,
              acceptedBps,
            })
        if (held) {
          const min = upstream.route?.estimate?.toAmountMin
          const guaranteed = typeof min === 'string' && /^\d+$/.test(min) ? BigInt(min) : null
          if (noteImpact('squid', held, undefined, guaranteed)) throw new SquidLossTooHighError()
          noteServedImpact(providerPayload, held)
        }
      }
    }

    let payload = providerPayload
    if (chainOn) {
      const provider: SwapProvider = shouldRouteUniswap ? 'uniswap-v4' : 'squid'
      if (
        !(input.quoteOnly && hasNoTransaction(providerPayload)) &&
        !quoteTargetsAllowed(provider, providerPayload, input.sellToken)
      ) {
        throw new SwapTargetNotAllowedError(provider)
      }
      payload = await withImpactDetails(withChainDetails(providerPayload, input, collectFees), input.sellToken, input.buyToken)
    }

    // Shadow log for the Uniswap V4 comparison. Emit whenever the pair is
    // USDT<->COPm and the flag is on, regardless of whether Squid succeeded
    // or failed. Uses WARN level for the same reason as the squid_integrator_fee
    // log (INFO is noop'd in prod).
    if (uniswapShadowActive && uniswapResultForDecision !== null) {
      logQuoteComparison({
        squidBuyAmount: squidToAmount ?? null,
        squidError: null,
        uniswapResult: uniswapResultForDecision,
        direction: uniswapDirection!,
        sellAmount: input.sellAmount,
        userAddress: input.userAddress,
        quoteOnly: input.quoteOnly,
      })
    }

    // Structured integrator-fee audit log for on-chain reconciliation.
    // Emitted at WARN level (not INFO) because the project logger noops
    // INFO in production (NODE_ENV=production sets minLevel=warn in
    // src/lib/logger.ts). Every fee-collecting request is a business event
    // that must be captured for reconciliation against the recipient's
    // ERC-20 balance growth on Celoscan; losing it silently in prod would
    // make the whole feature unauditable.
    //
    // Emitted ONLY when the fee is active so quiet swaps stay quiet.
    // Fields chosen so a batch query can cross-check log.sum(feeAmount)
    // against the recipient's balance growth. `feeMatch: false` = Squid
    // applied a different percentage than requested (data-integrity
    // signal - if it clusters, alert externally).
    if (collectFees) {
      const echoed = upstream.route?.estimate?.appFeePercentageIncludedInPrice
      const feeMatch =
        echoed === undefined ? null : Number(echoed) === collectFees.feeValue
      log.warn(
        JSON.stringify({
          event: 'squid_integrator_fee',
          integratorAddress: collectFees.integratorAddress,
          feeType: collectFees.feeType,
          feeValueRequested: collectFees.feeValue,
          integratorFeeCost: squidFeeCost(upstream, 'integrator'),
          serviceFeeCost: squidFeeCost(upstream, 'service'),
          fromChain: String(input.fromChainId),
          toChain: String(input.toChainId),
          fromToken,
          toToken,
          fromAmount: input.sellAmount,
          userAddress: input.userAddress,
          quoteOnly: input.quoteOnly,
        }),
      )
      // Data-integrity alert: Squid applied a different percentage than
      // requested. Alertable because it means the fee-reconciliation math
      // is off and the recipient balance growth will not match the sum of
      // logged fees. Fire at warning level so a single mismatch does not
      // page but a cluster shows up on the tokens dashboard degradation
      // table (same wiring as tokens_info_unresolved_symbols).
      if (feeMatch === false) {
        // Sentry tag cardinality is bounded: tokens map to the known-symbol
        // enum (USDT/USDC/USDm/COPm/CELO/unknown) instead of raw hex
        // addresses. Full addresses stay in extra for drill-down.
        Sentry.captureMessage('squid_integrator_fee_mismatch', {
          level: 'warning',
          tags: {
            event: 'squid_integrator_fee_mismatch',
            route: '/api/swap/quote',
            fromToken: KNOWN_TOKEN_SYMBOLS[fromToken.toLowerCase()] ?? 'unknown',
            toToken: KNOWN_TOKEN_SYMBOLS[toToken.toLowerCase()] ?? 'unknown',
          },
          extra: {
            integratorAddress: collectFees.integratorAddress,
            feeValueRequested: collectFees.feeValue,
            feeValueApplied: echoed ?? null,
            fromAmount: input.sellAmount,
            fromTokenAddress: fromToken,
            toTokenAddress: toToken,
            userAddress: input.userAddress,
          },
        })
      }
    }

    swapQuoteRouteTotal.inc({ route: shouldRouteUniswap ? 'uniswap_v4' : 'squid', outcome: 'ok' })

    try {
      await cache?.set(cacheKey, JSON.stringify(payload), 'EX', CACHE_TTL_SECONDS)
    } catch (err) {
      log.warn('redis write failed:', err instanceof Error ? err.message : err)
    }

    if (emitEvents) logStatsigEvent({
      walletAddress: input.userAddress,
      event: 'swap_quote_returned',
      value: upstream.route?.estimate?.toAmount ?? '0',
      metadata: {
        provider: shouldRouteUniswap ? 'uniswap-v4' : 'squid',
        fromChain: String(input.fromChainId),
        toChain: String(input.toChainId),
        sellToken: input.sellToken,
        buyToken: input.buyToken,
        sellAmount: input.sellAmount,
        quoteOnly: input.quoteOnly,
        cached: 'false',
      },
    })

    return { status: 200, body: payload }
  } catch (err) {
    if (err instanceof SwapTargetNotAllowedError) {
      reportTargetNotAllowed(err.provider)
      providerFailed = true
    } else if (err instanceof SquidSkippedError || err instanceof SquidLossTooHighError) {
      // pinned to another provider, or refused above for its loss
    } else {
      if (err instanceof SquidUpstreamError && isSquidPriceImpactRefusal(err.status, err.message)) {
        impactRejections.push({
          provider: 'squid',
          impactBps: null,
          maxBps: maxImpactBps(input.sellToken, input.buyToken, impactFeeBps),
          offMarketBps: null,
          totalLossBps: null,
          reference: 'none',
          reason: 'amount_too_large',
          guaranteedBuyAmount: null,
          maxSellAmountEstimate: null,
        })
      } else if (
        !(err instanceof SquidUpstreamError) ||
        err.status === undefined ||
        err.status === 429 ||
        err.status >= 500
      ) {
        providerFailed = true
      }
      log.warn('squid upstream error:', err instanceof Error ? err.message : err)
      reportUpstreamFailure({
        feature: 'swap',
        provider: 'squid',
        action: 'quote',
        status: err instanceof SquidUpstreamError ? err.status : undefined,
        err,
      })
    }
    // Resolve the Uniswap quote (was launched in parallel with Squid) so
    // both the shadow log AND the fallback decision see it.
    const uniswapResultOnSquidFail = uniswapQuotePromise
      ? await uniswapQuotePromise
      : null
    // Emit the shadow comparison even when Squid failed: this is exactly
    // the weekend-Mento pattern we want data on. Captures "Squid returned
    // 502 but Uniswap V4 had a real quote of X COPm", the value-of-Fase-2
    // signal.
    if (uniswapShadowActive && uniswapResultOnSquidFail !== null) {
      logQuoteComparison({
        squidBuyAmount: null,
        squidError:
          err instanceof SquidUpstreamError
            ? `upstream ${err.status}`
            : err instanceof Error
              ? err.message.slice(0, 200)
              : 'unknown',
        uniswapResult: uniswapResultOnSquidFail,
        direction: uniswapDirection!,
        sellAmount: input.sellAmount,
        userAddress: input.userAddress,
        quoteOnly: input.quoteOnly,
      })
    }
    // Fase 2: when the executor flag is on AND Uniswap gave us a quote,
    // serve the Uniswap response even though Squid failed. This is the
    // primary user-benefit of the executor: weekend swaps stop 502ing.
    const v4FailCandidate =
      uniswapExecuteActive &&
      allows('uniswap-v4') &&
      uniswapResultOnSquidFail !== null &&
      !(uniswapResultOnSquidFail instanceof Error) &&
      uniswapDirection !== null
    const v4FailImpact = v4FailCandidate
      ? await assessV4(uniswapDirection as UniswapV4Direction, (uniswapResultOnSquidFail as { amountOut: bigint }).amountOut)
      : null
    if (
      v4FailCandidate &&
      !noteImpact('uniswap-v4', v4FailImpact, (uniswapResultOnSquidFail as { amountOut: bigint }).amountOut)
    ) {
      const payload = await shapeUniswapV4Response({
        direction: uniswapDirection,
        userAddress: input.userAddress as `0x${string}`,
        sellAmount: input.sellAmount,
        sellToken: input.sellToken as `0x${string}`,
        buyToken: input.buyToken as `0x${string}`,
        slippagePercentage: input.slippagePercentage,
        uniswapAmountOut: (uniswapResultOnSquidFail as { amountOut: bigint }).amountOut,
        uniswapGasEstimate: (uniswapResultOnSquidFail as { gasEstimate: bigint }).gasEstimate,
        collectFees,
        quoteOnly: input.quoteOnly,
      })
      setEstimatedImpact(payload, v4FailImpact)
      if (!chainOn) {
        swapQuoteRouteTotal.inc({ route: 'uniswap_v4', outcome: 'fallback' })
        return { status: 200, body: payload }
      }
      if (quoteTargetsAllowed('uniswap-v4', payload, input.sellToken)) {
        swapQuoteRouteTotal.inc({ route: 'uniswap_v4', outcome: 'fallback' })
        return {
          status: 200,
          body: await withImpactDetails(withChainDetails(payload, input, collectFees), input.sellToken, input.buyToken),
        }
      }
      reportTargetNotAllowed('uniswap-v4')
    }

    const providersTried: SwapProvider[] = ['squid']
    if (uniswapExecuteActive) providersTried.push('uniswap-v4')

    const v3Eligible =
      chainOn &&
      allows('uniswap-v3') &&
      !input.sellIsNative &&
      !input.buyIsNative &&
      input.sellNetworkId === input.buyNetworkId &&
      input.fromChainId === CELO_CHAIN_ID &&
      getV3CandidatePaths(input.sellToken, input.buyToken).length > 0
    if (v3Eligible) {
      providersTried.push('uniswap-v3')
      try {
        const v3Quote = await getUniswapV3Quote(
          input.sellToken,
          input.buyToken,
          BigInt(input.sellAmount),
        )
        const v3Impact = v3Quote
          ? await assessPriceImpact({
              sellToken: input.sellToken,
              buyToken: input.buyToken,
              sellAmount: BigInt(input.sellAmount),
              amountOut: v3Quote.amountOut,
              routeKey: `uniswap-v3:${v3Quote.path}`,
              quoteAt: async (amountIn) => (await quoteV3Path(v3Quote.path, amountIn)).amountOut,
              marketAt,
              acceptedBps,
              feeBps: impactFeeBps,
              chargedFeeBps,
            })
          : null
        const v3Payload = v3Quote && !noteImpact('uniswap-v3', v3Impact, v3Quote.amountOut)
          ? await shapeUniswapV3Response({
              quote: v3Quote,
              userAddress: input.userAddress as `0x${string}`,
              sellToken: input.sellToken as `0x${string}`,
              buyToken: input.buyToken as `0x${string}`,
              sellAmount: input.sellAmount,
              slippagePercentage: input.slippagePercentage,
              collectFees,
            })
          : null
        if (v3Payload) setEstimatedImpact(v3Payload, v3Impact)
        if (v3Payload && quoteTargetsAllowed('uniswap-v3', v3Payload, input.sellToken)) {
          swapQuoteRouteTotal.inc({ route: 'uniswap_v3', outcome: 'fallback' })
          return {
            status: 200,
            body: await withImpactDetails(withChainDetails(v3Payload, input, collectFees), input.sellToken, input.buyToken),
          }
        }
        if (v3Payload) reportTargetNotAllowed('uniswap-v3')
      } catch (v3Err) {
        providerFailed = true
        log.warn('uniswap v3 fallback failed:', v3Err instanceof Error ? v3Err.message : v3Err)
      }
    }

    const mixedRoute =
      chainOn &&
      allows('uniswap-v4') &&
      !input.sellIsNative &&
      !input.buyIsNative &&
      input.sellNetworkId === input.buyNetworkId &&
      input.fromChainId === CELO_CHAIN_ID
        ? getMixedRoute(input.sellToken, input.buyToken)
        : null
    if (mixedRoute) {
      if (!providersTried.includes('uniswap-v4')) providersTried.push('uniswap-v4')
      try {
        const mixedQuote = await getMixedQuote(mixedRoute, BigInt(input.sellAmount))
        // Only a 7702 wallet, or one that delegates first, can run this route.
        // For the rest a refusal says how much fits, with no loss to accept
        // and no output.
        const delegation =
          mixedQuote && input.activateFirst
            ? await readWalletDelegation(input.userAddress as `0x${string}`)
            : null
        const needsActivation =
          activationOpen() && (delegation === 'none' || delegation === 'legacy')
        const inBatch =
          mixedQuote !== null &&
          (delegation
            ? needsActivation || delegation === 'current' || delegation === 'legacy'
            : await isDelegatedWallet(input.userAddress))
        // Permit2 checks a signature through ERC-1271 once the wallet has
        // code, so only a wallet with none signs a permit.
        const viaPermit2 =
          mixedQuote !== null &&
          !inBatch &&
          (delegation ?? (await readWalletDelegation(input.userAddress as `0x${string}`))) === 'none'
        const canSign = inBatch || viaPermit2
        const mixedImpact = mixedQuote
          ? await assessPriceImpact({
              sellToken: input.sellToken,
              buyToken: input.buyToken,
              sellAmount: BigInt(input.sellAmount),
              amountOut: mixedQuote.amountOut,
              routeKey: `uniswap-v4-v3:${input.sellToken.toLowerCase()}>${input.buyToken.toLowerCase()}`,
              quoteAt: async (amountIn) => (await getMixedQuote(mixedRoute, amountIn))?.amountOut ?? null,
              marketAt,
              acceptedBps: canSign ? acceptedBps : undefined,
              feeBps: impactFeeBps,
              chargedFeeBps,
            })
          : null
        const mixedPayload = mixedQuote &&
          !noteImpact(
            'uniswap-v4',
            canSign ? mixedImpact : withoutTotal(mixedImpact),
            canSign ? mixedQuote.amountOut : undefined,
          ) &&
          canSign
          ? await shapeMixedResponse({
              route: mixedRoute,
              quote: mixedQuote,
              userAddress: input.userAddress as `0x${string}`,
              sellToken: input.sellToken as `0x${string}`,
              buyToken: input.buyToken as `0x${string}`,
              sellAmount: input.sellAmount,
              slippagePercentage: input.slippagePercentage,
              collectFees,
              needsActivation: inBatch && needsActivation,
              viaPermit2,
            })
          : null
        if (mixedPayload) setEstimatedImpact(mixedPayload, mixedImpact)
        if (mixedPayload && quoteTargetsAllowed('uniswap-v4', mixedPayload, input.sellToken)) {
          swapQuoteRouteTotal.inc({ route: 'uniswap_v4_v3', outcome: 'fallback' })
          return {
            status: 200,
            body: await withImpactDetails(withChainDetails(mixedPayload, input, collectFees), input.sellToken, input.buyToken),
          }
        }
        if (mixedPayload) reportTargetNotAllowed('uniswap-v4')
      } catch (mixedErr) {
        providerFailed = true
        log.warn(
          'uniswap v4+v3 fallback failed:',
          mixedErr instanceof Error ? mixedErr.message : mixedErr,
        )
      }
    }

    const mentoRoute =
      chainOn &&
      allows('mento') &&
      !input.sellIsNative &&
      !input.buyIsNative &&
      input.sellNetworkId === input.buyNetworkId &&
      input.fromChainId === CELO_CHAIN_ID
        ? getMentoRoute(input.sellToken, input.buyToken)
        : null
    if (mentoRoute) {
      providersTried.push('mento')
      try {
        const mentoPayload = await shapeMentoResponse({
          route: mentoRoute,
          userAddress: input.userAddress as `0x${string}`,
          sellToken: input.sellToken as `0x${string}`,
          buyToken: input.buyToken as `0x${string}`,
          sellAmount: input.sellAmount,
          slippagePercentage: input.slippagePercentage,
          collectFees,
          atomicBatch: input.atomicBatch,
          activateFirst: input.activateFirst,
          quoteOnly: input.quoteOnly,
        })
        if (
          mentoPayload &&
          quoteTargetsAllowed(
            'mento',
            mentoPayload,
            input.sellToken,
            collectFees?.integratorAddress,
          )
        ) {
          swapQuoteRouteTotal.inc({ route: 'mento', outcome: 'fallback' })
          return {
            status: 200,
            body: await withImpactDetails(withChainDetails(mentoPayload, input, collectFees), input.sellToken, input.buyToken),
          }
        }
        if (mentoPayload) reportTargetNotAllowed('mento')
      } catch (mentoErr) {
        providerFailed = true
        log.warn('mento fallback failed:', mentoErr instanceof Error ? mentoErr.message : mentoErr)
      }
    }

    swapQuoteRouteTotal.inc({ route: 'squid', outcome: 'error' })
    if (uniswapExecuteActive) {
      swapQuoteRouteTotal.inc({ route: 'uniswap_v4', outcome: 'error' })
    }
    if (v3Eligible) {
      swapQuoteRouteTotal.inc({ route: 'uniswap_v3', outcome: 'error' })
    }
    if (mixedRoute) {
      swapQuoteRouteTotal.inc({ route: 'uniswap_v4_v3', outcome: 'error' })
    }
    if (mentoRoute) {
      swapQuoteRouteTotal.inc({ route: 'mento', outcome: 'error' })
    }
    // Enriched error envelope for /api/swap/quote when Squid fails and no
    // V4 fallback rescued the request. Machine-parseable fields so the
    // wallet can (a) render an actionable message ("cambio a USDC no
    // disponible, prueba USDT"), (b) know how long to wait before retry,
    // (c) suggest an alternative pair when one exists (currently only
    // USDT<->COPm has V4 fallback per the 2026-08-22 on-chain probe of
    // USDC-COPm and USDm-COPm which have no V4 pool AND drained V3 pools).
    // Fields intentionally NEVER leak internal detail (no "circuit breaker
    // open" string, no upstream 5xx body echoes).
    const errorEnvelope = buildSwapErrorEnvelope({
      status: err instanceof SquidUpstreamError ? err.status : 502,
      retryAfter: err instanceof SquidUpstreamError ? err.retryAfter : undefined,
      sellToken: input.sellToken,
      buyToken: input.buyToken,
      providersTried: chainOn ? providersTried : null,
      priceImpactRejections: impactRejections,
      providerFailed,
    })
    return {
      status: errorEnvelope.httpStatus,
      body: errorEnvelope.body,
      retryAfter: errorEnvelope.retryAfterSeconds
        ? String(errorEnvelope.retryAfterSeconds)
        : undefined,
    }
  }
}

const EXACT_OUT_MAX_ATTEMPTS = 4
// Headroom on each re-size so a quote that moves a little between attempts
// still covers the target.
const EXACT_OUT_PAD_BPS = 20n

function exactOutNotCovered(): QuoteOutcome {
  return {
    status: 502,
    body: {
      error: 'exact_out_not_covered',
      message: 'could not size sellAmount to guarantee the requested buyAmount',
      code: 'swap_unavailable',
    },
  }
}

function readBuyAmount(body: unknown): bigint | null {
  const v = (body as { unvalidatedSwapTransaction?: { buyAmount?: unknown } })
    .unvalidatedSwapTransaction?.buyAmount
  return typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null
}

function readGuaranteedBuyAmount(body: unknown): bigint | null {
  const v = (body as { details?: { guaranteedBuyAmount?: unknown } }).details
    ?.guaranteedBuyAmount
  return typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null
}

// Exact output (chain mode only): estimate the sell side from the reverse
// quote, then re-quote exact-in until the guaranteed output covers
// buyAmount. Fails closed when it can't be covered.
async function runExactOutQuote(query: Record<string, string>): Promise<QuoteOutcome> {
  if (query.sellAmount !== undefined) {
    return { status: 400, body: { error: 'use sellAmount or buyAmount, not both' } }
  }
  if (!swapChainEnabled()) {
    return { status: 400, body: { error: 'buyAmount not supported' } }
  }
  const parsed = swapQuoteExactOutQuerySchema.safeParse(query)
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]
    if (firstIssue?.code === 'unrecognized_keys') {
      return { status: 400, body: { error: 'unknown param' } }
    }
    return { status: 400, body: { error: firstZodIssueAsError(parsed.error) } }
  }
  const target = BigInt(parsed.data.buyAmount)
  const { buyAmount, ...rest } = query

  const reverseQuery = {
    ...rest,
    sellToken: query.buyToken!,
    buyToken: query.sellToken!,
    sellIsNative: query.buyIsNative!,
    buyIsNative: query.sellIsNative!,
    sellNetworkId: query.buyNetworkId!,
    buyNetworkId: query.sellNetworkId!,
    sellAmount: buyAmount!,
    quoteOnly: 'true',
  }
  // The estimate comes from the other providers first, so Squid's per-address
  // quote limit is kept for the forward quotes.
  let reverse = await runQuote(reverseQuery, { emitEvents: false, skip: ['squid'] })
  if (reverse.status !== 200) reverse = await runQuote(reverseQuery, { emitEvents: false })
  if (reverse.status !== 200) return reverse
  const estimate = readBuyAmount(reverse.body)
  if (estimate === null || estimate === 0n) return exactOutNotCovered()

  const slippageBps = BigInt(Math.max(0, Math.round(parsed.data.slippagePercentage * 100)))
  const feeBips = BigInt(readIntegratorFee()?.bips ?? 0)
  let sell = (estimate * (10000n + slippageBps + feeBips + EXACT_OUT_PAD_BPS)) / 10000n + 1n

  // Re-quotes stay on the provider that answered first, so one request
  // never walks the whole chain more than once.
  let pinned: SwapProvider | undefined
  for (let attempt = 0; attempt < EXACT_OUT_MAX_ATTEMPTS; attempt++) {
    const forward = { ...rest, sellAmount: sell.toString() }
    let out = await runQuote(forward, { emitEvents: false, only: pinned })
    if (out.status !== 200 && pinned) {
      // The pinned provider stopped answering (e.g. Squid's rate limit):
      // the rest of the chain takes over, pinned to whoever answers.
      out = await runQuote(forward, { emitEvents: false, skip: [pinned] })
      pinned = undefined
    }
    if (out.status !== 200) return out
    const guaranteed = readGuaranteedBuyAmount(out.body)
    if (guaranteed === null || guaranteed === 0n) return exactOutNotCovered()
    const body = out.body as {
      unvalidatedSwapTransaction?: { buyAmount?: string }
      details?: Record<string, unknown>
    }
    pinned ??= body.details?.swapProvider as SwapProvider | undefined
    if (guaranteed >= target) {
      logStatsigEvent({
        walletAddress: parsed.data.userAddress,
        event: 'swap_quote_returned',
        value: body.unvalidatedSwapTransaction?.buyAmount ?? '0',
        metadata: {
          provider: pinned ?? 'unknown',
          sellToken: parsed.data.sellToken,
          buyToken: parsed.data.buyToken,
          sellAmount: sell.toString(),
          quoteOnly: parsed.data.quoteOnly,
          cached: 'false',
          exactOut: 'true',
        },
      })
      return {
        status: 200,
        body: { ...body, details: { ...body.details, requestedBuyAmount: target.toString() } },
      }
    }
    sell = (sell * target * (10000n + EXACT_OUT_PAD_BPS)) / (guaranteed * 10000n) + 1n
  }
  return exactOutNotCovered()
}

function sizeBucket(usd: number | null): string {
  if (usd === null) return 'unknown'
  if (usd < 10) return 'lt10'
  if (usd < 50) return '10_50'
  if (usd < 150) return '50_150'
  if (usd < 500) return '150_500'
  return 'gt500'
}

const REASON_LABELS = new Set(['amount_too_large', 'loss_too_large', 'no_price', 'provider_failure'])

function countRefusal(query: Record<string, string>, outcome: QuoteOutcome): void {
  const reason = (outcome.body as { reason_detail?: unknown } | null)?.reason_detail
  if (typeof reason !== 'string' || !REASON_LABELS.has(reason)) return
  const exactOut = typeof query.buyAmount === 'string'
  const token = exactOut ? query.buyToken : query.sellToken
  const amount = exactOut ? query.buyAmount : query.sellAmount
  const usd =
    typeof token === 'string' && typeof amount === 'string' && /^\d{1,78}$/.test(amount)
      ? approxUsd(token, BigInt(amount))
      : null
  swapQuoteRefusalsTotal.inc({ reason_detail: reason, size_bucket: sizeBucket(usd) })
}

router.get('/api/swap/quote', async (req: Request, res: Response) => {
  const query = req.query as Record<string, string>
  const outcome = hasTwoStepParams(query)
    ? await runTwoStepQuote(query, { chainEnabled: swapChainEnabled(), runQuote })
    : query.buyAmount !== undefined
      ? await runExactOutQuote(query)
      : await runQuote(query)
  if (outcome.retryAfter) res.setHeader('Retry-After', outcome.retryAfter)
  countRefusal(query, outcome)
  const body = outcome.status === 200 && swapChainEnabled() ? withImpactBps(outcome.body) : outcome.body
  return res.status(outcome.status).json(body)
})

// Enriched-error envelope builder. Pure function so it can be unit tested
// independently of the whole swap handler. Emitted only on the failure
// path (successful quotes never reach this code); returned body carries
// stable fields the wallet renderer keys off:
//   - `error`: machine-parseable code ('squid_unavailable' | 'squid_rate_limited')
//   - `message`: english fallback for older wallets that render `error` verbatim
//   - `route`: the pair the request tried (e.g. "USDT->COPm")
//   - `fallback_hint`: alternative pair the wallet can suggest to the user
//     that has a V4 fallback (only USDT<->COPm today; null for other pairs)
//   - `retry_after_seconds`: null when the upstream did not send Retry-After
function buildSwapErrorEnvelope(input: {
  status: number
  retryAfter: string | undefined
  sellToken: string
  buyToken: string
  providersTried?: SwapProvider[] | null
  priceImpactRejections?: readonly PriceImpactRejection[]
  providerFailed?: boolean
}): {
  httpStatus: number
  retryAfterSeconds: number | null
  body: Record<string, unknown>
} {
  const isRateLimit = input.status === 429
  const routeLabel = pairLabel(input.sellToken, input.buyToken)
  const fallbackHint = suggestFallbackPair(input.sellToken, input.buyToken)
  const retryAfterSeconds = parseRetryAfterSeconds(input.retryAfter)
  return {
    httpStatus: isRateLimit ? 429 : 502,
    retryAfterSeconds,
    body: {
      // Kept as is for wallets in stores; price-impact refusals are told
      // apart by `reason`.
      error: isRateLimit ? 'squid_rate_limited' : 'squid_unavailable',
      message: isRateLimit
        ? 'rate limited by squid, retry'
        : 'squid upstream unavailable',
      route: routeLabel,
      fallback_hint: fallbackHint,
      retry_after_seconds: retryAfterSeconds,
      ...(input.providersTried
        ? { code: 'swap_unavailable', providers_tried: input.providersTried }
        : {}),
      reason_detail: refusalReason(input.priceImpactRejections, isRateLimit || input.providerFailed === true),
      ...priceImpactFields(input.priceImpactRejections),
    },
  }
}

// Cross-check the ONLY pair TuCop currently has V4 fallback for
// (USDT<->COPm) and suggest it as an alternative when the requested pair
// is broken AND involves COPm. Any other pair returns null (no viable
// same-side alternative in the current AMM landscape on Celo). The
// wallet renderer decides whether to show the hint to the user.
// Single source of truth for the tokens the pair-label + fallback-hint
// helpers know about. Keys are lowercased addresses; values are the
// wallet-facing symbols. Any address not in this map is treated as
// unknown (never truncated in wire output).
const KNOWN_TOKEN_SYMBOLS: Readonly<Record<string, string>> = {
  '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e': 'USDT',
  '0xceba9300f2b948710d2653dd7b07f33a8b32118c': 'USDC',
  '0x765de816845861e75a25fca122bb6898b8b1282a': 'USDm',
  '0x8a567e2ae79ca692bd748ab832081c45de4041ea': 'COPm',
  '0x471ece3750da237f93b8e339c536989b8978a438': 'CELO',
}

function suggestFallbackPair(sellToken: string, buyToken: string): string | null {
  const sell = sellToken.toLowerCase()
  const buy = buyToken.toLowerCase()
  const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
  const USDC = '0xceba9300f2b948710d2653dd7b07f33a8b32118c'
  const USDM = '0x765de816845861e75a25fca122bb6898b8b1282a'
  const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
  // Requested pair already has V4 fallback: no hint (V4 would have
  // rescued if it had a valid quote).
  if ((sell === USDT && buy === COPM) || (sell === COPM && buy === USDT)) {
    return null
  }
  // COPm to/from USDC or USDm: suggest USDT as the V4-covered leg.
  if (
    (buy === COPM && (sell === USDC || sell === USDM)) ||
    (sell === COPM && (buy === USDC || buy === USDM))
  ) {
    return 'USDT'
  }
  return null
}

// The rejected route that would give the user the most.
function bestRejection(rejections: readonly PriceImpactRejection[]): PriceImpactRejection {
  const measured = rejections.filter((r) => r.guaranteedBuyAmount !== null)
  if (measured.length === 0) return rejections.find((r) => r.impactBps !== null) ?? rejections[0]!
  return measured.reduce((a, b) => (b.guaranteedBuyAmount! > a.guaranteedBuyAmount! ? b : a))
}

function refusalReason(
  rejections: readonly PriceImpactRejection[] | undefined,
  providerFailed: boolean,
): RefusalReason | 'no_price' | 'provider_failure' {
  const measured = (rejections ?? []).filter((r) => r.impactBps !== null)
  if (measured.length > 0) return bestRejection(measured).reason
  return providerFailed ? 'provider_failure' : 'no_price'
}

// Present only when a route we measured was refused for price impact. Squid
// refuses even tiny amounts with its "price impact" message when it has no
// liquidity, so its refusal alone says nothing about size.
function priceImpactFields(rejections: readonly PriceImpactRejection[] | undefined): Record<string, unknown> {
  if (!rejections || !rejections.some((r) => r.impactBps !== null)) return {}
  const estimates = rejections
    .map((r) => r.maxSellAmountEstimate)
    .filter((v): v is bigint => v !== null && v > 0n)
  const best = estimates.length > 0 ? estimates.reduce((a, b) => (a > b ? a : b)) : null
  const measured = rejections.find((r) => r.impactBps !== null)
  const top = bestRejection(rejections)
  return {
    reason: 'price_impact_too_high',
    price_impact: {
      max_bps: (measured ?? rejections[0]!).maxBps,
      impact_bps: top.impactBps,
      total_loss_bps: top.totalLossBps,
      off_market_bps: top.offMarketBps ?? null,
      reference: top.totalLossBps !== null ? top.reference : null,
      guaranteed_buy_amount: top.guaranteedBuyAmount === null ? null : top.guaranteedBuyAmount.toString(),
      provider: top.provider,
      rejected: rejections.map((r) => ({
        provider: r.provider,
        impact_bps: r.impactBps,
        max_bps: r.maxBps,
        ...(r.offMarketBps !== null ? { off_market_bps: r.offMarketBps } : {}),
      })),
      max_sell_amount_estimate: best === null ? null : best.toString(),
    },
  }
}

function pairLabel(sellToken: string, buyToken: string): string {
  const label = (t: string): string => {
    const symbol = KNOWN_TOKEN_SYMBOLS[t.toLowerCase()]
    // Return 'unknown' (not a truncated address) if the token is off the
    // known list. A partial 0x-prefix in a client-visible field would
    // violate the wire invariant and give the wallet nothing to render.
    return symbol ?? 'unknown'
  }
  return `${label(sellToken)}->${label(buyToken)}`
}

// Parse HTTP Retry-After header value. Squid sends either delta-seconds
// (integer) or HTTP-date; only the integer form is common in practice.
// Returns null when the header is absent or unparseable. Bounds match
// spec: 0..3600 inclusive (0 = "retry now" is a meaningful hint we pass
// through; 3600 is the documented upper bound).
function parseRetryAfterSeconds(raw: string | undefined): number | null {
  if (!raw) return null
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 0 && n <= 3600) return Math.floor(n)
  return null
}

// Structured shadow log emitted at WARN level (INFO is noop'd in prod, see
// logger.ts). One line per USDT<->COPm quote request when the fallback flag
// is on. Enables historical analysis of the gap Squid vs Uniswap V4 before
// Fase 2 activates real routing based on best amountOut.
function logQuoteComparison(input: {
  squidBuyAmount: string | null
  squidError: string | null
  uniswapResult: { amountOut: bigint; gasEstimate: bigint } | null | Error
  direction: UniswapV4Direction
  sellAmount: string
  userAddress: string
  quoteOnly: boolean
}): void {
  const uniswap = input.uniswapResult
  const uniswapAmountOut =
    uniswap && !(uniswap instanceof Error) ? uniswap.amountOut.toString() : null
  const uniswapError =
    uniswap instanceof Error ? uniswap.message.slice(0, 200) : null
  // "Winner" is Uniswap iff we have both quotes AND uniswap > squid, or if
  // Squid failed and Uniswap has a quote. Left null when we cannot compare.
  let winner: 'squid' | 'uniswap_v4' | 'neither' | null = null
  if (input.squidBuyAmount && uniswapAmountOut) {
    winner =
      BigInt(uniswapAmountOut) > BigInt(input.squidBuyAmount)
        ? 'uniswap_v4'
        : 'squid'
  } else if (input.squidError && uniswapAmountOut) {
    winner = 'uniswap_v4'
  } else if (input.squidBuyAmount && !uniswapAmountOut) {
    winner = 'squid'
  } else {
    winner = 'neither'
  }
  log.warn(
    JSON.stringify({
      event: 'swap_quote_comparison',
      direction: input.direction,
      sellAmount: input.sellAmount,
      squidBuyAmount: input.squidBuyAmount,
      squidError: input.squidError,
      uniswapAmountOut,
      uniswapError,
      uniswapGasEstimate:
        uniswap && !(uniswap instanceof Error)
          ? uniswap.gasEstimate.toString()
          : null,
      winner,
      userAddress: input.userAddress,
      quoteOnly: input.quoteOnly,
    }),
  )
}

// The POST /api/swap/build-tx endpoint (Fase 2 Uniswap V4 executor) lives
// in its own module to keep this file focused on the Squid + V4 quote
// path. Mounted as a sub-router so `import router from './swap'` still
// serves both endpoints.
router.use(buildTxRouter)

export default router
