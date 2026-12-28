// Wallet spec: `tasks/specs/wallet-consumer-spec.md` section "Uniswap V4
// fallback" documents the wallet-side integration for the Permit2 signing +
// UniversalRouter execute flow this module powers.
//
// Uniswap V4 execute-side helpers for the USDT<->COPm pair. Complements
// `uniswapV4.ts` (Quoter, pool descriptor, direction detection) with the
// Permit2 signing flow + UniversalRouter calldata builder.
//
// Wire flow (walletbackend):
//
//   1. Wallet calls GET /api/swap/quote for USDT<->COPm.
//   2. When SWAP_FALLBACK_UNISWAP_V4_ACTIVE=true AND Uniswap wins price OR
//      Squid returns an upstream error, the response carries
//      `swapProvider: "uniswap-v4"` plus a `permit2` field containing:
//        - the EIP-712 typed data to sign (Permit2.PermitSingle)
//        - the fresh nonce and expiration values the backend read from
//          Permit2 for this (user, token, UniversalRouter) triple.
//      Wallet signs via eth_signTypedData_v4.
//   3. Wallet POSTs the signature back to /api/swap/build-tx along with the
//      original quote params. Backend re-validates + constructs the final
//      UniversalRouter.execute() calldata with the user's signature spliced
//      in server-side, returns `{ to, data, value }`.
//   4. Wallet submits eth_sendTransaction with the returned tx object.
//
// This module ONLY builds calldata + typed data. Endpoint wiring is in
// src/routes/swap.ts. Everything gated behind SWAP_FALLBACK_UNISWAP_V4_ACTIVE.
//
// Contract addresses verified against:
//   - Uniswap SDK addresses.ts (github.com/Uniswap/sdks) 2026-08-09
//   - Uniswap universal-router deploy-addresses/celo.json 2026-08-09
//   - Celoscan source verification for the v2.1.1 router on Celo
// Command + Action byte values verified against the same v2.1.1 UniversalRouter
// source on Celoscan (Commands.sol, V4Router.sol, Actions.sol).

import { delegationOf, type WalletDelegation } from './batchExecutor'
import {
  encodeAbiParameters,
  encodeFunctionData,
  hexToBytes,
  isHex,
  recoverTypedDataAddress,
  type PublicClient,
} from 'viem'
import { getSharedCeloFallbackExecutor } from './celoRpcFallback'
import { createLogger } from './logger'
import { POOL_USDT_COPM, type UniswapV4Direction } from './uniswapV4'
import { hashWalletAddress } from './pii'

const log = createLogger('lib:uniswap-v4-executor')

// UniversalRouter v2.1.1 with V4_SWAP support, deployed on Celo mainnet.
// The older `0x643770...` on Celo is v1.2 (no V4). Verified as
// `UniversalRouterV2_1_1` in Uniswap's `universal-router` deploy-addresses.
export const UNIVERSAL_ROUTER_ADDRESS =
  '0x8b844f885672f333bc0042cb669255f93a4c1e6b' as `0x${string}`

// Canonical Permit2 deployment. Same address on every EVM chain (CREATE2).
export const PERMIT2_ADDRESS =
  '0x000000000022d473030f116ddee9f6b43ac78ba3' as `0x${string}`

// Celo chain id, needed for the EIP-712 domain.
export const CELO_CHAIN_ID = 42220

// UniversalRouter command bytes (from Commands.sol on v2.1.1 source).
const CMD_PERMIT2_PERMIT = 0x0a
const CMD_V4_SWAP = 0x10

// V4 Router action bytes (from v4-periphery Actions.sol).
const ACT_SWAP_EXACT_IN_SINGLE = 0x06
const ACT_SETTLE_ALL = 0x0c
const ACT_TAKE_ALL = 0x0f
const ACT_TAKE_PORTION = 0x10

export interface IntegratorFee {
  address: `0x${string}`
  recipient: `0x${string}`
  percentage: number
  bips: number
}

