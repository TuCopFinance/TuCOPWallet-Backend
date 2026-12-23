// The payment history through the real router on a real Postgres: what two
// phones of the same person see, what another person sees, and paging.
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import request from 'supertest'
import { _resetParsedEnvForTests } from '../lib/env'
import { confirm, ensureClient, keepUnconfirmed, partyClientKey, reserve } from './engine'
import { _resetPartyCacheForTests } from './party'
import { _resetQuotesForTests } from './proxy-hooks'
import { convertPendingFiat } from './rates'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip
const mockDb: { pool: Pool | null } = { pool: null }
jest.mock('../lib/db', () => ({ getDb: () => mockDb.pool }))
jest.setTimeout(60_000)

const UPSTREAM = 'https://api.ramp.tucop.xyz'
const PARTIES: Record<string, string | null> = { tps_a: 'pty_1', tps_b: 'pty_1', tps_c: 'pty_2', tps_new: null }
const ENV = {
  TUCOPRAMP_PROXY_ENABLED: 'true',
  TUCOPRAMP_UPSTREAM_URL: UPSTREAM,
  TUCOPRAMP_CONSUMER_KEY_PROD: 'tcr_prod_test_key_cafebabe',
  RAMP_CLIENT_LIMITS_ENABLED: 'true',
  DATABASE_URL: TEST_DB ?? 'disabled',
  RAMP_CLIENT_KEY_SECRET: 'k'.repeat(40),
}
const REAL_FETCH = global.fetch
let upstream: { status: number; body: unknown } = { status: 200, body: {} }
let forwarded: string[] = []

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

import { app } from '../app'

