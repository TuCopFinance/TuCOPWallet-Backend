import type { PublicClient } from 'viem'
import { createCeloFallbackExecutor } from './celoRpcFallback'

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
