import type { AbiFunction } from 'viem'
import { FN } from '../neeru-indexer/abi'

// View-function ABI fragments the hooks-api layer needs on top of what
// the indexer already declares in src/neeru-indexer/abi.ts. Function
// names come from env (see FN); output names are opaque and callers
// access results by index.

export const CATEGORY_READ_FN_ABI = {
  type: 'function',
  name: 'tranches',
  stateMutability: 'view',
  inputs: [{ name: '', type: 'uint8' }],
  outputs: [
    { name: 'r0', type: 'uint256' },
    { name: 'r1', type: 'uint256' },
    { name: 'r2', type: 'uint256' },
    { name: 'r3', type: 'uint256' },
  ],
} as const satisfies AbiFunction

export const READ_B_FN_ABI = {
  type: 'function',
  name: FN.b,
  stateMutability: 'view',
  inputs: [{ name: '', type: 'uint256' }],
  outputs: [{ name: '', type: 'uint256' }],
} as const satisfies AbiFunction

export const READ_C_FN_ABI = {
  type: 'function',
  name: FN.c,
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'uint256' }],
} as const satisfies AbiFunction

export const READ_D_FN_ABI = {
  type: 'function',
  name: FN.d,
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'bool' }],
} as const satisfies AbiFunction

export const READ_E_FN_ABI = {
  type: 'function',
  name: FN.e,
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'uint256' }],
} as const satisfies AbiFunction

export const READ_F_FN_ABI = {
  type: 'function',
  name: FN.f,
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'uint256' }],
} as const satisfies AbiFunction

export const READ_G_FN_ABI = {
  type: 'function',
  name: FN.g,
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'uint256' }],
} as const satisfies AbiFunction

export const READ_H_FN_ABI = {
  type: 'function',
  name: FN.h,
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'uint256' }],
} as const satisfies AbiFunction

export const HOOKS_READ_ABI = [
  CATEGORY_READ_FN_ABI,
  READ_B_FN_ABI,
  READ_C_FN_ABI,
  READ_D_FN_ABI,
  READ_E_FN_ABI,
  READ_F_FN_ABI,
  READ_G_FN_ABI,
  READ_H_FN_ABI,
] as const

// ERC20 view bits the deposit-token resolver needs. Minimal subset to
// avoid pulling viem's erc20Abi (which is permissive on outputs we don't
// consume).
export const ERC20_DECIMALS_FN_ABI = {
  type: 'function',
  name: 'decimals',
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'uint8' }],
} as const satisfies AbiFunction

export const ERC20_SYMBOL_FN_ABI = {
  type: 'function',
  name: 'symbol',
  stateMutability: 'view',
  inputs: [],
  outputs: [{ name: '', type: 'string' }],
} as const satisfies AbiFunction

export const ERC20_READ_ABI = [
  ERC20_DECIMALS_FN_ABI,
  ERC20_SYMBOL_FN_ABI,
] as const

// ERC20 allowance fragment used by the preflight to decide whether an
// approve tx must precede the main call.
export const ERC20_ALLOWANCE_FN_ABI = {
  type: 'function',
  name: 'allowance',
  stateMutability: 'view',
  inputs: [
    { name: '', type: 'address' },
    { name: '', type: 'address' },
  ],
  outputs: [{ name: '', type: 'uint256' }],
} as const satisfies AbiFunction

export const ERC20_ALLOWANCE_ABI = [ERC20_ALLOWANCE_FN_ABI] as const

// Nonpayable function fragments the trigger handlers encode for the
// wallet to sign. Input names are kept empty so viem accepts positional
// args without leaking field semantics into source.
export const WRITE_I_FN_ABI = {
  type: 'function',
  name: FN.i,
  stateMutability: 'nonpayable',
  inputs: [
    { name: '', type: 'uint256' },
    { name: '', type: 'uint8' },
  ],
  outputs: [],
} as const satisfies AbiFunction

export const WRITE_J_FN_ABI = {
  type: 'function',
  name: FN.j,
  stateMutability: 'nonpayable',
  inputs: [{ name: '', type: 'uint256' }],
  outputs: [],
} as const satisfies AbiFunction

export const WRITE_K_FN_ABI = {
  type: 'function',
  name: 'closePositionPrincipalOnly',
  stateMutability: 'nonpayable',
  inputs: [{ name: '', type: 'uint256' }],
  outputs: [],
} as const satisfies AbiFunction

export const ERC20_APPROVE_FN_ABI = {
  type: 'function',
  name: 'approve',
  stateMutability: 'nonpayable',
  inputs: [
    { name: '', type: 'address' },
    { name: '', type: 'uint256' },
  ],
  outputs: [{ name: '', type: 'bool' }],
} as const satisfies AbiFunction

export const ERC20_WRITE_ABI = [ERC20_APPROVE_FN_ABI] as const

export const HOOKS_WRITE_ABI = [
  WRITE_I_FN_ABI,
  WRITE_J_FN_ABI,
  WRITE_K_FN_ABI,
  ERC20_APPROVE_FN_ABI,
] as const
