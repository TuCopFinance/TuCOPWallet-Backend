// Wallet spec: `tasks/specs/wallet-consumer-spec.md` section "Backend kill
// switches (env-driven)". Any new / removed / renamed env var here must
// update that table (or explicitly land in the IGNORE list of
// `scripts/regen-env-doc.ts` if internal-only). `yarn docs:env` detects
// drift.
//
// Typed env module. Validates every env var the process consumes at boot via
// zod. A misconfigured deploy (missing required var, malformed hex, etc.)
// fails immediately with a clear error instead of returning 503 at the first
// request that depends on it.
//
// The pre-existing helpers (readEnvAddress, readEnvTopic0, parseEnvBigInt,
// ZERO_ADDRESS, ZERO_TOPIC) are kept for backwards compatibility while
// consumers migrate to `env.X` access. New code should always read from the
// `env` export below, not `process.env.X`.

import { z } from 'zod'
import { HEX_ADDRESS_RE, HEX_BYTES32_RE } from './hex'
import { createLogger } from './logger'

const log = createLogger('lib:env')

// ---------------------------------------------------------------------------
// Legacy helpers (kept for backwards compatibility; existing consumers in
// neeru-indexer/abi, hooks-api/config, routes/wri still use these).
// ---------------------------------------------------------------------------

const ZERO_HEX_40 = '0x0000000000000000000000000000000000000000' as const
const ZERO_HEX_64 =
  '0x0000000000000000000000000000000000000000000000000000000000000000' as const

export type ZeroAddress = typeof ZERO_HEX_40
export type ZeroTopic = typeof ZERO_HEX_64

export const ZERO_ADDRESS: ZeroAddress = ZERO_HEX_40
export const ZERO_TOPIC: ZeroTopic = ZERO_HEX_64

interface ReadEnvAddressOptions {
  lowercase?: boolean
}

export function readEnvAddress(
  name: string,
  options: ReadEnvAddressOptions = {},
): `0x${string}` {
  const v = process.env[name]
  if (!v) return ZERO_HEX_40
  if (!HEX_ADDRESS_RE.test(v)) {
    throw new Error(`${name} must be 0x + 40 hex (got: ${v.length} chars)`)
  }
  return (options.lowercase ? v.toLowerCase() : v) as `0x${string}`
}

export function readEnvTopic0(name: string): `0x${string}` {
  const v = process.env[name]
  if (!v) return ZERO_HEX_64
  if (!HEX_BYTES32_RE.test(v)) {
    throw new Error(`${name} must be 0x + 64 hex (got: ${v.length} chars)`)
  }
  return v.toLowerCase() as `0x${string}`
}

const FN_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export function readEnvFnName(name: string): string {
  const v = process.env[name]
  if (!v) return ''
  if (!FN_NAME_RE.test(v)) {
    throw new Error(`${name} must be an identifier (got: ${v.length} chars)`)
  }
  return v
}

export function parseEnvBigInt(name: string, fallback: bigint): bigint {
  const raw = process.env[name]
  if (!raw) return fallback
  try {
    const v = BigInt(raw)
    if (v < 0n) {
      log.warn(`${name} is negative; using fallback ${fallback.toString()}`)
      return fallback
    }
    return v
  } catch {
    log.warn(
      `${name} is not a valid integer (got: "${raw}"); using fallback ${fallback.toString()}`,
    )
    return fallback
  }
}

// ---------------------------------------------------------------------------
// Schema-driven env (new code should use this)
// ---------------------------------------------------------------------------

// zod helpers used across multiple env fields.
const zHexAddress = z
  .string()
  .regex(HEX_ADDRESS_RE, '0x + 40 hex address')
const zFnName = z.string().regex(FN_NAME_RE, 'identifier')

const zHexBytes32 = z
  .string()
  .regex(HEX_BYTES32_RE, '0x + 64 hex bytes32')
const zHttpsUrl = z
  .string()
  .url()
  .startsWith('https://', { message: 'must start with https://' })

// Coerce-and-default helpers for vars that can be empty/missing.
const zPositiveInt = z.coerce.number().int().nonnegative()

