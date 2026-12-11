import { describeError } from './dead-letters'

describe('describeError', () => {
  it('keeps no value that pg quotes in the message', () => {
    const err = Object.assign(new Error('invalid input syntax for type bigint: "1020304050"'), {
      code: '22P02',
      column: 'amount_units',
    })
    expect(describeError(err)).toBe('22P02 data_exception column=amount_units')
  })

  it('names the constraint of an integrity error', () => {
    expect(describeError({ code: '23505', constraint: 'ramp_clients_pkey' })).toBe(
      '23505 integrity_violation constraint=ramp_clients_pkey',
    )
  })

  it('keeps only the class name of a non-pg error', () => {
    expect(describeError(new TypeError('cannot read "1020304050"'))).toBe('TypeError')
  })
})
