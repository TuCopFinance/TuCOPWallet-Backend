// When a wallet counts as proven for a document, on a real Postgres.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { confirm, ensureClient, linkWallet, reserve, walletProven } from './engine'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
let pool: Pool
jest.setTimeout(120_000)

const NOW = new Date('2026-12-10T15:00:00.000Z')
const WALLET = '0x00000000000000000000000000000000000000aa'
const dir = join(__dirname, '..', 'db', 'migrations')

suite('walletProven', () => {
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

  it('is false for a wallet never linked to the document', async () => {
    await ensureClient(pool, 'doc:nobody')
    expect(await walletProven(pool, 'doc:nobody', WALLET)).toBe(false)
  })

  it('is false for a link made by an order that never completed', async () => {
    await ensureClient(pool, 'doc:other')
    const held = await reserve(pool, 'doc:other', 'p2p_onramp', 100000n, NOW, { wallet: WALLET })
    if (!held.ok) throw new Error('reserve refused')
    await confirm(pool, held.reservationId, 'op_unpaid', 100000n, 'AWAITING_PROOF', NOW)
    await linkWallet(pool, WALLET, 'doc:other')
    expect(await walletProven(pool, 'doc:other', WALLET)).toBe(false)
  })

  it('is true once an order of that wallet for the document completed', async () => {
    await ensureClient(pool, 'doc:owner')
    const held = await reserve(pool, 'doc:owner', 'p2p_onramp', 100000n, NOW, { wallet: WALLET })
    if (!held.ok) throw new Error('reserve refused')
    await confirm(pool, held.reservationId, 'op_paid', 100000n, 'COMPLETED', NOW)
    await linkWallet(pool, WALLET, 'doc:owner')
    expect(await walletProven(pool, 'doc:owner', WALLET)).toBe(true)
  })
})