const envSchema = z.object({
  // Required (boot fails if missing)
  ETHERSCAN_API_KEY: z.string().min(1, 'required'),

  // Network / port
  PORT: zPositiveInt.optional().default(8080),
  NODE_ENV: z.string().optional().default('development'),
  PII_HASH_SALT: z.string().optional(),

  // DB pool (optional with defaults; production reads these)
  DATABASE_URL: z.string().optional(),
  // Owner connection for the startup migrations only; unset = DATABASE_URL.
  MIGRATIONS_DATABASE_URL: z.string().optional(),
  PG_POOL_MAX: zPositiveInt.optional().default(20),
  PG_POOL_CONNECTION_TIMEOUT_MS: zPositiveInt.optional().default(5_000),
  PG_POOL_IDLE_TIMEOUT_MS: zPositiveInt.optional().default(30_000),

  // Redis (sentinel "disabled" disables caching)
  REDIS_URL: z.string().optional(),

  // Celo RPC fallback chain. Current tried-order in the Neeru indexer +
  // transactions-indexer chain: [alchemy?, ankr, forno, drpc, primary].
  // ALCHEMY is our OWN dedicated endpoint (own API key, own rate limit) and
  // is preferred first when set. The four public endpoints (ankr, forno,
  // drpc, primary) remain required so a chain configured without Alchemy
  // still cascades cleanly. All four public URLs are deployment-controlled
  // configuration, not in-source constants; a deploy can rotate any
  // endpoint without a code change.
  PRIMARY_RPC_URL: zHttpsUrl,
  FORNO_URL: zHttpsUrl,
  ANKR_RPC_URL: zHttpsUrl,
  DRPC_RPC_URL: zHttpsUrl,
  // Optional. When set, Alchemy is inserted at position 0 of the fallback
  // chain so it is tried first. Absent when we do not have (or want to
  // consume) our own dedicated endpoint. Format: full URL with API key
  // embedded, e.g. `https://celo-mainnet.g.alchemy.com/v2/<key>`.
  ALCHEMY_RPC_URL: zHttpsUrl.optional(),

  // Optional public Celo RPCs to add redundancy to the fallback chain. All
  // free / no key. Position in the chain is defined in
  // src/lib/celoClient.ts::getCeloRpcFallbackUrls. Each of these is
  // optional so a deploy without any of them still cascades cleanly
  // through the required four (alchemy? -> forno -> ankr -> drpc ->
  // primary).
  PUBLICNODE_RPC_URL: zHttpsUrl.optional(),
  BLOCKSCOUT_RPC_URL: zHttpsUrl.optional(),
  THIRDWEB_RPC_URL: zHttpsUrl.optional(),
  // Escape hatch: comma-separated additional Celo RPC URLs, appended to
  // the tail of the fallback chain. Lets operators plug in a new provider
  // without a code change when the ecosystem shifts. Empty by default.
  EXTRA_CELO_RPC_URLS: z.string().optional(),

  // Swap fallback: consider Uniswap V4 as an alternative quote source for
  // the USDT<->COPm pair. Mento suspends this pair on weekends and Squid
  // returns HTTP 502 during those windows; the Uniswap V4 pool operates
  // 24/7. When true, every USDT<->COPm quote fetches Squid + Uniswap V4 in
  // parallel and returns whichever gives more output. When false, only
  // Squid is queried (current behavior). Shadow log of both quotes is
  // emitted regardless of the flag so we accumulate data before flipping.
  // Non-USDT<->COPm pairs are unaffected regardless of the flag.
  SWAP_FALLBACK_UNISWAP_V4_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),

  // Fase 2 activation flag. When true, /api/swap/quote may return
  // `swapProvider: "uniswap-v4"` with a `permit2` typed-data payload the
  // wallet must sign before POSTing back to /api/swap/build-tx. Independent
  // from SWAP_FALLBACK_UNISWAP_V4_ENABLED (shadow log): a deployment can
  // have shadow ON + active OFF (collect data), or both ON (route real
  // orders). Requires the shadow flag to also be ON as a hard prerequisite
  // (env refinement below rejects active=true + shadow=false at boot).
  // Wallets older than the Fase 2 client release will not understand the
  // new response shape; flip only after the wallet team confirms their
  // release is live. Non-USDT<->COPm pairs are unaffected regardless.
  SWAP_FALLBACK_UNISWAP_V4_ACTIVE: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),

  // Swap provider chain (Squid -> Uniswap V4/V3 -> Mento). When true, every
  // quote is checked against the per-provider contract allowlist (fail
  // closed), Uniswap V3 serves pairs Squid could not, and the response and
  // error bodies gain the chain fields. Off = today's wire shape.
  SWAP_CHAIN_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),

  // HMAC key for the token that ties the two steps of a Pesos purchase
  // together. Missing or under 32 bytes = two steps are not offered.
  SWAP_TWO_STEP_SECRET: z.string().optional(),

  // Upstream providers (optional; routes 503 when their feature is hit
  // without the corresponding key)
  COINMARKETCAP_API_KEY: z.string().optional(),
  // CoinGecko Demo API key. Header `x-cg-demo-api-key` against
  // api.coingecko.com/api/v3. 30 req/min, 10k/mo on free tier. Consumed
  // as the second tier of the token-price waterfall (after CMC, before
  // DIA + on-chain fallbacks). See src/lib/priceProviders.ts.
  COINGECKO_API_KEY: z.string().optional(),
  // No longer read: the Allbridge token-info API is not called since its
  // Celo pool closed. Kept so existing env files still parse.
  ALLBRIDGE_API_KEY: z.string().optional(),
  // Fase 3 token-prices proxy. When true, /api/tokens/info returns a
  // response shaped like Valora's legacy getTokensInfoWithPrices with
  // priceUsd filled from the multi-provider waterfall in
  // src/lib/priceProviders.ts. Wallet-side Statsig gate
  // `use_tucop_backend_tokens_info` controls whether the mobile app
  // routes here vs. the legacy Valora URL. Default false: endpoint is
  // still callable (defense in depth) but the wallet does not use it.
  TOKENS_INFO_ENDPOINT_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
  // Absolute base URL used to build wallet-visible asset URLs (e.g. token
  // logos served from /tokens/*.png). MUST be set in Railway prod to the
  // public backend origin. If unset, /api/tokens/info responses omit
  // `imageUrl` for every token; wallet is defensive to missing imageUrl.
  PUBLIC_BASE_URL: zHttpsUrl.optional(),
  BLOCKSCOUT_API_KEY: z.string().optional(),
  BLOCKSCOUT_BASE_URL: zHttpsUrl.optional(),
  BLOCKSCOUT_ALLOWED_HOSTS: z.string().optional().default(''),
  SQUID_INTEGRATOR_ID: z.string().optional(),

  // Squid integrator fee (aka collectFees per Squid docs). Kill switch is off
  // by default; when flipped to true in Railway env, every /api/swap/quote
  // proxy request adds a collectFees block that instructs Squid to deduct
  // the configured percentage from the output token and route it on-chain
  // to the configured recipient address. Address + percentage are REQUIRED
  // when the flag is on (validated in the cross-field block below). Kept
  // as env so we can flip on / off / rotate recipient / retune percentage
  // via a Railway env-var change. Railway auto-triggers a rolling redeploy
  // on env change (~2-5 min, zero downtime); the new container boots with
  // the new value. No code release needed, but the running process is
  // NOT hot-reloaded in place. Range on percentage matches Squid's contract
  // (0 < feeValue <= 100); percentages above ~1% are unusual for consumer
  // swaps but we do not clamp defensively so the operator can dial it if
  // Squid ever supports higher tiers.
  ENABLE_SQUID_INTEGRATOR_FEES: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
  SQUID_INTEGRATOR_FEE_ADDRESS: zHexAddress.optional(),
  SQUID_INTEGRATOR_FEE_PERCENTAGE: z.coerce.number().gt(0).lte(100).optional(),

  // WRI relay
  WRI_RELAY_PK: zHexBytes32.optional(),
  WRI_RELAY_MIN_CELO_BALANCE: z.coerce.bigint().optional(),
  // Secondary threshold: below this the Sentry alert level escalates
  // from warning to error so on-call paging can differentiate the two.
  // Must stay strictly below WRI_RELAY_MIN_CELO_BALANCE (a request
  // hitting the critical band has already been blocked by the min gate).
  WRI_RELAY_CRITICAL_CELO_BALANCE: z.coerce.bigint().optional(),
  WRI_RELAY_MAX_GAS: z.coerce.bigint().optional(),
  WRI_RELAY_PER_IP_LIMIT: zPositiveInt.optional().default(20),
  WRI_RELAY_GLOBAL_LIMIT: zPositiveInt.optional().default(60),
  // Kill switch (default off). lib/batchExecutor re-reads it on every request.
  WRI_DELEGATE_RELAY_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
  // Executor new delegations go to. Unset = the relay delegates nobody.
  WRI_BATCH_EXECUTOR_ADDRESS: zHexAddress.optional(),
  WRI_ACTIVATIONS_PER_IP_DAY: zPositiveInt.optional().default(10),
  WRI_ACTIVATIONS_PER_DEVICE_DAY: zPositiveInt.optional().default(3),
  WRI_ACTIVATIONS_PER_HOUR: zPositiveInt.optional().default(20),
  WRI_ACTIVATIONS_DAILY_BUDGET_WEI: z.coerce.bigint().nonnegative().optional().default(1_000_000_000_000_000_000n),
  WRI_ACTIVATIONS_MIN_USD: z.coerce.number().nonnegative().optional().default(5),
  // Below this the relay still pays but asks for a top-up.
  WRI_RELAY_LOW_CELO_BALANCE: z.coerce.bigint().optional(),

  // WRI fee-adapter bootstrap (Track C dollarsSpend chicken-and-egg fix).
  // Kill switch (default off) and per-token adapter contract addresses.
  // When _ENABLED=true, the endpoint reads adapter addresses for whichever
  // tokens are configured; missing addresses are silently skipped.
  WRI_FEE_BOOTSTRAP_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
  WRI_FEE_ADAPTER_USDC: zHexAddress.optional(),
  WRI_FEE_ADAPTER_USDT: zHexAddress.optional(),

  // CORS
  CORS_WRITE_ALLOWED_ORIGINS: z.string().optional().default(''),

  // Observability
  SENTRY_DSN: z.string().url().optional(),
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).optional(),
  // Root spans that are not part of an HTTP request (indexer RPC calls).
  SENTRY_RPC_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).optional(),
  SENTRY_TIMEOUT_SAMPLE_RATE: z.coerce.number().min(0).max(1).optional(),
  GIT_SHA: z.string().optional(),
  RAILWAY_GIT_COMMIT_SHA: z.string().optional(),
  RAILWAY_ENVIRONMENT: z.string().optional(),
  DEPLOY_TARGET: z.enum(['railway', 'vps']).optional(),
  // Statsig server-side SDK secret. When unset the backend Statsig
  // client is a no-op (dev / local runs). Required for backend
  // `logEvent` (business event stream) + `checkGate` (kill switches)
  // to actually reach Statsig cloud. Loaded via the
  // tucop-finance-statsig-loader.zsh chpwd hook on the user's laptop;
  // set explicitly in Railway env for prod.
  STATSIG_SERVER_SECRET: z.string().optional(),

  // Indexer enable flags
  INDEXER_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
  NEERU_INDEXER_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
  NEERU_INDEXER_INTERVAL_MS: zPositiveInt.optional().default(30_000),
  NEERU_INDEXER_ERROR_BACKOFF_MS: zPositiveInt
    .optional()
    .default(5 * 60 * 1000),
  NEERU_INDEXER_MAX_BLOCKS_PER_BATCH: z.coerce
    .bigint()
    .optional()
    .default(5_000n),

  // Transactions indexer (cross-wallet tx feed) - tunables for the
  // tip-following loop. Same units as the neeru indexer counterparts:
  // POLL_INTERVAL_MS = sleep between ticks, MAX_BLOCKS_PER_TICK = upper
  // bound on the cursor advance per iteration.
  INDEXER_POLL_INTERVAL_MS: zPositiveInt.optional().default(5_000),
  INDEXER_MAX_BLOCKS_PER_TICK: zPositiveInt.optional().default(200),
  // Trail N blocks behind the reported head to survive cross-provider
  // skew: getBlockNumber may land on a different provider than getLogs
  // via the fallback chain, and providers are not perfectly synced. The
  // default 1 covers the observed ~1-block skew; bump if the head-lag
  // 400 reappears in prod (Sentry classifier tags `other`).
  INDEXER_HEAD_LAG_BUFFER_BLOCKS: zPositiveInt.optional().default(1),
  // Comma-separated Celo contract addresses passed as the `address` filter
  // to eth_getLogs during the tick loop's log-first pre-filter. Narrows
  // the query to logs emitted by known token contracts + integrated
  // dApps. REQUIRED by strict public endpoints - celo.publicnode.com
  // rejects unfiltered getLogs with "Please specify an address". Empty
  // when unset (some endpoints tolerate no filter, publicnode falls back
  // to the next RPC in the chain). Default set in Railway prod covers
  // USDT/USDC/USDm/COPm/XAUt0/USAT + CELO wrapper + Neeru + Timelock.
  TX_INDEXER_LOG_CONTRACT_ADDRESSES: z.string().optional(),
  // Historical backfill depth on first POST /api/transactions/watch. Default
  // 10_000 blocks (~14 h on Celo's 5 s blocks). Set to 0 to disable backfill.
  TX_INDEXER_BACKFILL_BLOCKS: zPositiveInt.optional().default(10_000),

  // Adaptive pacing for the backfill scan. `CHUNK_DELAY_MS` is the baseline
  // sleep between eth_getLogs chunks; on a 429/1015 (or any transient RPC
  // error the fallback executor bubbles up), the current delay doubles up
  // to `MAX_DELAY_MS` and decays back down on success. Defaults tuned for
  // Forno's Cloudflare bucket (~200 req/min sustained per source IP).
  TX_INDEXER_BACKFILL_CHUNK_DELAY_MS: zPositiveInt.optional().default(150),
  TX_INDEXER_BACKFILL_MAX_DELAY_MS: zPositiveInt.optional().default(5_000),
  // Kill switch for the backfill loop specifically. When false, /watch
  // still registers the address (the forward-tracking worker will pick
  // it up) but no historical backfill runs. Set to disable during
  // maintenance without affecting the live feed.
  TX_INDEXER_BACKFILL_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((v) => v !== 'false'),

  // Kill switches for /api/transactions/feed and /watch. Evaluated per
  // handler invocation (not memoised at module load) so a Railway env
  // change auto-triggers a rolling redeploy (~2-5 min, zero downtime)
  // and the new container boots with the flipped value; the running
  // process itself is NOT hot-reloaded in place. Default true. Set to
  // the literal string "false" to gate
  // the route to 503. Added 2026-07-05 in response to the shape-bug rollback
  // during the WRI_TX_FEED_TUCOP_V1 rollout so backend has a same-second pause
  // path independent of the wallet's Statsig gate.
  TX_FEED_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((v) => v !== 'false'),
  TX_WATCH_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((v) => v !== 'false'),

  // Cluster N adjacent legacy-sequential Squid multi-swap Dolares -> Pesos
  // transactions into a single aggregated SwapTransaction event when the
  // wallet team's criteria are met (see multiSwapClustering.ts + wallet
  // spec §7 "Multi-swap Dolares clustering"). Default true; set to the
  // literal string "false" to disable via env flip if clustering ever
  // mis-groups user actions. Backwards-compatible when disabled: single-
  // leg events per Squid tx as before. Added 2026-08-28 per wallet team
  // request.
  INDEXER_MULTI_SWAP_GROUPING_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((v) => v !== 'false'),

  // TuCOPRamp pass-through proxy (2026-08-30 wallet request). The proxy
  // route lives at `/api/tucopramp/p2p/*` and forwards to
  // `${TUCOPRAMP_UPSTREAM_URL}/p2p/*` (stripping the /api/tucopramp
  // prefix), preserving the wallet-signed body byte-for-byte and
  // injecting the consumer key via `X-TuCOPRamp-Key` server-side so
  // the wallet never holds the secret. TuCOPRamp has a single
  // deployment today (no staging/prod split); when a separate staging
  // deployment materialises, a second env pair gets added here.
  // Kill switch `TUCOPRAMP_PROXY_ENABLED` disables the proxy (returns
  // 503 { code: "proxy_disabled" }). Toggling the env var in Railway
  // auto-triggers a rolling redeploy (~2-5 min, zero downtime); the
  // new container boots with the new value. Not an in-process hot
  // swap (env is cached at boot via parseEnv() in this file).
  //
  // See `src/routes/tucopramp-proxy.ts` for the request-shape contract
  // and the wallet-consumer-spec.md "TuCOPRamp proxy" section for the
  // wire behavior.
  TUCOPRAMP_PROXY_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
  TUCOPRAMP_UPSTREAM_URL: zHttpsUrl.optional(),
  TUCOPRAMP_CONSUMER_KEY_PROD: z.string().optional(),
  // Read-only key for GET /events (replay). Unset: the consumer key is used.
  TUCOPRAMP_EVENTS_KEY: z.string().optional(),
  // Every 15 min, reads the event feed for pay operations still open after
  // 45 min and applies the notices we missed. Needs TUCOPRAMP_EVENTS_KEY (the
  // consumer key is never used for it). Re-read each run.
  TUCOPRAMP_PAY_SWEEP_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),

  // Signing secret for the inbound TuCOPRamp webhook receiver
  // (`POST /api/tucopramp/webhooks/p2p`). Issued by the TuCOPRamp console
  // when the endpoint is registered under the `p2p` notice category, in the
  // Standard Webhooks `whsec_<base64>` form. Optional here only so the rest
  // of the service boots without it: the route answers 503 while it is unset,
  // which keeps TuCOPRamp retrying rather than silently dropping events.
  // Never logged, never sent to Sentry.
  TUCOPRAMP_WEBHOOK_SECRET_P2P: z.string().optional(),

  // Same as above for the Direct, party and P2P notices sent to
  // `POST /api/tucopramp/webhooks/direct` (per-client limit accounting).
  TUCOPRAMP_WEBHOOK_SECRET_DIRECT: z.string().optional(),

  // Per-client levels and limits enforced in the TuCOPRamp proxy, on top of
  // the integrator tier TuCOPRamp enforces. Off by default: the proxy behaves
  // exactly as before until this is "true". Needs DATABASE_URL and
  // RAMP_CLIENT_KEY_SECRET (refined below).
  RAMP_CLIENT_LIMITS_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
  // HMAC key for the client id derived from a P2P document. The document
  // itself is never stored; rotating this value resets every P2P client.
  RAMP_CLIENT_KEY_SECRET: z.string().min(32).optional(),
  // JSON override of the default levels (src/tucopramp-limits/config.ts).
  // Validated at first use; an invalid value fails closed with 503.
  RAMP_CLIENT_LEVELS_JSON: z.string().optional(),

  // Device attestation in front of the ramp proxy (src/device-attestation).
  // monitor counts what enforce would refuse but never blocks; enforce refuses
  // a call without a valid session. Only set enforce on the owner's word.
  DEVICE_ATTESTATION_MODE: z.enum(['off', 'monitor', 'enforce']).optional().default('off'),
  DEVICE_SESSION_SECRET: z.string().min(32).optional(),
  // Edge proxy that sets X-Edge-Request-Id: comma list of hostnames or IPs.
  // Unset = the header is never trusted.
  EDGE_PROXY_HOST: z.string().optional(),
  // Local DB-IP Lite (or MaxMind) files for country and network in logs.
  // Missing or unreadable = "unknown"; nothing is ever looked up outside.
  RAMP_GEO_COUNTRY_MMDB: z.string().optional(),
  RAMP_GEO_ASN_MMDB: z.string().optional(),
  // Google Cloud service account key, JSON. Never logged.
  PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON: z.string().optional(),
  DEVICE_ATTESTATION_ANDROID_PACKAGE: z.string().min(1).optional(),
  // Apple team id, a period, bundle id.
  DEVICE_ATTESTATION_APPLE_APP_ID: z.string().min(1).optional(),
  // Accepts builds run from Xcode. Never in production.
  DEVICE_ATTESTATION_APPLE_DEVELOPMENT: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),

  // Shared secret gating the admin endpoints (currently just
  // POST /api/admin/reset-backfill). REQUIRED for those routes to
  // respond; leaving it unset gates the route to 503 so a leaked
  // production URL cannot force expensive re-scans without the token.
  // Sent as `Authorization: Bearer <TX_ADMIN_TOKEN>` in the request
  // header. Constant-time compared so timing does not leak the value.
  TX_ADMIN_TOKEN: z.string().optional(),
  METRICS_TOKEN: z.string().optional(),

  // Neeru contract (REQUIRED if NEERU_INDEXER_ENABLED=true; refined below)
  NEERU_INDEXER_GENESIS_BLOCK: z.coerce.bigint().optional(),
  NEERU_CONTRACT_ADDRESS: zHexAddress.optional(),
  NEERU_EVENT_A_TOPIC0: zHexBytes32.optional(),
  NEERU_EVENT_B_TOPIC0: zHexBytes32.optional(),
  NEERU_EVENT_C_TOPIC0: zHexBytes32.optional(),
  NEERU_EVENT_D_TOPIC0: zHexBytes32.optional(),
  NEERU_FN_A: zFnName.optional(),
  NEERU_FN_B: zFnName.optional(),
  NEERU_FN_C: zFnName.optional(),
  NEERU_FN_D: zFnName.optional(),
  NEERU_FN_E: zFnName.optional(),
  NEERU_FN_F: zFnName.optional(),
  NEERU_FN_G: zFnName.optional(),
  NEERU_FN_H: zFnName.optional(),
  NEERU_FN_I: zFnName.optional(),
  NEERU_FN_J: zFnName.optional(),

  // Neeru hooks-api / wallet surfaces (optional)
  NEERU_DEPOSIT_TOKEN_ADDRESS: zHexAddress.optional(),
  NEERU_CATEGORY_IMAGE_URL_TEMPLATE: z.string().optional().default(''),
  NEERU_MANAGE_URL: z.string().optional().default(''),
  NEERU_TERMS_URL: z.string().optional().default(''),
  NEERU_CONTRACT_CREATED_AT_ISO: z.string().datetime().optional(),
  NEERU_FREE_WINDOW_SECS: zPositiveInt.optional(),
  // Topic0 surfaced by GET /api/meta/contracts/neeru so the wallet
  // stops hardcoding it locally. Distinct from the four indexer
  // NEERU_EVENT_*_TOPIC0 vars. Optional: endpoint returns events: {}
  // when unset.
  NEERU_DEPOSIT_EVENT_TOPIC0: zHexBytes32.optional(),
  // Free-text version tag surfaced by GET /api/meta/contracts/neeru so
  // the wallet can detect proxy upgrades without polling on chain.
  NEERU_CONTRACT_VERSION: z.string().optional(),
  // Fallback category count for when the on-chain count read is not
  // available (NEERU_FN_H unset, or the read fails). See
  // src/hooks-api/neeru/positions.ts::resolveCategoryCount.
  // Documented in the wallet-consumer-spec.md kill-switch table because
  // a Neeru catalogue 502 is wallet-visible when both signals are absent
  // (fail-closed).
  NEERU_CATEGORY_COUNT: z.coerce.number().int().min(1).optional(),

  // Timelock monitor. Watches the admin Timelock that guards the Neeru fund
  // proxy for schedule / execute / cancel events targeting the proxy address.
  // Disabled by default; when NEERU_TIMELOCK_ENABLED=true the same required
  // set as the Neeru indexer applies (DATABASE_URL etc) plus the Timelock
  // config below.
  NEERU_TIMELOCK_ENABLED: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v === 'true'),
  NEERU_TIMELOCK_ADDRESS: zHexAddress.optional(),
  NEERU_TIMELOCK_GENESIS_BLOCK: z.coerce.bigint().optional(),
  NEERU_TIMELOCK_INTERVAL_MS: zPositiveInt.optional().default(30_000),
  NEERU_TIMELOCK_ERROR_BACKOFF_MS: zPositiveInt.optional().default(5 * 60 * 1000),
  NEERU_TIMELOCK_MAX_BLOCKS_PER_BATCH: z.coerce.bigint().optional().default(5_000n),
  NEERU_TIMELOCK_EVENT_SCHEDULED_TOPIC0: zHexBytes32.optional(),
  NEERU_TIMELOCK_EVENT_EXECUTED_TOPIC0: zHexBytes32.optional(),
  NEERU_TIMELOCK_EVENT_CANCELLED_TOPIC0: zHexBytes32.optional(),
})

