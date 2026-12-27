import {
  _referenceCacheSizeForTests,
  _resetPriceImpactForTests,
  ACCEPTED_LOSS_MAX_BPS,
  approxUsd,
  assessPriceImpact,
  formatImpactPercent,
  isSquidPriceImpactRefusal,
  maxImpactBps,
  type PriceImpactInput,
} from './swapPriceImpact'

const USDT = '0x48065fbbe25f71c9282ddf5e1cd6d6a887483d5e'
const USDC = '0xceba9300f2b948710d2653dd7b07f33a8b32118c'
const COPM = '0x8a567e2ae79ca692bd748ab832081c45de4041ea'
const XAUT0 = '0xaf37e8b6c9ed7f6318979f56fc287d76c30847ff'

const E18 = 10n ** 18n

// Reference route: 1 USDT = 3600 COPm at small size.
function usdtToCopm(overrides: Partial<PriceImpactInput> = {}): PriceImpactInput {
  return {
    sellToken: USDT,
    buyToken: COPM,
    sellAmount: 100_000_000n,
    amountOut: 360_000n * E18,
    routeKey: 'uniswap-v4:USDT_TO_COPM',
    quoteAt: async (amountIn) => (amountIn * 3600n * E18) / 1_000_000n,
    feeBps: 50,
    now: 1,
    ...overrides,
  }
}

beforeEach(() => {
  _resetPriceImpactForTests()
})

describe('maxImpactBps', () => {
  it('5% with Pesos or Oro, 1% plus our fee between dollars', () => {
    expect(maxImpactBps(USDT, COPM, 50)).toBe(500)
    expect(maxImpactBps(COPM, USDC, 50)).toBe(500)
    expect(maxImpactBps(USDT, XAUT0, 50)).toBe(500)
    expect(maxImpactBps(USDC, USDT, 50)).toBe(150)
    expect(maxImpactBps(USDC, USDT, 0)).toBe(100)
  })
})

