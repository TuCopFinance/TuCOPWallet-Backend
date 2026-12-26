// Wallets that typed a P2P document but never completed an operation for it,
// on a real Postgres.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import {
  check,
  confirm,
  ensureClient,
  linkWallet,
  loadUsage,
  reserve,
  summarize,
  unlinkWallet,
  updateOperationStatus,
  walletProven,
  type Violation,
} from './engine'
import { DEFAULT_CONFIG } from './config'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
let pool: Pool

jest.setTimeout(30_000)

const NOW = new Date('2026-12-10T15:00:00.000Z')
const at = (min: number) => new Date(NOW.getTime() + min * 60_000)
const DOC = 'doc:victim'
const OWNER = '0x000000000000000000000000000000000000000a'
const SQUATTER = '0x000000000000000000000000000000000000000b'
const SECOND = '0x000000000000000000000000000000000000000c'
const THIRD = '0x000000000000000000000000000000000000000d'

suite('P2P wallets must prove themselves', () => {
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
    delete process.env.RAMP_CLIENT_LEVELS_JSON
    _resetParsedEnvForTests()
  }, 120_000)
  afterAll(async () => {
    await pool.end()
  })
  beforeEach(async () => {
    await pool.query(
      `TRUNCATE ramp_client_admin_log, ramp_client_pending_statuses, ramp_client_operations,
                ramp_client_wallets, ramp_client_wallet_unlinks, ramp_client_resources, ramp_clients CASCADE`,
    )
  })

  afterEach(() => {
    delete process.env.RAMP_CLIENT_LEVELS_JSON
    _resetParsedEnvForTests()
  })
  // The one-wallet rule is off by default; some cases turn it on.
  function oneWalletRule(): void {
    process.env.RAMP_CLIENT_LEVELS_JSON = JSON.stringify({ ...DEFAULT_CONFIG, one_wallet_per_document_up_to_level: 2 })
    _resetParsedEnvForTests()
  }

  let seq = 0
  // Places an onramp order from a wallet the way the proxy does: hold, confirm
  // with upstream's order id, link the signer.
  async function order(
    wallet: string,
    cop: number,
    when: Date,
    opts: { doc?: string; complete?: boolean } = {},
  ): Promise<{ id: string } | Violation> {
    const doc = opts.doc ?? DOC
    const held = await reserve(pool, doc, 'p2p_onramp', BigInt(cop), when, { wallet })
    if (!held.ok) return held.violation
    const id = `ord_${++seq}`
    await confirm(pool, held.reservationId, id, BigInt(cop), 'CREATED', when)
    await linkWallet(pool, wallet, doc)
    if (opts.complete) await updateOperationStatus(pool, id, 'COMPLETED', new Date(when.getTime() + 1000))
    return { id }
  }
  const ok = (r: { id: string } | Violation): string => {
    if (!('id' in r)) throw new Error(`refused: ${r.check}`)
    return r.id
  }

  it('the first completed operation proves the wallet, even when it lands before the link', async () => {
    const held = await reserve(pool, DOC, 'p2p_onramp', 200000n, NOW, { wallet: OWNER })
    if (!held.ok) throw new Error('refused')
    await confirm(pool, held.reservationId, 'ord_early', 200000n, 'CREATED', NOW)
    await updateOperationStatus(pool, 'ord_early', 'COMPLETED', at(1))
    expect(await walletProven(pool, DOC, OWNER)).toBe(false)
    await linkWallet(pool, OWNER, DOC)
    expect(await walletProven(pool, DOC, OWNER)).toBe(true)
  })

  it('a squatter cannot lock the owner out, and is locked out once the owner proves', async () => {
    oneWalletRule()
    const squat = ok(await order(SQUATTER, 200000, NOW))
    // The squatter's order never gets paid.
    await updateOperationStatus(pool, squat, 'EXPIRED', at(30))

    expect(await check(pool, DOC, 'p2p_onramp', 200000n, at(31), { wallet: OWNER })).toBeNull()
    ok(await order(OWNER, 200000, at(31), { complete: true }))
    expect(await walletProven(pool, DOC, OWNER)).toBe(true)

    expect(await check(pool, DOC, 'p2p_onramp', 200000n, at(40), { wallet: SQUATTER })).toMatchObject({
      check: 'identity_mismatch',
    })
    expect(await check(pool, DOC, 'p2p_onramp', 200000n, at(40), { wallet: OWNER })).toBeNull()
  })

  it("an unproven wallet's open order does not use up the owner's limits", async () => {
    await ensureClient(pool, DOC)
    await pool.query('UPDATE ramp_clients SET manual_level = 3 WHERE client_key = $1', [DOC])
    ok(await order(OWNER, 500000, NOW, { complete: true }))
    ok(await order(SQUATTER, 500000, at(1)))
    const doc = await loadUsage(pool, DOC, 'p2p_onramp', at(2))
    expect(doc).toEqual({ day: 500000n, month: 500000n, open: 0 })
    const pool2 = await loadUsage(pool, DOC, 'p2p_onramp', at(2), 'unproven')
    expect(pool2).toEqual({ day: 500000n, month: 500000n, open: 1 })
  })

  it("keeps an unproven wallet's order out of the document when its hold is gone at confirm", async () => {
    await ensureClient(pool, DOC)
    await pool.query('UPDATE ramp_clients SET manual_level = 3 WHERE client_key = $1', [DOC])
    ok(await order(OWNER, 500000, NOW, { complete: true }))
    const held = await reserve(pool, DOC, 'p2p_onramp', 400000n, at(1), { wallet: SQUATTER })
    if (!held.ok) throw new Error('reserve refused')
    // The hold disappears between confirm's read and its update.
    const racy = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('SET operation_id = $2')) {
          await pool.query('DELETE FROM ramp_client_operations WHERE operation_id = $1', [held.reservationId])
        }
        return pool.query(sql, params)
      },
    } as unknown as Pool
    await confirm(racy, held.reservationId, 'ord_gone', 400000n, 'CREATED', at(1))
    const { rows } = await pool.query('SELECT wallet_address FROM ramp_client_operations WHERE operation_id = $1', [
      'ord_gone',
    ])
    expect(rows[0]?.wallet_address).toBe(SQUATTER)
    expect((await loadUsage(pool, DOC, 'p2p_onramp', at(2))).day).toBe(500000n)
    expect((await loadUsage(pool, DOC, 'p2p_onramp', at(2), 'unproven')).day).toBe(400000n)
  })

  it("an unproven wallet's expired purchase waiting for a late receipt stays out of the owner's limits", async () => {
    await ensureClient(pool, DOC)
    await pool.query('UPDATE ramp_clients SET manual_level = 3 WHERE client_key = $1', [DOC])
    ok(await order(OWNER, 500000, NOW, { complete: true }))
    const late = ok(await order(SQUATTER, 400000, at(1)))
    await updateOperationStatus(pool, late, 'EXPIRED', at(30))
    expect((await loadUsage(pool, DOC, 'p2p_onramp', at(60))).day).toBe(500000n)
    expect((await loadUsage(pool, DOC, 'p2p_onramp', at(60), 'unproven')).day).toBe(400000n)
    expect(await check(pool, DOC, 'p2p_onramp', 1000000n, at(60), { wallet: OWNER })).toBeNull()
  })

  it("an unproven wallet's completed purchase counts in the document", async () => {
    await ensureClient(pool, DOC)
    await pool.query('UPDATE ramp_clients SET manual_level = 3 WHERE client_key = $1', [DOC])
    ok(await order(OWNER, 500000, NOW, { complete: true }))
    ok(await order(SQUATTER, 400000, at(1), { complete: true }))
    expect((await loadUsage(pool, DOC, 'p2p_onramp', at(2))).day).toBe(900000n)
  })

  it('unproven wallets together go over the document by at most one level-1 order', async () => {
    // Level 3: 1,000,000 per order, 3,000,000 a day, one open order.
    // Level 1: 500,000 per order.
    await ensureClient(pool, DOC)
    await pool.query('UPDATE ramp_clients SET manual_level = 3 WHERE client_key = $1', [DOC])
    ok(await order(OWNER, 500000, NOW, { complete: true }))
    ok(await order(OWNER, 1000000, at(1), { complete: true }))
    ok(await order(OWNER, 500000, at(2), { complete: true }))

    const first = ok(await order(SECOND, 500000, at(3)))
    expect(await order(SECOND, 600000, at(4))).toMatchObject({ check: 'open_operations', limit: '1' })
    expect(await order(THIRD, 100000, at(4))).toMatchObject({ check: 'open_operations', limit: '1' })
    const big = ok(await order(OWNER, 1000000, at(5)))

    await updateOperationStatus(pool, first, 'COMPLETED', at(6))
    await updateOperationStatus(pool, big, 'COMPLETED', at(6))
    const day = (await loadUsage(pool, DOC, 'p2p_onramp', at(7))).day
    expect(day).toBe(3500000n)
    expect(day - 3000000n).toBeLessThanOrEqual(500000n)
  })

  it('an unproven wallet is held to level-1 amounts on a higher-level document', async () => {
    await ensureClient(pool, DOC)
    await pool.query('UPDATE ramp_clients SET manual_level = 3 WHERE client_key = $1', [DOC])
    ok(await order(OWNER, 500000, NOW, { complete: true }))
    expect(await check(pool, DOC, 'p2p_onramp', 900000n, at(1), { wallet: SECOND })).toMatchObject({
      check: 'above_maximum',
      level: 3,
    })
    expect(await check(pool, DOC, 'p2p_onramp', 900000n, at(1), { wallet: OWNER })).toBeNull()
  })

  it('with the one-wallet rule on, a proven wallet of another document is a mismatch', async () => {
    oneWalletRule()
    ok(await order(OWNER, 200000, NOW, { doc: 'doc:other', complete: true }))
    expect(await check(pool, DOC, 'p2p_onramp', 200000n, at(1), { wallet: OWNER })).toMatchObject({
      check: 'identity_mismatch',
    })
  })

  it('a second proven wallet inherits the document level', async () => {
    await ensureClient(pool, DOC)
    await pool.query('UPDATE ramp_clients SET manual_level = 3 WHERE client_key = $1', [DOC])
    ok(await order(OWNER, 500000, NOW, { complete: true }))
    ok(await order(SECOND, 400000, at(1), { complete: true }))
    expect(await check(pool, DOC, 'p2p_onramp', 900000n, at(2), { wallet: SECOND })).toBeNull()
  })

  it('the summary says whether the wallet is proven and shows its share', async () => {
    await ensureClient(pool, DOC)
    await pool.query('UPDATE ramp_clients SET manual_level = 3 WHERE client_key = $1', [DOC])
    ok(await order(OWNER, 500000, NOW, { complete: true }))

    const fresh = await summarize(pool, DOC, ['p2p_onramp'], at(1), { wallet: SECOND })
    expect(fresh.wallet_proven).toBe(false)
    expect(fresh.level).toBe(3)
    expect(fresh.services.p2p_onramp).toMatchObject({
      max_per_operation: '500000',
      open_operations: { limit: 1, current: 0 },
    })

    const owner = await summarize(pool, DOC, ['p2p_onramp'], at(1), { wallet: OWNER })
    expect(owner.wallet_proven).toBe(true)
    expect(owner.services.p2p_onramp?.max_per_operation).toBe('1000000')

    const noWallet = await summarize(pool, DOC, ['p2p_onramp'], at(1))
    expect(noWallet.wallet_proven).toBeUndefined()

    const unknown = await summarize(pool, null, ['p2p_onramp'], at(1), { wallet: THIRD })
    expect(unknown.wallet_proven).toBe(false)
  })

  it('by default a second wallet is not refused, only held to level-1 amounts', async () => {
    ok(await order(SQUATTER, 200000, NOW, { complete: true }))
    expect(await check(pool, DOC, 'p2p_onramp', 200000n, at(1), { wallet: OWNER })).toBeNull()
    expect(await check(pool, DOC, 'p2p_onramp', 600000n, at(1), { wallet: OWNER })).toMatchObject({
      check: 'above_maximum',
    })
  })

  it('support can unlink a squatted wallet', async () => {
    oneWalletRule()
    ok(await order(SQUATTER, 200000, NOW, { complete: true }))
    expect(await check(pool, DOC, 'p2p_onramp', 200000n, at(1), { wallet: OWNER })).toMatchObject({
      check: 'identity_mismatch',
    })
    expect(await unlinkWallet(pool, SQUATTER, DOC)).toBe(true)
    expect(await unlinkWallet(pool, SQUATTER, DOC)).toBe(false)
    expect(await check(pool, DOC, 'p2p_onramp', 200000n, at(1), { wallet: OWNER })).toBeNull()
  })

  it('an unlinked wallet that comes back starts unproven, whatever it did before', async () => {
    ok(await order(SQUATTER, 200000, NOW, { complete: true }))
    const late = ok(await order(SQUATTER, 200000, at(1)))
    expect(await walletProven(pool, DOC, SQUATTER)).toBe(true)
    expect(await unlinkWallet(pool, SQUATTER, DOC, at(2))).toBe(true)

    // Its next request links it again.
    await linkWallet(pool, SQUATTER, DOC)
    expect(await walletProven(pool, DOC, SQUATTER)).toBe(false)
    // An order placed before the unlink that completes now does not prove it.
    await updateOperationStatus(pool, late, 'COMPLETED', at(3))
    expect(await walletProven(pool, DOC, SQUATTER)).toBe(false)
    expect(await check(pool, DOC, 'p2p_onramp', 100000n, at(4), { wallet: SQUATTER })).toBeNull()
    expect(await summarize(pool, DOC, ['p2p_onramp'], at(4), { wallet: SQUATTER })).toMatchObject({
      wallet_proven: false,
    })

    // A new operation after the unlink still can.
    const next = ok(await order(SQUATTER, 100000, at(5)))
    await updateOperationStatus(pool, next, 'COMPLETED', at(6))
    expect(await walletProven(pool, DOC, SQUATTER)).toBe(true)
  })

  it('a wallet moved to another document starts unproven there', async () => {
    ok(await order(OWNER, 200000, NOW, { complete: true }))
    await ensureClient(pool, 'doc:other')
    await linkWallet(pool, OWNER, 'doc:other')
    expect(await walletProven(pool, 'doc:other', OWNER)).toBe(false)
  })
})