// The one reading of the integrator fee env, shared by the quote (Squid
// collectFees and the fee shown) and the V4 calldata, so the fee charged is
// always the fee shown. Any missing or out-of-range value means no fee
// anywhere. Percentage uses the Squid convention ("0.5" = 0.5% = 50 bips).
export function readIntegratorFee(): IntegratorFee | null {
  if (process.env.ENABLE_SQUID_INTEGRATOR_FEES !== 'true') return null
  const address = process.env.SQUID_INTEGRATOR_FEE_ADDRESS
  if (!address || !isHex(address) || address.length !== 42) return null
  const raw = process.env.SQUID_INTEGRATOR_FEE_PERCENTAGE
  const percentage = raw ? Number(raw) : NaN
  if (!Number.isFinite(percentage) || percentage <= 0) return null
  const bips = Math.round(percentage * 100)
  if (bips < 1 || bips > 500) return null
  return {
    address: address as `0x${string}`,
    recipient: address.toLowerCase() as `0x${string}`,
    percentage,
    bips,
  }
}

// -----------------------------------------------------------------------
// Permit2 allowance read
// -----------------------------------------------------------------------

export interface Permit2AllowanceInfo {
  // Existing remaining allowance amount (uint160). If > sellAmount and not
  // expired, the wallet does NOT need to sign a new permit; the swap can
  // proceed with just SETTLE_ALL. The backend still returns typed data so
  // the wallet has the option; wallets can skip signing when they detect
  // sufficient existing allowance.
  amount: bigint
  // Unix seconds when the existing allowance expires (uint48). Zero when
  // no allowance exists.
  expiration: number
  // The nonce the user should include in their next PermitSingle signature
  // (uint48). Increments after every successful PERMIT2_PERMIT call.
  nonce: number
}

const PERMIT2_ALLOWANCE_ABI = [
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'user', type: 'address' },
      { name: 'token', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [
      { name: 'amount', type: 'uint160' },
      { name: 'expiration', type: 'uint48' },
      { name: 'nonce', type: 'uint48' },
    ],
  },
] as const

export async function getPermit2AllowanceInfo(
  user: `0x${string}`,
  token: `0x${string}`,
  spender: `0x${string}` = UNIVERSAL_ROUTER_ADDRESS,
): Promise<Permit2AllowanceInfo> {
  const executor = getSharedCeloFallbackExecutor()
  const [amount, expiration, nonce] = await executor.withFallback(
    'permit2:allowance',
    async (client: PublicClient) => {
      const result = (await client.readContract({
        address: PERMIT2_ADDRESS,
        abi: PERMIT2_ALLOWANCE_ABI,
        functionName: 'allowance',
        args: [user, token, spender],
      })) as readonly [bigint, number, number]
      return result
    },
  )
  return { amount, expiration, nonce }
}

// -----------------------------------------------------------------------
// EIP-712 typed data for Permit2.PermitSingle
// -----------------------------------------------------------------------

// Match the EIP-712 shape defined in permit2/src/interfaces/IAllowanceTransfer.sol
// and permit2/src/libraries/PermitHash.sol. The wallet must sign this exact
// structure via eth_signTypedData_v4.
export interface Permit2TypedData {
  domain: {
    name: 'Permit2'
    chainId: number
    verifyingContract: `0x${string}`
  }
  types: {
    PermitDetails: [
      { name: 'token'; type: 'address' },
      { name: 'amount'; type: 'uint160' },
      { name: 'expiration'; type: 'uint48' },
      { name: 'nonce'; type: 'uint48' },
    ]
    PermitSingle: [
      { name: 'details'; type: 'PermitDetails' },
      { name: 'spender'; type: 'address' },
      { name: 'sigDeadline'; type: 'uint256' },
    ]
  }
  primaryType: 'PermitSingle'
  message: {
    details: {
      token: `0x${string}`
      amount: string // uint160 stringified
      expiration: number
      nonce: number
    }
    spender: `0x${string}`
    sigDeadline: string // uint256 stringified
  }
}

