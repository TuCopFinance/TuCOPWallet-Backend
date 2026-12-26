// H3 checks on a real Postgres: statuses parked before confirm, unconfirmed holds.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import {
  confirm,
  keepUnconfirmed,
  loadUsage,
  reserve,
  summarize,
  updateOperationStatus,
  withTransaction,
} from './engine'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
const NOW = new Date('2026-12-10T15:00:00.000Z')
const at = (min: number) => new Date(NOW.getTime() + min * 60_000)
let pool: Pool

jest.setTimeout(30_000)

suite('H3 parked statuses', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB })
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    const dir = join(__dirname, '..', 'db', 'migrations')
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      await pool.query(readFileSync(join(dir, f), 'utf8'))
    }
    process.env.RAMP_CLIENT_LIMITS_ENABLED = 'true'
    process.env.RAMP_CLIENT_KEY_SECRET = 'k'.repeat(32)
    process.env.DATABASE_URL = TEST_DB
    _resetParsedEnvForTests()
  }, 120_000)
  afterAll(async () => {
    await pool.end()
  })
  beforeEach(async () => {
    await pool.query(
      'TRUNCATE ramp_client_pending_statuses, ramp_client_operations, ramp_client_wallets, ramp_clients CASCADE',
    )
  })

  async function rowOf(id: string) {
    const { rows } = await pool.query('SELECT status FROM ramp_client_operations WHERE operation_id = $1', [id])
    return rows[0]?.status ?? null
  }
  async function parked() {
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM ramp_client_pending_statuses')
    return rows[0].n as number
  }

  it('a cancel that beats confirm is applied when confirm lands, and frees the limit', async () => {
    const key = 'doc:h3a'
    expect(await updateOperationStatus(pool, 'ord_a', 'CANCELLED', at(2))).toBeNull()
    expect(await parked()).toBe(1)
    const held = await reserve(pool, key, 'p2p_onramp', 400_000n, NOW)
    if (!held.ok) throw new Error('reserve failed')
    await confirm(pool, held.reservationId, 'ord_a', 400_000n, 'CREATED', at(1))
    expect(await rowOf('ord_a')).toBe('CANCELLED')
    expect(await parked()).toBe(0)
    const s = await summarize(pool, key, ['p2p_onramp'], NOW)
    expect(s.services.p2p_onramp?.day?.used).toBe('0')
    expect(s.services.p2p_onramp?.open_operations?.current).toBe(0)
  })

  it('a corrected amount parked before confirm replaces the confirmed amount', async () => {
    const key = 'doc:h3amt'
    await updateOperationStatus(pool, 'ord_amt', 'PENDING_PAYMENT', at(2), 250_000n)
    await updateOperationStatus(pool, 'ord_amt', 'PAID', at(3))
    const held = await reserve(pool, key, 'p2p_onramp', 400_000n, NOW)
    if (!held.ok) throw new Error('reserve failed')
    await confirm(pool, held.reservationId, 'ord_amt', 400_000n, 'CREATED', at(1))
    const { rows } = await pool.query(
      'SELECT status, amount_units::text AS amount FROM ramp_client_operations WHERE operation_id = $1',
      ['ord_amt'],
    )
    expect(rows[0]).toEqual({ status: 'PAID', amount: '250000' })
    expect(await parked()).toBe(0)
  })

  it('a parked status older than the confirmed one does not win, and is cleared', async () => {
    const key = 'doc:h3b'
    await updateOperationStatus(pool, 'ord_b', 'PENDING_PAYMENT', at(1))
    const held = await reserve(pool, key, 'p2p_onramp', 400_000n, NOW)
    if (!held.ok) throw new Error('reserve failed')
    await confirm(pool, held.reservationId, 'ord_b', 400_000n, 'PAID', at(3))
    expect(await rowOf('ord_b')).toBe('PAID')
    expect(await parked()).toBe(0)
  })

  it('a confirm without upstream time accepts any later status', async () => {
    const key = 'doc:h3c'
    const held = await reserve(pool, key, 'p2p_onramp', 400_000n, NOW)
    if (!held.ok) throw new Error('reserve failed')
    await confirm(pool, held.reservationId, 'ord_c', 400_000n, 'CREATED', null)
    await updateOperationStatus(pool, 'ord_c', 'EXPIRED', at(-5))
    expect(await rowOf('ord_c')).toBe('EXPIRED')
  })

  it('a parked REJECTED on-ramp records an incident once confirmed', async () => {
    const key = 'doc:h3d'
    await updateOperationStatus(pool, 'ord_d', 'REJECTED', at(2))
    const held = await reserve(pool, key, 'p2p_onramp', 400_000n, NOW)
    if (!held.ok) throw new Error('reserve failed')
    await confirm(pool, held.reservationId, 'ord_d', 400_000n, 'CREATED', at(1))
    const { rows } = await pool.query('SELECT last_incident_at, incident_count FROM ramp_clients WHERE client_key = $1', [key])
    expect(rows[0].incident_count).toBe(1)
  })

  it('statuses for operations never seen here stay parked', async () => {
    for (let i = 0; i < 5; i += 1) await updateOperationStatus(pool, `ord_foreign_${i}`, 'COMPLETED', at(i))
    expect(await parked()).toBe(5)
  })

  it('parking purges statuses parked more than 30 days ago', async () => {
    await pool.query(
      `INSERT INTO ramp_client_pending_statuses (operation_id, status, status_at, created_at)
       VALUES ('ord_old', 'COMPLETED', now() - interval '31 days', now() - interval '31 days'),
              ('ord_recent', 'COMPLETED', now() - interval '29 days', now() - interval '29 days')`,
    )
    await updateOperationStatus(pool, 'ord_new', 'COMPLETED', at(0))
    const { rows } = await pool.query('SELECT operation_id FROM ramp_client_pending_statuses ORDER BY 1')
    expect(rows.map((r) => r.operation_id)).toEqual(['ord_new', 'ord_recent'])
  })

  it('an unconfirmed hold counts for 24 hours, a plain hold only 10 minutes', async () => {
    const kept = await reserve(pool, 'doc:h3e', 'p2p_onramp', 400_000n, NOW)
    const plain = await reserve(pool, 'doc:h3e2', 'p2p_onramp', 100_000n, NOW)
    if (!kept.ok || !plain.ok) throw new Error('reserve failed')
    await keepUnconfirmed(pool, kept.reservationId)
    expect(await rowOf(kept.reservationId)).toBe('UNCONFIRMED')
    const month = async (key: string, min: number) => (await loadUsage(pool, key, 'p2p_onramp', at(min))).month
    expect(await month('doc:h3e', 30)).toBe(400_000n)
    expect(await month('doc:h3e', 23 * 60)).toBe(400_000n)
    expect(await month('doc:h3e', 25 * 60)).toBe(0n)
    expect(await month('doc:h3e2', 5)).toBe(100_000n)
    expect(await month('doc:h3e2', 30)).toBe(0n)
  })

  it('an unconfirmed hold counts its amount but frees the open-operation slot', async () => {
    const key = 'doc:h3g'
    const first = await reserve(pool, key, 'p2p_onramp', 200_000n, NOW)
    if (!first.ok) throw new Error('reserve failed')
    const blocked = await reserve(pool, key, 'p2p_onramp', 200_000n, at(1))
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.violation.check).toBe('open_operations')
    await keepUnconfirmed(pool, first.reservationId)
    const usage = await loadUsage(pool, key, 'p2p_onramp', at(2))
    expect(usage.open).toBe(0)
    expect(usage.month).toBe(200_000n)
    const second = await reserve(pool, key, 'p2p_onramp', 200_000n, at(2))
    expect(second.ok).toBe(true)
  })

  it('keepUnconfirmed leaves a confirmed operation alone', async () => {
    const key = 'doc:h3f'
    const held = await reserve(pool, key, 'p2p_onramp', 400_000n, NOW)
    if (!held.ok) throw new Error('reserve failed')
    await confirm(pool, held.reservationId, 'ord_f', 400_000n, 'CREATED', at(1))
    await keepUnconfirmed(pool, 'ord_f')
    expect(await rowOf('ord_f')).toBe('CREATED')
  })
})

suite('connection lost inside a limits transaction', () => {
  let small: Pool
  beforeAll(() => {
    small = new Pool({ connectionString: TEST_DB, max: 1 })
    small.on('error', () => undefined)
  })
  afterAll(async () => {
    await small.end()
  })

  it('fails the transaction without an unhandled error and the pool keeps working', async () => {
    const killer = new Pool({ connectionString: TEST_DB, max: 1 })
    const done = withTransaction(small, async (q) => {
      const pid = (await q.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      await killer.query('SELECT pg_terminate_backend($1)', [pid])
      await new Promise((r) => setTimeout(r, 200))
      await q.query('SELECT 1')
    })
    await expect(done).rejects.toBeDefined()
    await killer.end()
    const { rows } = await small.query('SELECT 1 AS ok')
    expect(rows[0].ok).toBe(1)
  })
})
