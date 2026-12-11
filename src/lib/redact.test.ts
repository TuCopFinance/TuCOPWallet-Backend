import { redactUrl, scrubDeep, scrubString } from './redact'

const ADDR = '0x1234567890abcdef1234567890abcdef12345678'

describe('redactUrl', () => {
  it('drops the query string and masks key-like path segments', () => {
    expect(redactUrl('https://celo-mainnet.g.alchemy.com/v2/AbCdEf1234567890XyZ')).toBe(
      'https://celo-mainnet.g.alchemy.com/v2/<redacted>',
    )
    expect(redactUrl('https://api.example.com/logs?apikey=secret&address=1')).toBe(
      'https://api.example.com/logs?<redacted>',
    )
  })

  it('keeps plain hosts readable', () => {
    expect(redactUrl('https://forno.celo.org')).toBe('https://forno.celo.org')
    expect(redactUrl('https://forno.celo.org/')).toBe('https://forno.celo.org')
  })

  it('removes userinfo credentials', () => {
    expect(redactUrl('https://user:pass@rpc.example.com/x')).toBe('https://rpc.example.com/x')
  })
})

describe('scrubString', () => {
  it('redacts URLs, addresses and secret params inside free text', () => {
    const input = `HTTP request failed. URL: https://rpc.example.com/key/AbCdEf1234567890XyZ?x=1 from ${ADDR} apikey=abc123`
    const out = scrubString(input)
    expect(out).not.toContain('AbCdEf1234567890XyZ')
    expect(out).not.toContain(ADDR)
    expect(out).not.toContain('abc123')
    expect(out).toContain('https://rpc.example.com/key/<redacted>?<redacted>')
    expect(out).toContain('0x<address>')
  })

  it('leaves 32-byte hashes alone', () => {
    const hash = `0x${'ab'.repeat(32)}`
    expect(scrubString(`tx ${hash}`)).toBe(`tx ${hash}`)
  })
})

describe('scrubDeep', () => {
  it('walks nested objects and arrays', () => {
    const out = scrubDeep({ a: [`addr ${ADDR}`], b: { url: 'https://x.test/p?token=t' }, n: 1 })
    expect(out).toEqual({
      a: ['addr 0x<address>'],
      b: { url: 'https://x.test/p?<redacted>' },
      n: 1,
    })
  })
})
