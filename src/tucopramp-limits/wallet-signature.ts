import { verifyMessage } from 'viem'

// Same canonical message and headers TuCOPRamp verifies on P2P calls, so the
// wallet signs GET /client-limits with the code it already uses for /p2p.
// The signed path is the one after /api/tucopramp, like every P2P call.
const TTL_SECONDS = 300
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const SIGNATURE_RE = /^0x[0-9a-fA-F]+$/

// Spent nonces, per wallet, kept twice the window like upstream does. In
// memory: the backend runs as one instance, and the worst a replay inside the
// window can do here is read the same limits again.
const spent = new Map<string, number>()

export function _resetNoncesForTests(): void {
  spent.clear()
}

function sweep(nowSec: number): void {
  for (const [k, exp] of spent) if (exp <= nowSec) spent.delete(k)
}

export type WalletAuthResult =
  | { ok: true; wallet: string }
  | { ok: false; code: 'signature_invalid' | 'signature_expired' | 'signature_replayed' }

export async function verifyWalletRequest(args: {
  method: string
  path: string
  headers: (name: string) => string | undefined
  // Lower-case hex SHA-256 of the body for POST, PATCH and PUT; empty for GET.
  bodyHash?: string
  nowSec?: number
}): Promise<WalletAuthResult> {
  const nowSec = args.nowSec ?? Math.floor(Date.now() / 1000)
  const address = args.headers('X-Wallet-Address')?.trim()
  const signature = args.headers('X-Wallet-Signature')?.trim()
  const timestampRaw = args.headers('X-Wallet-Timestamp')?.trim()
  const nonce = args.headers('X-Wallet-Nonce')?.trim()
  if (
    !address ||
    !ADDRESS_RE.test(address) ||
    !signature ||
    !SIGNATURE_RE.test(signature) ||
    !timestampRaw ||
    !/^\d+$/.test(timestampRaw) ||
    !nonce ||
    !NONCE_RE.test(nonce)
  ) {
    return { ok: false, code: 'signature_invalid' }
  }
  const timestamp = Number(timestampRaw)
  if (Math.abs(nowSec - timestamp) > TTL_SECONDS) return { ok: false, code: 'signature_expired' }

  const wallet = address.toLowerCase()
  const message = `TuCOPRamp:${args.method.toUpperCase()}:${args.path}:${wallet}:${timestamp}:${args.bodyHash ?? ''}:${nonce}`
  let valid = false
  try {
    valid = await verifyMessage({
      address: address as `0x${string}`,
      message,
      signature: signature as `0x${string}`,
    })
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, code: 'signature_invalid' }

  sweep(nowSec)
  const key = `${wallet}:${nonce}`
  if (spent.has(key)) return { ok: false, code: 'signature_replayed' }
  spent.set(key, nowSec + 2 * TTL_SECONDS)
  return { ok: true, wallet }
}
