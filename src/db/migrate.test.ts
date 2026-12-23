const mockAppQuery = jest.fn()
const mockOwnerQuery = jest.fn()
const mockOwnerEnd = jest.fn(async () => undefined)
const mockPoolUrls: string[] = []

jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation((config: { connectionString: string }) => {
    mockPoolUrls.push(config.connectionString)
    return { query: mockOwnerQuery, connect: jest.fn(), on: jest.fn(), end: mockOwnerEnd }
  }),
}))

const mockAppDb = { query: mockAppQuery, connect: jest.fn() }
let mockDbConfigured = true
jest.mock('../lib/db', () => ({ getDb: () => (mockDbConfigured ? mockAppDb : null) }))

import { readdirSync } from 'fs'
import { join } from 'path'
import { _resetParsedEnvForTests } from '../lib/env'
import { runMigrations } from './migrate'

const ALL = readdirSync(join(__dirname, 'migrations')).filter((f) => f.endsWith('.sql'))

function allApplied(sql: string): { rows: Array<{ name: string }> } {
  return { rows: sql.startsWith('SELECT name FROM _migrations') ? ALL.map((name) => ({ name })) : [] }
}

beforeEach(() => {
  mockAppQuery.mockReset().mockImplementation(async (sql: string) => allApplied(sql))
  mockOwnerQuery.mockReset().mockImplementation(async (sql: string) => allApplied(sql))
  mockOwnerEnd.mockClear()
  mockPoolUrls.length = 0
  mockDbConfigured = true
})

afterEach(() => {
  delete process.env.MIGRATIONS_DATABASE_URL
  _resetParsedEnvForTests()
})

it('runs on the app pool when no migrations URL is set', async () => {
  _resetParsedEnvForTests()
  const result = await runMigrations()
  expect(result.skipped).toHaveLength(ALL.length)
  expect(mockAppQuery).toHaveBeenCalled()
  expect(mockPoolUrls).toEqual([])
})

it('runs on its own connection as the owner and closes it', async () => {
  process.env.MIGRATIONS_DATABASE_URL = 'postgres://owner@db/app'
  _resetParsedEnvForTests()
  const result = await runMigrations()
  expect(result.skipped).toHaveLength(ALL.length)
  expect(mockPoolUrls).toEqual(['postgres://owner@db/app'])
  expect(mockOwnerQuery).toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE IF NOT EXISTS _migrations'))
  expect(mockAppQuery).not.toHaveBeenCalled()
  expect(mockOwnerEnd).toHaveBeenCalledTimes(1)
})

it('closes the owner connection when a migration step fails', async () => {
  process.env.MIGRATIONS_DATABASE_URL = 'postgres://owner@db/app'
  _resetParsedEnvForTests()
  mockOwnerQuery.mockRejectedValueOnce(new Error('permission denied'))
  await expect(runMigrations()).rejects.toThrow('permission denied')
  expect(mockOwnerEnd).toHaveBeenCalledTimes(1)
})

it('skips when there is no database at all', async () => {
  mockDbConfigured = false
  _resetParsedEnvForTests()
  expect(await runMigrations()).toEqual({ applied: [], skipped: [] })
})
