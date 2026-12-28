import { delegationOf } from './batchExecutor'

const FIRST = 'ae6a87e88b55644eda54c3aa55b11944ee5e1dfe'
const TARGET = 'a46cc63ebf4bd77888aa327837d20b23a63a56b5'

describe('delegationOf', () => {
  it.each([
    [undefined, 'none'],
    ['0x', 'none'],
    ['0x6080604052', 'other'],
    [`0xef0100${'9'.repeat(40)}`, 'other'],
    [`0xef0100${TARGET}00`, 'other'],
    [`0xef0100${FIRST}`, 'legacy'],
    [`0xef0100${TARGET}`, 'current'],
    [`0xEF0100${TARGET.toUpperCase()}`, 'current'],
  ])('%s is %s', (code, expected) => {
    expect(delegationOf(code)).toBe(expected)
  })
})
