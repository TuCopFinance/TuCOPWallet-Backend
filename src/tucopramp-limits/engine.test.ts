import { _resetParsedEnvForTests } from '../lib/env'
import {
  ClientLevelsConfigError,
  DEFAULT_CONFIG,
  fromUnits,
  getClientLevelsConfig,
  toUnits,
} from './config'
import {
  evaluateLevel,
  findAggregateViolation,
  findViolation,
  limitsFor,
  p2pClientKey,
  periodStarts,
  type ClientRow,
  type ClientStats,
} from './engine'

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date('2026-12-10T15:00:00.000Z')

function client(over: Partial<ClientRow> = {}): ClientRow {
  return {
    client_key: 'doc:x',
    manual_level: null,
    overrides: null,
    blocked: false,
    verified: false,
    last_incident_at: null,
    ...over,
  }
}

function stats(completed: number, firstDaysAgo: number | null, lastDaysAgo: number | null = 0): ClientStats {
  return {
    completed,
    firstOperationAt: firstDaysAgo === null ? null : new Date(NOW.getTime() - firstDaysAgo * DAY),
    lastOperationAt: lastDaysAgo === null ? null : new Date(NOW.getTime() - lastDaysAgo * DAY),
  }
}

const NO_STATS = stats(0, null, null)

describe('periodStarts', () => {
  it('04:59Z still belongs to the previous Bogota day', () => {
    const p = periodStarts(new Date('2026-12-10T04:59:00.000Z'))
    expect(p.day.toISOString()).toBe('2026-12-09T05:00:00.000Z')
    expect(p.nextDay.toISOString()).toBe('2026-12-10T05:00:00.000Z')
  })

  it('05:00Z starts the Bogota day', () => {
    const p = periodStarts(new Date('2026-12-10T05:00:00.000Z'))
    expect(p.day.toISOString()).toBe('2026-12-10T05:00:00.000Z')
    expect(p.month.toISOString()).toBe('2026-12-01T05:00:00.000Z')
    expect(p.nextMonth.toISOString()).toBe('2027-01-01T05:00:00.000Z')
  })

  it('first hours of a UTC month are still the previous Bogota month', () => {
    const p = periodStarts(new Date('2027-01-01T03:00:00.000Z'))
    expect(p.month.toISOString()).toBe('2026-12-01T05:00:00.000Z')
    expect(p.day.toISOString()).toBe('2026-12-31T05:00:00.000Z')
    expect(p.nextDay.toISOString()).toBe('2027-01-01T05:00:00.000Z')
  })

  it('rolls December into January', () => {
    const p = periodStarts(new Date('2026-12-31T20:00:00.000Z'))
    expect(p.nextDay.toISOString()).toBe('2027-01-01T05:00:00.000Z')
    expect(p.nextMonth.toISOString()).toBe('2027-01-01T05:00:00.000Z')
  })
})

describe('p2pClientKey', () => {
  const secret = 's'.repeat(32)

  it('is stable and prefixed', () => {
    const a = p2pClientKey(secret, 'CC', '1020304050')
    expect(a).toBe(p2pClientKey(secret, 'CC', '1020304050'))
    expect(a).toMatch(/^doc:[0-9a-f]{64}$/)
  })

  it('normalizes case, spaces, dots and dashes', () => {
    const a = p2pClientKey(secret, 'CC', '1020304050')
    expect(p2pClientKey(secret, ' cc ', '1.020.304-050')).toBe(a)
    expect(p2pClientKey(secret, 'cc', '1 020 304 050')).toBe(a)
  })

  it('differs by type and by secret', () => {
    const a = p2pClientKey(secret, 'CC', '1020304050')
    expect(p2pClientKey(secret, 'CE', '1020304050')).not.toBe(a)
    expect(p2pClientKey('t'.repeat(32), 'CC', '1020304050')).not.toBe(a)
  })

  it('never contains the document number', () => {
    expect(p2pClientKey(secret, 'CC', '1020304050')).not.toContain('1020304050')
  })
})

