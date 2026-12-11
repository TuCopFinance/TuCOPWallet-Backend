import { isTransientDbError } from './db-errors'

describe('isTransientDbError', () => {
  it.each([
    ['a connection class code', { code: '08006' }],
    ['a serialization failure', { code: '40001' }],
    ['a deadlock', { code: '40P01' }],
    ['a statement timeout', { code: '57014' }],
    ['a refused socket', { code: 'ECONNREFUSED' }],
    ['a terminated connection', new Error('Connection terminated unexpectedly')],
    ['a pool timeout', new Error('timeout exceeded when trying to connect')],
  ])('is true for %s', (_l, err) => {
    expect(isTransientDbError(err)).toBe(true)
  })

  it.each([
    ['a unique violation', { code: '23505' }],
    ['a check violation', { code: '23514' }],
    ['a syntax error', { code: '42601' }],
    ['a plain error', new Error('boom')],
    ['a string', 'connection terminated'],
    ['null', null],
  ])('is false for %s', (_l, err) => {
    expect(isTransientDbError(err)).toBe(false)
  })
})
