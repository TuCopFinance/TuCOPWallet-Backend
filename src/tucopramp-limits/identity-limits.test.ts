const store = new Map<string, number>()
let redisMode: 'ok' | 'none' | 'throw' = 'ok'
const logWarn = jest.fn()

function fakeMulti() {
  const ops: Array<() => [null, number]> = []
  const m = {
    incr(k: string) {
      ops.push(() => {
        const v = (store.get(k) ?? 0) + 1
        store.set(k, v)
        return [null, v]
      })
      return m
    },
    decr(k: string) {
      ops.push(() => {
        const v = (store.get(k) ?? 0) - 1
        store.set(k, v)
        return [null, v]
      })
      return m
    },
    expire() {
      ops.push(() => [null, 1])
      return m
    },
    async exec() {
      if (redisMode === 'throw') throw new Error('connection refused')
      return ops.map((op) => op())
    },
  }
  return m
}

jest.mock('../lib/redis', () => ({
  getRedis: () => (redisMode === 'none' ? null : { multi: fakeMulti }),
}))

jest.mock('../lib/logger', () => ({
  createLogger: () => ({ warn: (...a: unknown[]) => logWarn(...a), info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}))

import { rampIdentityEventsTotal } from '../lib/metrics'
import {
  _resetIdentityLimitsForTests,
  checkIdentityLimits,
  IdentityRequest,
  noteIdentityEvent,
  normalizeEmail,
} from './identity-limits'
import { isDisposableEmailDomain } from './disposable-domains'

const NOW = Date.UTC(2026, 11, 27, 14, 0, 0)
const WALLET = (n: number) => '0x' + n.toString(16).padStart(40, '0')

function req(path: string, over: Partial<IdentityRequest> & { headers?: Record<string, string>; json?: unknown } = {}): IdentityRequest {
  const headers = over.headers ?? {}
  return {
    method: 'POST',
    path,
    body: over.json === undefined ? undefined : Buffer.from(JSON.stringify(over.json)),
    header: (name) => headers[name],
    partyFor: over.partyFor ?? (async () => null),
    now: over.now ?? NOW,
  }
}

async function eventCount(event: string): Promise<number> {
  const m = await rampIdentityEventsTotal.get()
  return m.values.find((v) => v.labels.event === event)?.value ?? 0
}

const ORIGINAL_ENV = { ...process.env }

beforeEach(() => {
  store.clear()
  redisMode = 'ok'
  logWarn.mockReset()
  _resetIdentityLimitsForTests()
  process.env = { ...ORIGINAL_ENV, RAMP_IDENTITY_LIMITS_MODE: 'enforce' }
})

afterAll(() => {
  process.env = ORIGINAL_ENV
})

describe('normalizeEmail', () => {
  it('folds case, spaces, +tags and Gmail dots into one mailbox', () => {
    expect(normalizeEmail('  Rosa.Perez+ramp1@GMail.com ')).toBe('rosaperez@gmail.com')
    expect(normalizeEmail('rosa.perez@googlemail.com')).toBe('rosaperez@gmail.com')
    expect(normalizeEmail('rosa.perez+x@empresa.co')).toBe('rosa.perez@empresa.co')
    expect(normalizeEmail('nope')).toBeNull()
    expect(normalizeEmail('+tag@x.com')).toBeNull()
  })
})

describe('checkIdentityLimits', () => {
  it('does nothing with the switches off', async () => {
    process.env.RAMP_IDENTITY_LIMITS_MODE = 'off'
    process.env.RAMP_IDENTITY_GLOBAL_MODE = 'off'
    for (let i = 0; i < 20; i++) {
      expect(await checkIdentityLimits(req('/direct/sessions/email-otp', { json: { email: 'a@b.co' } }))).toEqual({ kind: 'allow' })
    }
    expect(store.size).toBe(0)
  })

  it('allows 5 codes an hour per email, then 429 with the time left, then frees', async () => {
    const r = (now = NOW) => req('/direct/sessions/email-otp', { json: { email: 'rosa@empresa.co' }, now })
    for (let i = 0; i < 5; i++) expect((await checkIdentityLimits(r())).kind).toBe('allow')
    const sixth = await checkIdentityLimits(r())
    expect(sixth).toMatchObject({ kind: 'reject', status: 429, code: 'identity_rate_limited' })
    if (sixth.kind === 'reject' && sixth.status === 429) {
      expect(sixth.retryAfterSec).toBeGreaterThan(0)
      expect(sixth.retryAfterSec).toBeLessThanOrEqual(3600)
    }
    expect((await checkIdentityLimits(r(NOW + 3600_000))).kind).toBe('allow')
  })

  it('+tags and Gmail dots share the same count', async () => {
    const emails = ['ana.gomez@gmail.com', 'anagomez+1@gmail.com', 'ANA.GOMEZ+2@gmail.com', 'a.nagomez@googlemail.com', 'anagomez+3@gmail.com']
    for (const email of emails) expect((await checkIdentityLimits(req('/direct/sessions/email-otp', { json: { email } }))).kind).toBe('allow')
    const next = await checkIdentityLimits(req('/direct/sessions/email-otp', { json: { email: 'ana.go.mez+9@gmail.com' } }))
    expect(next.kind).toBe('reject')
  })

  it('concurrent calls at the limit: exactly the limit passes', async () => {
    const r = () => req('/p2p/onramp/orders', { headers: { 'X-Wallet-Address': WALLET(7) } })
    const out = await Promise.all(Array.from({ length: 13 }, () => checkIdentityLimits(r())))
    expect(out.filter((d) => d.kind === 'allow')).toHaveLength(10)
  })

  it('a refused call gives its count back', async () => {
    const r = () => req('/p2p/offramp/orders', { headers: { 'X-Wallet-Address': WALLET(8) } })
    for (let i = 0; i < 10; i++) await checkIdentityLimits(r())
    for (let i = 0; i < 4; i++) expect((await checkIdentityLimits(r())).kind).toBe('reject')
    expect([...store.values()]).toEqual([10])
  })

  it('hammering while refused never extends the window: opens exactly when the window ends', async () => {
    const windowStart = Math.floor(NOW / 3600_000) * 3600_000
    const r = (now: number) => req('/direct/sessions/email-otp', { json: { email: 'luz@empresa.co' }, now })
    for (let i = 0; i < 5; i++) expect((await checkIdentityLimits(r(windowStart + i * 1000))).kind).toBe('allow')
    const limitedBefore = await eventCount('limited')
    let lastRetry = Infinity
    for (let s = 10; s < 3600; s += 7) {
      const d = await checkIdentityLimits(r(windowStart + s * 1000))
      expect(d.kind).toBe('reject')
      if (d.kind === 'reject' && d.status === 429) {
        expect(d.retryAfterSec).toBe(3600 - s)
        expect(d.retryAfterSec).toBeLessThanOrEqual(lastRetry)
        lastRetry = d.retryAfterSec
      }
    }
    expect(await eventCount('limited')).toBeGreaterThan(limitedBefore + 500)
    expect(Math.max(...store.values())).toBe(5)
    expect((await checkIdentityLimits(r(windowStart + 3600_000))).kind).toBe('allow')
  })

  it('unset switch means log only: never refuses, reports each would-be refusal, logs once a window', async () => {
    delete process.env.RAMP_IDENTITY_LIMITS_MODE
    const before = await eventCount('would_block')
    const r = () => req('/p2p/onramp/orders', { headers: { 'X-Wallet-Address': WALLET(9) } })
    for (let i = 0; i < 14; i++) expect((await checkIdentityLimits(r())).kind).toBe('allow')
    expect(await eventCount('would_block')).toBe(before + 4)
    expect(logWarn.mock.calls.filter((c) => String(c[0]).includes('identity_would_block'))).toHaveLength(1)
    expect([...store.values()]).toEqual([14])
  })

  it('mixed modes: an allowed call keeps every count, a refused one gives all back', async () => {
    delete process.env.RAMP_IDENTITY_GLOBAL_MODE
    const otp = (email: string) => req('/direct/sessions/email-otp', { json: { email } })
    for (let i = 0; i < 300; i++) await checkIdentityLimits(otp(`u${i}@empresa.co`))
    for (let i = 0; i < 5; i++) expect((await checkIdentityLimits(otp('flood@empresa.co'))).kind).toBe('allow')
    for (let i = 0; i < 8; i++) expect((await checkIdentityLimits(otp('flood@empresa.co'))).kind).toBe('reject')
    process.env.RAMP_IDENTITY_LIMITS_MODE = 'log'
    process.env.RAMP_IDENTITY_GLOBAL_MODE = 'enforce'
    store.clear()
    let refused = 0
    for (let i = 0; i < 400; i++) if ((await checkIdentityLimits(otp('one@empresa.co'))).kind === 'reject') refused++
    expect(refused).toBe(100)
    const globalKey = [...store.keys()].find((k) => k.includes(':global:'))!
    expect(store.get(globalKey)).toBe(300)
  })

  it('a new wallet for every party create still meets the global budget: log only by default', async () => {
    const before = await eventCount('would_block')
    for (let i = 0; i < 101; i++) {
      const d = await checkIdentityLimits(req('/direct/parties', { headers: { 'X-Wallet-Address': WALLET(1000 + i) } }))
      expect(d.kind).toBe('allow')
    }
    expect(await eventCount('would_block')).toBe(before + 1)
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('global_budget'))
  })

  it('with the global flag on, the rotating wallets are refused past the budget', async () => {
    process.env.RAMP_IDENTITY_GLOBAL_MODE = 'enforce'
    let refused = 0
    for (let i = 0; i < 105; i++) {
      const d = await checkIdentityLimits(req('/direct/parties', { headers: { 'X-Wallet-Address': WALLET(5000 + i) } }))
      if (d.kind === 'reject') refused++
    }
    expect(refused).toBe(5)
  })

  it('counts the party upstream names, so new session strings do not reset it', async () => {
    const partyFor = async (token: string) => (token.startsWith('real-') ? 'pty_same' : null)
    for (let i = 0; i < 20; i++) {
      const d = await checkIdentityLimits(
        req('/direct/withdrawals', { headers: { 'X-TuCOPRamp-Party-Session': `real-${i}` }, partyFor }),
      )
      expect(d.kind).toBe('allow')
    }
    const next = await checkIdentityLimits(
      req('/direct/payments', { headers: { 'X-TuCOPRamp-Party-Session': 'real-new' }, partyFor }),
    )
    expect(next.kind).toBe('reject')
  })

  it('a session upstream does not know adds no count (upstream refuses it anyway)', async () => {
    const d = await checkIdentityLimits(
      req('/direct/deposits', { headers: { 'X-TuCOPRamp-Party-Session': 'random' }, partyFor: async () => null }),
    )
    expect(d.kind).toBe('allow')
    expect(store.size).toBe(0)
  })

  it('log mode never waits on upstream for the party; enforce asks it', async () => {
    const asks: boolean[] = []
    const partyFor = async (_t: string, askUpstream: boolean) => {
      asks.push(askUpstream)
      return 'pty_x'
    }
    const r = () => req('/direct/deposits', { headers: { 'X-TuCOPRamp-Party-Session': 'tok' }, partyFor })
    delete process.env.RAMP_IDENTITY_LIMITS_MODE
    await checkIdentityLimits(r())
    process.env.RAMP_IDENTITY_LIMITS_MODE = 'enforce'
    await checkIdentityLimits(r())
    expect(asks).toEqual([false, true])
  })

  it('fails open when Redis is missing or down, and says so once a minute', async () => {
    const before = await eventCount('fail_open')
    redisMode = 'none'
    expect((await checkIdentityLimits(req('/p2p/onramp/orders', { headers: { 'X-Wallet-Address': WALLET(1) } }))).kind).toBe('allow')
    redisMode = 'throw'
    expect((await checkIdentityLimits(req('/p2p/onramp/orders', { headers: { 'X-Wallet-Address': WALLET(1) } }))).kind).toBe('allow')
    expect(await eventCount('fail_open')).toBe(before + 2)
    expect(logWarn).toHaveBeenCalledTimes(1)
  })

  it('never logs the email', async () => {
    redisMode = 'throw'
    await checkIdentityLimits(req('/direct/sessions/email-otp', { json: { email: 'secreto@empresa.co' } }))
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain('secreto')
    expect([...store.keys()].join()).not.toContain('secreto')
  })

  it('ignores GETs and unlisted paths', async () => {
    const r: IdentityRequest = { ...req('/p2p/onramp/orders', { headers: { 'X-Wallet-Address': WALLET(2) } }), method: 'GET' }
    for (let i = 0; i < 20; i++) expect((await checkIdentityLimits(r)).kind).toBe('allow')
    expect((await checkIdentityLimits(req('/p2p/onramp/quote', { headers: { 'X-Wallet-Address': WALLET(2) } }))).kind).toBe('allow')
    expect(store.size).toBe(0)
  })
})

describe('disposable email domains', () => {
  it('matches the domain and its subdomains, not normal providers', () => {
    expect(isDisposableEmailDomain('yopmail.com')).toBe(true)
    expect(isDisposableEmailDomain('inbox.mailinator.com')).toBe(true)
    expect(isDisposableEmailDomain('gmail.com')).toBe(false)
    expect(isDisposableEmailDomain('empresa.com.co')).toBe(false)
  })

  it('refuses a throwaway email on the code send only in its own enforce mode', async () => {
    process.env.RAMP_IDENTITY_LIMITS_MODE = 'off'
    const r = req('/direct/sessions/email-otp', { json: { email: 'x@Yopmail.com' } })
    const before = await eventCount('would_block')
    expect((await checkIdentityLimits(r)).kind).toBe('allow')
    expect(await eventCount('would_block')).toBe(before + 1)
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain('yopmail')
    process.env.RAMP_DISPOSABLE_EMAIL_MODE = 'enforce'
    expect(await checkIdentityLimits(r)).toEqual({ kind: 'reject', status: 400, code: 'email_domain_not_allowed' })
    expect((await checkIdentityLimits(req('/direct/sessions/email-otp', { json: { email: 'x@gmail.com' } }))).kind).toBe('allow')
  })
})

describe('noteIdentityEvent', () => {
  it('counts created parties, codes and orders on 2xx only', async () => {
    const before = await eventCount('party_created')
    noteIdentityEvent('POST', '/direct/parties', 201)
    noteIdentityEvent('POST', '/direct/parties', 409)
    noteIdentityEvent('GET', '/direct/parties', 200)
    expect(await eventCount('party_created')).toBe(before + 1)
  })
})