describe('evaluateLevel', () => {
  it('a new client is level 1 with the way to level 2', () => {
    const r = evaluateLevel(null, NO_STATS, NOW, DEFAULT_CONFIG)
    expect(r.level).toBe(1)
    expect(r.name).toBe('nuevo')
    expect(r.next).toEqual({
      level: 2,
      name: 'basico',
      missing: { completed_operations: 3, days: 7, incident_free_days: 0 },
      verified_shortcut: true,
    })
  })

  it('3 completed and 7 days reaches level 2', () => {
    expect(evaluateLevel(client(), stats(3, 7), NOW, DEFAULT_CONFIG).level).toBe(2)
    expect(evaluateLevel(client(), stats(3, 6), NOW, DEFAULT_CONFIG).level).toBe(1)
    expect(evaluateLevel(client(), stats(2, 40), NOW, DEFAULT_CONFIG).level).toBe(1)
  })

  it('a verified client reaches level 2 without history, not level 3', () => {
    expect(evaluateLevel(client({ verified: true }), NO_STATS, NOW, DEFAULT_CONFIG).level).toBe(2)
  })

  it('5 completed and 30 days reaches level 3', () => {
    expect(evaluateLevel(client(), stats(5, 30), NOW, DEFAULT_CONFIG)).toMatchObject({ level: 3, name: 'confiable' })
    expect(evaluateLevel(client(), stats(4, 30), NOW, DEFAULT_CONFIG).level).toBe(2)
  })

  it('20 completed and 90 days reaches level 4, never 5', () => {
    expect(evaluateLevel(client(), stats(20, 90), NOW, DEFAULT_CONFIG)).toMatchObject({ level: 4, name: 'frecuente', next: null })
    expect(evaluateLevel(client(), stats(500, 900), NOW, DEFAULT_CONFIG).level).toBe(4)
    expect(evaluateLevel(client(), stats(19, 90), NOW, DEFAULT_CONFIG).level).toBe(3)
  })

  it('an incident sends any earned level back to 1, even verified', () => {
    const c = client({ verified: true, last_incident_at: new Date(NOW.getTime() - 10 * DAY) })
    const r = evaluateLevel(c, stats(30, 200), NOW, DEFAULT_CONFIG)
    expect(r.level).toBe(1)
    expect(r.next?.missing.incident_free_days).toBe(80)
  })

  it('drops one level after 180 days without a completed operation', () => {
    expect(evaluateLevel(client(), stats(20, 400, 179), NOW, DEFAULT_CONFIG)).toMatchObject({ level: 4, inactive: false })
    expect(evaluateLevel(client(), stats(20, 400, 180), NOW, DEFAULT_CONFIG)).toMatchObject({ level: 3, inactive: true })
    expect(evaluateLevel(client({ verified: true }), stats(1, 400, 300), NOW, DEFAULT_CONFIG).level).toBe(1)
  })

  it('manual_level wins and never drops', () => {
    const r = evaluateLevel(client({ manual_level: 5, last_incident_at: NOW }), stats(1, 900, 800), NOW, DEFAULT_CONFIG)
    expect(r).toEqual({ level: 5, name: 'comercio', manual: true, inactive: false, next: null })
  })

  it('counts what is missing for level 4', () => {
    const r = evaluateLevel(client(), stats(12, 50), NOW, DEFAULT_CONFIG)
    expect(r.level).toBe(3)
    expect(r.next).toMatchObject({ level: 4, missing: { completed_operations: 8, days: 40 } })
  })
})

describe('limitsFor', () => {
  it('uses the level config', () => {
    expect(limitsFor(client(), 1, 'pay', DEFAULT_CONFIG)).toBeNull()
    expect(limitsFor(client(), 2, 'pay', DEFAULT_CONFIG)?.max_per_operation).toBe('100')
  })

  it('a client override replaces the service limits', () => {
    const c = client({ overrides: { pay: { day: '9000', month: '9999', max_per_operation: '800' } } })
    const l = limitsFor(c, 1, 'pay', DEFAULT_CONFIG)
    expect(l).toEqual({
      min_per_operation: null,
      max_per_operation: '800',
      day: '9000',
      month: '9999',
      max_open_operations: null,
    })
    expect(limitsFor(c, 1, 'withdraw', DEFAULT_CONFIG)).toBeNull()
  })

  it('ignores an override that does not parse', () => {
    const c = client({ overrides: { pay: { day: 'lots' } } })
    expect(limitsFor(c, 2, 'pay', DEFAULT_CONFIG)?.day).toBe('200')
  })
})

