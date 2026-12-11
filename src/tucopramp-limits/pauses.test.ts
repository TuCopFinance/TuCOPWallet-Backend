// Deposit and withdrawal pauses on a real Postgres.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { ensureClient, recordOperation, summarize } from './engine'
import { exhaustedWindow, pauseIfExhausted, refreshPauses, restorePauses, runSweepOnce, sweepPauses } from './pauses'
import { _resetReportsForTests } from './report'

const capture = jest.fn()
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return {
    ...actual,
    Sentry: { ...actual.Sentry, captureMessage: (...a: unknown[]) => capture(...a), captureException: jest.fn() },
  }
})

const mockRate = jest.fn()
jest.mock('./rates', () => ({
  ...jest.requireActual('./rates'),
  fiatPerUsdc: (...a: unknown[]) => mockRate(...a),
}))

const NOW = new Date('2026-12-10T15:00:00.000Z')
const NEXT_DAY = '2026-12-11T05:00:00.000Z'
const NEXT_MONTH = '2027-01-01T05:00:00.000Z'
const at = (min: number) => new Date(NOW.getTime() + min * 60_000)

describe('exhaustedWindow', () => {
  const limits = {
    min_per_operation: null,
    max_per_operation: null,
    day: '1000',
    month: '2000',
    max_open_operations: null,
  }
  it('is null while there is room', () => {
    expect(exhaustedWindow(limits, { day: 999_000_000n, month: 999_000_000n, open: 0 }, 'deposit', NOW)).toBeNull()
  })
  it('pauses until tomorrow when the day is used up', () => {
    const w = exhaustedWindow(limits, { day: 1_000_000_000n, month: 1_000_000_000n, open: 0 }, 'deposit', NOW)
    expect(w).toEqual({ period: 'day', until: new Date(NEXT_DAY), excess: 0n })
  })
  it('the month wins over the day', () => {
    const w = exhaustedWindow(limits, { day: 1_500_000_000n, month: 2_100_000_000n, open: 0 }, 'withdraw', NOW)
    expect(w).toEqual({ period: 'month', until: new Date(NEXT_MONTH), excess: 100_000_000n })
  })
})

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
let pool: Pool

jest.setTimeout(30_000)