export interface BuildPermitTypedDataInput {
  token: `0x${string}`
  amount: bigint
  expiration: number
  nonce: number
  sigDeadline: bigint
  spender?: `0x${string}` // defaults to UniversalRouter
  chainId?: number // defaults to Celo mainnet
}

export function buildPermit2TypedData(
  input: BuildPermitTypedDataInput,
): Permit2TypedData {
  const spender = input.spender ?? UNIVERSAL_ROUTER_ADDRESS
  const chainId = input.chainId ?? CELO_CHAIN_ID
  return {
    domain: {
      name: 'Permit2',
      chainId,
      verifyingContract: PERMIT2_ADDRESS,
    },
    types: {
      PermitDetails: [
        { name: 'token', type: 'address' },
        { name: 'amount', type: 'uint160' },
        { name: 'expiration', type: 'uint48' },
        { name: 'nonce', type: 'uint48' },
      ],
      PermitSingle: [
        { name: 'details', type: 'PermitDetails' },
        { name: 'spender', type: 'address' },
        { name: 'sigDeadline', type: 'uint256' },
      ],
    },
    primaryType: 'PermitSingle',
    message: {
      details: {
        token: input.token,
        amount: input.amount.toString(),
        expiration: input.expiration,
        nonce: input.nonce,
      },
      spender,
      sigDeadline: input.sigDeadline.toString(),
    },
  }
}

// Address that signed a Permit2 PermitSingle for the Universal Router, or
// null when the signature does not recover. build-tx compares it with the
// body's userAddress: Permit2 checks the signer against the payer on-chain,
// but the recipient comes from the body, so a leaked permit could otherwise
// pay out to another address.
export async function recoverPermit2Signer(input: {
  token: `0x${string}`
  amount: bigint
  expiration: number
  nonce: number
  sigDeadline: bigint
  signature: `0x${string}`
}): Promise<`0x${string}` | null> {
  try {
    return await recoverTypedDataAddress({
      domain: { name: 'Permit2', chainId: CELO_CHAIN_ID, verifyingContract: PERMIT2_ADDRESS },
      types: {
        PermitDetails: [
          { name: 'token', type: 'address' },
          { name: 'amount', type: 'uint160' },
          { name: 'expiration', type: 'uint48' },
          { name: 'nonce', type: 'uint48' },
        ],
        PermitSingle: [
          { name: 'details', type: 'PermitDetails' },
          { name: 'spender', type: 'address' },
          { name: 'sigDeadline', type: 'uint256' },
        ],
      },
      primaryType: 'PermitSingle',
      message: {
        details: {
          token: input.token,
          amount: input.amount,
          expiration: input.expiration,
          nonce: input.nonce,
        },
        spender: UNIVERSAL_ROUTER_ADDRESS,
        sigDeadline: input.sigDeadline,
      },
      signature: input.signature,
    })
  } catch {
    return null
  }
}

// -----------------------------------------------------------------------
// UniversalRouter.execute() calldata builder
// -----------------------------------------------------------------------

export interface BuildV4SwapCalldataInput {
  direction: UniswapV4Direction
  // Recipient of the output tokens (the user's wallet address).
  recipient: `0x${string}`
  // Exact amount of input token to sell (uint128 range).
  sellAmount: bigint
  // Minimum acceptable amount of output token AFTER the fee is deducted.
  // The pool-side slippage bound is set slightly higher to account for the
  // TAKE_PORTION fee, see body for the arithmetic.
  minBuyAmount: bigint
  // Unix seconds after which the UniversalRouter.execute() call reverts.
  deadline: bigint
  // Fully-signed PermitSingle. Backend takes what the wallet returned from
  // eth_signTypedData_v4 (65-byte r||s||v).
  permit2Signature: `0x${string}`
  // The exact PermitSingle values the wallet signed. Backend re-uses these
  // verbatim; any mismatch and Permit2 will revert.
  permitDetails: {
    token: `0x${string}`
    amount: bigint
    expiration: number
    nonce: number
  }
  permitSpender?: `0x${string}` // defaults to UniversalRouter
  permitSigDeadline: bigint
}

