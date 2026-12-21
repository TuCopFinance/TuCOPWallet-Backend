// The order limits on a real Postgres. Needs TEST_DATABASE_URL pointing at a
// throwaway database (its public schema is dropped and rebuilt).
import { readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { closeOrders, confirmOrder, holdOrder, releaseOrder, type OrderHold, type OrderOwner } from './orders'

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip

suite('order limits', () => {
  const db = new Pool({ connectionString: TEST_DB, max: 8 })
  const LIMITS = { perWalletDay: 2, perDeviceDay: 2, perIpHour: 4, open: 1 }
  const T0 = Date.now()
  const at = (minutes: number) => new Date(T0 + minutes * 60_000)
  const who = (wallet: string, deviceRef: string | null, ipRef: string | null): OrderOwner => ({ wallet, deviceRef, ipRef })
  const refusal = (hold: OrderHold) => (hold.ok ? 'ok' : hold.check)

  beforeAll(async () => {
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    await db.query(readFileSync(join(__dirname, '../db/migrations/20261221_device_attestation.sql'), 'utf8'))
  })
  beforeEach(() => db.query('TRUNCATE device_ramp_orders'))
  afterAll(() => db.end())

  let orders = 0
  async function completed(owner: OrderOwner, minutes: number): Promise<string> {
    const hold = await holdOrder(db, owner, LIMITS, null, at(minutes))
    if (hold.ok) await confirmOrder(db, hold.id, `ord_${++orders}`, 'COMPLETED')
    return refusal(hold)
  }

  it('stops a wallet at its daily limit, whatever the device, and says when the next fits', async () => {
    for (let i = 0; i < 2; i++) expect(await completed(who('w1', `d${i}`, `ip${i}`), i)).toBe('ok')
    const over = await holdOrder(db, who('w1', 'd9', 'ip9'), LIMITS, null, at(60))
    expect(over).toEqual({ ok: false, check: 'wallet_day', retryAfterSeconds: 23 * 3600 })
    expect(await completed(who('w1', 'd9', 'ip9'), 24 * 60 + 1)).toBe('ok')
  })

  it('counts a device across new wallets, and an address across devices', async () => {
    for (let i = 0; i < 2; i++) expect(await completed(who(`a${i}`, 'phone', `ip${i}`), i)).toBe('ok')
    expect(await completed(who('a9', 'phone', 'ip9'), 5)).toBe('device_day')
    for (let i = 0; i < 4; i++) expect(await completed(who(`b${i}`, `p${i}`, 'same'), i)).toBe('ok')
    expect(await completed(who('b9', 'p9', 'same'), 6)).toBe('ip_hour')
    expect(await completed(who('b9', 'p9', 'same'), 66)).toBe('ok')
  })

  it('keeps one order open until it ends', async () => {
    const first = await holdOrder(db, who('w', 'd', 'i'), LIMITS, null, at(0))
    if (!first.ok) throw new Error('refused')
    await confirmOrder(db, first.id, 'open_1', 'CREATED')
    expect(refusal(await holdOrder(db, who('w', 'other', 'i'), LIMITS, null, at(1)))).toBe('open_order')
    expect(refusal(await holdOrder(db, who('other', 'd', 'i'), LIMITS, null, at(1)))).toBe('open_order')
    await closeOrders(db, [{ orderId: 'open_1', status: 'PAYMENT_RECEIVED' }])
    expect(refusal(await holdOrder(db, who('w', 'd', 'i'), LIMITS, null, at(1)))).toBe('open_order')
    await closeOrders(db, [{ orderId: 'open_1', status: 'EXPIRED' }])
    expect(refusal(await holdOrder(db, who('w', 'd', 'i'), LIMITS, null, at(1)))).toBe('ok')
  })

  it('does not count a refused order, nor the same request twice', async () => {
    const refused = await holdOrder(db, who('w', 'd', 'i'), LIMITS, 'k0', at(0))
    if (!refused.ok) throw new Error('refused')
    await releaseOrder(db, refused.id)
    const first = await holdOrder(db, who('w', 'd', 'i'), LIMITS, 'k1', at(1))
    const again = await holdOrder(db, who('w', 'd', 'i'), LIMITS, 'k1', at(2))
    expect(first).toMatchObject({ ok: true, replay: false })
    expect(again).toEqual({ ok: true, replay: true, id: first.ok ? first.id : '' })
    const { rows } = await db.query('SELECT count(*)::int AS n FROM device_ramp_orders')
    expect(rows[0].n).toBe(1)
  })

  it('lets only one of many simultaneous orders in', async () => {
    const holds = await Promise.all(Array.from({ length: 8 }, () => holdOrder(db, who('w', 'd', 'i'), LIMITS, null, at(0))))
    expect(holds.filter((h) => h.ok)).toHaveLength(1)
  })

  it('stops blocking after an answer that never came', async () => {
    await holdOrder(db, who('w', 'd', 'i'), LIMITS, null, at(0))
    expect(refusal(await holdOrder(db, who('w', 'd', 'i'), LIMITS, null, at(5)))).toBe('open_order')
    expect(refusal(await holdOrder(db, who('w', 'd', 'i'), LIMITS, null, at(11)))).toBe('ok')
  })
})
