// Pay sweep on a real Postgres (TEST_DATABASE_URL), with a fake event feed.
import express from 'express'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import request from 'supertest'
import { Webhook } from 'standardwebhooks'
import { getDb } from '../lib/db'
import { _resetParsedEnvForTests } from '../lib/env'
import directWebhooks from '../routes/tucopramp-webhooks-direct'
import { ensureClient } from './engine'
import { runPaySweepOnce, sweepPayOperations } from './pay-sweep'
import type { FeedEvent, FeedPage } from './replay'

const mockCaptureMessage = jest.fn()
const mockCaptureException = jest.fn()
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return {
    ...actual,
    Sentry: {
      ...actual.Sentry,
      captureMessage: (...a: unknown[]) => mockCaptureMessage(...a),
      captureException: (...a: unknown[]) => mockCaptureException(...a),
    },
  }
})

const mockLogs: string[] = []
jest.mock('../lib/logger', () => {
  const sink = (...a: unknown[]) => {
    mockLogs.push(a.map(String).join(' '))
  }
  return { createLogger: () => ({ debug: sink, info: sink, warn: sink, error: sink }) }
})

const mockStatusCalls: string[] = []
let mockStatusFailure: Error | null = null
jest.mock('./engine', () => {
  const actual = jest.requireActual('./engine')
  return {
    ...actual,
    updateOperationStatus: async (...a: unknown[]) => {
      mockStatusCalls.push(String(a[1]))
      if (mockStatusFailure) throw mockStatusFailure
      return actual.updateOperationStatus(...a)
    },
  }
})