describe('assessPriceImpact', () => {
  it('measures against a small quote on the same route', async () => {
    const quoteAt = jest.fn(async (amountIn: bigint) => (amountIn * 3600n * E18) / 1_000_000n)
    const a = await assessPriceImpact(usdtToCopm({ amountOut: 342_000n * E18, quoteAt }))
    expect(a).toEqual({
      impactBps: 500,
      maxBps: 500,
      offMarketBps: null,
      totalLossBps: null,
      reference: 'none',
      tooHigh: false,
      reason: null,
      maxSellAmountEstimate: null,
    })
    expect(quoteAt).toHaveBeenCalledWith(5_000_000n)
  })

  it('refuses just past 5%, with a size estimate under the requested one', async () => {
    const a = await assessPriceImpact(usdtToCopm({ amountOut: 341_000n * E18 }))
    expect(a.impactBps).toBe(528)
    expect(a.tooHigh).toBe(true)
    expect(a.maxSellAmountEstimate! < 100_000_000n).toBe(true)
    expect(a.maxSellAmountEstimate! > 80_000_000n).toBe(true)
  })

  it('works the other way, for gold and between dollars', async () => {
    const copmToUsdt = await assessPriceImpact({
      sellToken: COPM,
      buyToken: USDT,
      sellAmount: 360_000n * E18,
      amountOut: 80_000_000n,
      routeKey: 'uniswap-v4:COPM_TO_USDT',
      quoteAt: async (amountIn) => (amountIn * 1_000_000n) / (3600n * E18),
      feeBps: 50,
      now: 1,
    })
    expect(copmToUsdt).toMatchObject({ impactBps: 2000, tooHigh: true, maxBps: 500 })

    const gold = await assessPriceImpact({
      sellToken: USDT,
      buyToken: XAUT0,
      sellAmount: 4_000_000_000n,
      amountOut: 990_000n,
      routeKey: 'uniswap-v3:gold',
      quoteAt: async (amountIn) => amountIn / 4000n,
      feeBps: 50,
      now: 1,
    })
    expect(gold).toMatchObject({ impactBps: 100, tooHigh: false })

    const dollars = await assessPriceImpact({
      sellToken: USDC,
      buyToken: USDT,
      sellAmount: 1_000_000_000n,
      amountOut: 984_000_000n,
      routeKey: 'uniswap-v3:dollars',
      quoteAt: async (amountIn) => amountIn,
      feeBps: 50,
      now: 1,
    })
    expect(dollars).toMatchObject({ impactBps: 160, maxBps: 150, tooHigh: true })
  })

  it('a rate at or above the small quote is zero impact', async () => {
    const a = await assessPriceImpact(usdtToCopm({ amountOut: 361_000n * E18 }))
    expect(a.impactBps).toBe(0)
  })

  it('uses a tenth of the trade as reference for small trades', async () => {
    const quoteAt = jest.fn(async (amountIn: bigint) => (amountIn * 3600n * E18) / 1_000_000n)
    await assessPriceImpact(usdtToCopm({ sellAmount: 10_000_000n, amountOut: 36_000n * E18, quoteAt }))
    expect(quoteAt).toHaveBeenCalledWith(1_000_000n)
  })

  it('returns null, never a guess, when the reference cannot be read', async () => {
    const unmeasured = {
      impactBps: null,
      maxBps: 500,
      offMarketBps: null,
      totalLossBps: null,
      reference: 'none',
      tooHigh: false,
      reason: null,
      maxSellAmountEstimate: null,
    }
    expect(await assessPriceImpact(usdtToCopm({ quoteAt: async () => null }))).toEqual(unmeasured)
    expect(await assessPriceImpact(usdtToCopm({ routeKey: 'b', quoteAt: async () => 0n }))).toEqual(unmeasured)
    expect(
      await assessPriceImpact(
        usdtToCopm({
          routeKey: 'c',
          quoteAt: async () => {
            throw new Error('rpc down')
          },
        }),
      ),
    ).toEqual(unmeasured)
    expect(await assessPriceImpact(usdtToCopm({ routeKey: 'd', sellAmount: 5n }))).toEqual(unmeasured)
  })

  it('reuses the reference quote for a minute, per route', async () => {
    const quoteAt = jest.fn(async (amountIn: bigint) => (amountIn * 3600n * E18) / 1_000_000n)
    await assessPriceImpact(usdtToCopm({ quoteAt, now: 1_000 }))
    await assessPriceImpact(usdtToCopm({ quoteAt, now: 50_000 }))
    expect(quoteAt).toHaveBeenCalledTimes(1)
    await assessPriceImpact(usdtToCopm({ quoteAt, routeKey: 'other', now: 50_000 }))
    expect(quoteAt).toHaveBeenCalledTimes(2)
    await assessPriceImpact(usdtToCopm({ quoteAt, now: 62_000 }))
    expect(quoteAt).toHaveBeenCalledTimes(3)
  })

  it('compares the small-size rate with the market when asked', async () => {
    // Route gives 3600/USDT; market says 3700 -> 271 bps below, fine.
    const near = await assessPriceImpact(
      usdtToCopm({ marketAt: async (amountIn) => (amountIn * 3700n * E18) / 1_000_000n }),
    )
    expect(near).toMatchObject({ impactBps: 0, offMarketBps: 271, tooHigh: false })

    // Market says 4500 -> 2000 bps below: off market, no size estimate.
    const far = await assessPriceImpact(
      usdtToCopm({ routeKey: 'far', marketAt: async (amountIn) => (amountIn * 4500n * E18) / 1_000_000n }),
    )
    expect(far).toMatchObject({ impactBps: 0, offMarketBps: 2000, tooHigh: true, maxSellAmountEstimate: null })

    // Route better than market counts as 0.
    const better = await assessPriceImpact(
      usdtToCopm({ routeKey: 'better', marketAt: async (amountIn) => (amountIn * 3000n * E18) / 1_000_000n }),
    )
    expect(better.offMarketBps).toBe(0)
  })

  it('skips the market check when no market rate answers', async () => {
    const none = await assessPriceImpact(usdtToCopm({ marketAt: async () => null }))
    expect(none).toMatchObject({ impactBps: 0, offMarketBps: null, tooHigh: false })
    const boom = await assessPriceImpact(
      usdtToCopm({
        routeKey: 'boom',
        marketAt: async () => {
          throw new Error('down')
        },
      }),
    )
    expect(boom).toMatchObject({ offMarketBps: null, tooHigh: false })
  })

  it('keeps the reference cache bounded', async () => {
    for (let i = 1; i <= 600; i++) {
      await assessPriceImpact(usdtToCopm({ sellAmount: BigInt(i) * 10_000n, amountOut: 1n }))
    }
    expect(_referenceCacheSizeForTests()).toBe(500)
  })
})

