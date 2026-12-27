import { delegationOf } from './batchExecutor'
import { _resetParsedEnvForTests } from './env'

const FIRST = 'ae6a87e88b55644eda54c3aa55b11944ee5e1dfe'
const NEXT = '00000000000000000000000000000000000e0002'

describe('delegationOf', () => {
  afterEach(() => {
    delete process.env.WRI_BATCH_EXECUTOR_ADDRESS
    _resetParsedEnvForTests()
  })

  it.each([
    [undefined, 'none'],
    ['0x', 'none'],
    ['0x6080604052', 'other'],
    [`0xef0100${'9'.repeat(40)}`, 'other'],
    [`0xef0100${FIRST}`, 'legacy'],
    [`0xEF0100${NEXT.toUpperCase()}`.replace('0XEF', '0xEF'), 'current'],
  ])('%s is %s', (code, expected) => {
    process.env.WRI_BATCH_EXECUTOR_ADDRESS = `0x${NEXT}`
    _resetParsedEnvForTests()
    expect(delegationOf(code)).toBe(expected)
  })

  it('knows only the first executor while no other is configured', () => {
    _resetParsedEnvForTests()
    expect(delegationOf(`0xef0100${FIRST}`)).toBe('legacy')
    expect(delegationOf(`0xef0100${NEXT}`)).toBe('other')
  })
})
