const mockCapture = jest.fn()
jest.mock('../lib/sentry', () => ({ Sentry: { captureMessage: (...a: unknown[]) => mockCapture(...a) } }))

import { _resetReportsForTests, accountBestEffort, reportLimitsFailure } from './report'

beforeEach(() => {
  mockCapture.mockReset()
  _resetReportsForTests()
})

describe('reportLimitsFailure', () => {
  it('sends one Sentry event per event and tags every 10 minutes', () => {
    const err = new Error('db down')
    reportLimitsFailure('e', err, { service: 'deposit' }, 0)
    reportLimitsFailure('e', err, { service: 'deposit' }, 60_000)
    reportLimitsFailure('e', err, { service: 'withdraw' }, 60_000)
    reportLimitsFailure('e', err, { service: 'deposit' }, 10 * 60_000)
    expect(mockCapture).toHaveBeenCalledTimes(3)
    expect(mockCapture.mock.calls[0]![0]).toBe('e')
    expect(mockCapture.mock.calls[0]![1]).toEqual({
      level: 'error',
      tags: { event: 'e', error: 'Error', feature: 'ramp', action: 'client_limits', service: 'deposit' },
      extra: undefined,
    })
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain('db down')
  })
})

describe('reportLimitsFailure tags', () => {
  it('lets the caller name the action', () => {
    reportLimitsFailure('p', new Error('x'), { action: 'client_payments' }, 0)
    expect(mockCapture.mock.calls[0]![1].tags).toMatchObject({ feature: 'ramp', action: 'client_payments' })
  })
})

describe('accountBestEffort', () => {
  it('releases the savepoint when the accounting works', async () => {
    const query = jest.fn().mockResolvedValue({})
    await accountBestEffort({ query }, async () => undefined, { source: 'p2p' })
    expect(query.mock.calls.map(([q]) => q)).toEqual([
      'SAVEPOINT limits_accounting',
      'RELEASE SAVEPOINT limits_accounting',
    ])
  })

  it('undoes only the accounting and reports it when it fails', async () => {
    const query = jest.fn().mockResolvedValue({})
    await accountBestEffort({ query }, () => Promise.reject(new Error('bad')), { source: 'p2p' })
    expect(query.mock.calls.map(([q]) => q)).toEqual([
      'SAVEPOINT limits_accounting',
      'ROLLBACK TO SAVEPOINT limits_accounting',
    ])
    expect(mockCapture).toHaveBeenCalledTimes(1)
  })

  it('fails the transaction when the savepoint itself cannot be undone', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('gone'), { code: '57P01' }))
    await expect(
      accountBestEffort({ query }, () => Promise.reject(new Error('bad')), { source: 'p2p' }),
    ).rejects.toMatchObject({ code: '57P01' })
  })
})
