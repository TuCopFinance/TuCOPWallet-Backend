import { decodeAbiParameters, decodeFunctionData } from 'viem'
import { buildMixedSwapCalldata, getMixedRoute } from './uniswapMixed'
import { encodeV3Path } from './uniswapV3'

const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const USDC = '0xceba9300f2b948710d2653dd7b07f33a8b32118c'
const USDM = '0x765de816845861e75a25fca122bb6898b8b1282a'
const XAUT0 = '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const USER = '0x3333333333333333333333333333333333333333' as `0x${string}`
const COLLECTOR = '0x4444444444444444444444444444444444444444' as `0x${string}`
const THIS = '0x0000000000000000000000000000000000000002'
const CONTRACT_BALANCE = 1n << 255n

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

const V3_INPUT = [
  { type: 'address' },
  { type: 'uint256' },
  { type: 'uint256' },
  { type: 'bytes' },
  { type: 'bool' },
  { type: 'uint256[]' },
] as const
const AAU = [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }] as const
const AU = [{ type: 'address' }, { type: 'uint256' }] as const
const V4_INPUT = [{ type: 'bytes' }, { type: 'bytes[]' }] as const

describe('buildMixedSwapCalldata with a Permit2 permit', () => {
  const permit = {
    details: { token: USDC as `0x${string}`, amount: 1_000_000n, expiration: 1_800_000_000, nonce: 7 },
    spender: '0x8b844f885672f333bc0042cb669255f93a4c1e6b' as `0x${string}`,
    sigDeadline: 9_999_999_999n,
    signature: ('0x' + '22'.repeat(64) + '1c') as `0x${string}`,
  }
  const base = () => ({
    route: getMixedRoute(USDC, COPM)!,
    buyToken: COPM as `0x${string}`,
    recipient: USER,
    amountIn: 1_000_000n,
    grossMinOut: 1n,
    deadline: 9_999_999_999n,
    fee: { bips: 50, recipient: COLLECTOR },
  })

  it('puts PERMIT2_PERMIT first and leaves the rest as without it', () => {
    const plain = decodeFunctionData({ abi: EXECUTE_ABI, data: buildMixedSwapCalldata(base()) })
    const signed = decodeFunctionData({
      abi: EXECUTE_ABI,
      data: buildMixedSwapCalldata({ ...base(), permit }),
    })
    expect(signed.args[0]).toBe('0x0a' + plain.args[0].slice(2))
    expect(signed.args[1].slice(1)).toEqual(plain.args[1])
    const [p, sig] = decodeAbiParameters(
      [
        {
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
        },
        { type: 'bytes' },
      ] as const,
      signed.args[1][0]!,
    )
    expect(p.details.token.toLowerCase()).toBe(USDC)
    expect(p.details.nonce).toBe(7)
    expect(p.spender.toLowerCase()).toBe(permit.spender)
    expect(sig).toBe(permit.signature)
  })

  it('refuses a signature that is not 65 bytes', () => {
    expect(() =>
      buildMixedSwapCalldata({ ...base(), permit: { ...permit, signature: '0x1234' } }),
    ).toThrow(/65 raw bytes/)
  })
})

function decodeExecute(data: `0x${string}`): { commands: string; inputs: `0x${string}`[] } {
  const { args } = decodeFunctionData({ abi: EXECUTE_ABI, data })
  const [commands, inputs] = args as unknown as [string, `0x${string}`[], bigint]
  return { commands, inputs }
}

describe('getMixedRoute', () => {
  it('COPm out to USDC/USDm/XAUt0: V4 then V3 from USDT', () => {
    expect(getMixedRoute(COPM, USDC)).toEqual({
      order: 'v4_then_v3',
      v4Direction: 'COPM_TO_USDT',
      v3Path: encodeV3Path([USDT, USDC], [100]),
    })
    expect(getMixedRoute(COPM, XAUT0)?.v3Path).toBe(encodeV3Path([USDT, XAUT0], [3000]))
  })

  it('into COPm: V3 to USDT then V4', () => {
    expect(getMixedRoute(USDM, COPM)).toEqual({
      order: 'v3_then_v4',
      v4Direction: 'USDT_TO_COPM',
      v3Path: encodeV3Path([USDM, USDT], [100]),
    })
  })

  it('no route for USDT (single V4 pool), non-COPm pairs or unknown tokens', () => {
    expect(getMixedRoute(COPM, USDT)).toBeNull()
    expect(getMixedRoute(USDT, COPM)).toBeNull()
    expect(getMixedRoute(USDC, USDM)).toBeNull()
    expect(getMixedRoute(COPM, '0x5555555555555555555555555555555555555555')).toBeNull()
  })
})

