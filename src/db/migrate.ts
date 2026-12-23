import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Pool } from 'pg'
import { getDb } from '../lib/db'
import { env } from '../lib/env'
import { createLogger } from '../lib/logger'

const log = createLogger('db:migrate')

const MIGRATIONS_DIR = join(__dirname, 'migrations')

async function ensureMigrationsTable(db: Pool): Promise<void> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS _migrations (
       name       text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  )
}

function listMigrations(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
}

// The app pool may log in as a role that cannot change the schema. When
// MIGRATIONS_DATABASE_URL is set, migrations run on a connection of their own
// as the schema owner, closed once they are done.
async function withMigrationsDb<T>(fn: (db: Pool) => Promise<T>): Promise<T | null> {
  const url = env.MIGRATIONS_DATABASE_URL
  if (url && url !== 'disabled') {
    const pool = new Pool({ connectionString: url, max: 1 })
    pool.on('error', (err) => {
      log.error('migrations pool error:', err instanceof Error ? err.message : err)
    })
    try {
      return await fn(pool)
    } finally {
      await pool.end()
    }
  }
  const db = getDb()
  if (!db) return null
  return fn(db)
}

export async function runMigrations(): Promise<{ applied: string[]; skipped: string[] }> {
  const result = await withMigrationsDb(async (db) => {
    await ensureMigrationsTable(db)

    const files = listMigrations()
    const { rows } = await db.query<{ name: string }>('SELECT name FROM _migrations')
    const applied = new Set(rows.map((r) => r.name))

    const appliedNow: string[] = []
    const skipped: string[] = []

    for (const file of files) {
      if (applied.has(file)) {
        skipped.push(file)
        continue
      }
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8')
      const client = await db.connect()
      try {
        await client.query('BEGIN')
        await client.query(sql)
        await client.query('INSERT INTO _migrations (name) VALUES ($1)', [file])
        await client.query('COMMIT')
        log.info(`applied migration: ${file}`)
        appliedNow.push(file)
      } catch (err) {
        await client.query('ROLLBACK')
        log.error(
          `migration failed: ${file}: ${err instanceof Error ? err.message : String(err)}`,
        )
        throw err
      } finally {
        client.release()
      }
    }

    return { applied: appliedNow, skipped }
  })
  if (result === null) {
    log.warn('DATABASE_URL not configured; skipping migrations')
    return { applied: [], skipped: [] }
  }
  return result
}
