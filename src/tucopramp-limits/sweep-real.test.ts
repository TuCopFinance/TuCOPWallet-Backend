// Tester: sweep lock across two "processes" (two pools) on a real Postgres.
// Run after pauses.test.ts has created the schema on TEST_DATABASE_URL.
import { Pool } from 'pg'
import { runSweepOnce } from './pauses'

jest.mock('../lib/sentry', () => ({ Sentry: { captureException: jest.fn(), captureMessage: jest.fn() } }))
jest.mock('./rates', () => ({ ...jest.requireActual('./rates'), fiatPerUsdc: async () => null }))

const url = process.env.TEST_DATABASE_URL
const d = url ? describe : describe.skip
jest.setTimeout(60_000)

d('sweep lock, two processes (tester)', () => {
  const a = new Pool({ connectionString: url, max: 3 })
  const b = new Pool({ connectionString: url, max: 3 })
  afterAll(async () => {
    await a.end()
    await b.end()
  })

  // A pool whose UPDATE takes 1.5 s, so the other process tries while A sweeps.
  function slow(pool: Pool): Pool {
    const wrapped = Object.create(pool) as Pool
    wrapped.query = (async (text: unknown, params?: unknown) => {
      if (typeof text === 'string' && text.includes('UPDATE ramp_client_pauses')) {
        await new Promise((r) => setTimeout(r, 1500))
      }
      return (pool.query as (t: unknown, p?: unknown) => Promise<unknown>)(text, params)
    }) as Pool['query']
    wrapped.connect = pool.connect.bind(pool) as Pool['connect']
    return wrapped
  }

  it('while A sweeps, B skips; after A, B sweeps', async () => {
    const now = new Date()
    const first = runSweepOnce(slow(a), now, true)
    await new Promise((r) => setTimeout(r, 400))
    const second = await runSweepOnce(b, now, true)
    expect(second).toBeNull()
    expect(await first).not.toBeNull()
    expect(await runSweepOnce(b, now, true)).not.toBeNull()
  })

  it('20 concurrent rounds: never two sweeps at once', async () => {
    let active = 0
    let maxActive = 0
    function tracked(pool: Pool): Pool {
      const wrapped = Object.create(pool) as Pool
      wrapped.query = (async (text: unknown, params?: unknown) => {
        const isSweep = typeof text === 'string' && text.includes('UPDATE ramp_client_pauses')
        if (isSweep) {
          active++
          maxActive = Math.max(maxActive, active)
          await new Promise((r) => setTimeout(r, 50))
        }
        try {
          return await (pool.query as (t: unknown, p?: unknown) => Promise<unknown>)(text, params)
        } finally {
          if (isSweep) active--
        }
      }) as Pool['query']
      wrapped.connect = pool.connect.bind(pool) as Pool['connect']
      return wrapped
    }
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => runSweepOnce(tracked(i % 2 ? a : b), new Date(), true)),
    )
    // eslint-disable-next-line no-console
    console.log(`ran=${results.filter((r) => r !== null).length} skipped=${results.filter((r) => r === null).length} maxActive=${maxActive}`)
    expect(maxActive).toBe(1)
  })

  it('a sweep that throws still releases the lock', async () => {
    const broken = Object.create(a) as Pool
    broken.query = (async (text: unknown, params?: unknown) => {
      if (typeof text === 'string' && text.includes('UPDATE ramp_client_pauses')) throw new Error('boom')
      return (a.query as (t: unknown, p?: unknown) => Promise<unknown>)(text, params)
    }) as Pool['query']
    broken.connect = a.connect.bind(a) as Pool['connect']
    await expect(runSweepOnce(broken, new Date(), true)).rejects.toThrow('boom')
    expect(await runSweepOnce(b, new Date(), true)).not.toBeNull()
  })
})