describe('formatImpactPercent', () => {
  it('uses the percent string Squid uses', () => {
    expect(formatImpactPercent(1180)).toBe('11.80')
    expect(formatImpactPercent(0)).toBe('0.00')
    expect(formatImpactPercent(null)).toBeNull()
  })
})

describe('isSquidPriceImpactRefusal', () => {
  it('matches Squid 400 price-impact refusals only', () => {
    const msg = 'Squid upstream 400: {"message":"Price impact is above 5%. Try reducing the swap amount."}'
    expect(isSquidPriceImpactRefusal(400, msg)).toBe(true)
    expect(isSquidPriceImpactRefusal(429, msg)).toBe(false)
    expect(
      isSquidPriceImpactRefusal(400, 'Squid upstream 400: {"message":"Low liquidity, please reduce swap amount"}'),
    ).toBe(true)
    expect(isSquidPriceImpactRefusal(400, 'Squid upstream 400: bad token')).toBe(false)
  })
})

// Route: 3600 COPm/USDT small; output falls 1% per US$10 of size (a pool
// with real slippage, so size estimates can be checked against it).
function curvedQuote(amountIn: bigint): bigint {
  const usd = Number(amountIn) / 1e6
  const factor = Math.max(0, 1 - usd / 1000)
  return (amountIn * BigInt(Math.round(3600 * factor * 1e6)) * E18) / 10n ** 12n
}

function curved(sellUsd: number, overrides: Partial<PriceImpactInput> = {}): PriceImpactInput {
  const sellAmount = BigInt(sellUsd * 1e6)
  return usdtToCopm({
    sellAmount,
    amountOut: curvedQuote(sellAmount),
    routeKey: `curved:${sellUsd}`,
    quoteAt: async (amountIn) => curvedQuote(amountIn),
    marketAt: async (amountIn) => ({ amountOut: (amountIn * 3600n * E18) / 1_000_000n, source: 'mento' }),
    ...overrides,
  })
}

