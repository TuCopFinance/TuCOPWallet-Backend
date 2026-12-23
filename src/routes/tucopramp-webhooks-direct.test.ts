import request from 'supertest'
import { Webhook } from 'standardwebhooks'
import { _resetParsedEnvForTests } from '../lib/env'

const SECRET = `whsec_${Buffer.alloc(32, 5).toString('base64')}`
const OTHER_SECRET = `whsec_${Buffer.alloc(32, 9).toString('base64')}`

const mockQuery = jest.fn()
let dbMode: 'happy' | 'disabled' = 'happy'

jest.mock('../lib/db', () => ({
  getDb: () => (dbMode === 'disabled' ? null : { query: mockQuery }),
}))

const mockEngine = {
  clientForResource: jest.fn(),
  ensureClient: jest.fn(),
  recordIncident: jest.fn(),
  recordOperation: jest.fn(),
  updateOperationStatus: jest.fn(),
}

const mockSchedulePause = jest.fn()
const mockRefreshPauses = jest.fn()
jest.mock('../tucopramp-limits/pauses', () => ({
  schedulePause: (...a: unknown[]) => mockSchedulePause(...a),
  refreshPauses: (...a: unknown[]) => mockRefreshPauses(...a),
}))

const mockRate = jest.fn()
const mockConvertPending = jest.fn()
jest.mock('../tucopramp-limits/rates', () => {
  const actual = jest.requireActual('../tucopramp-limits/rates')
  return {
    ...actual,
    fiatPerUsdc: (...a: unknown[]) => mockRate(...a),
    convertPendingFiat: (...a: unknown[]) => mockConvertPending(...a),
  }
})

jest.mock('../tucopramp-limits/engine', () => ({
  clientForResource: (...a: unknown[]) => mockEngine.clientForResource(...a),
  ensureClient: (...a: unknown[]) => mockEngine.ensureClient(...a),
  recordIncident: (...a: unknown[]) => mockEngine.recordIncident(...a),
  recordOperation: (...a: unknown[]) => mockEngine.recordOperation(...a),
  updateOperationStatus: (...a: unknown[]) => mockEngine.updateOperationStatus(...a),
  withTransaction: (_db: unknown, fn: (q: { query: jest.Mock }) => Promise<unknown>) =>
    fn({ query: mockQuery }),
  partyClientKey: (id: string) => `party:${id}`,
}))

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  _resetParsedEnvForTests()
}

const URL = '/api/tucopramp/webhooks/direct'
let seq = 0

function envelope(type: string, data: Record<string, unknown>, id?: string): { id: string; body: string } {
  seq += 1
  const eventId = id ?? `evt_direct_${seq}`
  return {
    id: eventId,
    body: JSON.stringify({
      id: eventId,
      type,
      category: 'on_off_ramp',
      timestamp: '2026-12-10T05:00:00.000Z',
      api_version: '2026-10-08',
      data,
    }),
  }
}

function post(evt: { id: string; body: string }, secret = SECRET) {
  const at = new Date()
  return request(app)
    .post(URL)
    .set('webhook-id', evt.id)
    .set('webhook-timestamp', String(Math.floor(at.getTime() / 1000)))
    .set('webhook-signature', new Webhook(secret).sign(evt.id, at, evt.body))
    .set('content-type', 'application/json')
    .send(evt.body)
}

beforeEach(() => {
  mockQuery.mockReset()
  mockQuery.mockResolvedValue({ rowCount: 1, rows: [] })
  for (const fn of Object.values(mockEngine)) {
    fn.mockReset()
    fn.mockResolvedValue(null)
  }
  mockSchedulePause.mockReset()
  dbMode = 'happy'
  setEnv({
    TUCOPRAMP_WEBHOOK_SECRET_DIRECT: SECRET,
    RAMP_CLIENT_LIMITS_ENABLED: 'true',
    DATABASE_URL: 'postgres://test/test',
    RAMP_CLIENT_KEY_SECRET: 'k'.repeat(32),
  })
})

