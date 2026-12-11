// Replay of the upstream event feed on a real Postgres.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { ensureClient, linkResource } from './engine'
import { replayDirectEvents, startOfBogotaMonth, type FeedEvent, type FeedPage } from './replay'

jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return { ...actual, Sentry: { ...actual.Sentry, captureMessage: jest.fn(), captureException: jest.fn() } }
})

const mockRate = jest.fn()
jest.mock('./rates', () => ({
  ...jest.requireActual('./rates'),
  fiatPerUsdc: (...a: unknown[]) => mockRate(...a),
}))

describe('startOfBogotaMonth', () => {
  it('is midnight Bogota on the first, in UTC', () => {
    expect(startOfBogotaMonth(new Date('2026-12-10T15:00:00Z')).toISOString()).toBe('2026-12-01T05:00:00.000Z')
    // 2027-01-01 03:00 UTC is still December 31 in Bogota.
    expect(startOfBogotaMonth(new Date('2027-01-01T03:00:00Z')).toISOString()).toBe('2026-12-01T05:00:00.000Z')
  })
})

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
let pool: Pool

jest.setTimeout(30_000)

const SINCE = new Date('2026-12-01T05:00:00.000Z')

function dep(seq: number, id: string, depositId: string, amount: string, asset = 'USDC', ts = '2026-12-05T12:00:00Z'): FeedEvent {
  return {
    id,
    seq,
    type: 'deposit.received',
    timestamp: ts,
    data: { event_id: `de_${id}`, deposit_id: depositId, amount: { amount, asset }, created_at: ts },
  }
}
function wd(seq: number, id: string, withdrawalId: string, amount: string, ts = '2026-12-05T12:00:00Z'): FeedEvent {
  return {
    id,
    seq,
    type: 'withdraw.drained',
    timestamp: ts,
    data: {
      payout_id: `po_${id}`,
      withdrawal_id: withdrawalId,
      status: 'completed',
      amount: { amount, asset: 'USDC' },
      created_at: ts,
      updated_at: ts,
    },
  }
}

// Serves the events in pages of `size`, as the feed does.
function feedOf(events: FeedEvent[], size = 2) {
  const calls: number[] = []
  const fetch = async (after: number): Promise<FeedPage> => {
    calls.push(after)
    const rest = events.filter((e) => e.seq > after)
    const data = rest.slice(0, size)
    return { data, next_after: data.length ? data[data.length - 1]!.seq : after, has_more: rest.length > size }
  }
  return { fetch, calls }
}

suite('replay of the event feed', () => {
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
      `TRUNCATE tucopramp_direct_webhook_events, ramp_client_unowned_events, ramp_client_pauses,
                ramp_client_resources, ramp_client_pending_statuses, ramp_client_operations,
                ramp_client_wallets, ramp_clients CASCADE`,
    )
    mockRate.mockReset()
    mockRate.mockResolvedValue({ value: '4000', observedAt: new Date('2026-12-05T12:00:00Z') })
  })

  async function setup() {
    const key = 'party:p1'
    await ensureClient(pool, key, { verified: true })
    await linkResource(pool, 'dep_a', key, 'deposit')
    await linkResource(pool, 'wd_a', key, 'withdraw')
    // Already received as a webhook.
    await pool.query(`INSERT INTO tucopramp_direct_webhook_events (event_id, type) VALUES ('evt_seen', 'deposit.received')`)
    return [
      dep(1, 'evt_old', 'dep_a', '10', 'USDC', '2026-11-20T12:00:00Z'),
      dep(2, 'evt_seen', 'dep_a', '7'),
      dep(3, 'evt_d1', 'dep_a', '25'),
      dep(4, 'evt_cop', 'dep_a', '400000', 'COP'),
      wd(5, 'evt_w1', 'wd_a', '40'),
      wd(6, 'evt_w2', 'wd_unknown', '60'),
      { id: 'evt_op', seq: 7, type: 'operation.updated', timestamp: '2026-12-05T12:00:00Z', data: {} },
    ]
  }
  const ops = async () => (await pool.query('SELECT count(*)::int AS n FROM ramp_client_operations')).rows[0].n
  const parkedCount = async () => (await pool.query('SELECT count(*)::int AS n FROM ramp_client_unowned_events')).rows[0].n

  it('a dry run only counts, with no ids, and writes nothing', async () => {
    const { fetch, calls } = feedOf(await setup())
    const r = await replayDirectEvents(pool, fetch, { since: SINCE, apply: false })
    expect(calls).toEqual([0, 2, 4, 6])
    expect(r).toMatchObject({
      mode: 'dry_run',
      pages: 4,
      events_read: 7,
      by_type: { 'deposit.received': 4, 'withdraw.drained': 2, 'operation.updated': 1 },
      before_since: 1,
      in_window: 5,
      already_recorded: 1,
      matched: 3,
      unmatched: 1,
      charged: 0,
      parked: 0,
      next_after: 7,
    })
    expect(r.totals.deposit).toEqual({ events: 3, usdc: '32', fiat: { COP: { events: 1, amount: '400000' } } })
    expect(r.totals.withdraw).toEqual({ events: 2, usdc: '100', fiat: {} })
    expect(JSON.stringify(r)).not.toMatch(/evt_|dep_|wd_|party:/)
    expect(await ops()).toBe(0)
    expect(await parkedCount()).toBe(0)
  })

  it('apply charges the missing ones, parks the unknown and is idempotent', async () => {
    const { fetch } = feedOf(await setup())
    const r = await replayDirectEvents(pool, fetch, { since: SINCE, apply: true, enforce: true })
    expect(r).toMatchObject({ mode: 'apply', charged: 3, parked: 1, already_recorded: 1, clients: 1 })
    expect(await ops()).toBe(3)
    expect(await parkedCount()).toBe(1)
    const cop = await pool.query(`SELECT amount_units FROM ramp_client_operations WHERE operation_id = 'de_evt_cop'`)
    expect(cop.rows[0].amount_units).toBe('100000000')

    const again = await replayDirectEvents(pool, feedOf(await setupEvents()).fetch, {
      since: SINCE,
      apply: true,
    })
    expect(again).toMatchObject({ charged: 0, parked: 0, already_recorded: 5, matched: 0, unmatched: 0 })
    expect(await ops()).toBe(3)
  })

  it('a used-up month found by the replay opens a pause when limits are on', async () => {
    const key = 'party:p2'
    await ensureClient(pool, key, { verified: true })
    await linkResource(pool, 'wd_b', key, 'withdraw')
    const { fetch } = feedOf([wd(1, 'evt_big', 'wd_b', '2000')])
    const r = await replayDirectEvents(pool, fetch, { since: SINCE, apply: true, enforce: true, now: new Date('2026-12-10T15:00:00Z') })
    expect(r.pauses_opened).toBe(1)
    const off = await replayDirectEvents(pool, feedOf([wd(2, 'evt_big2', 'wd_b', '10')]).fetch, {
      since: SINCE,
      apply: true,
      enforce: false,
    })
    expect(off.pauses_opened).toBe(0)
  })

  async function setupEvents() {
    return [
      dep(1, 'evt_old', 'dep_a', '10', 'USDC', '2026-11-20T12:00:00Z'),
      dep(2, 'evt_seen', 'dep_a', '7'),
      dep(3, 'evt_d1', 'dep_a', '25'),
      dep(4, 'evt_cop', 'dep_a', '400000', 'COP'),
      wd(5, 'evt_w1', 'wd_a', '40'),
      wd(6, 'evt_w2', 'wd_unknown', '60'),
    ]
  }
})
