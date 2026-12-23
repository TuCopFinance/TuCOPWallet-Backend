// More wallet-proof and parked-notice cases on a real Postgres (from Tester).
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { chargeEvent, recordOwnership } from './direct-accounting'
import {
  confirm,
  ensureClient,
  linkWallet,
  reserve,
  unlinkWallet,
  updateOperationStatus,
  walletProven,
} from './engine'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
let pool: Pool
jest.setTimeout(120_000)

const NOW = new Date('2026-12-10T15:00:00.000Z')
const at = (min: number) => new Date(NOW.getTime() + min * 60_000)
const DOC = 'doc:t'
const OWNER = '0x00000000000000000000000000000000000000aa'
const w = (i: number) => `0x${i.toString(16).padStart(40, '0')}`
const dir = join(__dirname, '..', 'db', 'migrations')
const files = readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()

async function migrate(upTo?: string) {
  for (const f of files) {
    if (upTo && f > upTo) break
    await pool.query(readFileSync(join(dir, f), 'utf8'))
  }
}

suite('tester H2 extra', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB, max: 20 })
    process.env.RAMP_CLIENT_LIMITS_ENABLED = 'true'
    process.env.RAMP_CLIENT_KEY_SECRET = 'k'.repeat(32)
    process.env.DATABASE_URL = TEST_DB
    delete process.env.RAMP_CLIENT_LEVELS_JSON
    _resetParsedEnvForTests()
  })
  afterAll(async () => {
    await pool.end()
  })

  it('migration g backfill: only single-wallet documents with a completed op are proven; g runs twice', async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    const g = files.find((f) => f.startsWith('20261211g'))!
    await migrate(files[files.indexOf(g) - 1])
    for (const k of ['doc:a', 'doc:b', 'doc:c']) await ensureClient(pool, k)
    await pool.query(
      `INSERT INTO ramp_client_wallets (wallet_address, client_key) VALUES
        ($1, 'doc:a'), ($2, 'doc:b'), ($3, 'doc:b'), ($4, 'doc:c')`,
      [w(1), w(2), w(3), w(4)],
    )
    await pool.query(
      `INSERT INTO ramp_client_operations (operation_id, client_key, service, amount_units, status, created_at) VALUES
        ('o1', 'doc:a', 'p2p_onramp', 1000, 'COMPLETED', now()),
        ('o2', 'doc:b', 'p2p_onramp', 1000, 'COMPLETED', now()),
        ('o3', 'doc:c', 'p2p_onramp', 1000, 'CREATED', now())`,
    )
    await pool.query(readFileSync(join(dir, g), 'utf8'))
    await pool.query(readFileSync(join(dir, g), 'utf8'))
    const { rows } = await pool.query(
      'SELECT wallet_address, proven_at IS NOT NULL AS p FROM ramp_client_wallets ORDER BY wallet_address',
    )
    expect(rows.map((r) => r.p)).toEqual([true, false, false, false])
  })

  describe('on a fresh schema', () => {
    beforeAll(async () => {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
      await migrate()
    })
    beforeEach(async () => {
      await pool.query(
        `TRUNCATE tucopramp_webhook_dead_letters, ramp_client_unowned_events, ramp_client_admin_log,
                  ramp_client_pending_statuses, ramp_client_operations, ramp_client_wallets, ramp_client_wallet_unlinks,
                  ramp_client_resources, ramp_clients CASCADE`,
      )
    })

    async function provenOwnerOnLevel3() {
      await ensureClient(pool, DOC)
      await pool.query('UPDATE ramp_clients SET manual_level = 3 WHERE client_key = $1', [DOC])
      const h = await reserve(pool, DOC, 'p2p_onramp', 100000n, NOW, { wallet: OWNER })
      if (!h.ok) throw new Error('owner refused')
      await confirm(pool, h.reservationId, 'own_1', 100000n, 'CREATED', NOW)
      await linkWallet(pool, OWNER, DOC)
      await updateOperationStatus(pool, 'own_1', 'COMPLETED', at(1))
      expect(await walletProven(pool, DOC, OWNER)).toBe(true)
    }

    it('8 unproven wallets racing: exactly one hold is taken', async () => {
      await provenOwnerOnLevel3()
      const res = await Promise.all(
        Array.from({ length: 8 }, (_, i) => reserve(pool, DOC, 'p2p_onramp', 100000n, at(2), { wallet: w(100 + i) })),
      )
      expect(res.filter((r) => r.ok)).toHaveLength(1)
      const refused = res.filter((r) => !r.ok) as { ok: false; violation: { check: string } }[]
      expect(new Set(refused.map((r) => r.violation.check))).toEqual(new Set(['open_operations']))
    })

    it('owner and squatters racing: the owner always gets through', async () => {
      await provenOwnerOnLevel3()
      const res = await Promise.all([
        ...Array.from({ length: 5 }, (_, i) => reserve(pool, DOC, 'p2p_onramp', 100000n, at(2), { wallet: w(200 + i) })),
        reserve(pool, DOC, 'p2p_onramp', 100000n, at(2), { wallet: OWNER }),
      ])
      expect(res[5]!.ok).toBe(true)
      // Who takes the client lock first decides the squatters' share: a
      // squatter ahead of the owner gets the one unproven slot, while the
      // owner's open order also fills the document's single open slot, which
      // still applies to unproven wallets. So one squatter at most, never more.
      expect(res.slice(0, 5).filter((r) => r.ok).length).toBeLessThanOrEqual(1)
    })

    it('a squatter ahead of the owner takes the unproven slot and the owner still gets through', async () => {
      await provenOwnerOnLevel3()
      expect((await reserve(pool, DOC, 'p2p_onramp', 100000n, at(2), { wallet: w(210) })).ok).toBe(true)
      expect((await reserve(pool, DOC, 'p2p_onramp', 100000n, at(2), { wallet: OWNER })).ok).toBe(true)
      expect((await reserve(pool, DOC, 'p2p_onramp', 100000n, at(2), { wallet: w(211) })).ok).toBe(false)
    })

    it("the owner's open order fills the document's open slot for squatters too", async () => {
      await provenOwnerOnLevel3()
      expect((await reserve(pool, DOC, 'p2p_onramp', 100000n, at(2), { wallet: OWNER })).ok).toBe(true)
      const late = await reserve(pool, DOC, 'p2p_onramp', 100000n, at(2), { wallet: w(212) })
      expect(late.ok).toBe(false)
      expect((late as { ok: false; violation: { check: string } }).violation.check).toBe('open_operations')
    })

    it('a COMPLETED status parked before the order exists proves the wallet on confirm', async () => {
      await ensureClient(pool, DOC)
      await updateOperationStatus(pool, 'early_1', 'COMPLETED', at(5))
      const h = await reserve(pool, DOC, 'p2p_onramp', 100000n, NOW, { wallet: OWNER })
      if (!h.ok) throw new Error('refused')
      await linkWallet(pool, OWNER, DOC)
      expect(await walletProven(pool, DOC, OWNER)).toBe(false)
      await confirm(pool, h.reservationId, 'early_1', 100000n, 'CREATED', NOW)
      expect(await walletProven(pool, DOC, OWNER)).toBe(true)
    })

    it('mixed-case signer is proven and matched', async () => {
      await ensureClient(pool, DOC)
      const upper = '0x00000000000000000000000000000000000000AB'
      const h = await reserve(pool, DOC, 'p2p_onramp', 100000n, NOW, { wallet: upper })
      if (!h.ok) throw new Error('refused')
      await confirm(pool, h.reservationId, 'mc_1', 100000n, 'CREATED', NOW)
      await linkWallet(pool, upper, DOC)
      await updateOperationStatus(pool, 'mc_1', 'COMPLETED', at(1))
      expect(await walletProven(pool, DOC, upper.toLowerCase())).toBe(true)
      expect(await walletProven(pool, DOC, upper)).toBe(true)
    })

    it('an unlinked proven wallet stays unproven when it links back', async () => {
      await provenOwnerOnLevel3()
      expect(await unlinkWallet(pool, OWNER, DOC, at(2))).toBe(true)
      await linkWallet(pool, OWNER, DOC)
      expect(await walletProven(pool, DOC, OWNER)).toBe(false)
    })

    it('a parked notice that fails inside Postgres is dead-lettered; ownership and the good notice commit', async () => {
      const key = 'party:px'
      await ensureClient(pool, key, { verified: true })
      const d = (id: string, amount: string) => ({
        event_id: id,
        deposit_id: 'dep_x',
        amount: { amount, asset: 'USDC' },
        created_at: '2026-12-10T15:00:00.000Z',
      })
      await chargeEvent(pool, 'deposit.received', 'ev_a_huge', d('ev_a_huge', '1e30'), null)
      await chargeEvent(pool, 'deposit.received', 'ev_b_good', d('ev_b_good', '5'), null)
      let err: unknown
      try {
        await recordOwnership(pool, 'dep_x', key, 'deposit')
      } catch (e) {
        err = e
      }
      expect(err).toBeUndefined()
      const owner = await pool.query(`SELECT client_key FROM ramp_client_resources WHERE resource_id = 'dep_x'`)
      expect(owner.rows[0]?.client_key).toBe(key)
      const good = await pool.query(`SELECT amount_units FROM ramp_client_operations WHERE operation_id = 'ev_b_good'`)
      expect(good.rows[0]?.amount_units).toBe('5000000')
      const parked = await pool.query('SELECT event_id FROM ramp_client_unowned_events')
      expect(parked.rows).toEqual([])
      const dead = await pool.query(`SELECT * FROM tucopramp_webhook_dead_letters WHERE event_id = 'ev_a_huge'`)
      expect(dead.rows).toHaveLength(1)
      expect(JSON.stringify(dead.rows[0])).not.toContain('1e30')
    })
  })
})