afterEach(() => {
  setEnv({
    TUCOPRAMP_WEBHOOK_SECRET_DIRECT: undefined,
    RAMP_CLIENT_LIMITS_ENABLED: undefined,
    DATABASE_URL: undefined,
    RAMP_CLIENT_KEY_SECRET: undefined,
  })
})

import { app } from '../app'

const OPERATION = {
  operation_id: 'op_1',
  product: 'pay',
  status: 'failed',
  updated_at: '2026-12-10T05:00:00.000Z',
}

describe('POST /api/tucopramp/webhooks/direct verification', () => {
  it('rejects a signature made with another secret', async () => {
    const res = await post(envelope('operation.updated', OPERATION), OTHER_SECRET)
    expect(res.status).toBe(401)
    expect(res.body).toEqual({ code: 'signature_invalid' })
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('answers 503 while the secret is unset', async () => {
    setEnv({ TUCOPRAMP_WEBHOOK_SECRET_DIRECT: undefined })
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(503)
    expect(res.body).toEqual({ code: 'webhook_not_configured' })
  })

  it('asks for a retry when there is no database', async () => {
    dbMode = 'disabled'
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(503)
  })

  it('asks for a retry when the receipt cannot be written', async () => {
    mockQuery.mockRejectedValueOnce(Object.assign(new Error('db down'), { code: 'ECONNREFUSED' }))
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(503)
    expect(mockEngine.updateOperationStatus).not.toHaveBeenCalled()
  })

  it('accepts and ignores ping', async () => {
    const res = await post(envelope('ping', {}))
    expect(res.status).toBe(200)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it.each(['operation.deposit_seen', 'operation.something_new'])(
    'accepts %s without storing or counting it',
    async (type) => {
      const res = await post(envelope(type, { operation_id: 'op_1', status: 'awaiting_funds' }))
      expect(res.status).toBe(200)
      expect(mockQuery).not.toHaveBeenCalled()
      expect(mockEngine.updateOperationStatus).not.toHaveBeenCalled()
    },
  )
})

describe('POST /api/tucopramp/webhooks/direct accounting', () => {
  it('stores the receipt keyed on the envelope id', async () => {
    const evt = envelope('operation.updated', OPERATION, 'evt_fixed')
    await post(evt)
    expect(mockQuery.mock.calls[0]![1]).toEqual(['evt_fixed', 'operation.updated'])
  })

  it('moves an operation status on operation.updated', async () => {
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(200)
    expect(mockEngine.updateOperationStatus).toHaveBeenCalledWith(
      expect.anything(),
      'op_1',
      'failed',
      new Date('2026-12-10T05:00:00.000Z'),
    )
  })

  it('does no accounting for a duplicate delivery', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] })
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(200)
    expect(mockEngine.updateOperationStatus).not.toHaveBeenCalled()
  })

  it('still accounts while client limits are off', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(200)
    expect(mockEngine.updateOperationStatus).toHaveBeenCalledTimes(1)
  })

  it('keeps the receipt when accounting fails while client limits are off', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    mockEngine.updateOperationStatus.mockRejectedValueOnce(Object.assign(new Error('bad'), { code: '23514' }))
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ received: true })
    const sql = mockQuery.mock.calls.map(([q]) => String(q))
    expect(sql).toContain('ROLLBACK TO SAVEPOINT limits_accounting')
    expect(sql.some((q) => q.includes('tucopramp_webhook_dead_letters'))).toBe(false)
  })

  it('asks for a retry when accounting hits a transient database error', async () => {
    mockEngine.updateOperationStatus.mockRejectedValueOnce(Object.assign(new Error('terminating connection'), { code: '57P01' }))
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(503)
  })

  it('acknowledges an event that fails for good, so it is not retried forever', async () => {
    mockEngine.updateOperationStatus.mockRejectedValueOnce(Object.assign(new Error('new row violates check constraint'), { code: '23514' }))
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ received: false })
    const dead = mockQuery.mock.calls.find(([sql]) => String(sql).includes('tucopramp_webhook_dead_letters'))
    expect(dead![1]).toEqual(['direct', expect.any(String), 'operation.updated', '23514 integrity_violation'])
  })

  it('still acknowledges when the dead letter cannot be stored', async () => {
    mockEngine.updateOperationStatus.mockRejectedValueOnce(Object.assign(new Error('bad'), { code: '23514' }))
    mockQuery
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockRejectedValueOnce(new Error('dead letter insert failed'))
    const res = await post(envelope('operation.updated', OPERATION))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ received: false })
  })

  it.each([
    ['a decimal string', '125.5'],
    ['a Money object', { amount: '125.5', asset: 'USDC' }],
  ])('charges a drained withdrawal to its owner when amount is %s', async (_l, amount) => {
    mockEngine.clientForResource.mockResolvedValueOnce('party:pty_1')
    const res = await post(
      envelope('withdraw.drained', {
        withdrawal_id: 'wdr_1',
        payout_id: 'po_1',
        status: 'completed',
        amount,
        created_at: '2026-12-10T04:00:00.000Z',
        updated_at: '2026-12-10T04:05:00.000Z',
      }),
    )
    expect(res.status).toBe(200)
    expect(mockEngine.clientForResource).toHaveBeenCalledWith(expect.anything(), 'wdr_1')
    expect(mockEngine.recordOperation).toHaveBeenCalledWith(expect.anything(), {
      operationId: 'po_1',
      clientKey: 'party:pty_1',
      service: 'withdraw',
      amount: 125_500_000n,
      status: 'completed',
      at: new Date('2026-12-10T04:00:00.000Z'),
      statusAt: new Date('2026-12-10T04:05:00.000Z'),
    })
    expect(mockEngine.updateOperationStatus).toHaveBeenCalledWith(
      expect.anything(),
      'po_1',
      'completed',
      new Date('2026-12-10T04:05:00.000Z'),
    )
  })

  function usdcDeposit(id = 'dev_p') {
    return envelope('deposit.received', {
      deposit_id: 'dep_p',
      event_id: id,
      amount: { amount: '300', asset: 'USDC' },
      created_at: '2026-12-10T03:00:00.000Z',
    })
  }

  it('checks for a pause after a charged deposit, once the receipt is stored', async () => {
    mockEngine.clientForResource.mockResolvedValueOnce('party:pty_p')
    const res = await post(usdcDeposit())
    expect(res.status).toBe(200)
    expect(mockSchedulePause).toHaveBeenCalledTimes(1)
    expect(mockSchedulePause.mock.calls[0].slice(1)).toEqual(['party:pty_p', 'deposit'])
  })

  it('checks for a pause after a charged withdrawal', async () => {
    mockEngine.clientForResource.mockResolvedValueOnce('party:pty_w')
    await post(
      envelope('withdraw.drained', {
        withdrawal_id: 'wdr_p',
        payout_id: 'po_p',
        status: 'completed',
        amount: '10',
        updated_at: '2026-12-10T04:05:00.000Z',
      }),
    )
    expect(mockSchedulePause.mock.calls[0].slice(1)).toEqual(['party:pty_w', 'withdraw'])
  })

  it('never pauses with client limits off', async () => {
    setEnv({ RAMP_CLIENT_LIMITS_ENABLED: 'false' })
    mockEngine.clientForResource.mockResolvedValueOnce('party:pty_p')
    await post(usdcDeposit('dev_off'))
    expect(mockEngine.recordOperation).toHaveBeenCalledTimes(1)
    expect(mockSchedulePause).not.toHaveBeenCalled()
  })

  it('does not pause on a duplicate delivery or an address nobody owns', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] })
    await post(usdcDeposit('dev_dup'))
    await post(usdcDeposit('dev_nobody'))
    expect(mockSchedulePause).not.toHaveBeenCalled()
  })

  it('skips a drained withdrawal whose address nobody owns here', async () => {
    const res = await post(
      envelope('withdraw.drained', { withdrawal_id: 'wdr_x', payout_id: 'po_x', status: 'completed', amount: '1' }),
    )
    expect(res.status).toBe(200)
    expect(mockEngine.recordOperation).not.toHaveBeenCalled()
  })

  it('records a USDC deposit under its event id', async () => {
    mockEngine.clientForResource.mockResolvedValueOnce('party:pty_2')
    await post(
      envelope('deposit.received', {
        deposit_id: 'dep_1',
        event_id: 'dev_1',
        amount: { amount: '300', asset: 'usdc' },
        created_at: '2026-12-10T03:00:00.000Z',
      }),
    )
    expect(mockEngine.recordOperation).toHaveBeenCalledWith(expect.anything(), {
      operationId: 'dev_1',
      clientKey: 'party:pty_2',
      service: 'deposit',
      amount: 300_000_000n,
      status: 'received',
      at: new Date('2026-12-10T03:00:00.000Z'),
      statusAt: new Date('2026-12-10T03:00:00.000Z'),
    })
  })

  function paymentNotice(type: string, extra: Record<string, unknown> = {}) {
    return envelope(type, {
      deposit_id: 'dep_9',
      provider_payment_id: 'pp_1',
      currency: 'COP',
      fiat_received: { amount: '400000.00', asset: 'COP' },
      ...extra,
    })
  }

  it('records a deposit under its payment id, from fiat_received and received_at', async () => {
    mockEngine.clientForResource.mockResolvedValueOnce('party:pty_9')
    mockRate.mockResolvedValueOnce({ value: '4000', observedAt: new Date('2026-12-22T10:00:00.000Z') })
    const res = await post(
      paymentNotice('deposit.received', {
        event_id: 'line_1',
        type: 'funds_received',
        amount: { amount: '400000.00', asset: 'COP' },
        created_at: '2026-12-22T10:00:01.000Z',
        received_at: '2026-12-22T10:00:00.000Z',
      }),
    )
    expect(res.status).toBe(200)
    expect(mockEngine.recordOperation.mock.calls[0][1]).toMatchObject({
      operationId: 'payment:pp_1',
      service: 'deposit',
      amount: 100_000_000n,
      at: new Date('2026-12-22T10:00:00.000Z'),
    })
  })

  it('charges the same payment under one id however many notices name it', async () => {
    mockEngine.clientForResource.mockResolvedValue('party:pty_9')
    mockRate.mockResolvedValue({ value: '4000', observedAt: new Date('2026-12-22T10:00:00.000Z') })
    await post(paymentNotice('deposit.received', { event_id: 'line_a', received_at: '2026-12-22T10:00:00.000Z' }))
    await post(
      paymentNotice('deposit.received', {
        event_id: 'line_b',
        fiat_received: undefined,
        amount: { amount: '100', asset: 'USDC' },
      }),
    )
    const ids = mockEngine.recordOperation.mock.calls.map((c) => c[1].operationId)
    expect(ids).toEqual(['payment:pp_1', 'payment:pp_1'])
    mockEngine.clientForResource.mockReset()
    mockRate.mockReset()
  })

  it('marks a returned deposit refunded and lifts the pause it caused', async () => {
    const change = { clientKey: 'party:pty_9', service: 'deposit', status: 'refunded', at: new Date() }
    mockEngine.updateOperationStatus.mockResolvedValueOnce(change)
    const res = await post(paymentNotice('deposit.returned', { returned_at: '2026-12-22T11:00:00.000Z' }))
    expect(res.status).toBe(200)
    expect(mockEngine.updateOperationStatus).toHaveBeenCalledWith(
      expect.anything(),
      'payment:pp_1',
      'refunded',
      new Date('2026-12-22T11:00:00.000Z'),
    )
    expect(mockRefreshPauses).toHaveBeenCalledWith(expect.anything(), 'party:pty_9')
    expect(mockEngine.recordOperation).not.toHaveBeenCalled()
  })

  it('moves a completed deposit to completed without charging it again', async () => {
    mockEngine.updateOperationStatus.mockResolvedValueOnce(null)
    const res = await post(
      paymentNotice('deposit.completed', {
        usdc_delivered: { amount: '99.5', asset: 'USDC' },
        completed_at: '2026-12-22T10:05:00.000Z',
      }),
    )
    expect(res.status).toBe(200)
    expect(mockEngine.updateOperationStatus).toHaveBeenCalledWith(
      expect.anything(),
      'payment:pp_1',
      'completed',
      new Date('2026-12-22T10:05:00.000Z'),
    )
    expect(mockEngine.recordOperation).not.toHaveBeenCalled()
    expect(mockRefreshPauses).not.toHaveBeenCalled()
  })

  it('ignores a later stage without a payment id or a time', async () => {
    await post(paymentNotice('deposit.returned', { provider_payment_id: undefined, returned_at: '2026-12-22T11:00:00.000Z' }))
    await post(paymentNotice('deposit.completed'))
    expect(mockEngine.updateOperationStatus).not.toHaveBeenCalled()
  })

  function copDeposit(asset = 'COP') {
    return post(
      envelope('deposit.received', {
        deposit_id: 'dep_1',
        event_id: 'dev_2',
        amount: { amount: '1200000.00', asset },
        created_at: '2026-12-10T03:00:00.000Z',
      }),
    )
  }

  it('counts a COP deposit converted with the current rate', async () => {
    mockEngine.clientForResource.mockResolvedValueOnce('party:pty_2')
    const rate = { value: '4000', observedAt: new Date('2026-12-10T02:59:00.000Z') }
    mockRate.mockResolvedValueOnce(rate)
    const res = await copDeposit()
    expect(res.status).toBe(200)
    expect(mockRate).toHaveBeenCalledWith('COP')
    expect(mockConvertPending).toHaveBeenCalledWith(expect.anything(), 'COP', rate)
    expect(mockEngine.recordOperation.mock.calls[0][1]).toMatchObject({
      operationId: 'dev_2',
      service: 'deposit',
      amount: 300_000_000n,
      fiat: { amount: '1200000.00', currency: 'COP', rate: '4000', rateAt: rate.observedAt },
    })
  })

  it('keeps a COP deposit in pesos when there is no rate, to convert later', async () => {
    mockEngine.clientForResource.mockResolvedValueOnce('party:pty_2')
    mockRate.mockResolvedValueOnce(null)
    const res = await copDeposit()
    expect(res.status).toBe(200)
    expect(mockConvertPending).not.toHaveBeenCalled()
    expect(mockEngine.recordOperation.mock.calls[0][1]).toMatchObject({
      amount: 0n,
      fiat: { amount: '1200000.00', currency: 'COP', rate: null, rateAt: null },
    })
  })

  it('does not count a deposit in an asset it cannot price', async () => {
    mockEngine.clientForResource.mockResolvedValueOnce('party:pty_2')
    const res = await copDeposit('EUR')
    expect(res.status).toBe(200)
    expect(mockRate).not.toHaveBeenCalled()
    expect(mockEngine.recordOperation).not.toHaveBeenCalled()
  })

  it.each([
    ['restricted', { restricted: true, status: { kyc: 'approved' } }],
    ['suspended (object)', { restricted: false, status: { kyc: 'suspended' } }],
    ['rejected (string)', { restricted: false, status: 'rejected' }],
  ])('records an incident for a %s party', async (_l, extra) => {
    await post(
      envelope('party.updated', { party_id: 'pty_9', updated_at: '2026-12-10T02:00:00.000Z', ...extra }),
    )
    expect(mockEngine.recordIncident).toHaveBeenCalledWith(
      expect.anything(),
      'party:pty_9',
      new Date('2026-12-10T02:00:00.000Z'),
    )
  })

  it('marks an approved party as verified', async () => {
    await post(
      envelope('party.updated', {
        party_id: 'pty_3',
        restricted: false,
        status: { kyc: 'approved' },
        updated_at: '2026-12-10T02:00:00.000Z',
      }),
    )
    expect(mockEngine.ensureClient).toHaveBeenCalledWith(expect.anything(), 'party:pty_3', { verified: true })
    expect(mockEngine.recordIncident).not.toHaveBeenCalled()
  })
})