suite('payment history', () => {
  const NOW = new Date('2026-12-11T15:00:00.000Z')
  const at = (s: number) => new Date(NOW.getTime() + s * 1000)
  const P1 = partyClientKey('pty_1')
  const P2 = partyClientKey('pty_2')

  beforeAll(async () => {
    const pool = new Pool({ connectionString: TEST_DB })
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    const dir = join(__dirname, '..', 'db', 'migrations')
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      await pool.query(readFileSync(join(dir, f), 'utf8'))
    }
    mockDb.pool = pool
    for (const [k, v] of Object.entries(ENV)) process.env[k] = v
    _resetParsedEnvForTests()
  }, 120_000)

  afterAll(async () => {
    global.fetch = REAL_FETCH
    await mockDb.pool?.end()
  })

  beforeEach(async () => {
    await mockDb.pool!.query('TRUNCATE ramp_client_operations, ramp_clients CASCADE')
    _resetPartyCacheForTests()
    _resetQuotesForTests()
    forwarded = []
    global.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/direct/sessions/current')) {
        const token = new Headers(init?.headers).get('X-TuCOPRamp-Party-Session') ?? ''
        if (!(token in PARTIES)) return json(401, { code: 'session_invalid' })
        return json(200, { party_id: PARTIES[token], expires_at: '2099-01-01T00:00:00Z' })
      }
      forwarded.push(url)
      return json(upstream.status, upstream.body)
    }) as typeof global.fetch
  })

  // Level 4 by hand: room for many payments in one day.
  async function client(key: string) {
    await ensureClient(mockDb.pool!, key, { verified: true })
    await mockDb.pool!.query('UPDATE ramp_clients SET manual_level = 4 WHERE client_key = $1', [key])
  }

  async function payment(key: string, id: string, usdc: bigint, when: Date, cop: string | null = null) {
    await client(key)
    const held = await reserve(mockDb.pool!, key, 'pay', usdc, when)
    if (!held.ok) throw new Error(`refused: ${held.violation.check}`)
    // Completed, so the open-payment slot is free for the next one.
    const fiat = cop ? { amount: cop, currency: 'COP' } : null
    await confirm(mockDb.pool!, held.reservationId, id, usdc, 'completed', when, fiat)
  }

  const list = (token: string, query = '') =>
    request(app).get(`/api/tucopramp/client-payments${query}`).set('X-TuCOPRamp-Party-Session', token)

  it('two phones of the same person see the same list; another person sees none of it', async () => {
    await payment(P1, 'op_a1', 20_340_000n, at(0), '50000')
    await payment(P1, 'op_a2', 15_000_000n, at(10))
    await payment(P2, 'op_c1', 20_000_000n, at(5))
    // Holds that never reached upstream are not payments, kept or not.
    const hold = await reserve(mockDb.pool!, P1, 'pay', 20_000_000n, at(20))
    if (!hold.ok) throw new Error('hold refused')
    await keepUnconfirmed(mockDb.pool!, hold.reservationId)
    await reserve(mockDb.pool!, P1, 'pay', 20_000_000n, at(21))

    const a = await list('tps_a')
    const b = await list('tps_b')
    expect(a.status).toBe(200)
    expect(b.body).toEqual(a.body)
    expect(a.body.items.map((i: { id: string }) => i.id)).toEqual(['op_a2', 'op_a1'])
    expect(a.body.items[1]).toEqual({
      id: 'op_a1',
      created_at: at(0).toISOString(),
      status: 'completed',
      status_at: at(0).toISOString(),
      amount_usdc: '20.34',
      amount_cop: '50000.00',
      destination_amount: { amount: '50000.00', asset: 'COP' },
    })
    expect(a.body.items[0].amount_cop).toBeNull()
    expect(a.body.items[0].destination_amount).toBeNull()

    const c = await list('tps_c')
    expect(c.body.items.map((i: { id: string }) => i.id)).toEqual(['op_c1'])
    expect(JSON.stringify([a.body, c.body])).not.toMatch(/party:|pty_|wallet|0x/)
    expect(forwarded).toEqual([])
  })

  it('pages newest first without gaps or repeats, ties included', async () => {
    for (let i = 0; i < 25; i++) {
      await payment(P1, `op_${String(i).padStart(2, '0')}`, 20_000_000n, at(Math.floor(i / 3)))
    }
    const seen: string[] = []
    let cursor: string | null = null
    for (let pages = 0; pages < 10; pages++) {
      const res: request.Response = await list('tps_a', `?limit=10${cursor ? `&before=${cursor}` : ''}`)
      expect(res.status).toBe(200)
      seen.push(...res.body.items.map((i: { id: string }) => i.id))
      cursor = res.body.next_cursor
      if (!cursor) break
    }
    const expected = Array.from({ length: 25 }, (_, i) => `op_${String(i).padStart(2, '0')}`).reverse()
    expect(seen).toEqual(expected)
  })

  it('a dead session is 401; a session with no party yet gets an empty list', async () => {
    await payment(P1, 'op_a1', 20_000_000n, at(0))
    const dead = await list('tps_gone')
    expect(dead.status).toBe(401)
    expect(dead.body.code).toBe('party_session_invalid')
    expect((await list('tps_new')).body).toEqual({ items: [], next_cursor: null })
  })

  it('a payment made through the proxy shows its peso amount, and the fiat sweep leaves it alone', async () => {
    await client(P1)
    upstream = {
      status: 201,
      body: {
        id: 'qte_1',
        total_amount: { amount: '25.10', asset: 'USDC' },
        destination_amount: { amount: '50000.00', asset: 'COP' },
      },
    }
    const q = await request(app)
      .post('/api/tucopramp/direct/quotes')
      .set('X-TuCOPRamp-Party-Session', 'tps_a')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ product: 'pay', destination_id: 'dst_1', amount: { amount: '50000', asset: 'COP' } }))
    expect(q.status).toBe(201)
    upstream = { status: 201, body: { id: 'op_px', status: 'awaiting_funds', deposit: { amount: '25.10' } } }
    const p = await request(app)
      .post('/api/tucopramp/direct/payments')
      .set('X-TuCOPRamp-Party-Session', 'tps_a')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ quote_id: 'qte_1', source_chain: 'celo' }))
    expect(p.status).toBe(201)

    await convertPendingFiat(mockDb.pool!, 'COP', { value: '1', observedAt: NOW })
    const res = await list('tps_b')
    expect(res.body.items).toEqual([expect.objectContaining({ id: 'op_px', amount_usdc: '25.1', amount_cop: '50000.00' })])
  })
})