export interface BuiltSwapTx {
  to: `0x${string}`
  data: `0x${string}`
  value: bigint
}

// Packs a list of 1-byte commands into a single hex string ("bytes commands")
// consumed by UniversalRouter.execute.
function packCommands(bytes: readonly number[]): `0x${string}` {
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
  return `0x${hex}` as `0x${string}`
}

// Packs a list of 1-byte actions into "bytes actions" consumed by
// V4Router._executeActionsWithoutUnlock.
function packActions(bytes: readonly number[]): `0x${string}` {
  return packCommands(bytes)
}

// SWAP_EXACT_IN_SINGLE params for UniversalRouter v2.1.1 on Celo:
//   struct ExactInputSingleParams {
//     PoolKey poolKey;
//     bool zeroForOne;
//     uint128 amountIn;
//     uint128 amountOutMinimum;
//     uint256 minHopPriceX36;   // per-hop min price check; 0 disables
//     bytes hookData;
//   }
//
// Bug 4 (2026-08-10): the initial v0 encoding omitted `minHopPriceX36`,
// producing 320-byte params vs the 352-byte minimum the CalldataDecoder
// assembly checks (`if lt(params.length, 0x160)`). Layout mismatch caused
// the SWAP action to revert during decode with empty data, which bubbled
// up as `ExecutionFailed(index=1, reason=0x)` inside the BatchExecutor
// wrap. Fix: encode `minHopPriceX36: 0n` as the 5th field so params
// length hits 0x160 and every slot lines up with what V4Router expects.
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

// PermitDetails / PermitSingle ABI types (for the PERMIT2_PERMIT input).
const PERMIT_SINGLE_TYPE = {
  type: 'tuple',
  components: [
    {
      name: 'details',
      type: 'tuple',
      components: [
        { name: 'token', type: 'address' },
        { name: 'amount', type: 'uint160' },
        { name: 'expiration', type: 'uint48' },
        { name: 'nonce', type: 'uint48' },
      ],
    },
    { name: 'spender', type: 'address' },
    { name: 'sigDeadline', type: 'uint256' },
  ],
} as const

// UniversalRouter.execute(bytes commands, bytes[] inputs, uint256 deadline)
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

// Internal: builds the V4_SWAP command input (SWAP_EXACT_IN_SINGLE +
// SETTLE_ALL + TAKE_PORTION? + TAKE_ALL). Shared between the Permit2-sig
// path and the batchCalls path. Returns the encoded bytes suitable as
// UniversalRouter.execute()'s `inputs[]` entry for the V4_SWAP command.
function buildV4SwapInput(
  direction: UniswapV4Direction,
  sellAmount: bigint,
  minBuyAmount: bigint,
): `0x${string}` {
  const zeroForOne = direction === 'USDT_TO_COPM'
  const inputCurrency = zeroForOne
    ? POOL_USDT_COPM.currency0
    : POOL_USDT_COPM.currency1
  const outputCurrency = zeroForOne
    ? POOL_USDT_COPM.currency1
    : POOL_USDT_COPM.currency0
  const fee = readIntegratorFee()
  const collectFee = fee !== null
  const feeBips = fee?.bips ?? 0
  const feeRecipient = fee?.recipient ?? null

  const poolMinOut = collectFee
    ? (minBuyAmount * 10000n + (10000n - BigInt(feeBips) - 1n)) /
      (10000n - BigInt(feeBips))
    : minBuyAmount

  const MAX_U128 = (1n << 128n) - 1n
  if (sellAmount > MAX_U128) throw new Error('sellAmount exceeds uint128')
  if (poolMinOut > MAX_U128) throw new Error('poolMinOut exceeds uint128')

  const swapActions = collectFee
    ? [
        ACT_SWAP_EXACT_IN_SINGLE,
        ACT_SETTLE_ALL,
        ACT_TAKE_PORTION,
        ACT_TAKE_ALL,
      ]
    : [ACT_SWAP_EXACT_IN_SINGLE, ACT_SETTLE_ALL, ACT_TAKE_ALL]

  const swapExactInSingleParams = encodeAbiParameters(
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
        amountIn: sellAmount,
        amountOutMinimum: poolMinOut,
        // 0 disables the per-hop price check (we already have amountOutMinimum
        // as the slippage bound; minHopPriceX36 is redundant for single-hop).
        minHopPriceX36: 0n,
        hookData: '0x' as `0x${string}`,
      } as unknown as never,
    ],
  )
  const settleAllParams = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [inputCurrency, sellAmount],
  )
  const takeAllParams = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [outputCurrency, minBuyAmount],
  )
  const swapParams: `0x${string}`[] = collectFee
    ? [
        swapExactInSingleParams,
        settleAllParams,
        encodeAbiParameters(
          [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }],
          [outputCurrency, feeRecipient!, BigInt(feeBips)],
        ),
        takeAllParams,
      ]
    : [swapExactInSingleParams, settleAllParams, takeAllParams]

  return encodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes[]' }],
    [packActions(swapActions), swapParams],
  )
}