const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`
const NOW = new Date('2026-12-27T12:00:00Z')
const HOUR = 3_600_000
let pool: Pool

jest.setTimeout(60_000)

function opUpdated(seq: number, id: string, operationId: string, status: string, ts = NOW.getTime() - HOUR / 2): FeedEvent {
  const at = new Date(ts).toISOString()
  return { id, seq, type: 'operation.updated', timestamp: at, data: { operation_id: operationId, status, updated_at: at } }
}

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

async function addPay(operationId: string, status: string, ageMs: number): Promise<void> {
  await ensureClient(pool, 'party:p1', { verified: true })
  await pool.query(
    `INSERT INTO ramp_client_operations (operation_id, client_key, service, amount_units, status, status_at, created_at)
     VALUES ($1, 'party:p1', 'pay', 5000000, $2, $3, $3)`,
    [operationId, status, new Date(NOW.getTime() - ageMs)],
  )
}

async function statusOf(operationId: string): Promise<string> {
  const { rows } = await pool.query<{ status: string }>('SELECT status FROM ramp_client_operations WHERE operation_id = $1', [
    operationId,
  ])
  return rows[0]!.status
}

async function cursor(): Promise<number | null> {
  const { rows } = await pool.query<{ seq: string }>(`SELECT seq::text AS seq FROM tucopramp_event_cursors WHERE name = 'pay_sweep'`)
  return rows[0] ? Number(rows[0].seq) : null
}

async function receipts(eventId: string): Promise<number> {
  const { rowCount } = await pool.query('SELECT 1 FROM tucopramp_direct_webhook_events WHERE event_id = $1', [eventId])
  return rowCount ?? 0
}

suite('pay sweep', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB, max: 10 })
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    const dir = join(__dirname, '..', 'db', 'migrations')
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      await pool.query(readFileSync(join(dir, f), 'utf8'))
    }
    process.env.DATABASE_URL = TEST_DB
    process.env.TUCOPRAMP_WEBHOOK_SECRET_DIRECT = SECRET
    _resetParsedEnvForTests()
  }, 120_000)
  afterAll(async () => {
    await pool.end()
    await getDb()?.end()
  })
  beforeEach(async () => {
    await pool.query(
      `TRUNCATE tucopramp_direct_webhook_events, tucopramp_event_cursors, tucopramp_webhook_dead_letters,
                ramp_client_pending_statuses, ramp_client_operations, ramp_clients CASCADE`,
    )
    mockStatusCalls.length = 0
    mockStatusFailure = null
    mockLogs.length = 0
    mockCaptureMessage.mockReset()
    mockCaptureException.mockReset()
  })

  it('makes no upstream call when no pay operation is stuck', async () => {
    await addPay('pay_fresh', 'awaiting_funds', 10 * 60_000)
    await addPay('pay_done', 'completed', 2 * HOUR)
    const feed = feedOf([opUpdated(1, 'evt_1', 'pay_fresh', 'canceled')])
    const report = await sweepPayOperations(pool, feed.fetch, NOW)
    expect(feed.calls).toEqual([])
    expect(report.stuck_before).toBe(0)
    expect(await statusOf('pay_fresh')).toBe('awaiting_funds')
  })

  it('applies missed notices for our pay operations only, and keeps the cursor', async () => {
    await addPay('pay_a', 'awaiting_funds', HOUR)
    await addPay('pay_b', 'creating', HOUR)
    await pool.query(
      `INSERT INTO ramp_client_operations (operation_id, client_key, service, amount_units, status, status_at, created_at)
       VALUES ('wd_x', 'party:p1', 'withdraw', 1, 'pending', $1, $1)`,
      [new Date(NOW.getTime() - HOUR)],
    )
    await pool.query(`INSERT INTO tucopramp_direct_webhook_events (event_id, type) VALUES ('evt_seen', 'operation.updated')`)
    const feed = feedOf([
      opUpdated(1, 'evt_old', 'pay_a', 'completed', NOW.getTime() - 49 * HOUR),
      opUpdated(2, 'evt_other', 'wd_x', 'canceled'),
      { id: 'evt_dep', seq: 3, type: 'deposit.received', timestamp: NOW.toISOString(), data: {} },
      opUpdated(4, 'evt_a', 'pay_a', 'canceled'),
      opUpdated(5, 'evt_seen', 'pay_b', 'canceled'),
    ])
    const report = await sweepPayOperations(pool, feed.fetch, NOW)
    expect(report).toMatchObject({
      stuck_before: 2,
      events_read: 5,
      too_old: 1,
      not_ours: 2,
      applied: 1,
      parked: 0,
      duplicates: 1,
      failed: 0,
      stuck_after: 1,
    })
    expect(await statusOf('pay_a')).toBe('canceled')
    expect(await statusOf('pay_b')).toBe('creating')
    expect(await statusOf('wd_x')).toBe('pending')
    expect(await receipts('evt_a')).toBe(1)
    expect(await receipts('evt_old')).toBe(0)
    expect(await cursor()).toBe(5)
    expect(feed.calls).toEqual([0, 2, 4])

    const again = feedOf([opUpdated(6, 'evt_b', 'pay_b', 'canceled')])
    const second = await sweepPayOperations(pool, again.fetch, NOW)
    expect(again.calls).toEqual([5])
    expect(second.applied).toBe(1)
    expect(await statusOf('pay_b')).toBe('canceled')
    expect(await cursor()).toBe(6)
  })

  it('parks a notice for an operation we still hold under our pending id', async () => {
    await addPay('pay_a', 'awaiting_funds', HOUR)
    await addPay('pending:00000000-0000-4000-8000-000000000001', 'creating', HOUR)
    const feed = feedOf([opUpdated(1, 'evt_up', 'op_upstream_1', 'canceled')])
    const report = await sweepPayOperations(pool, feed.fetch, NOW)
    expect(report).toMatchObject({ parked: 1, applied: 0, not_ours: 0 })
    expect(await receipts('evt_up')).toBe(1)
    const { rows } = await pool.query<{ status: string }>(
      `SELECT status FROM ramp_client_pending_statuses WHERE operation_id = 'op_upstream_1'`,
    )
    expect(rows.map((r) => r.status)).toEqual(['canceled'])

    const again = await sweepPayOperations(pool, feedOf([opUpdated(1, 'evt_up', 'op_upstream_1', 'canceled')]).fetch, NOW)
    expect(again.duplicates + again.events_read).toBe(0)
  })

  it('never overwrites a newer status with an older notice', async () => {
    await addPay('pay_a', 'awaiting_funds', HOUR)
    await pool.query(`UPDATE ramp_client_operations SET status_at = $1 WHERE operation_id = 'pay_a'`, [NOW])
    const feed = feedOf([opUpdated(1, 'evt_a', 'pay_a', 'canceled', NOW.getTime() - HOUR / 2)])
    await sweepPayOperations(pool, feed.fetch, NOW)
    expect(await statusOf('pay_a')).toBe('awaiting_funds')
  })

  it('reports rows still open with counts only, and alerts once an hour', async () => {
    await addPay('pay_secret_id', 'awaiting_funds', HOUR)
    const feed = feedOf([])
    const first = await runPaySweepOnce(pool, feed.fetch, NOW)
    expect(first?.stuck_after).toBe(1)
    await runPaySweepOnce(pool, feed.fetch, new Date(NOW.getTime() + 15 * 60_000))
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1)
    expect(mockCaptureMessage.mock.calls[0]![1].extra).toEqual({ still_open: 1, older_than_max_age: 0 })
    expect(mockLogs.join('\n')).toContain('tucopramp_pay_sweep')
    expect(mockLogs.join('\n')).not.toContain('pay_secret_id')
    expect(JSON.stringify(mockCaptureMessage.mock.calls)).not.toContain('pay_secret_id')
  })

  it('a feed failure leaves the cursor where it was', async () => {
    await addPay('pay_a', 'awaiting_funds', HOUR)
    await pool.query(`INSERT INTO tucopramp_event_cursors (name, seq) VALUES ('pay_sweep', 7)`)
    const failing = async (): Promise<FeedPage> => {
      throw new Error('events answered 503')
    }
    await expect(sweepPayOperations(pool, failing, NOW)).rejects.toThrow('503')
    expect(await cursor()).toBe(7)
    expect(await statusOf('pay_a')).toBe('awaiting_funds')
  })

  it('an event that cannot be applied goes to dead letters, without its receipt', async () => {
    await addPay('pay_a', 'awaiting_funds', HOUR)
    mockStatusFailure = new Error('boom')
    const feed = feedOf([opUpdated(1, 'evt_a', 'pay_a', 'canceled')])
    const report = await sweepPayOperations(pool, feed.fetch, NOW)
    expect(report.failed).toBe(1)
    expect(await receipts('evt_a')).toBe(0)
    expect(await cursor()).toBe(1)
    const { rowCount } = await pool.query(`SELECT 1 FROM tucopramp_webhook_dead_letters WHERE event_id = 'evt_a'`)
    expect(rowCount).toBe(1)
    expect(mockCaptureException).not.toHaveBeenCalled()
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'tucopramp_pay_sweep_failed',
      expect.objectContaining({ tags: expect.objectContaining({ error: 'Error', transient: 'false' }) }),
    )
    expect(JSON.stringify(mockCaptureMessage.mock.calls)).not.toContain('boom')
  })

  it('two processes never sweep at once', async () => {
    await addPay('pay_a', 'awaiting_funds', HOUR)
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => {
      release = r
    })
    const slow = async (after: number): Promise<FeedPage> => {
      await gate
      return { data: [], next_after: after, has_more: false }
    }
    const other = new Pool({ connectionString: TEST_DB, max: 3 })
    try {
      const first = runPaySweepOnce(pool, slow, NOW)
      await new Promise((r) => setTimeout(r, 300))
      expect(await runPaySweepOnce(other, slow, NOW)).toBeNull()
      release()
      expect(await first).not.toBeNull()
    } finally {
      await other.end()
    }
  })

  it('webhook and sweep at the same time apply each notice once', async () => {
    const app = express()
    app.use(directWebhooks)
    const events: FeedEvent[] = []
    for (let i = 1; i <= 10; i++) {
      await addPay(`pay_${i}`, 'awaiting_funds', HOUR)
      events.push(opUpdated(i, `evt_${i}`, `pay_${i}`, 'canceled'))
    }
    const post = (e: FeedEvent) => {
      const body = JSON.stringify({ id: e.id, type: e.type, category: 'on_off_ramp', timestamp: e.timestamp, data: e.data })
      const at = new Date()
      return request(app)
        .post('/api/tucopramp/webhooks/direct')
        .set('webhook-id', e.id)
        .set('webhook-timestamp', String(Math.floor(at.getTime() / 1000)))
        .set('webhook-signature', new Webhook(SECRET).sign(e.id, at, body))
        .set('content-type', 'application/json')
        .send(body)
    }
    // Each page is also delivered as webhooks while the sweep applies it.
    const inFlight: Array<Promise<{ status: number }>> = []
    const pages = feedOf(events, 3)
    const fetch = async (after: number): Promise<FeedPage> => {
      const page = await pages.fetch(after)
      for (const e of page.data) inFlight.push(post(e).then((r) => r))
      return page
    }
    const report = await sweepPayOperations(pool, fetch, NOW)
    const responses = await Promise.all(inFlight)
    expect(responses).toHaveLength(10)
    for (const r of responses) expect(r.status).toBe(200)
    expect(report.applied + report.duplicates).toBe(10)
    expect([...mockStatusCalls].sort()).toEqual(events.map((e) => (e.data as { operation_id: string }).operation_id).sort())
    for (const e of events) expect(await receipts(e.id)).toBe(1)
    for (let i = 1; i <= 10; i++) expect(await statusOf(`pay_${i}`)).toBe('canceled')
  })
})
