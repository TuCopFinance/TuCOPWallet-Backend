// Sentry MUST be initialised before any other import that could throw at
// load time, so the SDK can attach its async-context hooks first.
import { initSentry } from './lib/sentry'
initSentry()

// Statsig backend SDK is initialised at boot too (fire-and-forget, awaited
// below inside `boot()` before the app starts listening). Placed here so
// any init error surfaces via Sentry.
import { initStatsig, shutdownStatsig } from './lib/statsig'

// Typed env validation runs BEFORE any other import that reads env at module
// load time. parseEnv() throws a multi-issue error if any required var is
// missing or any var is malformed; we exit non-zero so a misconfigured
// deploy fails immediately instead of returning 503 at the first request
// that touches the missing config.
import { env, parseEnv } from './lib/env'
import { createLogger } from './lib/logger'

const log = createLogger('server')

try {
  parseEnv()
} catch (err) {
  log.error(`FATAL: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

import { app } from './app'
import { runMigrations } from './db/migrate'
import { getDb } from './lib/db'
import { startNeeruWarmup } from './hooks-api/neeru/warmup'
import { getSharedNeeruRpc } from './neeru-indexer/rpc'
import { startNeeruIndexer } from './neeru-indexer/worker'
import { startTimelockIndexer } from './neeru-timelock/worker'
import { startPauseSweep } from './tucopramp-limits/pauses'
import { startPaySweep } from './tucopramp-limits/pay-sweep'
import { resumePendingBackfills } from './transactions-indexer/backfill'
import { startIndexer } from './transactions-indexer/worker'

const PORT = env.PORT

// Blockscout proxy host allowlist. The previous check only enforced https://
// which left BLOCKSCOUT_BASE_URL trusted beyond the protocol; a misconfigured
// deploy or env-var hijack could turn the /api/v2/* routes into a generic
// SSRF gateway. Hosts must explicitly appear here. Operators add via the
// BLOCKSCOUT_ALLOWED_HOSTS env (comma-separated) when adding a new chain.
//
// `api.blockscout.com` is the Blockscout multichain Pro gateway (path-prefixed
// by chainId, e.g. /42220). Production uses this because the Pro API key was
// issued against it. `celo.blockscout.com` is the public per-chain instance.
const BLOCKSCOUT_DEFAULT_ALLOWED_HOSTS = [
  'celo.blockscout.com',
  'api.blockscout.com',
]

const blockscoutBaseUrl = env.BLOCKSCOUT_BASE_URL
if (blockscoutBaseUrl) {
  let parsed: URL
  try {
    parsed = new URL(blockscoutBaseUrl)
  } catch {
    log.error(`FATAL: BLOCKSCOUT_BASE_URL is not a valid URL (got: ${blockscoutBaseUrl})`)
    process.exit(1)
    throw new Error('unreachable')
  }
  if (parsed.protocol !== 'https:') {
    log.error(`FATAL: BLOCKSCOUT_BASE_URL must use https:// (got: ${blockscoutBaseUrl})`)
    process.exit(1)
  }
  const extra = env.BLOCKSCOUT_ALLOWED_HOSTS
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  const allowed = new Set([...BLOCKSCOUT_DEFAULT_ALLOWED_HOSTS, ...extra])
  if (!allowed.has(parsed.hostname.toLowerCase())) {
    log.error(
      `FATAL: BLOCKSCOUT_BASE_URL hostname "${parsed.hostname}" is not in the allowlist. ` +
        `Allowed hosts: ${[...allowed].join(', ')}. ` +
        `Add to BLOCKSCOUT_ALLOWED_HOSTS (comma-separated) if intentional.`,
    )
    process.exit(1)
  }
}