export type Env = z.infer<typeof envSchema>

let cachedEnv: Env | null = null

// Parse + validate process.env once. Returns the cached value on subsequent
// calls. Throws z.ZodError with a multi-issue message if validation fails -
// the caller (server.ts) is expected to catch it, log, and exit non-zero.
export function parseEnv(): Env {
  if (cachedEnv) return cachedEnv
  const result = envSchema.safeParse(process.env)
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('\n  ')
    throw new Error(`env validation failed:\n  ${issues}`)
  }
  // Cross-field invariants. Indexers need DB + Neeru-specific vars when on.
  const e = result.data
  if (e.NEERU_INDEXER_ENABLED) {
    const missing: string[] = []
    if (!e.DATABASE_URL || e.DATABASE_URL === 'disabled') missing.push('DATABASE_URL')
    if (e.NEERU_INDEXER_GENESIS_BLOCK == null) missing.push('NEERU_INDEXER_GENESIS_BLOCK')
    if (!e.NEERU_CONTRACT_ADDRESS) missing.push('NEERU_CONTRACT_ADDRESS')
    for (const t of [
      'NEERU_EVENT_A_TOPIC0',
      'NEERU_EVENT_B_TOPIC0',
      'NEERU_EVENT_C_TOPIC0',
      'NEERU_EVENT_D_TOPIC0',
      'NEERU_FN_A',
    ] as const) {
      if (!e[t]) missing.push(t)
    }
    if (missing.length > 0) {
      throw new Error(
        `NEERU_INDEXER_ENABLED=true but these required vars are missing: ${missing.join(', ')}`,
      )
    }
  }
  if (e.INDEXER_ENABLED) {
    if (!e.DATABASE_URL || e.DATABASE_URL === 'disabled') {
      throw new Error('INDEXER_ENABLED=true but DATABASE_URL is missing or set to "disabled"')
    }
  }
  if (e.ENABLE_SQUID_INTEGRATOR_FEES) {
    const missing: string[] = []
    if (!e.SQUID_INTEGRATOR_FEE_ADDRESS) missing.push('SQUID_INTEGRATOR_FEE_ADDRESS')
    if (e.SQUID_INTEGRATOR_FEE_PERCENTAGE == null) missing.push('SQUID_INTEGRATOR_FEE_PERCENTAGE')
    if (missing.length > 0) {
      throw new Error(
        `ENABLE_SQUID_INTEGRATOR_FEES=true but these required vars are missing: ${missing.join(', ')}. ` +
          `Set both in Railway env before flipping the flag.`,
      )
    }
  }
  if (e.SWAP_FALLBACK_UNISWAP_V4_ACTIVE && !e.SWAP_FALLBACK_UNISWAP_V4_ENABLED) {
    throw new Error(
      'SWAP_FALLBACK_UNISWAP_V4_ACTIVE=true requires SWAP_FALLBACK_UNISWAP_V4_ENABLED=true. ' +
        'Turn the shadow log on before routing real orders through Uniswap.',
    )
  }
  if (e.NEERU_TIMELOCK_ENABLED) {
    const missing: string[] = []
    if (!e.DATABASE_URL || e.DATABASE_URL === 'disabled') missing.push('DATABASE_URL')
    if (!e.NEERU_TIMELOCK_ADDRESS) missing.push('NEERU_TIMELOCK_ADDRESS')
    if (e.NEERU_TIMELOCK_GENESIS_BLOCK == null) missing.push('NEERU_TIMELOCK_GENESIS_BLOCK')
    if (!e.NEERU_CONTRACT_ADDRESS) missing.push('NEERU_CONTRACT_ADDRESS')
    for (const t of [
      'NEERU_TIMELOCK_EVENT_SCHEDULED_TOPIC0',
      'NEERU_TIMELOCK_EVENT_EXECUTED_TOPIC0',
      'NEERU_TIMELOCK_EVENT_CANCELLED_TOPIC0',
    ] as const) {
      if (!e[t]) missing.push(t)
    }
    if (missing.length > 0) {
      throw new Error(
        `NEERU_TIMELOCK_ENABLED=true but these required vars are missing: ${missing.join(', ')}`,
      )
    }
  }
  if (e.RAMP_CLIENT_LIMITS_ENABLED) {
    const missing: string[] = []
    if (!e.DATABASE_URL || e.DATABASE_URL === 'disabled') missing.push('DATABASE_URL')
    if (!e.RAMP_CLIENT_KEY_SECRET) missing.push('RAMP_CLIENT_KEY_SECRET')
    if (missing.length > 0) {
      throw new Error(
        `RAMP_CLIENT_LIMITS_ENABLED=true but these required vars are missing: ${missing.join(', ')}`,
      )
    }
  }
  if (e.DEVICE_ATTESTATION_MODE === 'enforce') {
    const missing = (
      [
        'DATABASE_URL',
        'DEVICE_SESSION_SECRET',
        'PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON',
        'DEVICE_ATTESTATION_ANDROID_PACKAGE',
        'DEVICE_ATTESTATION_APPLE_APP_ID',
      ] as const
    ).filter((name) => !e[name] || e[name] === 'disabled')
    if (missing.length > 0) {
      throw new Error(`DEVICE_ATTESTATION_MODE=enforce but these required vars are missing: ${missing.join(', ')}`)
    }
  }
  if (e.NODE_ENV === 'production' && !e.PII_HASH_SALT) {
    throw new Error('PII_HASH_SALT is required when NODE_ENV=production')
  }
  cachedEnv = e
  return e
}

