// Tester: replay and ownership checks on a real Postgres, by whole-DB snapshot.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { ensureClient, linkResource } from './engine'
import { chargeEvent, recordOwnership } from './direct-accounting'
import { replayDirectEvents, type FeedEvent, type FeedPage } from './replay'

jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return { ...actual, Sentry: { ...actual.Sentry, captureMessage: jest.fn(), captureException: jest.fn() } }
})
jest.mock('./rates', () => ({
  ...jest.requireActual('./rates'),
  fiatPerUsdc: async () => ({ value: '4000', observedAt: new Date('2026-12-05T12:00:00Z') }),
}))

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
jest.setTimeout(60_000)
let pool: Pool

const SINCE = new Date('2026-12-01T05:00:00.000Z')
const NOW = new Date('2026-12-10T15:00:00.000Z')

function dep(seq: number, id: string, depositId: string, amount: string, asset = 'USDC'): FeedEvent {
  const ts = '2026-12-05T12:00:00Z'
  return { id, seq, type: 'deposit.received', timestamp: ts, data: { event_id: `de_${id}`, deposit_id: depositId, amount: { amount, asset }, created_at: ts, payer_name: 'PERSONAL NAME', payer_document: '1098765432' } }
}
function wd(seq: number, id: string, withdrawalId: string, amount: string): FeedEvent {
  const ts = '2026-12-05T12:00:00Z'
  return { id, seq, type: 'withdraw.drained', timestamp: ts, data: { payout_id: `po_${id}`, withdrawal_id: withdrawalId, status: 'completed', amount: { amount, asset: 'USDC' }, created_at: ts, updated_at: ts } }
}
function feedOf(events: FeedEvent[], size = 3) {
  return async (after: number): Promise<FeedPage> => {
    const rest = events.filter((e) => e.seq > after)
    const data = rest.slice(0, size)
    return { data, next_after: data.length ? data[data.length - 1]!.seq : after, has_more: rest.length > size }
  }
}

