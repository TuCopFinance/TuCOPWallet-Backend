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
