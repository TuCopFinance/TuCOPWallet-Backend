import { hashWalletAddress, pseudonymizeAddresses } from './pii'
import { createLogger } from './logger'

const WALLET = '0x1111111111111111111111111111111111111111'
const TX_HASH = '0x' + 'ab'.repeat(32)

describe('pseudonymizeAddresses', () => {
  it('replaces every address with its pseudonym, any case', () => {
    const upper = '0x' + 'A'.repeat(40)
    const out = pseudonymizeAddresses(`from=${WALLET} to=${upper}`)
    expect(out).toBe(`from=${hashWalletAddress(WALLET)} to=${hashWalletAddress(upper)}`)
  })

  it('leaves tx hashes and shorter hex alone', () => {
    const text = `hash=${TX_HASH} selector=0x12345678`
    expect(pseudonymizeAddresses(text)).toBe(text)
  })
})

describe('logger address scrub', () => {
  it('pseudonymises addresses in strings and errors before writing', () => {
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const log = createLogger('scrub-test')
      log.warn(`call failed for ${WALLET}`, new Error(`args: [${WALLET}]`) as unknown)
      const written = spy.mock.calls.flat().map(String).join(' ')
      expect(written).not.toContain(WALLET)
      expect(written).toContain(hashWalletAddress(WALLET) as string)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('logger scrub of data args', () => {
  function written(spy: jest.SpyInstance): string {
    return spy.mock.calls.flat().map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
  }

  it('pseudonymises addresses inside objects, arrays, keys and the 0X spelling', () => {
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const upper = '0X' + 'B'.repeat(40)
      const log = createLogger('scrub-test') as unknown as { warn: (...a: unknown[]) => void }
      log.warn('ctx', { wallet: WALLET, list: [{ to: upper }], [WALLET]: 1, nested: new Map([['k', WALLET]]) })
      log.warn(`seen ${upper}`)
      const out = written(spy)
      expect(out).not.toContain(WALLET)
      expect(out).not.toMatch(/0X[bB]{40}/)
      expect(out).toContain(hashWalletAddress(WALLET) as string)
      expect(out).toContain(hashWalletAddress(upper) as string)
    } finally {
      spy.mockRestore()
    }
  })

  it("keeps an error's cause, scrubbed", () => {
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const log = createLogger('scrub-test')
      const err = new Error('outer', { cause: new Error(`inner for ${WALLET}`) })
      log.warn('failed', err as unknown)
      const out = written(spy)
      expect(out).toContain('Caused by: Error: inner for')
      expect(out).not.toContain(WALLET)
    } finally {
      spy.mockRestore()
    }
  })

  it('stops on cycles and deep nesting, and leaves the caller object untouched', () => {
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const log = createLogger('scrub-test')
      const loop: Record<string, unknown> = { wallet: WALLET }
      loop.self = loop
      let deep: Record<string, unknown> = { wallet: WALLET }
      for (let i = 0; i < 10; i++) deep = { next: deep }
      log.warn('loop', loop)
      log.warn('deep', deep)
      const out = written(spy)
      expect(out).toContain('[circular]')
      expect(out).toContain('[nested]')
      expect(out).not.toContain(WALLET)
      expect(loop.wallet).toBe(WALLET)
      spy.mockClear()
      const shared = { wallet: WALLET }
      log.warn('shared', { a: shared, b: shared })
      expect(written(spy)).not.toContain('[circular]')
    } finally {
      spy.mockRestore()
    }
  })

  it('never throws on a throwing getter or proxy, and never prints its error', () => {
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const log = createLogger('scrub-test') as unknown as { warn: (...a: unknown[]) => void }
      const getter = {
        ok: 1,
        get bad(): never {
          throw new Error(`boom ${WALLET}`)
        },
      }
      const trap = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error(`trap ${WALLET}`)
          },
        },
      )
      expect(() => log.warn('getter', getter, { inner: trap })).not.toThrow()
      const out = written(spy)
      expect(out).toContain('[unreadable]')
      expect(out).toContain('"ok":1')
      expect(out).not.toContain(WALLET)
    } finally {
      spy.mockRestore()
    }
  })
})
