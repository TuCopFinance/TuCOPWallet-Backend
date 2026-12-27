import { readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { _resetParsedEnvForTests } from './env'
import { holdsMinimum, reserveActivation, settleActivation } from './wriActivations'

const mockPrice = jest.fn()
jest.mock('./priceProviders', () => ({ fetchSingleTokenPrice: () => mockPrice() }))

const USER = '0x00000000000000000000000000000000000000Aa'
const USDC = '0xcebA9300f2b948710d2653dD7B07f33A8B32118C'
const USDM = '0x765DE816845861e75A25fCA122bb6898B8B1282a'
const XAUT0 = '0xaf37E8B6C9ED7f6318979f56Fc287d76c30847ff'

describe('holdsMinimum', () => {
  const client = (balances: Record<string, bigint>) => ({
    readContract: jest.fn(async ({ address }: { address: string }) => balances[address] ?? 0n) as never,
  })
  beforeEach(() => mockPrice.mockReset().mockResolvedValue({ priceUsd: 4000 }))

  it.each<[string, Record<string, bigint>, boolean]>([
    ['nothing', {}, false],
    ['4.999999 USDC', { [USDC]: 4_999_999n }, false],
    ['5 USDC', { [USDC]: 5_000_000n }, true],
    ['2 USDC and 3 USDm', { [USDC]: 2_000_000n, [USDM]: 3n * 10n ** 18n }, true],
    ['US$4 of gold', { [XAUT0]: 1_000n }, false],
    ['US$4 of gold and 1 USDC', { [XAUT0]: 1_000n, [USDC]: 1_000_000n }, true],
  ])('%s', async (_label, balances, expected) => {
    expect(await holdsMinimum(client(balances), USER)).toBe(expected)
  })

  it('fails without a gold price only when gold decides', async () => {
    mockPrice.mockResolvedValue(null)
    expect(await holdsMinimum(client({ [USDC]: 5_000_000n, [XAUT0]: 1n }), USER)).toBe(true)
    await expect(holdsMinimum(client({ [XAUT0]: 1_000_000n }), USER)).rejects.toThrow('no gold price')
  })
})

const TEST_DB = process.env.TEST_DATABASE_URL
const suite = TEST_DB ? describe : describe.skip

suite('activation limits, on a real Postgres', () => {
  let pool: Pool
  const wallet = (n: number) => '0x' + n.toString(16).padStart(40, '0')
  const ask = (n: number, over: { ipRef?: string; executor?: string; maxCostWei?: bigint } = {}) =>
    reserveActivation(pool, { userAddress: wallet(n), executor: '0xE1', ipRef: `ip${n}`, maxCostWei: 1n, ...over })
  const age = (interval: string) =>
    pool.query(`UPDATE wri_activations SET created_at = created_at - $1::interval`, [interval])

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB, max: 10 })
    await pool.query('DROP TABLE IF EXISTS wri_activations')
    await pool.query(
      readFileSync(join(__dirname, '..', 'db', 'migrations', '20261228_wri_activations.sql'), 'utf8'),
    )
  })
  afterAll(() => pool.end())
  beforeEach(async () => {
    process.env.WRI_ACTIVATIONS_DAILY_BUDGET_WEI = '1000'
    _resetParsedEnvForTests()
    await pool.query('TRUNCATE wri_activations')
  })
  afterEach(() => {
    delete process.env.WRI_ACTIVATIONS_DAILY_BUDGET_WEI
    _resetParsedEnvForTests()
  })

  it('pays once per wallet and executor, for life', async () => {
    expect(await ask(1)).toEqual({ id: expect.any(String) })
    await age('400 days')
    expect(await ask(1)).toEqual({ refused: 'already_used' })
    expect(await ask(1, { executor: '0xE2' })).toEqual({ id: expect.any(String) })
  })

  it('lets a wallet try again when nothing was sent', async () => {
    const first = (await ask(1)) as { id: string }
    await settleActivation(pool, first.id, { status: 'not_sent', costWei: 0n })
    expect(await ask(1)).toEqual({ id: expect.any(String) })
  })

  it('stops the fourth wallet of one network in a day, and frees it the next', async () => {
    for (const n of [1, 2, 3]) expect(await ask(n, { ipRef: 'same' })).toHaveProperty('id')
    expect(await ask(4, { ipRef: 'same' })).toEqual({ refused: 'ip_limit' })
    await age('24 hours 1 second')
    expect(await ask(4, { ipRef: 'same' })).toHaveProperty('id')
  })

  it('stops at 20 an hour, also when they all arrive at once', async () => {
    const answers = await Promise.all(Array.from({ length: 25 }, (_, i) => ask(i + 1)))
    expect(answers.filter((a) => 'id' in a)).toHaveLength(20)
    expect(answers.filter((a) => 'refused' in a && a.refused === 'hourly_limit')).toHaveLength(5)
    await age('61 minutes')
    expect(await ask(100)).toHaveProperty('id')
  })

  it('holds the daily budget to the maximum cost until the real one is known', async () => {
    const first = (await ask(1, { maxCostWei: 900n })) as { id: string }
    expect(await ask(2, { maxCostWei: 200n })).toEqual({ refused: 'daily_budget' })
    await settleActivation(pool, first.id, { status: 'sent', txHash: '0xabc' })
    expect(await ask(2, { maxCostWei: 200n })).toEqual({ refused: 'daily_budget' })
    await settleActivation(pool, first.id, { status: 'delegated', costWei: 300n })
    expect(await ask(2, { maxCostWei: 200n })).toHaveProperty('id')
    const { rows } = await pool.query('SELECT status, tx_hash, cost_wei FROM wri_activations WHERE id = $1', [first.id])
    expect(rows[0]).toEqual({ status: 'delegated', tx_hash: '0xabc', cost_wei: '300' })
  })
})
