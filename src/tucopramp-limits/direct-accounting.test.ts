// Charging deposit and withdrawal notices, and parking the ones whose owner is
// not known yet, on a real Postgres.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { applyDepositStage, chargeEvent, recordOwnership } from './direct-accounting'
import { ensureClient, linkResource } from './engine'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
let pool: Pool

jest.setTimeout(30_000)

const deposit = (eventId: string, depositId: string, amount: unknown) => ({
  event_id: eventId,
  deposit_id: depositId,
  amount,
  created_at: '2026-12-10T15:00:00.000Z',
})
const withdrawal = (payoutId: string, withdrawalId: string, amount: string, status = 'completed') => ({
  payout_id: payoutId,
  withdrawal_id: withdrawalId,
  status,
  amount: { amount, asset: 'USDC' },
  created_at: '2026-12-10T15:00:00.000Z',
  updated_at: '2026-12-10T15:05:00.000Z',
})

suite('direct notices: charge, park and apply on ownership', () => {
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
      `TRUNCATE tucopramp_webhook_dead_letters, ramp_client_unowned_events, ramp_client_pauses, ramp_client_resources,
                ramp_client_pending_statuses, ramp_client_operations, ramp_client_wallets,
                ramp_clients CASCADE`,
    )
  })

  async function party(id: string): Promise<string> {
    const key = `party:${id}`
    await ensureClient(pool, key, { verified: true })
    return key
  }
  async function operation(id: string) {
    const { rows } = await pool.query(
      'SELECT client_key, service, amount_units, status, fiat_amount, fiat_currency FROM ramp_client_operations WHERE operation_id = $1',
      [id],
    )
    return rows[0] ?? null
  }
  async function parked() {
    const { rows } = await pool.query('SELECT event_id, type, resource_id FROM ramp_client_unowned_events ORDER BY event_id')
    return rows
  }

  it('charges a notice whose owner is known', async () => {
    const key = await party('p1')
    await linkResource(pool, 'dep_1', key, 'deposit')
    const out = await chargeEvent(pool, 'deposit.received', 'ev_1', deposit('ev_1', 'dep_1', { amount: '25', asset: 'USDC' }), null)
    expect(out).toEqual({ kind: 'charged', charged: { clientKey: key, service: 'deposit' } })
    expect(await operation('ev_1')).toMatchObject({ client_key: key, service: 'deposit', amount_units: '25000000' })
    expect(await parked()).toEqual([])
  })

  it('parks a notice with no known owner, once', async () => {
    const data = withdrawal('po_1', 'wd_1', '40')
    expect(await chargeEvent(pool, 'withdraw.drained', 'ev_w1', data, null)).toEqual({ kind: 'parked' })
    expect(await chargeEvent(pool, 'withdraw.drained', 'ev_w1', data, null)).toEqual({ kind: 'parked' })
    expect(await parked()).toEqual([{ event_id: 'ev_w1', type: 'withdraw.drained', resource_id: 'wd_1' }])
    expect(await operation('po_1')).toBeNull()
  })

  it('skips a notice without an account or address', async () => {
    const out = await chargeEvent(pool, 'deposit.received', 'ev_x', { event_id: 'ev_x' }, null)
    expect(out).toEqual({ kind: 'skipped' })
    expect(await parked()).toEqual([])
  })

  it('recording the owner charges the parked notices in the same step', async () => {
    const key = await party('p2')
    await chargeEvent(pool, 'withdraw.drained', 'ev_w2', withdrawal('po_2', 'wd_2', '40'), null)
    await chargeEvent(pool, 'withdraw.drained', 'ev_w3', withdrawal('po_3', 'wd_2', '60'), null)
    await chargeEvent(pool, 'deposit.received', 'ev_d9', deposit('ev_d9', 'dep_other', { amount: '5', asset: 'USDC' }), null)

    const charged = await recordOwnership(pool, 'wd_2', key, 'withdraw')
    expect(charged).toEqual([
      { clientKey: key, service: 'withdraw' },
      { clientKey: key, service: 'withdraw' },
    ])
    expect(await operation('po_2')).toMatchObject({ client_key: key, amount_units: '40000000', status: 'completed' })
    expect(await operation('po_3')).toMatchObject({ client_key: key, amount_units: '60000000' })
    // Another account's notice keeps waiting.
    expect(await parked()).toEqual([{ event_id: 'ev_d9', type: 'deposit.received', resource_id: 'dep_other' }])

    // Recording the same owner again charges nothing twice.
    expect(await recordOwnership(pool, 'wd_2', key, 'withdraw')).toEqual([])
  })

  it('a parked fiat deposit is kept in pesos for the sweep to convert', async () => {
    const key = await party('p3')
    await chargeEvent(pool, 'deposit.received', 'ev_cop', deposit('ev_cop', 'dep_3', { amount: '400000', asset: 'COP' }), null)
    const charged = await recordOwnership(pool, 'dep_3', key, 'deposit')
    expect(charged).toEqual([{ clientKey: key, service: 'deposit' }])
    expect(await operation('ev_cop')).toMatchObject({
      client_key: key,
      amount_units: '0',
      fiat_amount: '400000',
      fiat_currency: 'COP',
    })
  })

  it('an account owned by someone else does not take the parked notices', async () => {
    const owner = await party('p4')
    const other = await party('p5')
    await linkResource(pool, 'dep_4', owner, 'deposit')
    await pool.query(
      `INSERT INTO ramp_client_unowned_events (event_id, type, resource_id, data) VALUES ('ev_4', 'deposit.received', 'dep_4', $1::jsonb)`,
      [JSON.stringify(deposit('ev_4', 'dep_4', { amount: '5', asset: 'USDC' }))],
    )
    expect(await recordOwnership(pool, 'dep_4', other, 'deposit')).toEqual([])
    expect(await operation('ev_4')).toBeNull()
    expect(await parked()).toHaveLength(1)
  })

  it('a failed ownership record leaves the parked notices in place', async () => {
    await chargeEvent(pool, 'deposit.received', 'ev_5', deposit('ev_5', 'dep_5', { amount: '5', asset: 'USDC' }), null)
    // No such client: the link breaks the foreign key and the step rolls back.
    await expect(recordOwnership(pool, 'dep_5', 'party:missing', 'deposit')).rejects.toThrow()
    expect(await parked()).toHaveLength(1)
    expect(await operation('ev_5')).toBeNull()
  })

  const payment = (eventId: string, amount: unknown) => ({
    event_id: eventId,
    provider_payment_id: 'pp_db',
    deposit_id: 'dep_pay',
    amount,
    received_at: '2026-12-22T10:00:00.000Z',
  })
  const usage = async () =>
    (
      await pool.query(
        `SELECT operation_id, amount_units::text AS units, status FROM ramp_client_operations
          WHERE operation_id LIKE 'payment:%' ORDER BY operation_id`,
      )
    ).rows

  it('counts a payment once even when two notices name it', async () => {
    await ensureClient(pool, 'party:pty_pay')
    await linkResource(pool, 'dep_pay', 'party:pty_pay', 'deposit')
    await chargeEvent(pool, 'deposit.received', 'ev_line_1', payment('ev_line_1', { amount: '25', asset: 'USDC' }), null)
    await chargeEvent(pool, 'deposit.received', 'ev_line_2', payment('ev_line_2', { amount: '25', asset: 'USDC' }), null)
    expect(await usage()).toEqual([{ operation_id: 'payment:pp_db', units: '25000000', status: 'received' }])
  })

  it('a returned payment is refunded, once, and a repeat changes nothing', async () => {
    await ensureClient(pool, 'party:pty_pay')
    await linkResource(pool, 'dep_pay', 'party:pty_pay', 'deposit')
    await chargeEvent(pool, 'deposit.received', 'ev_r1', payment('ev_r1', { amount: '25', asset: 'USDC' }), null)
    const returned = { provider_payment_id: 'pp_db', returned_at: '2026-12-22T12:00:00.000Z' }
    const first = await applyDepositStage(pool, 'deposit.returned', returned)
    expect(first).toMatchObject({ clientKey: 'party:pty_pay', service: 'deposit', status: 'refunded' })
    await applyDepositStage(pool, 'deposit.returned', returned)
    // An older stage arriving late does not undo the refund.
    await applyDepositStage(pool, 'deposit.completed', {
      provider_payment_id: 'pp_db',
      completed_at: '2026-12-22T10:05:00.000Z',
    })
    expect(await usage()).toEqual([{ operation_id: 'payment:pp_db', units: '25000000', status: 'refunded' }])
  })

  it('a refund that arrives before its payment applies once the payment is charged', async () => {
    await ensureClient(pool, 'party:pty_pay')
    await linkResource(pool, 'dep_pay', 'party:pty_pay', 'deposit')
    expect(
      await applyDepositStage(pool, 'deposit.returned', {
        provider_payment_id: 'pp_db',
        returned_at: '2026-12-22T12:00:00.000Z',
      }),
    ).toBeNull()
    await chargeEvent(pool, 'deposit.received', 'ev_r2', payment('ev_r2', { amount: '25', asset: 'USDC' }), null)
    expect(await usage()).toEqual([{ operation_id: 'payment:pp_db', units: '25000000', status: 'refunded' }])
  })

  it('a parked payment that names only fiat_received is counted once its owner is known', async () => {
    await ensureClient(pool, 'party:pty_fr')
    const data = {
      event_id: 'ev_fr',
      provider_payment_id: 'pp_fr',
      deposit_id: 'dep_fr',
      fiat_received: { amount: '12', asset: 'USDC', rail: 'x' },
      received_at: '2026-12-22T10:00:00.000Z',
    }
    expect(await chargeEvent(pool, 'deposit.received', 'ev_fr', data, null)).toEqual({ kind: 'parked' })
    const { rows } = await pool.query(`SELECT data FROM ramp_client_unowned_events WHERE event_id = 'ev_fr'`)
    expect(rows[0].data.fiat_received).toEqual({ amount: '12', asset: 'USDC' })
    expect(await recordOwnership(pool, 'dep_fr', 'party:pty_fr', 'deposit')).toEqual([
      { clientKey: 'party:pty_fr', service: 'deposit' },
    ])
    expect(await usage()).toContainEqual({ operation_id: 'payment:pp_fr', units: '12000000', status: 'received' })
  })

  it('keeps only what charging needs while a notice waits', async () => {
    const data = {
      ...deposit('ev_slim', 'dep_slim', { amount: '5', asset: 'USDC', note: 'x' }),
      payer_name: 'SOMEONE',
      payer_document: '1098765432',
    }
    await chargeEvent(pool, 'deposit.received', 'ev_slim', data, null)
    const { rows } = await pool.query(`SELECT data FROM ramp_client_unowned_events WHERE event_id = 'ev_slim'`)
    expect(rows[0].data).toEqual({
      event_id: 'ev_slim',
      deposit_id: 'dep_slim',
      amount: { amount: '5', asset: 'USDC' },
      created_at: '2026-12-10T15:00:00.000Z',
    })
  })

  it('a parked notice that cannot be charged is set aside and the owner is still recorded', async () => {
    const key = await party('p6')
    await chargeEvent(pool, 'deposit.received', 'ev_bad', deposit('ev_bad', 'dep_6', { amount: 'not-a-number', asset: 'USDC' }), null)
    await chargeEvent(pool, 'deposit.received', 'ev_good', deposit('ev_good', 'dep_6', { amount: '5', asset: 'USDC' }), null)
    const charged = await recordOwnership(pool, 'dep_6', key, 'deposit')
    expect(charged).toEqual([{ clientKey: key, service: 'deposit' }])
    expect(await operation('ev_good')).toMatchObject({ client_key: key, amount_units: '5000000' })
    expect(await parked()).toEqual([])
    const owner = await pool.query(`SELECT client_key FROM ramp_client_resources WHERE resource_id = 'dep_6'`)
    expect(owner.rows[0].client_key).toBe(key)
    const dead = await pool.query(`SELECT source, type, error FROM tucopramp_webhook_dead_letters WHERE event_id = 'ev_bad'`)
    expect(dead.rows[0]).toMatchObject({ source: 'direct', type: 'deposit.received' })
    expect(dead.rows[0].error).not.toContain('not-a-number')
  })

  it('notices parked more than 40 days ago are purged', async () => {
    await pool.query(
      `INSERT INTO ramp_client_unowned_events (event_id, type, resource_id, data, created_at)
       VALUES ('ev_old', 'deposit.received', 'dep_old', '{}'::jsonb, now() - interval '41 days'),
              ('ev_mid', 'deposit.received', 'dep_mid', '{}'::jsonb, now() - interval '39 days')`,
    )
    await chargeEvent(pool, 'deposit.received', 'ev_new', deposit('ev_new', 'dep_new', { amount: '5', asset: 'USDC' }), null)
    expect((await parked()).map((r) => r.event_id)).toEqual(['ev_mid', 'ev_new'])
  })
})