describe('findViolation', () => {
  const zero = { day: 0n, month: 0n, open: 0 }
  const l2p2p = DEFAULT_CONFIG.levels[2].services.p2p_onramp
  const l2pay = DEFAULT_CONFIG.levels[2].services.pay
  const l2withdraw = DEFAULT_CONFIG.levels[2].services.withdraw

  it('blocked wins over everything', () => {
    const v = findViolation({ service: 'p2p_onramp', amount: 200000n, limits: l2p2p, usage: zero, level: 2, blocked: true, now: NOW })
    expect(v?.check).toBe('blocked')
  })

  it('pay is unavailable at level 1', () => {
    const v = findViolation({
      service: 'pay',
      amount: toUnits('20', 'pay'),
      limits: DEFAULT_CONFIG.levels[1].services.pay,
      usage: zero,
      level: 1,
      blocked: false,
      now: NOW,
    })
    expect(v).toMatchObject({ check: 'unavailable', currency: 'USDC', level: 1 })
  })

  it('below minimum and above maximum', () => {
    const base = { service: 'p2p_onramp' as const, limits: l2p2p, usage: zero, level: 2 as const, blocked: false, now: NOW }
    expect(findViolation({ ...base, amount: 99999n })).toMatchObject({ check: 'below_minimum', limit: '100000' })
    expect(findViolation({ ...base, amount: 1000001n })).toMatchObject({ check: 'above_maximum', limit: '1000000' })
    expect(findViolation({ ...base, amount: 1000000n })).toBeNull()
  })

  it('day limit, with remaining and reset', () => {
    const v = findViolation({
      service: 'pay',
      amount: toUnits('60', 'pay'),
      limits: l2pay,
      usage: { day: toUnits('150', 'pay'), month: toUnits('150', 'pay'), open: 0 },
      level: 2,
      blocked: false,
      now: NOW,
    })
    expect(v).toEqual({
      check: 'day',
      service: 'pay',
      currency: 'USDC',
      level: 2,
      limit: '200',
      remaining: '50',
      resets_at: '2026-12-11T05:00:00.000Z',
    })
  })

  it('month limit, with resets_at at the next Bogota month', () => {
    const v = findViolation({
      service: 'p2p_offramp',
      amount: 500000n,
      limits: l2p2p,
      usage: { day: 0n, month: 4800000n, open: 0 },
      level: 2,
      blocked: false,
      now: NOW,
    })
    expect(v).toMatchObject({ check: 'month', limit: '5000000', remaining: '200000', resets_at: '2027-01-01T05:00:00.000Z' })
  })

  it('open operations only apply to p2p', () => {
    const v = findViolation({ service: 'p2p_onramp', amount: 200000n, limits: l2p2p, usage: { ...zero, open: 1 }, level: 2, blocked: false, now: NOW })
    expect(v).toMatchObject({ check: 'open_operations', limit: '1', remaining: '0' })
    const withOpen = { ...l2pay!, max_open_operations: 1 }
    expect(
      findViolation({ service: 'pay', amount: toUnits('20', 'pay'), limits: withOpen, usage: { ...zero, open: 5 }, level: 2, blocked: false, now: NOW }),
    ).toBeNull()
  })

  it('a null amount (address creation) fails once the day is used up', () => {
    const base = { service: 'withdraw' as const, amount: null, limits: l2withdraw, level: 2 as const, blocked: false, now: NOW }
    expect(findViolation({ ...base, usage: { day: toUnits('999', 'withdraw'), month: toUnits('999', 'withdraw'), open: 0 } })).toBeNull()
    expect(
      findViolation({ ...base, usage: { day: toUnits('1000', 'withdraw'), month: toUnits('1000', 'withdraw'), open: 0 } }),
    ).toMatchObject({ check: 'day', remaining: '0' })
  })
})

