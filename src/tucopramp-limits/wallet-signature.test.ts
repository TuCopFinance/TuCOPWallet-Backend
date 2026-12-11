import { privateKeyToAccount } from 'viem/accounts'
import { _resetNoncesForTests, verifyWalletRequest } from './wallet-signature'

const account = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const NOW = 1_765_000_000
const NONCE = 'b3f1c2d4e5a60718293a4b5c'

async function signed(opts: { path?: string; ts?: number; nonce?: string } = {}) {
  const ts = opts.ts ?? NOW
  const nonce = opts.nonce ?? NONCE
  const message = `TuCOPRamp:GET:${opts.path ?? '/client-limits'}:${account.address.toLowerCase()}:${ts}::${nonce}`
  const signature = await account.signMessage({ message })
  return {
    'X-Wallet-Address': account.address,
    'X-Wallet-Signature': signature,
    'X-Wallet-Timestamp': String(ts),
    'X-Wallet-Nonce': nonce,
  } as Record<string, string>
}

function verify(headers: Record<string, string>, nowSec = NOW) {
  return verifyWalletRequest({
    method: 'GET',
    path: '/client-limits',
    headers: (name) => headers[name],
    nowSec,
  })
}

beforeEach(() => {
  _resetNoncesForTests()
})

describe('verifyWalletRequest', () => {
  it('accepts a good signature and returns the lowercase wallet', async () => {
    expect(await verify(await signed())).toEqual({ ok: true, wallet: account.address.toLowerCase() })
  })

  it('rejects a signature over another path', async () => {
    expect(await verify(await signed({ path: '/p2p/orders' }))).toEqual({ ok: false, code: 'signature_invalid' })
  })

  it('rejects an expired timestamp', async () => {
    expect(await verify(await signed({ ts: NOW - 301 }))).toEqual({ ok: false, code: 'signature_expired' })
  })

  it('rejects a replayed nonce', async () => {
    const h = await signed()
    expect((await verify(h)).ok).toBe(true)
    expect(await verify(h)).toEqual({ ok: false, code: 'signature_replayed' })
  })

  it('accepts the same nonce again once it has aged out', async () => {
    const h = await signed()
    expect((await verify(h)).ok).toBe(true)
    const later = NOW + 601
    expect((await verify(await signed({ ts: later }), later)).ok).toBe(true)
  })

  it.each([
    ['missing address', { 'X-Wallet-Address': '' }],
    ['bad address', { 'X-Wallet-Address': '0x1234' }],
    ['bad signature', { 'X-Wallet-Signature': 'nothex' }],
    ['bad timestamp', { 'X-Wallet-Timestamp': '12a' }],
    ['short nonce', { 'X-Wallet-Nonce': 'abc' }],
  ])('rejects malformed headers: %s', async (_name, patch) => {
    const h = { ...(await signed()), ...patch }
    expect(await verify(h)).toEqual({ ok: false, code: 'signature_invalid' })
  })

  it('rejects a valid-looking signature from another key', async () => {
    const h = await signed()
    h['X-Wallet-Address'] = '0x000000000000000000000000000000000000dEaD'
    expect(await verify(h)).toEqual({ ok: false, code: 'signature_invalid' })
  })
})

describe('verifyWalletRequest with a body', () => {
  // The worked example of TuCOPRamp's P2P docs, computed with their throwaway key.
  const headers: Record<string, string> = {
    'X-Wallet-Address': '0xb1f73285afa3A32310C8942678583D4EE259Fa5B',
    'X-Wallet-Timestamp': '1794841200',
    'X-Wallet-Nonce': 'b3f1c2d4e5a60718293a4b5c6d7e8f90',
    'X-Wallet-Signature':
      '0x99afb602af157e6aa0fa908df25a9557b4528879adec63ff601393b893f2727708f8747507369a6013738e289dfe137b2e9f5238d2e5dfd06a5da8e1923030b91b',
  }
  const BODY_HASH = '7d31eff3d19f0e2ea9056ee70dedd618e4b39ba2bd2e9fa4b515df8dc87b1040'

  function verifyPost(bodyHash: string) {
    return verifyWalletRequest({
      method: 'POST',
      path: '/p2p/offramp/quote',
      headers: (name) => headers[name],
      bodyHash,
      nowSec: 1794841200,
    })
  }

  it('accepts the documented example', async () => {
    expect(await verifyPost(BODY_HASH)).toEqual({ ok: true, wallet: '0xb1f73285afa3a32310c8942678583d4ee259fa5b' })
  })

  it('rejects it with another body hash', async () => {
    expect(await verifyPost('0'.repeat(64))).toEqual({ ok: false, code: 'signature_invalid' })
  })
})