export interface Permit2PermitInput {
  details: { token: `0x${string}`; amount: bigint; expiration: number; nonce: number }
  spender: `0x${string}`
  sigDeadline: bigint
  signature: `0x${string}`
}

// Input of the Universal Router PERMIT2_PERMIT command:
// abi.encode(PermitSingle, bytes signature).
export function encodePermit2PermitInput(input: Permit2PermitInput): `0x${string}` {
  if (input.signature.length !== 132 || hexToBytes(input.signature).length !== 65) {
    throw new Error('permit2Signature is not 65 raw bytes')
  }
  return encodeAbiParameters(
    [PERMIT_SINGLE_TYPE, { type: 'bytes' }],
    [
      {
        details: {
          token: input.details.token,
          amount: input.details.amount,
          expiration: input.details.expiration,
          nonce: input.details.nonce,
        },
        spender: input.spender,
        sigDeadline: input.sigDeadline,
      } as unknown as never,
      input.signature,
    ],
  )
}

export function buildV4SwapCalldata(
  input: BuildV4SwapCalldataInput,
): BuiltSwapTx {
  if (input.permit2Signature.length !== 132) {
    // 0x + 65 bytes * 2 hex chars = 132
    throw new Error(
      `permit2Signature must be 65 bytes (0x + 130 hex), got ${input.permit2Signature.length} chars`,
    )
  }
  if (hexToBytes(input.permit2Signature).length !== 65) {
    throw new Error('permit2Signature is not 65 raw bytes')
  }

  const v4SwapInput = buildV4SwapInput(
    input.direction,
    input.sellAmount,
    input.minBuyAmount,
  )

  // -----------------------------------------------------------------------
  // Build PERMIT2_PERMIT input: abi.encode(PermitSingle, bytes signature)
  // -----------------------------------------------------------------------

  const permitInput = encodePermit2PermitInput({
    details: input.permitDetails,
    spender: input.permitSpender ?? UNIVERSAL_ROUTER_ADDRESS,
    sigDeadline: input.permitSigDeadline,
    signature: input.permit2Signature,
  })

  const commands = packCommands([CMD_PERMIT2_PERMIT, CMD_V4_SWAP])
  const data = encodeFunctionData({
    abi: EXECUTE_ABI,
    functionName: 'execute',
    args: [commands, [permitInput, v4SwapInput], input.deadline],
  })

  return { to: UNIVERSAL_ROUTER_ADDRESS, data, value: 0n }
}

// -----------------------------------------------------------------------
// EIP-7702 delegated flow: build the two calldatas the wallet's
// BatchExecutor will execute atomically (no Permit2 signature required)
// -----------------------------------------------------------------------