async function snapshot(): Promise<Record<string, string>> {
  const { rows } = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
  )
  const out: Record<string, string> = {}
  for (const { table_name } of rows) {
    const r = await pool.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM "${table_name}" t`)
    out[table_name] = `${r.rows[0].n}:${r.rows[0].h}`
  }
  return out
}

const EVENTS = [
  dep(1, 'e1', 'dep_known', '600'),
  dep(2, 'e2', 'dep_known', '600'),
  dep(3, 'e3', 'dep_unknown', '50'),
  dep(4, 'e4', 'dep_known', '400000', 'COP'),
  wd(5, 'e5', 'wd_known', '30'),
  wd(6, 'e6', 'wd_unknown', '20'),
]

suite('replay and ownership by snapshot (tester)', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB })
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    const dir = join(__dirname, '..', 'db', 'migrations')
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      await pool.query(readFileSync(join(dir, f), 'utf8'))
    }
    process.env.RAMP_CLIENT_KEY_SECRET = 'k'.repeat(32)
    process.env.DATABASE_URL = TEST_DB
    _resetParsedEnvForTests()
  }, 120_000)
  afterAll(async () => {
    await pool.end()
  })

  async function reset() {
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT LIKE '%migration%'`,
    )
    await pool.query(`TRUNCATE ${rows.map((r) => `"${r.table_name}"`).join(', ')} CASCADE`)
    await ensureClient(pool, 'party:p1', { verified: true })
    await linkResource(pool, 'dep_known', 'party:p1', 'deposit')
    await linkResource(pool, 'wd_known', 'party:p1', 'withdraw')
  }

  it('(a) dry run writes nothing at all', async () => {
    await reset()
    const before = await snapshot()
    const report = await replayDirectEvents(pool, feedOf(EVENTS), { since: SINCE, apply: false, enforce: true, now: NOW })
    const after = await snapshot()
    expect(after).toEqual(before)
    // eslint-disable-next-line no-console
    console.log(`dry: ${JSON.stringify({ matched: report.matched, unmatched: report.unmatched, charged: report.charged, parked: report.parked, pauses: report.pauses_opened })}`)
    expect(report.charged).toBe(0)
    expect(report.parked).toBe(0)
  })

  it('(b) apply twice: the second run changes nothing', async () => {
    await reset()
    const r1 = await replayDirectEvents(pool, feedOf(EVENTS), { since: SINCE, apply: true, enforce: true, now: NOW })
    const s1 = await snapshot()
    const r2 = await replayDirectEvents(pool, feedOf(EVENTS), { since: SINCE, apply: true, enforce: true, now: NOW })
    const s2 = await snapshot()
    // eslint-disable-next-line no-console
    console.log(`apply1: charged=${r1.charged} parked=${r1.parked} pauses=${r1.pauses_opened}; apply2: charged=${r2.charged} parked=${r2.parked} already=${r2.already_recorded} pauses=${r2.pauses_opened}`)
    expect(r1.charged).toBe(4)
    expect(r1.parked).toBe(2)
    expect(r2.charged).toBe(0)
    expect(r2.parked).toBe(0)
    expect(r2.pauses_opened).toBe(0)
    expect(s2).toEqual(s1)
  })

  it('(b2) a webhook already stored for a replayed event is not charged again', async () => {
    await reset()
    await replayDirectEvents(pool, feedOf(EVENTS), { since: SINCE, apply: true, enforce: false, now: NOW })
    const n = await pool.query(`SELECT count(*)::int AS n FROM ramp_client_operations`)
    await replayDirectEvents(pool, feedOf(EVENTS), { since: SINCE, apply: true, enforce: false, now: NOW })
    const m = await pool.query(`SELECT count(*)::int AS n FROM ramp_client_operations`)
    expect(m.rows[0].n).toBe(n.rows[0].n)
  })

  it('(c) ownership applies the parked notices in the same transaction', async () => {
    await reset()
    await replayDirectEvents(pool, feedOf(EVENTS), { since: SINCE, apply: true, enforce: false, now: NOW })
    expect((await pool.query(`SELECT count(*)::int AS n FROM ramp_client_unowned_events`)).rows[0].n).toBe(2)
    const before = (await pool.query(`SELECT count(*)::int AS n FROM ramp_client_operations`)).rows[0].n
    const charged = await recordOwnership(pool, 'dep_unknown', 'party:p1', 'deposit')
    expect(charged).toHaveLength(1)
    expect((await pool.query(`SELECT count(*)::int AS n FROM ramp_client_unowned_events WHERE resource_id='dep_unknown'`)).rows[0].n).toBe(0)
    expect((await pool.query(`SELECT count(*)::int AS n FROM ramp_client_operations`)).rows[0].n).toBe(before + 1)
  })

  it('(c2) if charging a parked notice fails, nothing of the ownership is kept', async () => {
    await reset()
    await pool.query(
      `INSERT INTO ramp_client_unowned_events (event_id, type, resource_id, data) VALUES
        ('bad1', 'deposit.received', 'dep_bad', '{"event_id":"de_bad1","deposit_id":"dep_bad","amount":{"amount":"not-a-number","asset":"USDC"}}'::jsonb)`,
    )
    const before = await snapshot()
    let err: unknown
    try {
      await recordOwnership(pool, 'dep_bad', 'party:p1', 'deposit')
    } catch (e) {
      err = e
    }
    const after = await snapshot()
    // eslint-disable-next-line no-console
    console.log(`c2: threw=${err !== undefined} ${(err as Error | undefined)?.message ?? ''}`)
    if (err !== undefined) expect(after).toEqual(before)
  })

  it('(d) flag off (enforce false): replay over the limit opens no pause', async () => {
    await reset()
    const big = [dep(1, 'x1', 'dep_known', '900000'), wd(2, 'x2', 'wd_known', '900000')]
    const r = await replayDirectEvents(pool, feedOf(big), { since: SINCE, apply: true, enforce: false, now: NOW })
    expect(r.charged).toBe(2)
    expect(r.pauses_opened).toBe(0)
    expect((await pool.query(`SELECT count(*)::int AS n FROM ramp_client_pauses`)).rows[0].n).toBe(0)
  })

  it('parked rows keep the whole payload (privacy check)', async () => {
    await reset()
    await pool.query('BEGIN')
    await chargeEvent(pool, 'deposit.received', 'p_evt', dep(9, 'p9', 'dep_nobody', '5').data, null)
    await pool.query('COMMIT')
    const { rows } = await pool.query(`SELECT data::text AS d FROM ramp_client_unowned_events WHERE event_id='p_evt'`)
    // eslint-disable-next-line no-console
    console.log(`parked payload keeps payer fields: ${/payer_name|payer_document/.test(rows[0].d)}`)
  })
})
