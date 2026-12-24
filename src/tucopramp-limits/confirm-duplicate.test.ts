// Two holds confirmed with the same operation id, on a real Postgres.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { confirm, ensureClient, keepUnconfirmed, loadUsage, reserve } from './engine'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
let pool: Pool
jest.setTimeout(120_000)

const NOW = new Date('2026-12-10T15:00:00.000Z')
const dir = join(__dirname, '..', 'db', 'migrations')

suite('confirm with an operation id already recorded', () => {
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

  it('drops the second hold and counts the operation once', async () => {
    await ensureClient(pool, 'doc:d1')
    const a = await reserve(pool, 'doc:d1', 'p2p_onramp', 100000n, NOW)
    if (!a.ok) throw new Error('reserve refused')
    // A second hold that passed its check at the same moment as the first.
    const b = await pool.query<{ operation_id: string }>(
      `INSERT INTO ramp_client_operations (operation_id, client_key, service, amount_units, status, created_at)
       SELECT 'pending:twin', client_key, service, amount_units, status, created_at
         FROM ramp_client_operations WHERE operation_id = $1
       RETURNING operation_id`,
      [a.reservationId],
    )
    await Promise.all([
      confirm(pool, a.reservationId, 'op_same', 100000n, 'awaiting_funds', NOW),
      confirm(pool, b.rows[0]!.operation_id, 'op_same', 100000n, 'awaiting_funds', NOW),
    ])
    const { rows } = await pool.query('SELECT operation_id FROM ramp_client_operations WHERE client_key = $1', [
      'doc:d1',
    ])
    expect(rows.map((r) => r.operation_id)).toEqual(['op_same'])
    const usage = await loadUsage(pool, 'doc:d1', 'p2p_onramp', NOW)
    expect(usage.month).toBe(100000n)
    expect(usage.open).toBe(1)
  })

  it('drops the hold of a timed-out try once its retry with the same key is confirmed', async () => {
    await ensureClient(pool, 'doc:d2')
    const first = await reserve(pool, 'doc:d2', 'p2p_onramp', 100000n, NOW, { idempotencyKey: 'idem-1' })
    if (!first.ok) throw new Error('reserve refused')
    await keepUnconfirmed(pool, first.reservationId)
    const retry = await reserve(pool, 'doc:d2', 'p2p_onramp', 100000n, NOW, { idempotencyKey: 'idem-1' })
    if (!retry.ok) throw new Error('reserve refused')
    expect((await loadUsage(pool, 'doc:d2', 'p2p_onramp', NOW)).month).toBe(200000n)
    await confirm(pool, retry.reservationId, 'op_retry', 100000n, 'CREATED', NOW)
    const usage = await loadUsage(pool, 'doc:d2', 'p2p_onramp', NOW)
    expect(usage.month).toBe(100000n)
    expect(usage.open).toBe(1)
  })

  it('keeps a timed-out hold of another request', async () => {
    await ensureClient(pool, 'doc:d3')
    const other = await reserve(pool, 'doc:d3', 'p2p_onramp', 100000n, NOW, { idempotencyKey: 'idem-a' })
    if (!other.ok) throw new Error('reserve refused')
    await keepUnconfirmed(pool, other.reservationId)
    const next = await reserve(pool, 'doc:d3', 'p2p_onramp', 100000n, NOW, { idempotencyKey: 'idem-b' })
    if (!next.ok) throw new Error('reserve refused')
    await confirm(pool, next.reservationId, 'op_b', 100000n, 'CREATED', NOW)
    expect((await loadUsage(pool, 'doc:d3', 'p2p_onramp', NOW)).month).toBe(200000n)
  })

  it('never removes a confirmed operation or another service, whatever key a request reuses', async () => {
    await ensureClient(pool, 'doc:d4')
    await pool.query("UPDATE ramp_clients SET manual_level = 5 WHERE client_key = 'doc:d4'")
    const done = await reserve(pool, 'doc:d4', 'p2p_onramp', 100000n, NOW, { idempotencyKey: 'reused' })
    if (!done.ok) throw new Error('reserve refused')
    await confirm(pool, done.reservationId, 'op_done', 100000n, 'CREATED', NOW)
    const sale = await reserve(pool, 'doc:d4', 'p2p_offramp', 100000n, NOW, { idempotencyKey: 'reused' })
    if (!sale.ok) throw new Error('reserve refused')
    await keepUnconfirmed(pool, sale.reservationId)
    const again = await reserve(pool, 'doc:d4', 'p2p_onramp', 100000n, NOW, { idempotencyKey: 'reused' })
    if (!again.ok) throw new Error('reserve refused')
    await confirm(pool, again.reservationId, 'op_again', 100000n, 'CREATED', NOW)
    const { rows } = await pool.query(
      'SELECT operation_id, service FROM ramp_client_operations WHERE client_key = $1 ORDER BY service, operation_id',
      ['doc:d4'],
    )
    expect(rows.map((r) => r.service)).toEqual(['p2p_offramp', 'p2p_onramp', 'p2p_onramp'])
    expect(rows.slice(1).map((r) => r.operation_id)).toEqual(['op_again', 'op_done'])
  })
})