export interface BuildBatchedCallsInput {
  direction: UniswapV4Direction
  sellAmount: bigint
  minBuyAmount: bigint
  // Unix seconds; UniversalRouter.execute reverts after this.
  deadline: bigint
  // Permit2.approve expiration. Should be far enough that subsequent swaps
  // in the same batch cycle can reuse the allowance if the wallet chooses.
  approveExpiration: number
}

// -----------------------------------------------------------------------
// ERC20 allowance read + calldata builder (needed for EIP-7702 batchCalls
// path because Permit2.transferFrom internally calls ERC20 transferFrom,
// which requires the user's ERC20 allowance to Permit2 be sufficient).
// -----------------------------------------------------------------------

const ERC20_ALLOWANCE_ABI = [
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ name: 'remaining', type: 'uint256' }],
  },
] as const

const ERC20_APPROVE_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'value', type: 'uint256' },
    ],
    outputs: [{ name: 'success', type: 'bool' }],
  },
] as const

export async function getErc20Allowance(
  token: `0x${string}`,
  owner: `0x${string}`,
  spender: `0x${string}`,
): Promise<bigint> {
  const executor = getSharedCeloFallbackExecutor()
  return await executor.withFallback(
    'erc20:allowance',
    async (client: PublicClient) =>
      (await client.readContract({
        address: token,
        abi: ERC20_ALLOWANCE_ABI,
        functionName: 'allowance',
        args: [owner, spender],
      })) as bigint,
  )
}

export function buildErc20ApproveCalldata(
  spender: `0x${string}`,
  amount: bigint,
): `0x${string}` {
  return encodeFunctionData({
    abi: ERC20_APPROVE_ABI,
    functionName: 'approve',
    args: [spender, amount],
  })
}

// USDT-style tokens (Tether USD₮ on Celo included) reject a non-zero -> non-zero
// allowance change without a reset to zero in between. Given a current allowance
// and a target amount, returns the sequence of approve calls required to safely
// reach the target. Idempotent when current >= target (returns empty).
//   current >= target             -> []
//   current == 0                  -> [approve(spender, target)]
//   0 < current < target          -> [approve(spender, 0), approve(spender, target)]
export function buildSafeErc20ApproveCalls(
  token: `0x${string}`,
  spender: `0x${string}`,
  currentAllowance: bigint,
  targetAmount: bigint,
): BuiltSwapTx[] {
  if (currentAllowance >= targetAmount) return []
  const approveTarget: BuiltSwapTx = {
    to: token,
    data: buildErc20ApproveCalldata(spender, targetAmount),
    value: 0n,
  }
  if (currentAllowance === 0n) return [approveTarget]
  const resetToZero: BuiltSwapTx = {
    to: token,
    data: buildErc20ApproveCalldata(spender, 0n),
    value: 0n,
  }
  return [resetToZero, approveTarget]
}

// Builds calldata for `Permit2.approve(token, spender, amount, expiration)`.
// Used inside the BatchExecutor batch for EIP-7702 delegated wallets that
// cannot sign Permit2 typed data (BatchExecutor does not implement ERC1271).
// msg.sender inside the delegated context is the wallet EOA, so Permit2
// updates `allowance[wallet][token][UniversalRouter]` directly with no
// signature needed.
export function buildPermit2ApproveCalldata(
  token: `0x${string}`,
  spender: `0x${string}`,
  amount: bigint,
  expiration: number,
): `0x${string}` {
  const MAX_U160 = (1n << 160n) - 1n
  if (amount > MAX_U160) throw new Error('amount exceeds uint160')
  return encodeFunctionData({
    abi: [
      {
        type: 'function',
        name: 'approve',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'token', type: 'address' },
          { name: 'spender', type: 'address' },
          { name: 'amount', type: 'uint160' },
          { name: 'expiration', type: 'uint48' },
        ],
        outputs: [],
      },
    ] as const,
    functionName: 'approve',
    args: [token, spender, amount, expiration],
  })
}

