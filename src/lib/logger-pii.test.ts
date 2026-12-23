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
