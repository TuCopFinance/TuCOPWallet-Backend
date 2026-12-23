const mockLines: string[] = []
jest.mock('../lib/logger', () => ({
  createLogger: () => {
    const record = (...args: unknown[]): void => {
      mockLines.push(args.map(String).join(' '))
    }
    return { debug: record, info: record, warn: record, error: record }
  },
}))

import type { Pool } from 'pg'
import { _resetParsedEnvForTests } from '../lib/env'
import { hashWalletAddress } from '../lib/pii'
import { triggerBackfill } from './backfill'

const WALLET = '0x1111111111111111111111111111111111111111'

afterEach(() => {
  delete process.env.TX_INDEXER_BACKFILL_ENABLED
  _resetParsedEnvForTests()
})

it('logs a pseudonym instead of the wallet address', () => {
  process.env.TX_INDEXER_BACKFILL_ENABLED = 'false'
  _resetParsedEnvForTests()

  triggerBackfill({} as Pool, WALLET)

  const logged = mockLines.join('\n')
  expect(logged).toContain(hashWalletAddress(WALLET) as string)
  expect(logged.toLowerCase()).not.toContain(WALLET.slice(2))
})