// Builds the UniversalRouter.execute() calldata for a V4 swap WITHOUT the
// PERMIT2_PERMIT command. Callers (typically the /api/swap/quote handler
// on the EIP-7702 delegated path) are responsible for ensuring Permit2 has
// the required allowance to UniversalRouter beforehand (via a preceding
// Permit2.approve call inside the same BatchExecutor batch).
export function buildV4SwapCalldataNoPermit(
  input: BuildBatchedCallsInput,
): BuiltSwapTx {
  const v4SwapInput = buildV4SwapInput(
    input.direction,
    input.sellAmount,
    input.minBuyAmount,
  )
  const commands = packCommands([CMD_V4_SWAP])
  const data = encodeFunctionData({
    abi: EXECUTE_ABI,
    functionName: 'execute',
    args: [commands, [v4SwapInput], input.deadline],
  })
  return { to: UNIVERSAL_ROUTER_ADDRESS, data, value: 0n }
}

// High-level helper: builds both calldatas the wallet's BatchExecutor
// executes atomically for an EIP-7702 delegated user. First call ensures
// Permit2 has the allowance; second call performs the swap. Returns the
// pair in the exact order the batch must execute.
export interface BatchedSwapCalls {
  approve: BuiltSwapTx
  swap: BuiltSwapTx
}

export function buildEip7702BatchedSwapCalls(
  input: BuildBatchedCallsInput & { sellToken: `0x${string}` },
): BatchedSwapCalls {
  const approveData = buildPermit2ApproveCalldata(
    input.sellToken,
    UNIVERSAL_ROUTER_ADDRESS,
    input.sellAmount,
    input.approveExpiration,
  )
  const swap = buildV4SwapCalldataNoPermit(input)
  const approve: BuiltSwapTx = {
    to: PERMIT2_ADDRESS,
    data: approveData,
    value: 0n,
  }
  log.info(
    `built EIP-7702 batched calls direction=${input.direction} sell=${input.sellAmount.toString()} min=${input.minBuyAmount.toString()} deadline=${input.deadline.toString()}`,
  )
  return { approve, swap }
}

// -----------------------------------------------------------------------
// EIP-7702 delegation detection
// -----------------------------------------------------------------------

// Returns true when the given address has EIP-7702 delegation code
// (0xef01 prefix, 23 bytes total: 3-byte magic + 20-byte delegate address).
// Non-delegated EOAs return false (code.length == 0). Regular contracts
// also return false (their code doesn't start with the 0xef01 magic).
export async function isEip7702Delegated(
  address: `0x${string}`,
): Promise<boolean> {
  const executor = getSharedCeloFallbackExecutor()
  try {
    const code = await executor.withFallback(
      'eip7702:getCode',
      async (client: PublicClient) => client.getCode({ address }),
    )
    if (!code || code === '0x') return false
    // EIP-7702 delegation payload is exactly 23 bytes: `0xef01` + 1-byte
    // version + 20-byte delegate address. In practice observed on Celo as
    // `0xef0100 + 40-hex delegate`.
    return code.length === 48 && code.toLowerCase().startsWith('0xef0100')
  } catch (err) {
    log.warn(
      `isEip7702Delegated failed for ${hashWalletAddress(address)}, assuming NOT delegated: ${err instanceof Error ? err.message : String(err)}`,
    )
    return false
  }
}

// How the wallet is delegated today. A failed read counts as 'other', which
// nobody can activate or run a batch from.
export async function readWalletDelegation(address: `0x${string}`): Promise<WalletDelegation> {
  try {
    const code = await getSharedCeloFallbackExecutor().withFallback(
      'eip7702:getCode',
      async (client: PublicClient) => client.getCode({ address }),
    )
    return delegationOf(code)
  } catch (err) {
    log.warn(
      `readWalletDelegation failed for ${hashWalletAddress(address)}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return 'other'
  }
}
