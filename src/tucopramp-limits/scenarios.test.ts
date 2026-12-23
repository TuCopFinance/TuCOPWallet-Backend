// Client-level scenarios against real Postgres: the SQL in engine.ts (usage
// windows, completed counts, service totals) and the Direct webhook receiver
// writing into it. engine.test.ts covers the pure rules; this file covers the
// queries that feed them. Needs TEST_DATABASE_URL pointing at a throwaway
// database (its public schema is dropped and rebuilt); skipped without it.

import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import request from 'supertest'
import { Webhook } from 'standardwebhooks'
import { _resetParsedEnvForTests } from '../lib/env'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip

let mockPool: Pool | null = null
jest.mock('../lib/db', () => ({ getDb: () => mockPool }))

import { app } from '../app'
import {
  _resetAlertsForTests,
  check,
  ensureClient,
  linkResource,
  partyClientKey,
  recordIncident,
  recordOperation,
  reserve,
  summarize,
} from './engine'
import { convertPendingFiat } from './rates'
import type { Service } from './config'

const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`
const DAY = 24 * 60 * 60 * 1000
// 10:00 in Bogota on 2026-12-10.
const NOW = new Date('2026-12-10T15:00:00.000Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY)
const usdc = (n: number) => BigInt(Math.round(n * 1_000_000))

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  _resetParsedEnvForTests()
}

function db(): Pool {
  if (!mockPool) throw new Error('no test database')
  return mockPool
}

let seq = 0
async function op(
  clientKey: string,
  service: Service,
  amount: bigint,
  at: Date,
  status = 'COMPLETED',
): Promise<string> {
  seq += 1
  const operationId = `op_${seq}`
  await recordOperation(db(), { operationId, clientKey, service, amount, status, at })
  return operationId
}

async function pin(clientKey: string, level: number): Promise<void> {
  await ensureClient(db(), clientKey)
  await db().query('UPDATE ramp_clients SET manual_level = $2 WHERE client_key = $1', [clientKey, level])
}

function webhook(type: string, data: Record<string, unknown>) {
  seq += 1
  const id = `evt_scn_${seq}`
  const body = JSON.stringify({ id, type, timestamp: NOW.toISOString(), data })
  const at = new Date()
  return request(app)
    .post('/api/tucopramp/webhooks/direct')
    .set('webhook-id', id)
    .set('webhook-timestamp', String(Math.floor(at.getTime() / 1000)))
    .set('webhook-signature', new Webhook(SECRET).sign(id, at, body))
    .set('content-type', 'application/json')
    .send(body)
}

jest.setTimeout(30_000)

suite('client levels on real Postgres', () => {
  beforeAll(async () => {
    mockPool = new Pool({ connectionString: TEST_DB })
    await mockPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    const dir = join(__dirname, '..', 'db', 'migrations')
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await mockPool.query(readFileSync(join(dir, file), 'utf8'))
    }
  }, 120_000)

  afterAll(async () => {
    await mockPool?.end()
    mockPool = null
  })

  beforeEach(async () => {
    await db().query(
      `TRUNCATE ramp_client_operations, ramp_client_resources, ramp_client_wallets,
                tucopramp_direct_webhook_events, ramp_clients CASCADE`,
    )
    _resetAlertsForTests()
    setEnv({
      RAMP_CLIENT_LIMITS_ENABLED: 'true',
      RAMP_CLIENT_KEY_SECRET: 'k'.repeat(32),
      DATABASE_URL: TEST_DB,
      TUCOPRAMP_WEBHOOK_SECRET_DIRECT: SECRET,
      RAMP_CLIENT_LEVELS_JSON: undefined,
    })
  })

  afterEach(() => {
    setEnv({
      RAMP_CLIENT_LIMITS_ENABLED: undefined,
      RAMP_CLIENT_KEY_SECRET: undefined,
      DATABASE_URL: undefined,
      TUCOPRAMP_WEBHOOK_SECRET_DIRECT: undefined,
    })
  })

  describe('day and month windows', () => {
    const key = 'doc:windows'

    it('the day is the Bogota day: 04:30Z belongs to yesterday', async () => {
      await pin(key, 1)
      // L1 onramp: day 1,000,000, month 2,000,000.
      await op(key, 'p2p_onramp', 500_000n, new Date('2026-12-10T04:30:00.000Z'))
      await op(key, 'p2p_onramp', 500_000n, new Date('2026-12-10T05:30:00.000Z'))
      expect(await check(db(), key, 'p2p_onramp', 500_000n, NOW)).toBeNull()
      await op(key, 'p2p_onramp', 500_000n, new Date('2026-12-10T14:00:00.000Z'))
      expect(await check(db(), key, 'p2p_onramp', 100_000n, NOW)).toMatchObject({
        check: 'day',
        limit: '1000000',
        remaining: '0',
        resets_at: '2026-12-11T05:00:00.000Z',
      })
    })

    it('the month is the Bogota month: Nov 30 23:00 local does not count in December', async () => {
      await pin(key, 1)
      await op(key, 'p2p_onramp', 900_000n, new Date('2026-12-01T04:00:00.000Z'))
      await op(key, 'p2p_onramp', 950_000n, daysAgo(5))
      await op(key, 'p2p_onramp', 950_000n, daysAgo(3))
      expect(await check(db(), key, 'p2p_onramp', 100_000n, NOW)).toBeNull()
      expect(await check(db(), key, 'p2p_onramp', 200_000n, NOW)).toMatchObject({
        check: 'month',
        limit: '2000000',
        remaining: '100000',
        resets_at: '2027-01-01T05:00:00.000Z',
      })
    })

    it('released statuses free the limit; a stale hold stops counting', async () => {
      await pin(key, 1)
      await op(key, 'p2p_onramp', 500_000n, daysAgo(0.1), 'CANCELLED')
      await op(key, 'p2p_onramp', 500_000n, daysAgo(0.1), 'REJECTED')
      await op(key, 'p2p_onramp', 500_000n, new Date(NOW.getTime() - 11 * 60 * 1000), 'PENDING')
      const s = await summarize(db(), key, ['p2p_onramp'], NOW)
      expect(s.services.p2p_onramp?.day).toEqual({ limit: '1000000', used: '0', remaining: '1000000' })
      expect(s.services.p2p_onramp?.open_operations).toEqual({ limit: 1, current: 0 })
    })

    it('a fresh hold counts and fills the open-operation slot', async () => {
      await pin(key, 1)
      const held = await reserve(db(), key, 'p2p_onramp', 400_000n, NOW)
      expect(held.ok).toBe(true)
      expect(await check(db(), key, 'p2p_onramp', 100_000n, NOW)).toMatchObject({ check: 'open_operations' })
      const s = await summarize(db(), key, ['p2p_onramp'], NOW)
      expect(s.services.p2p_onramp?.day?.used).toBe('400000')
    })

    it('two orders at once cannot both take the last of the day', async () => {
      // Overrides lift the open-operation cap so only the day limit decides.
      await ensureClient(db(), key)
      await db().query(
        `UPDATE ramp_clients SET overrides = $2 WHERE client_key = $1`,
        [key, JSON.stringify({ p2p_onramp: { min_per_operation: '1', max_per_operation: '1000000', day: '1000000', month: '9000000', max_open_operations: 10 } })],
      )
      const results = await Promise.all(
        [1, 2, 3].map(() => reserve(db(), key, 'p2p_onramp', 400_000n, NOW)),
      )
      expect(results.filter((r) => r.ok)).toHaveLength(2)
    })
  })

  describe('promotion from real history', () => {
    const key = 'doc:promo'

    it('3 completed over 7+ days is level 2; a cancelled one does not count', async () => {
      await op(key, 'p2p_offramp', 100_000n, daysAgo(8))
      await op(key, 'p2p_offramp', 100_000n, daysAgo(4))
      await op(key, 'p2p_offramp', 100_000n, daysAgo(2), 'CANCELLED')
      expect((await summarize(db(), key, [], NOW)).level).toBe(1)
      await op(key, 'p2p_offramp', 100_000n, daysAgo(1))
      const s = await summarize(db(), key, [], NOW)
      expect(s).toMatchObject({ level: 2, level_name: 'basico', manual: false })
      expect(s.next_level?.missing).toEqual({ completed_operations: 2, days: 22, incident_free_days: 0 })
    })

    it('5 completed over 30+ days is level 3, 20 over 90+ days is level 4', async () => {
      for (let i = 0; i < 5; i += 1) await op(key, 'p2p_offramp', 100_000n, daysAgo(31 - i))
      expect((await summarize(db(), key, [], NOW)).level).toBe(3)
      for (let i = 0; i < 15; i += 1) await op(key, 'p2p_offramp', 100_000n, daysAgo(91 - i))
      const s = await summarize(db(), key, [], NOW)
      expect(s).toMatchObject({ level: 4, level_name: 'frecuente', next_level: null })
    })

    it('a level-4 history still allows a level-4 order that level 1 would refuse', async () => {
      for (let i = 0; i < 20; i += 1) await op(key, 'p2p_onramp', 100_000n, daysAgo(91 - i))
      expect(await check(db(), key, 'p2p_onramp', 3_000_000n, NOW)).toBeNull()
      expect(await check(db(), 'doc:fresh', 'p2p_onramp', 3_000_000n, NOW)).toMatchObject({
        check: 'above_maximum',
        level: 1,
      })
    })

    it('an incident drops the client to level 1', async () => {
      for (let i = 0; i < 5; i += 1) await op(key, 'p2p_offramp', 100_000n, daysAgo(31 - i))
      await recordIncident(db(), key, daysAgo(1))
      const s = await summarize(db(), key, [], NOW)
      expect(s.level).toBe(1)
      expect(s.next_level?.missing.incident_free_days).toBe(89)
    })

    it('180 days without a completed operation drops one level; one new operation restores it', async () => {
      for (let i = 0; i < 5; i += 1) await op(key, 'p2p_offramp', 100_000n, daysAgo(300 - i * 10))
      let s = await summarize(db(), key, [], NOW)
      expect(s).toMatchObject({ level: 2, inactive: true })
      await op(key, 'p2p_offramp', 100_000n, daysAgo(1))
      s = await summarize(db(), key, [], NOW)
      expect(s).toMatchObject({ level: 3, inactive: false })
    })
  })

  describe('integrator pool', () => {
    // Growth tier p2p_onramp: month 500,000,000, day 200,000,000.
    it('past 80% of the integrator month levels 1-2 are paused, level 3 is not', async () => {
      for (let i = 0; i < 4; i += 1) {
        await pin(`doc:big${i}`, 5)
        await op(`doc:big${i}`, 'p2p_onramp', 100_000_000n, daysAgo(5 + i))
      }
      expect(await check(db(), 'doc:low', 'p2p_onramp', 200_000n, NOW)).toMatchObject({
        check: 'service_paused',
        resets_at: '2027-01-01T05:00:00.000Z',
      })
      await pin('doc:mid', 3)
      expect(await check(db(), 'doc:mid', 'p2p_onramp', 200_000n, NOW)).toBeNull()
    })

    it('level 5 together may use 40% of the integrator month', async () => {
      await pin('doc:shop1', 5)
      await pin('doc:shop2', 5)
      await op('doc:shop1', 'p2p_onramp', 100_000_000n, daysAgo(6))
      await op('doc:shop1', 'p2p_onramp', 99_900_000n, daysAgo(4))
      // Level 1-4 volume is outside the level-5 share.
      await pin('doc:other', 3)
      await op('doc:other', 'p2p_onramp', 50_000_000n, daysAgo(2))
      expect(await check(db(), 'doc:shop2', 'p2p_onramp', 200_000n, NOW)).toMatchObject({
        check: 'capacity_reached',
        remaining: '100000',
        resets_at: '2027-01-01T05:00:00.000Z',
      })
      expect(await check(db(), 'doc:shop2', 'p2p_onramp', 100_000n, NOW)).toBeNull()
    })

    it('level 5 together may use 40% of the integrator day', async () => {
      await pin('doc:shop1', 5)
      await pin('doc:shop2', 5)
      await op('doc:shop1', 'p2p_onramp', 10_000_000n, daysAgo(0.1))
      for (let i = 0; i < 7; i += 1) await op('doc:shop1', 'p2p_onramp', 10_000_000n, daysAgo(0.1))
      expect(await check(db(), 'doc:shop2', 'p2p_onramp', 200_000n, NOW)).toMatchObject({
        check: 'capacity_reached',
        remaining: '0',
        resets_at: '2026-12-11T05:00:00.000Z',
      })
    })
  })

  describe('Direct webhooks feed the limits', () => {
    const party = 'pty_scn'
    const key = partyClientKey(party)

    it('a drained withdrawal is charged once, even when delivered twice', async () => {
      await ensureClient(db(), key, { verified: true })
      await linkResource(db(), 'wdr_scn', key, 'withdraw')
      const data = {
        withdrawal_id: 'wdr_scn',
        payout_id: 'po_scn',
        status: 'completed',
        amount: { amount: '600', asset: 'USDC' },
        created_at: daysAgo(0.1).toISOString(),
        updated_at: daysAgo(0.1).toISOString(),
      }
      expect((await webhook('withdraw.drained', data)).status).toBe(200)
      expect((await webhook('withdraw.drained', data)).status).toBe(200)
      const s = await summarize(db(), key, ['withdraw'], NOW)
      // L2 withdraw: day 1000 USDC.
      expect(s.services.withdraw?.day).toEqual({ limit: '1000', used: '600', remaining: '400' })
    })

    it('once the day is used up by webhooks, a new withdrawal address is refused', async () => {
      await ensureClient(db(), key, { verified: true })
      await linkResource(db(), 'wdr_full', key, 'withdraw')
      await webhook('withdraw.drained', {
        withdrawal_id: 'wdr_full',
        payout_id: 'po_full',
        status: 'completed',
        amount: '1000',
        created_at: daysAgo(0.1).toISOString(),
        updated_at: daysAgo(0.1).toISOString(),
      })
      expect(await check(db(), key, 'withdraw', null, NOW)).toMatchObject({
        check: 'day',
        currency: 'USDC',
        resets_at: '2026-12-11T05:00:00.000Z',
      })
    })

    it('an older status never overwrites a newer one', async () => {
      await ensureClient(db(), key, { verified: true })
      await recordOperation(db(), { operationId: 'pay_scn', clientKey: key, service: 'pay', amount: usdc(80), status: 'creating', at: daysAgo(0.1) })
      await webhook('operation.updated', { operation_id: 'pay_scn', product: 'pay', status: 'failed', updated_at: daysAgo(0.05).toISOString() })
      await webhook('operation.updated', { operation_id: 'pay_scn', product: 'pay', status: 'processing', updated_at: daysAgo(0.08).toISOString() })
      const { rows } = await db().query('SELECT status FROM ramp_client_operations WHERE operation_id = $1', ['pay_scn'])
      expect(rows[0].status).toBe('failed')
      const s = await summarize(db(), key, ['pay'], NOW)
      expect(s.services.pay?.day?.used).toBe('0')
    })

    it('USDC deposits count; COP deposits wait in pesos until a rate converts them', async () => {
      await ensureClient(db(), key, { verified: true })
      await linkResource(db(), 'dep_scn', key, 'deposit')
      await webhook('deposit.received', { deposit_id: 'dep_scn', event_id: 'dev_a', amount: { amount: '300', asset: 'usdc' }, created_at: daysAgo(0.1).toISOString() })
      await webhook('deposit.received', { deposit_id: 'dep_scn', event_id: 'dev_b', amount: { amount: '900000', asset: 'cop' }, created_at: daysAgo(0.1).toISOString() })
      const s = await summarize(db(), key, ['deposit'], NOW)
      expect(s.services.deposit?.day?.used).toBe('300')
      const converted = await convertPendingFiat(db(), 'COP', { value: '4000', observedAt: NOW })
      expect(converted).toBe(1)
      const after = await summarize(db(), key, ['deposit'], NOW)
      expect(after.services.deposit?.day?.used).toBe('525')
    })

    it('party approved -> level 2; restricted later -> level 1', async () => {
      await webhook('party.updated', { party_id: party, status: { kyc: 'approved' }, updated_at: daysAgo(2).toISOString() })
      expect((await summarize(db(), key, [], NOW)).level).toBe(2)
      await webhook('party.updated', { party_id: party, restricted: true, updated_at: daysAgo(1).toISOString() })
      expect((await summarize(db(), key, [], NOW)).level).toBe(1)
    })
  })
})
