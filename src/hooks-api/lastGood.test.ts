import {
  LAST_GOOD_MAX_AGE_MS,
  _resetLastGoodForTests,
  recallLastGood,
  rememberLastGood,
  upstreamReason,
} from './lastGood'

describe('lastGood', () => {
  beforeEach(() => _resetLastGoodForTests())

  it('returns a remembered value until it is too old', () => {
    rememberLastGood('k', [1], 1_000)
    expect(recallLastGood('k', 1_000 + LAST_GOOD_MAX_AGE_MS)).toEqual([1])
    expect(recallLastGood('k', 1_001 + LAST_GOOD_MAX_AGE_MS)).toBeUndefined()
  })

  it('drops the oldest entry past the size cap', () => {
    for (let i = 0; i <= 1000; i++) rememberLastGood(`k${i}`, i, 1_000)
    expect(recallLastGood('k0', 1_000)).toBeUndefined()
    expect(recallLastGood('k1000', 1_000)).toBe(1000)
  })

  it('classifies failure reasons', () => {
    expect(upstreamReason(Object.assign(new Error('x'), { reason: 'pool_reads' }))).toBe('pool_reads')
    expect(upstreamReason(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe('timeout')
    expect(upstreamReason(new Error('request timed out'))).toBe('timeout')
    expect(upstreamReason(new Error('fetch failed'))).toBe('network')
    expect(upstreamReason(new Error('boom'))).toBe('error')
    expect(upstreamReason(Object.assign(new Error('x'), { reason: 'Has Spaces' }))).toBe('error')
    expect(upstreamReason('nope')).toBe('error')
  })
})
