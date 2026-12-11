import type { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { DEFAULT_CONFIG, toUnits } from './config'
import { _resetAlertsForTests, check, walletConflict, type ClientRow } from './engine'

const mockCaptureMessage = jest.fn()
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return {
    ...actual,
    Sentry: {
      ...actual.Sentry,
      captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
    },
  }
})

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date('2026-12-10T15:00:00.000Z')
const KEY = 'doc:me'
const WALLET = '0x81DCF9160237D0EF0D4DB27CFB2EA9743547F882'

interface State {
  client: ClientRow | null
  completed: number
  firstDaysAgo: number | null
  usage: { day: string; month: string; open: string }
  totals: { day: string; month: string; top_day: string; top_month: string }
  wallets: { owner: string | null; others: string }
  proven: boolean
}

let state: State
let queries: { sql: string; params: unknown[] }[]

function clientRow(over: Partial<ClientRow> = {}): ClientRow {
  return {
    client_key: KEY,
    manual_level: null,
    overrides: null,
    blocked: false,
    verified: false,
    last_incident_at: null,
    ...over,
  }
}

// Answers each engine query by its shape, so check() runs end to end
// without a database.
const query = jest.fn(async (sql: string, params: unknown[] = []) => {
  queries.push({ sql, params })
  if (sql.includes('AND service = $2')) return { rows: [state.usage] }
  if (sql.includes('SELECT 1 FROM ramp_client_wallets')) {
    return { rows: state.proven ? [{}] : [], rowCount: state.proven ? 1 : 0 }
  }
  if (sql.includes('FROM ramp_client_wallets')) return { rows: [state.wallets] }
  if (sql.includes('FROM ramp_clients WHERE client_key')) return { rows: state.client ? [state.client] : [] }
  if (sql.includes('AS completed')) {
    const at = state.firstDaysAgo === null ? null : new Date(NOW.getTime() - state.firstDaysAgo * DAY)
    return { rows: [{ completed: String(state.completed), first_at: at, last_at: at === null ? null : NOW }] }
  }
  if (sql.includes('JOIN ramp_clients c')) return { rows: [state.totals] }
  if (sql.includes('AND service = $2')) return { rows: [state.usage] }
  throw new Error(`unexpected query: ${sql}`)
})
const db = { query } as unknown as Pick<Pool, 'query'>

const ran = (needle: string) => queries.filter((q) => q.sql.includes(needle))

beforeEach(() => {
  delete process.env.RAMP_CLIENT_LEVELS_JSON
  _resetParsedEnvForTests()
  _resetAlertsForTests()
  queries = []
  state = {
    client: null,
    completed: 0,
    firstDaysAgo: null,
    usage: { day: '0', month: '0', open: '0' },
    totals: { day: '0', month: '0', top_day: '0', top_month: '0' },
    wallets: { owner: null, others: '0' },
    proven: true,
  }
})

describe('walletConflict', () => {
  it('a wallet nobody owns, on a document with no other wallet, is fine', async () => {
    expect(await walletConflict(db, KEY, WALLET)).toBe(false)
    expect(queries[0]?.params).toEqual([KEY, WALLET.toLowerCase()])
  })

  it('the wallet already belongs to another document', async () => {
    state.wallets = { owner: 'doc:other', others: '0' }
    expect(await walletConflict(db, KEY, WALLET)).toBe(true)
  })

  it('the wallet already belongs to this document', async () => {
    state.wallets = { owner: KEY, others: '0' }
    expect(await walletConflict(db, KEY, WALLET)).toBe(false)
  })

  it('the document already used another wallet', async () => {
    state.wallets = { owner: null, others: '1' }
    expect(await walletConflict(db, KEY, WALLET)).toBe(true)
  })
})

describe('check: one wallet per document', () => {
  beforeEach(() => {
    process.env.RAMP_CLIENT_LEVELS_JSON = JSON.stringify({ ...DEFAULT_CONFIG, one_wallet_per_document_up_to_level: 2 })
    _resetParsedEnvForTests()
  })

  const conflict = { owner: 'doc:other', others: '0' }

  it('refuses a level 1 client signing with a wallet of another document', async () => {
    state.wallets = conflict
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW, { wallet: WALLET })).toEqual({
      check: 'identity_mismatch',
      service: 'p2p_onramp',
      currency: 'COP',
      level: 1,
      limit: null,
      remaining: null,
      resets_at: null,
    })
  })

  it('refuses a level 2 client too', async () => {
    state.client = clientRow({ verified: true })
    state.wallets = { owner: null, others: '2' }
    expect(await check(db, KEY, 'p2p_offramp', 300000n, NOW, { wallet: WALLET })).toMatchObject({
      check: 'identity_mismatch',
      level: 2,
    })
  })

  it('lets a level 3 client use another wallet without looking it up', async () => {
    state.client = clientRow()
    state.completed = 5
    state.firstDaysAgo = 30
    state.wallets = conflict
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW, { wallet: WALLET })).toBeNull()
    expect(ran('AS owner')).toHaveLength(0)
  })

  it('a manual level skips the rule', async () => {
    state.client = clientRow({ manual_level: 5 })
    state.wallets = conflict
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW, { wallet: WALLET })).toBeNull()
    expect(ran('AS owner')).toHaveLength(0)
  })

  it('without a signing wallet there is nothing to compare', async () => {
    state.wallets = conflict
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW)).toBeNull()
    expect(ran('AS owner')).toHaveLength(0)
  })

  it('a blocked client is answered blocked, not identity_mismatch', async () => {
    state.client = clientRow({ blocked: true })
    state.wallets = conflict
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW, { wallet: WALLET })).toMatchObject({ check: 'blocked' })
    expect(ran('AS owner')).toHaveLength(0)
  })

  it('the default config leaves the rule off', async () => {
    delete process.env.RAMP_CLIENT_LEVELS_JSON
    _resetParsedEnvForTests()
    state.wallets = conflict
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW, { wallet: WALLET })).toBeNull()
    expect(ran('AS owner')).toHaveLength(0)
  })
})

