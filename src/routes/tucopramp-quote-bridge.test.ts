import { bridgePayQuoteBody } from './tucopramp-quote-bridge'

const json = (v: unknown) => Buffer.from(JSON.stringify(v))

describe('bridgePayQuoteBody', () => {
  it('renames amount_cop on a pay quote, same value, same place', () => {
    const out = bridgePayQuoteBody(
      json({ product: 'pay', destination_id: 'dst_1', amount_cop: { amount: '50000', asset: 'COP' }, source_chain: 'celo' }),
    )
    expect(out?.toString()).toBe(
      JSON.stringify({
        product: 'pay',
        destination_id: 'dst_1',
        destination_amount: { amount: '50000', asset: 'COP' },
        source_chain: 'celo',
      }),
    )
  })

  it.each([
    ['a body that already has destination_amount', { product: 'pay', amount_cop: { amount: '1', asset: 'COP' }, destination_amount: { amount: '2', asset: 'COP' } }],
    ['a withdraw quote', { product: 'withdraw', amount_cop: { amount: '1', asset: 'COP' } }],
    ['a pay quote without amount_cop', { product: 'pay', destination_amount: { amount: '1', asset: 'COP' } }],
    ['an array', [{ product: 'pay', amount_cop: 1 }]],
  ])('leaves %s alone', (_name, body) => {
    expect(bridgePayQuoteBody(json(body))).toBeNull()
  })

  it('leaves an empty, oversized or non-JSON body alone', () => {
    expect(bridgePayQuoteBody(undefined)).toBeNull()
    expect(bridgePayQuoteBody(Buffer.alloc(0))).toBeNull()
    expect(bridgePayQuoteBody(Buffer.from('{not json'))).toBeNull()
    expect(bridgePayQuoteBody(json({ product: 'pay', amount_cop: { amount: '1', asset: 'COP' }, pad: 'x'.repeat(17_000) }))).toBeNull()
  })
})
