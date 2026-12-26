// An EXPIRED purchase can still take a receipt for 7 days, on a real Postgres.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { confirm, loadServiceTotals, loadUsage, reserve, updateOperationStatus } from './engine'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
let pool: Pool
jest.setTimeout(120_000)

const NOW = new Date('2026-12-10T15:00:00.000Z')
const at = (min: number) => new Date(NOW.getTime() + min * 60_000)
const DAY = 24 * 60
const dir = join(__dirname, '..', 'db', 'migrations')

async function order(doc: string, id: string, service: 'p2p_onramp' | 'p2p_offramp' = 'p2p_onramp') {
  const held = await reserve(pool, doc, service, 100000n, at(0))
  if (!held.ok) throw new Error('reserve refused')
  await confirm(pool, held.reservationId, id, 100000n, 'CREATED', at(0))
}

suite('late proof on an expired purchase', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB, max: 5 })
    process.env.RAMP_CLIENT_LIMITS_ENABLED = 'true'
    process.env.RAMP_CLIENT_KEY_SECRET = 'k'.repeat(32)
    process.env.DATABASE_URL = TEST_DB
    delete process.env.RAMP_CLIENT_LEVELS_JSON
    _resetParsedEnvForTests()
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      await pool.query(readFileSync(join(dir, f), 'utf8'))
    }
  })
  afterAll(async () => {
    await pool.end()
  })

  it('keeps counting an expired purchase without taking its open slot', async () => {
    await order('doc:l1', 'l1')
    await updateOperationStatus(pool, 'l1', 'EXPIRED', at(30))
    const usage = await loadUsage(pool, 'doc:l1', 'p2p_onramp', at(60))
    expect(usage.month).toBe(100000n)
    expect(usage.day).toBe(100000n)
    expect(usage.open).toBe(0)
    expect((await loadServiceTotals(pool, 'p2p_onramp', at(60))).month).toBe(100000n)
  })

  it('stops counting it 7 days and an hour after it expired', async () => {
    await order('doc:l2', 'l2')
    await updateOperationStatus(pool, 'l2', 'EXPIRED', at(30))
    expect((await loadUsage(pool, 'doc:l2', 'p2p_onramp', at(7 * DAY + 80))).month).toBe(100000n)
    expect((await loadUsage(pool, 'doc:l2', 'p2p_onramp', at(7 * DAY + 100))).month).toBe(0n)
  })

  it('counts a late completion once, also while it moves from expired to completed', async () => {
    await order('doc:l3', 'l3')
    await updateOperationStatus(pool, 'l3', 'EXPIRED', at(30))
    expect((await loadUsage(pool, 'doc:l3', 'p2p_onramp', at(DAY))).month).toBe(100000n)
    await updateOperationStatus(pool, 'l3', 'AWAITING_REVIEW', at(2 * DAY))
    await updateOperationStatus(pool, 'l3', 'COMPLETED', at(2 * DAY + 60))
    const usage = await loadUsage(pool, 'doc:l3', 'p2p_onramp', at(10 * DAY))
    expect(usage.month).toBe(100000n)
    expect(usage.open).toBe(0)
  })

  it('still frees an expired sale at once', async () => {
    await order('doc:l5', 'l5', 'p2p_offramp')
    await updateOperationStatus(pool, 'l5', 'EXPIRED', at(30))
    expect((await loadUsage(pool, 'doc:l5', 'p2p_offramp', at(60))).month).toBe(0n)
  })

  it('takes a corrected amount sent with the same status, once', async () => {
    await order('doc:c1', 'c1')
    await updateOperationStatus(pool, 'c1', 'AWAITING_REVIEW', at(10), 100000n)
    await updateOperationStatus(pool, 'c1', 'AWAITING_REVIEW', at(20), 80000n)
    const usage = await loadUsage(pool, 'doc:c1', 'p2p_onramp', at(30))
    expect(usage.month).toBe(80000n)
    await updateOperationStatus(pool, 'c1', 'AWAITING_REVIEW', at(15), 120000n)
    expect((await loadUsage(pool, 'doc:c1', 'p2p_onramp', at(30))).month).toBe(80000n)
  })

  it('keeps the amount when a notice carries none', async () => {
    await order('doc:c2', 'c2')
    await updateOperationStatus(pool, 'c2', 'AWAITING_REVIEW', at(10))
    expect((await loadUsage(pool, 'doc:c2', 'p2p_onramp', at(30))).month).toBe(100000n)
  })

  it('follows a completed order that upstream reopens and closes again', async () => {
    await order('doc:c3', 'c3')
    await updateOperationStatus(pool, 'c3', 'COMPLETED', at(10))
    await updateOperationStatus(pool, 'c3', 'CANCELLED', at(20))
    expect((await loadUsage(pool, 'doc:c3', 'p2p_onramp', at(30))).month).toBe(0n)
    await updateOperationStatus(pool, 'c3', 'COMPLETED', at(40), 90000n)
    expect((await loadUsage(pool, 'doc:c3', 'p2p_onramp', at(50))).month).toBe(90000n)
  })

  it('still frees a cancelled purchase at once', async () => {
    await order('doc:l6', 'l6')
    await updateOperationStatus(pool, 'l6', 'CANCELLED', at(30))
    expect((await loadUsage(pool, 'doc:l6', 'p2p_onramp', at(60))).month).toBe(0n)
  })
})