async function boot(): Promise<void> {
  // Statsig backend SDK. Awaited so gate checks (when we start using them)
  // are synchronous local reads by the time the app starts listening. No-op
  // when STATSIG_SERVER_SECRET is unset. Non-fatal on failure (logged via
  // internal error path); the app still starts, checkGate returns false,
  // logEvent no-ops.
  await initStatsig()

  if (env.DATABASE_URL && env.DATABASE_URL !== 'disabled') {
    try {
      const result = await runMigrations()
      if (result.applied.length > 0) {
        log.info(`migrations applied: ${result.applied.join(', ')}`)
      }
    } catch (err) {
      log.error(
        `FATAL: migration run failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      process.exit(1)
    }
  }

  app.listen(PORT, () => {
    log.info(`tucopwallet-backend listening on :${PORT}`)
  })

  // Graceful shutdown: SIGTERM (Railway's standard pod-stop signal) +
  // SIGINT (Ctrl+C in dev) flip the AbortController so the transactions
  // indexer finishes its current tick instead of being killed mid-INSERT.
  // Neeru indexer's lock release is in finally + per-batch BEGIN/COMMIT, so
  // its mid-tick crash is already idempotent and doesn't need the signal
  // hook today; revisit if Neeru gains long-running per-tick state.
  const indexerAbort = new AbortController()
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      log.info(`${sig} received; aborting indexer + draining`)
      indexerAbort.abort()
      // Flush buffered Statsig events before Railway kills the container.
      // Fire-and-forget: if shutdown takes longer than the Railway drain
      // window we just lose in-flight events, which is fine.
      shutdownStatsig().catch((err) => {
        log.warn(`shutdownStatsig failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    })
  }

  // Feature-gate startup for the three workers via direct process.env reads
  // (rather than the zod-frozen env module) so tests can flip the flag at
  // runtime without re-parsing the whole schema. Zod validates the shape at
  // boot in env.ts so a bad value would have crashed before this point.
  if (process.env.INDEXER_ENABLED === 'true') {
    startIndexer({ signal: indexerAbort.signal }).catch((err) => {
      log.error(`indexer crashed: ${err instanceof Error ? err.message : String(err)}`)
    })
    // Boot-time resume for backfills that were interrupted by the previous
    // process (redeploy, crash, OOM, etc.). Idempotent - the resume path
    // dedupes via the in-process Set and reads current cursor from DB so
    // work already persisted is not repeated.
    const db = getDb()
    if (db) {
      resumePendingBackfills(db).catch((err) => {
        log.error(
          `resumePendingBackfills failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    }
  }

  if (process.env.NEERU_INDEXER_ENABLED === 'true') {
    startNeeruIndexer({ db: getDb()!, signal: indexerAbort.signal }).catch((err) => {
      log.error(`neeru indexer crashed: ${err instanceof Error ? err.message : String(err)}`)
    })
    // Internal warmup ticks every 20s so external requests to the neeru
    // endpoints do not pay the cold-reconnect cost after brief idle
    // windows (pg pool idle timeout 30s, catalogue cache TTL 30s, RPC
    // TLS handshake ~1-3s). Motivated by wallet team's observation on
    // 2026-08-04: cold /api/earn/neeru/positions took 20-30s and blew
    // past the wallet's 15s NEERU_FETCH_TIMEOUT_MS, misleading users
    // into an empty state.
    // getSharedNeeruRpc() returns the same singleton the 3 Neeru route
    // handlers use, so the socket the warmup keeps warm IS the socket the
    // wallet request will hit. Passing a fresh createNeeruRpc() here (as
    // the initial 2026-08-04 fix did) warmed a dedicated client instead
    // and the routes still paid the cold-reconnect on first hit.
    startNeeruWarmup({
      db: getDb()!,
      rpc: getSharedNeeruRpc(),
      signal: indexerAbort.signal,
    })
  }

  // Lifts deposit and withdrawal pauses when their window resets (all of them
  // with the limits flag off) and converts deposits stored in fiat. Only where
  // this instance talks to TuCOPRamp.
  const limitsDb = getDb()
  if (limitsDb && env.TUCOPRAMP_UPSTREAM_URL) {
    startPauseSweep({ db: limitsDb, enforce: env.RAMP_CLIENT_LIMITS_ENABLED, signal: indexerAbort.signal })
  }

  if (limitsDb && env.TUCOPRAMP_UPSTREAM_URL && env.TUCOPRAMP_EVENTS_KEY) {
    startPaySweep({
      db: limitsDb,
      upstream: env.TUCOPRAMP_UPSTREAM_URL,
      key: env.TUCOPRAMP_EVENTS_KEY,
      signal: indexerAbort.signal,
    })
  }

  if (process.env.NEERU_TIMELOCK_ENABLED === 'true') {
    startTimelockIndexer({ db: getDb()!, signal: indexerAbort.signal }).catch((err) => {
      log.error(`neeru timelock indexer crashed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }
}

void boot()
