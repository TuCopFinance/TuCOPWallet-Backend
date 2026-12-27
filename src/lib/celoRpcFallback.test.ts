import type { PublicClient } from 'viem'
import { createCeloFallbackExecutor, failureReason, methodName } from './celoRpcFallback'
import { metricsRegistry } from './metrics'

const warnMock = jest.fn()
jest.mock('./logger', () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => warnMock(...args),
    error: jest.fn(),
  }),
}))

const URLS = ['https://a.example', 'https://b.example']

function setup(): {
  ex: ReturnType<typeof createCeloFallbackExecutor>
  clock: { t: number }
  clientFor: (url: string) => PublicClient
} {
  const clock = { t: 1_000_000 }
  const clients = new Map(URLS.map((u) => [u, { url: u } as unknown as PublicClient]))
  const ex = createCeloFallbackExecutor({
    urls: URLS,
    now: () => clock.t,
    clientFactory: (u) => clients.get(u)!,
  })
  return { ex, clock, clientFor: (u) => clients.get(u)! }
}

function urlOf(c: PublicClient): string {
  return (c as unknown as { url: string }).url
}

async function failAll(ex: ReturnType<typeof createCeloFallbackExecutor>, label: string, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    await expect(
      ex.withFallback(label, async () => {
        throw new Error('range too large')
      }),
    ).rejects.toThrow('all RPC endpoints failed')
  }
}

describe('celo RPC fallback executor', () => {
  it('getLogs failures do not skip endpoints for other methods', async () => {
    const { ex } = setup()
    await failAll(ex, 'getLogs outbound 1-2', 3)
    expect(ex.getSkippedEndpoints()).toHaveLength(2)

    const seen: string[] = []
    const tip = await ex.withFallback('getBlockNumber', async (c) => {
      seen.push(urlOf(c))
      return 42n
    })
    expect(tip).toBe(42n)
    expect(seen).toEqual(['https://a.example'])
  })

  it('when every endpoint is skipped, they are still tried', async () => {
    const { ex } = setup()
    await failAll(ex, 'getBlockNumber', 3)
    const seen: string[] = []
    const tip = await ex.withFallback('getBlockNumber', async (c) => {
      seen.push(urlOf(c))
      if (urlOf(c) === 'https://a.example') throw new Error('still down')
      return 7n
    })
    expect(tip).toBe(7n)
    expect(seen).toEqual(['https://a.example', 'https://b.example'])
    expect(ex.getSkippedEndpoints().map((e) => e.url)).toEqual(['https://a.example'])
  })

  it('an error with an empty message still names a reason', async () => {
    const { ex } = setup()
    await expect(
      ex.withFallback('getBlockNumber', async () => {
        throw new Error('')
      }),
    ).rejects.toThrow(/Error with no message \| .*Error with no message$/)
  })

  it('a skipped endpoint comes back after the skip window', async () => {
    const { ex, clock } = setup()
    await failAll(ex, 'getBlockNumber', 3)
    expect(ex.getSkippedEndpoints()).toHaveLength(2)
    clock.t += 5 * 60 * 1000
    const seen: string[] = []
    await ex.withFallback('getBlockNumber', async (c) => {
      seen.push(urlOf(c))
      return 1n
    })
    expect(seen).toEqual(['https://a.example'])
    expect(ex.getSkippedEndpoints()).toEqual([])
  })

  it('skipped endpoints are passed over while another is live', async () => {
    const { ex } = setup()
    for (let i = 0; i < 3; i++) {
      await ex.withFallback('getBlockNumber', async (c) => {
        if (urlOf(c) === 'https://a.example') throw new Error('429')
        return 1n
      })
    }
    const seen: string[] = []
    await ex.withFallback('getBlockNumber', async (c) => {
      seen.push(urlOf(c))
      return 1n
    })
    expect(seen).toEqual(['https://b.example'])
  })
})

