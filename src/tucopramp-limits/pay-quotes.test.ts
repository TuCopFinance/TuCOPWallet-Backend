// The pay quote table on a real Postgres (TEST_DATABASE_URL).
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { findPayQuote, forgetPayQuote, PAY_QUOTE_TTL_MS, rememberPayQuote } from './pay-quotes'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
jest.setTimeout(60_000)

suite('pay quotes in Postgres', () => {
  let pool: Pool
  const NOW = new Date('2026-12-23T15:00:00.000Z')
  const later = (ms: number) => new Date(NOW.getTime() + ms)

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
    await pool.query('TRUNCATE ramp_client_pay_quotes')
  })

  it('finds a quote from a fresh pool, as after a restart', async () => {
    await rememberPayQuote(pool, 'qte_1', { clientKey: 'ck_a', units: 123456789n, fiat: { amount: '50000', currency: 'COP' } }, NOW)
    const fresh = new Pool({ connectionString: TEST_DB })
    try {
      expect(await findPayQuote(fresh, 'qte_1', later(60_000))).toEqual({
        clientKey: 'ck_a',
        units: 123456789n,
        fiat: { amount: '50000', currency: 'COP' },
      })
    } finally {
      await fresh.end()
    }
  })

  it('keeps a quote without a fiat amount', async () => {
    await rememberPayQuote(pool, 'qte_1', { clientKey: 'ck_a', units: 1n, fiat: null }, NOW)
    expect((await findPayQuote(pool, 'qte_1', NOW))?.fiat).toBeNull()
  })

  it('stops finding a quote once it expires', async () => {
    await rememberPayQuote(pool, 'qte_1', { clientKey: 'ck_a', units: 1n, fiat: null }, NOW)
    expect(await findPayQuote(pool, 'qte_1', later(PAY_QUOTE_TTL_MS - 1))).not.toBeNull()
    expect(await findPayQuote(pool, 'qte_1', later(PAY_QUOTE_TTL_MS))).toBeNull()
  })

  it('drops expired rows when a new quote comes in', async () => {
    await rememberPayQuote(pool, 'qte_old', { clientKey: 'ck_a', units: 1n, fiat: null }, NOW)
    await rememberPayQuote(pool, 'qte_new', { clientKey: 'ck_a', units: 2n, fiat: null }, later(PAY_QUOTE_TTL_MS))
    const { rows } = await pool.query<{ quote_id: string }>('SELECT quote_id FROM ramp_client_pay_quotes')
    expect(rows.map((r) => r.quote_id)).toEqual(['qte_new'])
  })

  it('never hands a quote id over to another client', async () => {
    await rememberPayQuote(pool, 'qte_1', { clientKey: 'ck_a', units: 1n, fiat: null }, NOW)
    await rememberPayQuote(pool, 'qte_1', { clientKey: 'ck_b', units: 999n, fiat: null }, NOW)
    expect(await findPayQuote(pool, 'qte_1', NOW)).toMatchObject({ clientKey: 'ck_a', units: 1n })
  })

  it('refreshes a quote answered again to the same client', async () => {
    await rememberPayQuote(pool, 'qte_1', { clientKey: 'ck_a', units: 1n, fiat: null }, NOW)
    await rememberPayQuote(pool, 'qte_1', { clientKey: 'ck_a', units: 7n, fiat: null }, later(60_000))
    expect((await findPayQuote(pool, 'qte_1', later(PAY_QUOTE_TTL_MS + 1000)))?.units).toBe(7n)
  })

  it('forgets a used quote', async () => {
    await rememberPayQuote(pool, 'qte_1', { clientKey: 'ck_a', units: 1n, fiat: null }, NOW)
    await forgetPayQuote(pool, 'qte_1')
    expect(await findPayQuote(pool, 'qte_1', NOW)).toBeNull()
  })
})
