import type { Pool, PoolClient } from 'pg'
import { checkout, isCheckoutTimeout, withTransaction } from './engine'

function fakeClient(): PoolClient & { query: jest.Mock; release: jest.Mock } {
  return {
    query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
    release: jest.fn(),
    on: jest.fn(),
    off: jest.fn(),
  } as unknown as PoolClient & { query: jest.Mock; release: jest.Mock }
}

function fakePool(...steps: Array<PoolClient | Error>): Pick<Pool, 'connect'> & { connect: jest.Mock } {
  const connect = jest.fn(async () => {
    const next = steps.shift()
    if (next === undefined) throw new Error('no more fake connections')
    if (next instanceof Error) throw next
    return next
  })
  return { connect } as unknown as Pick<Pool, 'connect'> & { connect: jest.Mock }
}

describe('limits checkout retry', () => {
  it('recognises both pg checkout timeout messages', () => {
    expect(isCheckoutTimeout(new Error('Connection terminated due to connection timeout'))).toBe(true)
    expect(isCheckoutTimeout(new Error('timeout exceeded when trying to connect'))).toBe(true)
    expect(isCheckoutTimeout(new Error('Connection terminated unexpectedly'))).toBe(false)
    expect(isCheckoutTimeout('connection timeout')).toBe(false)
  })

  it('retries once after a checkout timeout and then succeeds', async () => {
    const client = fakeClient()
    const pool = fakePool(new Error('Connection terminated due to connection timeout'), client)

    const { conn, done } = await checkout(pool)
    done()

    expect(conn).toBe(client)
    expect(pool.connect).toHaveBeenCalledTimes(2)
    expect(client.release).toHaveBeenCalledTimes(1)
  })

  it('gives up after the second checkout timeout', async () => {
    const pool = fakePool(
      new Error('timeout exceeded when trying to connect'),
      new Error('timeout exceeded when trying to connect'),
    )

    await expect(checkout(pool)).rejects.toThrow('timeout exceeded when trying to connect')
    expect(pool.connect).toHaveBeenCalledTimes(2)
  })

  it('does not retry other connect errors', async () => {
    const pool = fakePool(new Error('password authentication failed'), fakeClient())

    await expect(checkout(pool)).rejects.toThrow('password authentication failed')
    expect(pool.connect).toHaveBeenCalledTimes(1)
  })

  it('never retries once a query has started on the connection', async () => {
    const client = fakeClient()
    client.query.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 }
      throw new Error('Connection terminated due to connection timeout')
    })
    const pool = fakePool(client, fakeClient())

    await expect(withTransaction(pool, (tx) => tx.query('SELECT 1'))).rejects.toThrow('connection timeout')
    expect(pool.connect).toHaveBeenCalledTimes(1)
    expect(client.query.mock.calls.filter(([sql]) => sql === 'SELECT 1')).toHaveLength(1)
  })
})