describe('rpc failure reason and method label', () => {
  beforeEach(() => {
    warnMock.mockClear()
    metricsRegistry.resetMetrics()
  })

  it('maps labels to a small method set', () => {
    expect(methodName('getLogs outbound 1-2')).toBe('getLogs')
    expect(methodName('getBlockNumber')).toBe('getBlockNumber')
    expect(methodName('readContract balanceOf')).toBe('other')
  })

  it('prefers an HTTP status or RPC code, also from the cause', () => {
    expect(failureReason(Object.assign(new Error('x'), { status: 429 }))).toBe('status 429')
    expect(failureReason(new Error('outer', { cause: Object.assign(new Error('inner'), { code: -32005 }) }))).toBe(
      'code -32005',
    )
  })

  it('keeps only the first line and masks any URL', () => {
    const err = new Error(
      'HTTP request failed at https://celo.example/v2/SECRETKEY123\nURL: https://celo.example/v2/SECRETKEY123\nRequest body: {}',
    )
    const reason = failureReason(err)
    expect(reason).toBe('HTTP request failed at <url>')
    expect(reason).not.toMatch(/SECRETKEY123|celo\.example/)
  })

  it('uses viem shortMessage and caps the length', () => {
    expect(failureReason(Object.assign(new Error('long\nURL: https://x.example'), { shortMessage: 'Request timed out.' }))).toBe(
      'Request timed out.',
    )
    expect(failureReason(new Error('a'.repeat(200)))).toHaveLength(83)
  })

  it('the skip log names the provider and reason, never the URL', async () => {
    const ex = createCeloFallbackExecutor({
      urls: ['https://celo.example/v2/SECRETKEY123'],
      now: () => 1,
      clientFactory: () => ({}) as unknown as PublicClient,
    })
    for (let i = 0; i < 3; i++) {
      await expect(
        ex.withFallback('getLogs 1-2', async () => {
          throw Object.assign(new Error('rate limited'), { status: 429 })
        }),
      ).rejects.toThrow('all RPC endpoints failed')
    }
    const skipLine = warnMock.mock.calls.map((c) => String(c[0])).find((m) => m.startsWith('endpoint skipped'))
    expect(skipLine).toBe('endpoint skipped for logs calls for 300000ms after 3 consecutive failures: other (status 429)')
  })

  it('labels the endpoint counter with the method', async () => {
    const ex = createCeloFallbackExecutor({
      urls: ['https://a.example'],
      now: () => 1,
      clientFactory: () => ({}) as unknown as PublicClient,
    })
    await ex.withFallback('getLogs 1-2', async () => 1)
    await ex.withFallback('getBlockNumber', async () => 1)
    const text = await metricsRegistry.getSingleMetricAsString('celo_rpc_endpoint_used_total')
    expect(text).toMatch(/provider="other",method="getLogs",outcome="ok"[^}]*} 1/)
    expect(text).toMatch(/provider="other",method="getBlockNumber",outcome="ok"[^}]*} 1/)
  })
})

describe('blockscout and getLogs', () => {
  const BS = 'https://celo.blockscout.com/api/eth-rpc'
  const OTHER = 'https://a.example'

  function executor(urls: string[]) {
    const used: string[] = []
    const ex = createCeloFallbackExecutor({
      urls,
      now: () => 1,
      clientFactory: (u) => ({ url: u }) as unknown as PublicClient,
    })
    const call = (label: string, fail: string[] = []) =>
      ex.withFallback(label, async (c) => {
        const url = (c as unknown as { url: string }).url
        used.push(url)
        if (fail.includes(url)) throw new Error('down')
        return url
      })
    return { call, used }
  }

  it('never sends getLogs to blockscout', async () => {
    const { call, used } = executor([BS, OTHER])
    expect(await call('getLogs 1-2')).toBe(OTHER)
    await expect(call('getLogs 3-4', [OTHER])).rejects.toThrow('all RPC endpoints failed')
    expect(used).toEqual([OTHER, OTHER])
  })

  it('still uses blockscout for other methods', async () => {
    const { call, used } = executor([BS, OTHER])
    expect(await call('getTransactionReceipt')).toBe(BS)
    expect(used).toEqual([BS])
  })

  it('keeps blockscout for getLogs when it is the only endpoint', async () => {
    const { call } = executor([BS])
    expect(await call('getLogs 1-2')).toBe(BS)
  })
})
