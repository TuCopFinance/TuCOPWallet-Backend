// Tip read failures before the backfill window exists, on a real Postgres.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import type { FallbackExecutor } from '../lib/celoRpcFallback'
import { _testHelpers, resumePendingBackfills, runBackfillLoopForAddress } from './backfill'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
let pool: Pool

jest.setTimeout(30_000)

const STUCK = '0x3333333333333333333333333333333333333333'
const FRESH = '0x4444444444444444444444444444444444444444'
const DONE = '0x5555555555555555555555555555555555555555'

function tipExecutor(failTipTimes: number, tip = 100n): { executor: FallbackExecutor; tipCalls: () => number } {
  let tipCalls = 0
  const executor: FallbackExecutor = {
    async withFallback(_label, invoke) {
      const client: unknown = {
        async getBlockNumber() {
          tipCalls += 1
          if (tipCalls <= failTipTimes) throw new Error('all endpoints failed')
          return tip
        },
        async getBlock() {
          return { timestamp: 1_700_000_000n }
        },
        async request() {
          return []
        },
      }
      return invoke(client as never)
    },
    getSkippedEndpoints() {
      return []
    },
  }
  return { executor, tipCalls: () => tipCalls }
}

async function waitIdle(address: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (_testHelpers.isInProgress(address)) {
    if (Date.now() > deadline) throw new Error('backfill still running')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function row(address: string): Promise<{
  cursor: string | null
  end: string | null
  completed: Date | null
}> {
  const { rows } = await pool.query(
    `SELECT backfill_cursor_block::text AS cursor, backfill_end_block::text AS "end",
            backfill_completed_at AS completed
       FROM watched_address WHERE address = $1`,
    [address],
  )
  return rows[0]
}

suite('backfill tip read failures (real pg)', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB })
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    const dir = join(__dirname, '..', 'db', 'migrations')
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      await pool.query(readFileSync(join(dir, f), 'utf8'))
    }
  }, 120_000)
  afterAll(async () => {
    await pool.end()
  })
  beforeEach(async () => {
    _testHelpers.clearInProgress()
    await pool.query('DELETE FROM watched_address')
  })

  it('retries the tip read and builds the window once the RPC answers', async () => {
    await pool.query(
      `INSERT INTO watched_address (address, backfill_started_at) VALUES ($1, now())`,
      [STUCK],
    )
    const { executor, tipCalls } = tipExecutor(2)
    await runBackfillLoopForAddress(pool, STUCK, {
      executor,
      depthBlocksOverride: 10,
      chunkDelayMsOverride: 0,
      tipRetryDelaysMsOverride: [1, 1, 1],
    })
    expect(tipCalls()).toBe(3)
    const r = await row(STUCK)
    expect(r.end).toBe('100')
    expect(r.completed).not.toBeNull()
  })

  it('gives up after the last retry and leaves the row without a window', async () => {
    await pool.query(
      `INSERT INTO watched_address (address, backfill_started_at) VALUES ($1, now())`,
      [STUCK],
    )
    const { executor, tipCalls } = tipExecutor(100)
    await runBackfillLoopForAddress(pool, STUCK, {
      executor,
      depthBlocksOverride: 10,
      chunkDelayMsOverride: 0,
      tipRetryDelaysMsOverride: [1, 1],
    })
    expect(tipCalls()).toBe(3)
    expect(await row(STUCK)).toEqual({ cursor: null, end: null, completed: null })
  })

  it('boot resume picks up a row stuck before its window, not a fresh or finished one', async () => {
    await pool.query(
      `INSERT INTO watched_address (address, backfill_started_at, backfill_completed_at) VALUES
         ($1, now() - interval '10 minutes', NULL),
         ($2, now() - interval '1 minute', NULL),
         ($3, now() - interval '10 minutes', now())`,
      [STUCK, FRESH, DONE],
    )
    const { executor } = tipExecutor(0)
    const started = await resumePendingBackfills(pool, {
      executor,
      depthBlocksOverride: 10,
      chunkDelayMsOverride: 0,
    })
    expect(started).toBe(1)
    await waitIdle(STUCK)
    const stuck = await row(STUCK)
    expect(stuck.end).toBe('100')
    expect(stuck.completed).not.toBeNull()
    expect(await row(FRESH)).toEqual({ cursor: null, end: null, completed: null })
  })

  it('still resumes rows that already have a window', async () => {
    await pool.query(
      `INSERT INTO watched_address (address, backfill_started_at, backfill_cursor_block, backfill_end_block)
       VALUES ($1, now(), 95, 100)`,
      [STUCK],
    )
    const { executor, tipCalls } = tipExecutor(0)
    const started = await resumePendingBackfills(pool, { executor, chunkDelayMsOverride: 0 })
    expect(started).toBe(1)
    await waitIdle(STUCK)
    expect((await row(STUCK)).completed).not.toBeNull()
    expect(tipCalls()).toBe(1)
  })
})