describe('accepted loss', () => {
  it('names the reference and the total loss when the market answers', async () => {
    const a = await assessPriceImpact(curved(30, { marketAt: async (amountIn) => ({ amountOut: curvedQuote(amountIn), source: 'mento' }) }))
    expect(a).toMatchObject({ reference: 'mento', offMarketBps: 0, tooHigh: false, reason: null })
    expect(a.totalLossBps).toBe(a.impactBps)
  })

  it('counts our fee in the total loss', async () => {
    const market = async (amountIn: bigint) => ({ amountOut: curvedQuote(amountIn), source: 'mento' as const })
    const a = await assessPriceImpact(curved(30, { marketAt: market, routeKey: 'fee-a' }))
    const b = await assessPriceImpact(curved(30, { marketAt: market, routeKey: 'fee-b', chargedFeeBps: 50 }))
    expect(b.impactBps).toBe(a.impactBps)
    expect(b.offMarketBps).toBe(0)
    expect(b.totalLossBps).toBe(Math.round(10_000 - ((10_000 - 50) * (10_000 - a.impactBps!)) / 10_000))
  })

  it('a fee that pushes the total past what was accepted refuses', async () => {
    const market = async (amountIn: bigint) => ({ amountOut: curvedQuote(amountIn), source: 'mento' as const })
    const free = await assessPriceImpact(curved(80, { marketAt: market, routeKey: 'fee-c', acceptedBps: 1000 }))
    const accepted = free.totalLossBps! + 10
    const ok = await assessPriceImpact(curved(80, { marketAt: market, routeKey: 'fee-d', acceptedBps: accepted }))
    const paid = await assessPriceImpact(
      curved(80, { marketAt: market, routeKey: 'fee-e', acceptedBps: accepted, chargedFeeBps: 50 }),
    )
    expect(ok.tooHigh).toBe(false)
    expect(paid).toMatchObject({ tooHigh: true, reason: 'amount_too_large' })
  })

  it('without the field, refuses past 5% exactly as before, with a size that really fits', async () => {
    const a = await assessPriceImpact(curved(80))
    expect(a).toMatchObject({ tooHigh: true, reason: 'amount_too_large', maxBps: 500 })
    const est = a.maxSellAmountEstimate!
    expect(est > 0n && est < 80_000_000n).toBe(true)
    const check = await assessPriceImpact(curved(Number(est) / 1e6, { routeKey: 'check' }))
    expect(check.impactBps! <= 500).toBe(true)
  })

  it('serves past 5% when the total stays under what the user accepted', async () => {
    const a = await assessPriceImpact(curved(80, { acceptedBps: 1000 }))
    expect(a).toMatchObject({ tooHigh: false, maxBps: 1000 })
    expect(a.totalLossBps! > 500 && a.totalLossBps! <= 1000).toBe(true)
  })

  it('refuses with amount_too_large and a fitting size when the total passes what was accepted', async () => {
    const a = await assessPriceImpact(curved(120, { acceptedBps: 800 }))
    expect(a).toMatchObject({ tooHigh: true, reason: 'amount_too_large', maxBps: 800 })
    expect(a.maxSellAmountEstimate! < 120_000_000n).toBe(true)
  })

  it('never goes past the 15% cap, and says loss_too_large above it', async () => {
    const a = await assessPriceImpact(curved(200, { acceptedBps: 9999 }))
    expect(a).toMatchObject({ tooHigh: true, reason: 'loss_too_large', maxBps: ACCEPTED_LOSS_MAX_BPS })
    expect(a.maxSellAmountEstimate).not.toBeNull()
  })

  it('refuses when the total cannot be measured, whatever was accepted', async () => {
    const a = await assessPriceImpact(curved(80, { acceptedBps: 1500, marketAt: async () => null }))
    expect(a).toMatchObject({ tooHigh: true, reason: 'amount_too_large', maxBps: 500, totalLossBps: null })
  })

  it('keeps the off-market cut on its own, even with a loss accepted', async () => {
    const a = await assessPriceImpact(
      curved(5, {
        acceptedBps: 1500,
        marketAt: async (amountIn) => ({ amountOut: (amountIn * 4500n * E18) / 1_000_000n, source: 'squid' }),
      }),
    )
    expect(a).toMatchObject({ tooHigh: true, reason: 'loss_too_large', reference: 'squid', maxSellAmountEstimate: null })
  })

  // Route `offBps` below a 3600 market for small amounts, then `impactBps`
  // more for the requested size.
  function shaped(offBps: number, impactBps: number, overrides: Partial<PriceImpactInput> = {}): PriceImpactInput {
    const rate = (3600n * BigInt(10_000 - offBps) * E18) / 10_000n
    return usdtToCopm({
      routeKey: `shaped:${offBps}:${impactBps}`,
      amountOut: (100n * rate * BigInt(10_000 - impactBps)) / 10_000n,
      quoteAt: async (amountIn) => (amountIn * rate) / 1_000_000n,
      marketAt: async (amountIn) => ({ amountOut: (amountIn * 3600n * E18) / 1_000_000n, source: 'mento' }),
      ...overrides,
    })
  }

  it('holds the accepted loss to the total even when the impact alone is small', async () => {
    const a = await assessPriceImpact(shaped(1000, 400, { acceptedBps: 900 }))
    expect(a.impactBps).toBe(400)
    expect(a.offMarketBps).toBe(1000)
    expect(a).toMatchObject({ tooHigh: true, reason: 'amount_too_large', maxBps: 900 })
    const b = await assessPriceImpact(shaped(1200, 400, { acceptedBps: 900 }))
    expect(b.totalLossBps! > 1500).toBe(true)
    expect(b).toMatchObject({ tooHigh: true, reason: 'loss_too_large' })
  })

  it('stops a total past 15% without the field too', async () => {
    const a = await assessPriceImpact(shaped(1400, 400))
    expect(a.totalLossBps! > 1500).toBe(true)
    expect(a).toMatchObject({ tooHigh: true, reason: 'loss_too_large' })
  })

  it('serves a total just under 15% when 15% was accepted', async () => {
    const a = await assessPriceImpact(shaped(1100, 440, { acceptedBps: 1500 }))
    expect(a.totalLossBps! <= 1500 && a.totalLossBps! >= 1480).toBe(true)
    expect(a).toMatchObject({ tooHigh: false, maxBps: 1500 })
  })

  it('without the field, a Pesos total past 5% asks for a smaller amount even at a small impact', async () => {
    const a = await assessPriceImpact(shaped(300, 300))
    expect(a.impactBps).toBe(300)
    expect(a).toMatchObject({ tooHigh: true, reason: 'amount_too_large', maxBps: 500 })
  })

  it('the suggested size fits the 5% total, not just the 5% impact', async () => {
    const market = async (amountIn: bigint) => ({ amountOut: (amountIn * 3600n * E18) / 1_000_000n, source: 'mento' as const })
    const offRate = async (amountIn: bigint) => (curvedQuote(amountIn) * 9_800n) / 10_000n
    const a = await assessPriceImpact(curved(80, { quoteAt: offRate, amountOut: (curvedQuote(80_000_000n) * 9_800n) / 10_000n, marketAt: market, routeKey: 'est-total', chargedFeeBps: 50 }))
    expect(a).toMatchObject({ tooHigh: true, reason: 'amount_too_large', maxBps: 500 })
    const est = a.maxSellAmountEstimate!
    expect(est > 0n).toBe(true)
    const check = await assessPriceImpact(
      curved(Number(est) / 1e6, {
        quoteAt: offRate,
        amountOut: (curvedQuote(est) * 9_800n) / 10_000n,
        marketAt: market,
        routeKey: 'est-total-check',
        chargedFeeBps: 50,
      }),
    )
    expect(check.totalLossBps! <= 500).toBe(true)
    expect(check.tooHigh).toBe(false)
  })

  it('does not widen dollar pairs', async () => {
    const a = await assessPriceImpact({
      sellToken: USDC,
      buyToken: USDT,
      sellAmount: 1_000_000_000n,
      amountOut: 900_000_000n,
      routeKey: 'dollars-accept',
      quoteAt: async (amountIn) => amountIn,
      marketAt: async (amountIn) => amountIn,
      acceptedBps: 1500,
      feeBps: 50,
      now: 1,
    })
    expect(a).toMatchObject({ tooHigh: true, maxBps: 150, reference: 'market' })
  })

  it('treats Mento as the market itself', async () => {
    const a = await assessPriceImpact(usdtToCopm({ amountOut: 350_000n * E18, isMarket: 'mento' }))
    expect(a).toMatchObject({ offMarketBps: 0, reference: 'mento' })
    expect(a.totalLossBps).toBe(a.impactBps)
  })
})

describe('approxUsd', () => {
  it('reads dollars from the reference table', () => {
    expect(approxUsd(USDT, 25_000_000n)).toBe(25)
    expect(approxUsd(COPM, 400_000n * E18)).toBe(100)
    expect(approxUsd('0x0000000000000000000000000000000000000001', 1n)).toBeNull()
  })
})
