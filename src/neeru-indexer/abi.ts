import type { AbiFunction } from 'viem'
import {
  env,
  readEnvAddress,
  readEnvFnName,
  readEnvTopic0,
  ZERO_ADDRESS,
  ZERO_TOPIC,
} from '../lib/env'

export const CONTRACT_ADDRESS = readEnvAddress('NEERU_CONTRACT_ADDRESS')

export const INDEXER_GENESIS_BLOCK = env.NEERU_INDEXER_GENESIS_BLOCK ?? 0n

export const EVENT_A_TOPIC0 = readEnvTopic0('NEERU_EVENT_A_TOPIC0')
export const EVENT_B_TOPIC0 = readEnvTopic0('NEERU_EVENT_B_TOPIC0')
export const EVENT_C_TOPIC0 = readEnvTopic0('NEERU_EVENT_C_TOPIC0')
export const EVENT_D_TOPIC0 = readEnvTopic0('NEERU_EVENT_D_TOPIC0')

export const EVENT_TOPIC0S = [
  EVENT_A_TOPIC0,
  EVENT_B_TOPIC0,
  EVENT_C_TOPIC0,
  EVENT_D_TOPIC0,
] as const

export const FN = {
  a: readEnvFnName('NEERU_FN_A'),
  b: readEnvFnName('NEERU_FN_B'),
  c: readEnvFnName('NEERU_FN_C'),
  d: readEnvFnName('NEERU_FN_D'),
  e: readEnvFnName('NEERU_FN_E'),
  f: readEnvFnName('NEERU_FN_F'),
  g: readEnvFnName('NEERU_FN_G'),
  h: readEnvFnName('NEERU_FN_H'),
  i: readEnvFnName('NEERU_FN_I'),
  j: readEnvFnName('NEERU_FN_J'),
} as const

export type FnKey = keyof typeof FN

export function missingFnEnv(keys: readonly FnKey[]): string[] {
  return keys
    .filter((k) => FN[k] === '')
    .map((k) => `NEERU_FN_${k.toUpperCase()}`)
}

export const ROW_READ_FN_ABI = {
  type: 'function',
  name: FN.a,
  stateMutability: 'view',
  inputs: [{ name: '', type: 'uint256' }],
  outputs: [
    { name: 'r0', type: 'address' },
    { name: 'r1', type: 'uint8' },
    { name: 'r2', type: 'bool' },
    { name: 'r3', type: 'uint256' },
    { name: 'r4', type: 'uint256' },
    { name: 'r5', type: 'uint256' },
    { name: 'r6', type: 'uint256' },
    { name: 'r7', type: 'uint256' },
  ],
} as const satisfies AbiFunction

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

export const READ_ABI = [ROW_READ_FN_ABI, CATEGORY_READ_FN_ABI] as const

export function assertIndexerConfig(): void {
  if (CONTRACT_ADDRESS === ZERO_ADDRESS) {
    throw new Error('NEERU_CONTRACT_ADDRESS not set')
  }
  if (INDEXER_GENESIS_BLOCK === 0n) {
    throw new Error('NEERU_INDEXER_GENESIS_BLOCK not set')
  }
  if (FN.a === '') {
    throw new Error('NEERU_FN_A not set')
  }
  const required: ReadonlyArray<readonly [string, `0x${string}`]> = [
    ['NEERU_EVENT_A_TOPIC0', EVENT_A_TOPIC0],
    ['NEERU_EVENT_B_TOPIC0', EVENT_B_TOPIC0],
    ['NEERU_EVENT_C_TOPIC0', EVENT_C_TOPIC0],
    ['NEERU_EVENT_D_TOPIC0', EVENT_D_TOPIC0],
  ]
  for (const [name, value] of required) {
    if (value === ZERO_TOPIC) {
      throw new Error(`${name} not set`)
    }
  }
}