describe('buildMixedSwapCalldata', () => {
  it('COPm -> USDC with fee: V4 to the router, V3 on the router balance, PAY_PORTION, SWEEP', () => {
    const data = buildMixedSwapCalldata({
      route: getMixedRoute(COPM, USDC)!,
      buyToken: USDC,
      recipient: USER,
      amountIn: 37_000n * 10n ** 18n,
      grossMinOut: 9_800_000n,
      deadline: 1n,
      fee: { bips: 50, recipient: COLLECTOR },
    })
    const { commands, inputs } = decodeExecute(data)
    expect(commands).toBe('0x10000604')
    const [actions, params] = decodeAbiParameters(V4_INPUT, inputs[0]!) as [string, `0x${string}`[]]
    expect(actions).toBe('0x060c0e')
    const [takeCurrency, takeTo, takeAmount] = decodeAbiParameters(AAU, params[2]!)
    expect(takeCurrency.toLowerCase()).toBe(USDT)
    expect(takeTo.toLowerCase()).toBe(THIS)
    expect(takeAmount).toBe(0n)
    const [settleCurrency, settleAmount] = decodeAbiParameters(AU, params[1]!)
    expect(settleCurrency.toLowerCase()).toBe(COPM)
    expect(settleAmount).toBe(37_000n * 10n ** 18n)
    const [recipient, amountIn, minOut, path, payerIsUser, hops] = decodeAbiParameters(V3_INPUT, inputs[1]!)
    expect(recipient.toLowerCase()).toBe(THIS)
    expect(amountIn).toBe(CONTRACT_BALANCE)
    expect(minOut).toBe(9_800_000n)
    expect(path).toBe(encodeV3Path([USDT, USDC], [100]))
    expect(payerIsUser).toBe(false)
    expect(hops).toEqual([])
    const [feeToken, feeTo, bips] = decodeAbiParameters(AAU, inputs[2]!)
    expect([feeToken.toLowerCase(), feeTo.toLowerCase(), bips]).toEqual([USDC, COLLECTOR, 50n])
    const [sweepToken, sweepTo, sweepMin] = decodeAbiParameters(AAU, inputs[3]!)
    expect([sweepToken.toLowerCase(), sweepTo.toLowerCase(), sweepMin]).toEqual([USDC, USER, 9_751_000n])
  })

  it('COPm -> USDC without fee: the V3 hop pays the user directly', () => {
    const data = buildMixedSwapCalldata({
      route: getMixedRoute(COPM, USDC)!,
      buyToken: USDC,
      recipient: USER,
      amountIn: 1n,
      grossMinOut: 1n,
      deadline: 1n,
      fee: null,
    })
    const { commands, inputs } = decodeExecute(data)
    expect(commands).toBe('0x1000')
    const [recipient] = decodeAbiParameters(V3_INPUT, inputs[1]!)
    expect(recipient.toLowerCase()).toBe(USER)
  })

  it('USDC -> COPm with fee: V3 from the user to the router, then SETTLE balance, swap open delta, TAKE_PORTION, TAKE_ALL', () => {
    const data = buildMixedSwapCalldata({
      route: getMixedRoute(USDC, COPM)!,
      buyToken: COPM,
      recipient: USER,
      amountIn: 10_000_000n,
      grossMinOut: 36_000n * 10n ** 18n,
      deadline: 1n,
      fee: { bips: 50, recipient: COLLECTOR },
    })
    const { commands, inputs } = decodeExecute(data)
    expect(commands).toBe('0x0010')
    const [recipient, amountIn, minOut, path, payerIsUser] = decodeAbiParameters(V3_INPUT, inputs[0]!)
    expect(recipient.toLowerCase()).toBe(THIS)
    expect(amountIn).toBe(10_000_000n)
    expect(minOut).toBe(0n)
    expect(path).toBe(encodeV3Path([USDC, USDT], [100]))
    expect(payerIsUser).toBe(true)
    const [actions, params] = decodeAbiParameters(V4_INPUT, inputs[1]!) as [string, `0x${string}`[]]
    expect(actions).toBe('0x0b06100f')
    const [settleCurrency, settleAmount, settlePayerIsUser] = decodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'bool' }],
      params[0]!,
    )
    expect([settleCurrency.toLowerCase(), settleAmount, settlePayerIsUser]).toEqual([USDT, CONTRACT_BALANCE, false])
    const [portionCurrency, portionTo, portionBips] = decodeAbiParameters(AAU, params[2]!)
    expect([portionCurrency.toLowerCase(), portionTo.toLowerCase(), portionBips]).toEqual([COPM, COLLECTOR, 50n])
    const [takeCurrency, takeMin] = decodeAbiParameters(AU, params[3]!)
    expect([takeCurrency.toLowerCase(), takeMin]).toEqual([COPM, 35_820n * 10n ** 18n])
  })

  it('refuses a fee above 1% and amounts above uint128', () => {
    const base = {
      route: getMixedRoute(USDC, COPM)!,
      buyToken: COPM as `0x${string}`,
      recipient: USER,
      amountIn: 1n,
      grossMinOut: 1n,
      deadline: 1n,
      fee: null,
    }
    expect(() => buildMixedSwapCalldata({ ...base, fee: { bips: 101, recipient: COLLECTOR } })).toThrow(/fee bips/)
    expect(() => buildMixedSwapCalldata({ ...base, amountIn: 1n << 128n })).toThrow(/uint128/)
  })
})