describe('findAggregateViolation (growth tier defaults)', () => {
  const none = { day: 0n, month: 0n, topDay: 0n, topMonth: 0n }
  const usd = (v: string) => toUnits(v, 'withdraw')
  const run = (level: 1 | 2 | 3 | 4 | 5, amount: bigint | null, totals: typeof none) =>
    findAggregateViolation({ service: 'withdraw', amount, level, totals, now: NOW, cfg: DEFAULT_CONFIG })

  it('nothing used: no violation, no alert', () => {
    expect(run(1, usd('100'), none)).toEqual({ violation: null, alert: false })
  })

  it('alerts once the integrator month reaches 70%', () => {
    expect(run(3, usd('100'), { ...none, month: usd('209900') }).alert).toBe(true)
    expect(run(3, usd('100'), { ...none, month: usd('209800') }).alert).toBe(false)
  })

  it('pauses levels 1-2 past 80% of the integrator month, not level 3', () => {
    const totals = { ...none, month: usd('239950') }
    expect(run(2, usd('100'), totals).violation).toMatchObject({ check: 'service_paused', resets_at: '2027-01-01T05:00:00.000Z' })
    expect(run(3, usd('100'), totals).violation).toBeNull()
    expect(run(2, null, { ...none, month: usd('240000') }).violation?.check).toBe('service_paused')
    expect(run(2, null, { ...none, month: usd('239999') }).violation).toBeNull()
  })

  it('level 5 together may use 40% of the integrator day and month', () => {
    expect(run(5, usd('100'), { ...none, topMonth: usd('119950') }).violation).toMatchObject({
      check: 'capacity_reached',
      remaining: '50',
      resets_at: '2027-01-01T05:00:00.000Z',
    })
    expect(run(5, usd('100'), { ...none, topDay: usd('39950'), topMonth: usd('39950') }).violation).toMatchObject({
      check: 'capacity_reached',
      resets_at: '2026-12-11T05:00:00.000Z',
    })
    expect(run(4, usd('100'), { ...none, topDay: usd('39950'), topMonth: usd('119950') }).violation).toBeNull()
  })

  it('a service without integrator caps is never limited here', () => {
    const cfg = { ...DEFAULT_CONFIG, aggregate: null }
    expect(
      findAggregateViolation({ service: 'withdraw', amount: usd('1'), level: 1, totals: { ...none, month: usd('999999') }, now: NOW, cfg }),
    ).toEqual({ violation: null, alert: false })
  })
})

describe('config units', () => {
  it('round trips COP and USDC', () => {
    expect(toUnits('1000000', 'p2p_onramp')).toBe(1000000n)
    expect(fromUnits(1000000n, 'p2p_onramp')).toBe('1000000')
    expect(toUnits('15.5', 'pay')).toBe(15500000n)
    expect(fromUnits(15500000n, 'pay')).toBe('15.5')
    expect(toUnits('0.000001', 'deposit')).toBe(1n)
    expect(fromUnits(1n, 'deposit')).toBe('0.000001')
    expect(fromUnits(toUnits('2000', 'withdraw'), 'withdraw')).toBe('2000')
  })

  it('too many decimals throws', () => {
    expect(() => toUnits('1.5', 'p2p_onramp')).toThrow(RangeError)
    expect(() => toUnits('1.0000001', 'pay')).toThrow(RangeError)
  })
})

describe('RAMP_CLIENT_LEVELS_JSON', () => {
  afterEach(() => {
    delete process.env.RAMP_CLIENT_LEVELS_JSON
    _resetParsedEnvForTests()
  })

  it('defaults when unset', () => {
    delete process.env.RAMP_CLIENT_LEVELS_JSON
    _resetParsedEnvForTests()
    expect(getClientLevelsConfig()).toEqual(DEFAULT_CONFIG)
  })

  it('invalid JSON is a config error', () => {
    process.env.RAMP_CLIENT_LEVELS_JSON = '{nope'
    _resetParsedEnvForTests()
    expect(() => getClientLevelsConfig()).toThrow(ClientLevelsConfigError)
  })

  it('a wrong shape is a config error', () => {
    process.env.RAMP_CLIENT_LEVELS_JSON = JSON.stringify({ levels: {} })
    _resetParsedEnvForTests()
    expect(() => getClientLevelsConfig()).toThrow(ClientLevelsConfigError)
  })

  it('a valid override takes effect', () => {
    const custom = JSON.parse(JSON.stringify(DEFAULT_CONFIG))
    custom.levels['2'].services.pay.max_per_operation = '150'
    process.env.RAMP_CLIENT_LEVELS_JSON = JSON.stringify(custom)
    _resetParsedEnvForTests()
    expect(getClientLevelsConfig().levels[2].services.pay?.max_per_operation).toBe('150')
  })
})