const sentryEnvSchema = envSchema.pick({
  NODE_ENV: true,
  SENTRY_DSN: true,
  SENTRY_TRACES_SAMPLE_RATE: true,
  SENTRY_RPC_TRACES_SAMPLE_RATE: true,
  SENTRY_TIMEOUT_SAMPLE_RATE: true,
  GIT_SHA: true,
  RAILWAY_GIT_COMMIT_SHA: true,
  RAILWAY_ENVIRONMENT: true,
  DEPLOY_TARGET: true,
})

export type SentryEnv = z.infer<typeof sentryEnvSchema>

// Sentry initialises before parseEnv() runs at boot, so it validates only its
// own subset and must never throw: a bad value disables Sentry, and the full
// parseEnv() then fails the boot with the detailed message.
export function readSentryEnv(source: NodeJS.ProcessEnv = process.env): SentryEnv {
  const result = sentryEnvSchema.safeParse(source)
  if (result.success) return result.data
  log.warn('sentry env invalid; Sentry disabled')
  return { NODE_ENV: source.NODE_ENV ?? 'development' }
}

// Test-only escape hatch.
export function _resetParsedEnvForTests(): void {
  cachedEnv = null
}

// Lazy proxy: `env.X` reads invoke parseEnv() on first access. Consumers
// don't have to call parseEnv() explicitly; server.ts does that at boot to
// surface errors early.
export const env: Env = new Proxy({} as Env, {
  get(_target, prop: string) {
    return (parseEnv() as unknown as Record<string, unknown>)[prop]
  },
})