describe('check: a wallet not proven for the document', () => {
  it('is held to one open order among the unproven wallets', async () => {
    state.client = clientRow({ manual_level: 4 })
    state.proven = false
    state.usage = { day: '0', month: '0', open: '1' }
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW, { wallet: WALLET })).toMatchObject({
      check: 'open_operations',
      limit: '1',
      level: 4,
    })
    expect(queries.some((q) => q.sql.includes('o.wallet_address IS NOT NULL AND NOT'))).toBe(true)
  })

  it('is held to level-1 amounts whatever the document level', async () => {
    state.client = clientRow({ manual_level: 4 })
    state.proven = false
    const max = toUnits(DEFAULT_CONFIG.levels[1].services.p2p_onramp!.max_per_operation!, 'p2p_onramp')
    expect(await check(db, KEY, 'p2p_onramp', max + 1n, NOW, { wallet: WALLET })).toMatchObject({
      check: 'above_maximum',
      level: 4,
    })
  })

  it('a proven wallet uses the document level', async () => {
    state.client = clientRow({ manual_level: 4 })
    state.usage = { day: '0', month: '0', open: '1' }
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW, { wallet: WALLET })).toBeNull()
    expect(queries.some((q) => q.sql.includes('o.wallet_address IS NOT NULL AND NOT'))).toBe(false)
  })
})

describe('check: integrator totals', () => {
  // Growth tier p2p_onramp: 500M COP a month; alert at 70%, pause 1-2 at 80%.
  const month = (cop: number) => ({ day: '0', month: String(cop), top_day: '0', top_month: '0' })

  it('reads the service totals for the service and Bogota periods asked', async () => {
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW)).toBeNull()
    const totals = ran('JOIN ramp_clients c')
    expect(totals).toHaveLength(1)
    expect(totals[0]?.params.slice(0, 3)).toEqual([
      'p2p_onramp',
      new Date('2026-12-10T05:00:00.000Z'),
      new Date('2026-12-01T05:00:00.000Z'),
    ])
    expect(mockCaptureMessage).not.toHaveBeenCalled()
  })

  it('skips the totals when the client limits already refuse', async () => {
    expect(await check(db, KEY, 'p2p_onramp', 600000n, NOW)).toMatchObject({ check: 'above_maximum' })
    expect(ran('JOIN ramp_clients c')).toHaveLength(0)
  })

  it('skips the totals when no aggregate is configured', async () => {
    process.env.RAMP_CLIENT_LEVELS_JSON = JSON.stringify({ ...DEFAULT_CONFIG, aggregate: null })
    _resetParsedEnvForTests()
    state.totals = month(499_000_000)
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW)).toBeNull()
    expect(ran('JOIN ramp_clients c')).toHaveLength(0)
  })

  it('pauses a level 1 client past 80% of the integrator month', async () => {
    state.totals = month(399_800_000)
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW)).toMatchObject({
      check: 'service_paused',
      level: 1,
      resets_at: '2027-01-01T05:00:00.000Z',
    })
  })

  it('alerts the team once per service and month, without blocking', async () => {
    state.client = clientRow()
    state.completed = 5
    state.firstDaysAgo = 30
    state.totals = month(360_000_000)
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW)).toBeNull()
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW)).toBeNull()
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1)
    expect(mockCaptureMessage).toHaveBeenCalledWith('ramp integrator capacity alert', {
      level: 'warning',
      extra: {
        event: 'ramp_integrator_capacity_alert',
        service: 'p2p_onramp',
        month_used: '360000000',
        currency: 'COP',
      },
    })

    await check(db, KEY, 'p2p_offramp', 300000n, NOW)
    expect(mockCaptureMessage).toHaveBeenCalledTimes(2)

    await check(db, KEY, 'p2p_onramp', 300000n, new Date('2027-01-02T15:00:00.000Z'))
    expect(mockCaptureMessage).toHaveBeenCalledTimes(3)
  })

  it('no alert below 70%', async () => {
    state.totals = month(340_000_000)
    expect(await check(db, KEY, 'p2p_onramp', 300000n, NOW)).toBeNull()
    expect(mockCaptureMessage).not.toHaveBeenCalled()
  })

  it('caps level 5 clients together at 40% of the integrator month', async () => {
    state.client = clientRow({ manual_level: 5 })
    state.totals = { day: '0', month: '0', top_day: '0', top_month: String(toUnits('119950', 'withdraw')) }
    expect(await check(db, KEY, 'withdraw', toUnits('100', 'withdraw'), NOW)).toMatchObject({
      check: 'capacity_reached',
      level: 5,
      remaining: '50',
    })
  })
})