suite('deposit and withdrawal pauses', () => {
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
      `TRUNCATE ramp_client_pauses, ramp_client_resources, ramp_client_pending_statuses,
                ramp_client_operations, ramp_client_wallets, ramp_clients CASCADE`,
    )
    capture.mockReset()
    mockRate.mockReset()
    _resetReportsForTests()
  })

  // A Direct party starts at level 2: deposit and withdraw 1000 a day, 2000 a month.
  async function party(id: string): Promise<string> {
    const key = `party:${id}`
    await ensureClient(pool, key, { verified: true })
    return key
  }
  async function charge(key: string, service: 'deposit' | 'withdraw', usdc: number, id: string, when = NOW) {
    await recordOperation(pool, {
      operationId: id,
      clientKey: key,
      service,
      amount: BigInt(usdc) * 1_000_000n,
      status: service === 'deposit' ? 'received' : 'completed',
      at: when,
    })
  }
  async function pauseRow(key: string, service: string) {
    const { rows } = await pool.query(
      'SELECT period, paused_until, lifted_at FROM ramp_client_pauses WHERE client_key = $1 AND service = $2',
      [key, service],
    )
    return rows[0] ?? null
  }

  it('does nothing while the client has room', async () => {
    const key = await party('p_room')
    await charge(key, 'deposit', 999, 'ev_room')
    expect(await pauseIfExhausted(pool, key, 'deposit', at(1))).toBeNull()
    expect(await pauseRow(key, 'deposit')).toBeNull()
    expect(capture).not.toHaveBeenCalled()
  })

  it('a used-up day pauses deposits until tomorrow and pages once', async () => {
    const key = await party('p_dep')
    await charge(key, 'deposit', 1000, 'ev_dep')
    const decision = await pauseIfExhausted(pool, key, 'deposit', at(1))
    expect(decision?.pause).toEqual({ period: 'day', pausedUntil: new Date(NEXT_DAY) })
    expect(decision?.opened).toBe(true)
    expect(capture).toHaveBeenCalledTimes(1)
    const extra = (capture.mock.calls[0]![1] as { extra: Record<string, unknown> }).extra
    expect(extra.client).toMatch(/^[0-9a-f]{16}$/)
    expect(JSON.stringify(extra)).not.toContain('p_dep')

    const s = await summarize(pool, key, ['deposit', 'withdraw', 'pay'], at(2))
    expect(s.services.deposit?.paused_until).toBe(NEXT_DAY)
    expect(s.services.deposit?.limit_kind).toBe('soft')
    expect(s.services.withdraw?.paused_until).toBeNull()
    expect(s.services.withdraw?.limit_kind).toBe('soft')
    expect(s.services.pay?.limit_kind).toBe('hard')
    expect(s.services.pay).not.toHaveProperty('paused_until')

    // More pesos through the open account the same day: counted, the pause
    // stays, the excess is logged, Sentry is not paged again.
    await charge(key, 'deposit', 10, 'ev_dep2', at(4))
    const again = await pauseIfExhausted(pool, key, 'deposit', at(5))
    expect(again?.opened).toBe(false)
    expect(again?.excess).toBe(10_000_000n)
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it('moves a day pause to the month once the month is used up too', async () => {
    const key = await party('p_month')
    await charge(key, 'deposit', 1000, 'ev_m1', new Date('2026-12-02T15:00:00.000Z'))
    await charge(key, 'deposit', 1000, 'ev_m2')
    const d = await pauseIfExhausted(pool, key, 'deposit', at(2))
    expect(d?.opened).toBe(true)
    expect((await pauseRow(key, 'deposit')).period).toBe('month')
    expect((await pauseRow(key, 'deposit')).paused_until.toISOString()).toBe(NEXT_MONTH)
  })

  it('a withdrawal past the limit pauses and reports the excess', async () => {
    const key = await party('p_wdr')
    await charge(key, 'withdraw', 1200, 'pay_1')
    const d = await pauseIfExhausted(pool, key, 'withdraw', at(1))
    expect(d?.excess).toBe(200_000_000n)
    const extra = (capture.mock.calls[0]![1] as { extra: Record<string, unknown> }).extra
    expect(extra).toMatchObject({ service: 'withdraw', excess: '200', currency: 'USDC', period: 'day' })
  })

  it('a blocked client is not paused (it is refused everything already)', async () => {
    const key = await party('p_blk')
    await pool.query('UPDATE ramp_clients SET blocked = true WHERE client_key = $1', [key])
    await charge(key, 'deposit', 1500, 'ev_blk')
    expect(await pauseIfExhausted(pool, key, 'deposit', at(1))).toBeNull()
  })

  it('the sweep lifts a pause once its window reset, not before', async () => {
    const key = await party('p_lift')
    await charge(key, 'deposit', 1000, 'ev_l')
    await pauseIfExhausted(pool, key, 'deposit', at(1))
    expect(await sweepPauses(pool, at(60), true)).toMatchObject({ lifted: 0 })
    const later = new Date('2026-12-11T05:00:30.000Z')
    expect(await sweepPauses(pool, later, true)).toMatchObject({ lifted: 1 })
    expect((await pauseRow(key, 'deposit')).lifted_at).not.toBeNull()
    const s = await summarize(pool, key, ['deposit'], later)
    expect(s.services.deposit?.paused_until).toBeNull()
  })

  it('a pause past its time no longer counts, even before the sweep', async () => {
    const key = await party('p_late')
    await charge(key, 'deposit', 1000, 'ev_late')
    await pauseIfExhausted(pool, key, 'deposit', at(1))
    const s = await summarize(pool, key, ['deposit'], new Date('2026-12-11T05:00:01.000Z'))
    expect(s.services.deposit?.paused_until).toBeNull()
  })

  it('with the flag off the sweep lifts every pause at once', async () => {
    const key = await party('p_off')
    await charge(key, 'deposit', 2000, 'ev_o')
    await pauseIfExhausted(pool, key, 'deposit', at(1))
    expect(await sweepPauses(pool, at(2), false)).toMatchObject({ lifted: 1 })
  })

  it('the sweep converts deposits stored in fiat once a rate is back', async () => {
    const key = await party('p_fx')
    await recordOperation(pool, {
      operationId: 'ev_fx',
      clientKey: key,
      service: 'deposit',
      amount: 0n,
      status: 'received',
      at: NOW,
      fiat: { amount: '400000', currency: 'COP', rate: null, rateAt: null },
    })
    mockRate.mockResolvedValue({ value: '4000', observedAt: NOW })
    expect(await sweepPauses(pool, at(1), true)).toMatchObject({ converted: 1 })
    expect(mockRate).toHaveBeenCalledWith('COP')
    const { rows } = await pool.query(`SELECT amount_units FROM ramp_client_operations WHERE operation_id = 'ev_fx'`)
    expect(rows[0].amount_units).toBe('100000000')
  })

  describe('support changes follow at once', () => {
    const own = (day: string, month: string) =>
      JSON.stringify({
        deposit: { min_per_operation: null, max_per_operation: null, day, month, max_open_operations: null },
      })

    it('a higher level lifts the pause', async () => {
      const key = await party('p_up')
      await charge(key, 'deposit', 1000, 'ev_up')
      await pauseIfExhausted(pool, key, 'deposit', at(1))
      await pool.query('UPDATE ramp_clients SET manual_level = 5 WHERE client_key = $1', [key])
      await refreshPauses(pool, key, at(2))
      expect((await pauseRow(key, 'deposit')).lifted_at).not.toBeNull()
      const s = await summarize(pool, key, ['deposit'], at(3))
      expect(s.services.deposit?.paused_until).toBeNull()
    })

    it('a month pause moves back to the day when the month gets room', async () => {
      const key = await party('p_mv')
      await charge(key, 'deposit', 1000, 'ev_mv1', new Date('2026-12-02T15:00:00.000Z'))
      await charge(key, 'deposit', 1000, 'ev_mv2')
      await pauseIfExhausted(pool, key, 'deposit', at(1))
      expect((await pauseRow(key, 'deposit')).period).toBe('month')
      await pool.query('UPDATE ramp_clients SET overrides = $2::jsonb WHERE client_key = $1', [key, own('1000', '5000')])
      await refreshPauses(pool, key, at(2))
      const row = await pauseRow(key, 'deposit')
      expect(row.period).toBe('day')
      expect(row.paused_until.toISOString()).toBe(NEXT_DAY)
      expect(row.lifted_at).toBeNull()
    })

    it('lower amounts pause a client that already used them', async () => {
      const key = await party('p_down')
      await charge(key, 'deposit', 50, 'ev_down')
      await pool.query('UPDATE ramp_clients SET overrides = $2::jsonb WHERE client_key = $1', [key, own('40', '100')])
      await refreshPauses(pool, key, at(1))
      expect(await pauseRow(key, 'deposit')).toMatchObject({ period: 'day', lifted_at: null })
      expect(await pauseRow(key, 'withdraw')).toBeNull()
    })

    it('a blocked client keeps its pauses as they are', async () => {
      const key = await party('p_blk2')
      await charge(key, 'deposit', 1000, 'ev_blk2')
      await pauseIfExhausted(pool, key, 'deposit', at(1))
      await pool.query('UPDATE ramp_clients SET blocked = true, manual_level = 5 WHERE client_key = $1', [key])
      await refreshPauses(pool, key, at(2))
      expect((await pauseRow(key, 'deposit')).lifted_at).toBeNull()
    })
  })

  it('only one process sweeps at a time', async () => {
    const holder = await pool.connect()
    try {
      await holder.query(`SELECT pg_advisory_lock(hashtext('tucopramp_client_pause_sweep'))`)
      expect(await runSweepOnce(pool, NOW, true)).toBeNull()
      await holder.query(`SELECT pg_advisory_unlock(hashtext('tucopramp_client_pause_sweep'))`)
    } finally {
      holder.release()
    }
    expect(await runSweepOnce(pool, NOW, true)).toMatchObject({ lifted: 0 })
  })

  describe('pauses come back when the flag is turned on again', () => {
    it('the flag-off sweep lifts a pause; the first sweep after a start with the flag on restores it', async () => {
      const key = await party('p_back')
      await charge(key, 'deposit', 1000, 'ev_back')
      await pauseIfExhausted(pool, key, 'deposit', at(1))
      expect(await runSweepOnce(pool, at(2), false, { restore: true })).toMatchObject({ lifted: 1 })
      expect((await pauseRow(key, 'deposit')).lifted_at).not.toBeNull()
      expect((await summarize(pool, key, ['deposit'], at(3))).services.deposit?.paused_until).toBeNull()

      expect(await runSweepOnce(pool, at(4), true, { restore: true })).toMatchObject({ restored: 1, lifted: 0 })
      const row = await pauseRow(key, 'deposit')
      expect(row.lifted_at).toBeNull()
      expect(row.paused_until.toISOString()).toBe(NEXT_DAY)
      expect((await summarize(pool, key, ['deposit'], at(5))).services.deposit?.paused_until).toBe(NEXT_DAY)
    })

    it('only clients with deposits or withdrawals this month, and only room-less ones get a pause', async () => {
      const full = await party('p_full')
      const room = await party('p_room2')
      const old = await party('p_old')
      await charge(full, 'withdraw', 1000, 'ev_full')
      await charge(room, 'deposit', 10, 'ev_room2')
      await charge(old, 'deposit', 1000, 'ev_old', new Date('2026-11-20T15:00:00.000Z'))
      expect(await restorePauses(pool, at(1))).toBe(2)
      expect(await pauseRow(full, 'withdraw')).toMatchObject({ period: 'day', lifted_at: null })
      expect(await pauseRow(room, 'deposit')).toBeNull()
      expect(await pauseRow(old, 'deposit')).toBeNull()
    })

    it('a normal sweep, or one with the flag off, restores nothing', async () => {
      const key = await party('p_none')
      await charge(key, 'deposit', 1000, 'ev_none')
      expect(await runSweepOnce(pool, at(1), true)).not.toHaveProperty('restored')
      expect(await runSweepOnce(pool, at(1), false, { restore: true })).not.toHaveProperty('restored')
      expect(await pauseRow(key, 'deposit')).toBeNull()
    })
  })
})
