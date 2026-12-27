import {
  type MulticallParameters,
  type MulticallReturnType,
  type PublicClient,
  type ReadContractParameters,
  type ReadContractReturnType,
  type Abi,
  type ContractFunctionName,
  type ContractFunctionArgs,
} from 'viem'
import {
  createCeloPublicClient,
  getAlchemyRpcUrl,
  getAnkrRpcUrl,
  getBlockscoutRpcUrl,
  getDrpcRpcUrl,
  getExtraRpcUrls,
  getFornoUrl,
  getPrimaryRpcUrl,
  getPublicnodeRpcUrl,
  getThirdwebRpcUrl,
} from '../lib/celoClient'
import { createLogger } from '../lib/logger'
import { redactUrl, scrubString } from '../lib/redact'

const log = createLogger('neeru-indexer:rpc')

// Fallback chain order: primary -> Forno -> Ankr -> dRPC. URLs resolve
// through lib/celoClient getters, which read from the cached env schema
// (parseEnv() populates cachedEnv on the first access at boot). A Railway
// env override auto-triggers a rolling redeploy so the new container boots
// with the new URLs; the running process is NOT hot-reloaded in place.

// Skip window is applied to EVERY endpoint (was primary-only before
// 2026-08-08). After N consecutive failures on any endpoint, we skip it
// for M ms so requests stop paying the roundtrip cost when we know it
// is failing. Matches the pattern already in src/lib/celoRpcFallback.ts.
export const ENDPOINT_SKIP_AFTER_FAILURES = 3
export const ENDPOINT_SKIP_DURATION_MS = 5 * 60 * 1000

// Backwards-compat aliases for tests that still import the primary-only
// names. Same values; safe to remove once no external consumer imports them.
export const PRIMARY_SKIP_AFTER_FAILURES = ENDPOINT_SKIP_AFTER_FAILURES
export const PRIMARY_SKIP_DURATION_MS = ENDPOINT_SKIP_DURATION_MS

export interface NeeruGetLogsArgs {
  address: `0x${string}`
  topics: ReadonlyArray<ReadonlyArray<`0x${string}`> | `0x${string}` | null>
  fromBlock: bigint
  toBlock: bigint
}

export interface NeeruLog {
  address: string
  blockNumber: bigint
  blockHash: string | null
  transactionHash: string | null
  transactionIndex: number | null
  logIndex: number | null
  topics: ReadonlyArray<string>
  data: string
  removed: boolean
}

export interface NeeruBlockSummary {
  number: bigint
  timestamp: bigint
}

export interface NeeruCallArgs {
  from: `0x${string}`
  to: `0x${string}`
  data: `0x${string}`
}

export type NeeruCallOutcome =
  | { status: 'ok'; data: `0x${string}` }
  | { status: 'revert'; revertData: `0x${string}` | null }

export interface NeeruIndexerRpcClient {
  getBlockNumber(): Promise<bigint>
  getBlock(args: { blockNumber: bigint }): Promise<NeeruBlockSummary>
  getLogs(args: NeeruGetLogsArgs): Promise<ReadonlyArray<NeeruLog>>
  multicall<
    const contracts extends readonly unknown[],
    allowFailure extends boolean = true,
  >(
    args: MulticallParameters<contracts, allowFailure>,
  ): Promise<MulticallReturnType<contracts, allowFailure>>
  readContract<
    const abi extends Abi | readonly unknown[],
    functionName extends ContractFunctionName<abi, 'pure' | 'view'>,
    const args extends ContractFunctionArgs<abi, 'pure' | 'view', functionName>,
  >(
    parameters: ReadContractParameters<abi, functionName, args>,
  ): Promise<ReadContractReturnType<abi, functionName, args>>
  // Raw eth_call that surfaces contract-level reverts as `{status:'revert', revertData}`
  // instead of throwing. RPC / network failures still throw (via withFallback).
  // Used by hooks-api to simulate mutating shortcut txs before returning
  // calldata to the wallet, so the wallet does not pay gas for a tx that will
  // revert with a known custom error.
  call(args: NeeruCallArgs): Promise<NeeruCallOutcome>
}

type EndpointName =
  | 'publicnode'
  | 'alchemy'
  | 'forno'
  | 'blockscout'
  | 'thirdweb'
  | 'ankr'
  | 'drpc'
  | 'primary'
  | `extra-${number}`

interface Endpoint {
  name: EndpointName
  url: string
  client: PublicClient
}

interface EndpointState {
  consecutiveFailures: number
  skipUntilMs: number | null
}

function makeClient(url: string): PublicClient {
  return createCeloPublicClient({ url })
}

export interface CreateNeeruRpcOptions {
  endpoints?: {
    publicnode?: PublicClient
    alchemy?: PublicClient
    forno?: PublicClient
    blockscout?: PublicClient
    thirdweb?: PublicClient
    ankr?: PublicClient
    drpc?: PublicClient
    primary?: PublicClient
  }
  now?: () => number
}

// Process-wide singleton shared by ALL request-serving code (the 3 Neeru
// route handlers + the warmup tick). Every `createNeeruRpc()` call builds a
// brand-new viem client whose http transport owns its own HTTP agent + TCP
// connection pool, so two clients cannot share warm sockets. Before this
// singleton the warmup kept one client warm while each route lazily built
// its own on first request, meaning the wallet always paid the cold TLS
// reconnect on the first hit after an idle window (measured 20.6s on
// 2026-08-04 after the warmup shipped). Workers (neeru-indexer / timelock)
// keep their own clients since they tick continuously and are always warm.
let sharedRpcClient: NeeruIndexerRpcClient | null = null

export function getSharedNeeruRpc(): NeeruIndexerRpcClient {
  if (!sharedRpcClient) sharedRpcClient = createNeeruRpc()
  return sharedRpcClient
}

export function _setSharedNeeruRpcForTests(
  client: NeeruIndexerRpcClient | null,
): void {
  sharedRpcClient = client
}

export function createNeeruRpc(
  options: CreateNeeruRpcOptions = {},
): NeeruIndexerRpcClient {
  const now = options.now ?? (() => Date.now())

  const primaryUrl = getPrimaryRpcUrl()
  const fornoUrl = getFornoUrl()
  const ankrUrl = getAnkrRpcUrl()
  const drpcUrl = getDrpcRpcUrl()
  const alchemyUrl = getAlchemyRpcUrl()
  const publicnodeUrl = getPublicnodeRpcUrl()
  const blockscoutUrl = getBlockscoutRpcUrl()
  const thirdwebUrl = getThirdwebRpcUrl()
  const extraUrls = getExtraRpcUrls()

  // Order matches `getCeloRpcFallbackUrls()` (single source of truth in
  // `src/lib/celoClient.ts`) so a Railway env addition propagates uniformly
  // to the tx-indexer, allbridge, /ready probe, AND this Neeru indexer
  // instead of drifting across bespoke lists. See that docstring for the
  // order rationale (publicnode-first, alchemy-second, ...).
  //
  // Test-injected clients via `options.endpoints.<name>` still override the
  // corresponding position when present, so existing rpc.test.ts fixtures
  // continue to work unchanged.
  const endpoints: Endpoint[] = []
  const pushIf = (
    name: EndpointName,
    url: string | undefined,
    override?: PublicClient,
  ): void => {
    if (!url && !override) return
    endpoints.push({
      name,
      url: url ?? '',
      client: override ?? makeClient(url!),
    })
  }
  pushIf('publicnode', publicnodeUrl, options.endpoints?.publicnode)
  pushIf('alchemy', alchemyUrl, options.endpoints?.alchemy)
  pushIf('forno', fornoUrl, options.endpoints?.forno)
  pushIf('blockscout', blockscoutUrl, options.endpoints?.blockscout)
  pushIf('thirdweb', thirdwebUrl, options.endpoints?.thirdweb)
  pushIf('ankr', ankrUrl, options.endpoints?.ankr)
  pushIf('drpc', drpcUrl, options.endpoints?.drpc)
  pushIf('primary', primaryUrl, options.endpoints?.primary)
  extraUrls.forEach((url, i) => {
    pushIf(`extra-${i}` as EndpointName, url)
  })

  // Per-endpoint skip state. When any endpoint fails N times in a row it
  // gets skipped for M ms so subsequent requests stop paying the roundtrip
  // cost. Recovers naturally: after the skip window elapses the next
  // request re-tries the endpoint; a success resets the counter, a fresh
  // failure re-skips it. Same pattern as src/lib/celoRpcFallback.ts.
  //
  // Before 2026-08-08 this was primary-only, which meant Alchemy at
  // position 0 (when rate-limited) would be re-attempted on every request
  // wasting ~100-500ms per call. Extending to every endpoint fixes that
  // pattern uniformly.
  const endpointState = new Map<EndpointName, EndpointState>(
    endpoints.map((e) => [e.name, { consecutiveFailures: 0, skipUntilMs: null }]),
  )

  function isSkipped(name: EndpointName): boolean {
    const s = endpointState.get(name)
    if (!s || s.skipUntilMs == null) return false
    if (now() >= s.skipUntilMs) {
      s.skipUntilMs = null
      s.consecutiveFailures = 0
      return false
    }
    return true
  }

  function recordFailure(endpoint: Endpoint): void {
    const s = endpointState.get(endpoint.name)
    if (!s) return
    s.consecutiveFailures += 1
    if (s.consecutiveFailures >= ENDPOINT_SKIP_AFTER_FAILURES) {
      s.skipUntilMs = now() + ENDPOINT_SKIP_DURATION_MS
      log.warn(
        `RPC endpoint '${endpoint.name}' (${redactUrl(endpoint.url)}) skipped for ${ENDPOINT_SKIP_DURATION_MS}ms after ${s.consecutiveFailures} consecutive failures`,
      )
    }
  }

  function recordSuccess(name: EndpointName): void {
    const s = endpointState.get(name)
    if (!s) return
    s.consecutiveFailures = 0
    s.skipUntilMs = null
  }

  async function withFallback<T>(
    label: string,
    invoke: (client: PublicClient) => Promise<T>,
  ): Promise<T> {
    const errors: Array<{ endpoint: string; error: string }> = []
    // Blockscout's eth-rpc answers eth_getLogs with a Cloudflare challenge
    // page; its failures there would also skip it for every other method.
    const noLogs = label === 'getLogs' && endpoints.some((e) => e.name !== 'blockscout')
    for (const endpoint of endpoints) {
      if (noLogs && endpoint.name === 'blockscout') continue
      if (isSkipped(endpoint.name)) continue
      try {
        const result = await invoke(endpoint.client)
        recordSuccess(endpoint.name)
        return result
      } catch (err) {
        const message = scrubString(err instanceof Error ? err.message : String(err))
        const safeUrl = redactUrl(endpoint.url)
        errors.push({ endpoint: safeUrl, error: message })
        recordFailure(endpoint)
        log.warn(
          `RPC ${label} failed on ${endpoint.name} (${safeUrl}): ${message} - falling back`,
        )
      }
    }
    const summary = errors
      .map((e) => `${e.endpoint}: ${e.error}`)
      .join(' | ')
    throw new Error(`all Neeru RPC endpoints failed for ${label} - ${summary}`)
  }

  return {
    async getBlockNumber(): Promise<bigint> {
      // Sanity-check the return value before handing it to the worker.
      // A silently-degraded RPC (observed 2026-08-03 on the previous
      // "primary" endpoint) can respond HTTP 200 with block=0, which
      // withFallback would otherwise treat as a valid successful result
      // and never cascade. Throwing here turns the bad-data case into an
      // exception the fallback iterator handles like any other RPC error.
      return withFallback('getBlockNumber', async (client) => {
        const block = await client.getBlockNumber()
        if (block <= 0n) {
          throw new Error(
            `RPC returned implausible block number ${block.toString()} - refusing to trust`,
          )
        }
        return block
      })
    },

    async getBlock(args): Promise<NeeruBlockSummary> {
      // Same defensive rationale as getBlockNumber: reject implausible
      // return shapes (block.number = 0 or block.timestamp = 0) so a
      // silently-degraded RPC cascades instead of being trusted.
      return withFallback('getBlock', async (client) => {
        const block = await client.getBlock({
          blockNumber: args.blockNumber,
          includeTransactions: false,
        })
        if (block.number <= 0n || block.timestamp <= 0n) {
          throw new Error(
            `RPC returned implausible block { number: ${block.number.toString()}, timestamp: ${block.timestamp.toString()} } for requested ${args.blockNumber.toString()} - refusing to trust`,
          )
        }
        return { number: block.number, timestamp: block.timestamp }
      })
    },

    async getLogs(args: NeeruGetLogsArgs): Promise<ReadonlyArray<NeeruLog>> {
      return withFallback('getLogs', async (client) => {
        const result = (await client.request({
          method: 'eth_getLogs',
          params: [
            {
              address: args.address,
              topics: args.topics as unknown as `0x${string}`[],
              fromBlock: `0x${args.fromBlock.toString(16)}` as `0x${string}`,
              toBlock: `0x${args.toBlock.toString(16)}` as `0x${string}`,
            },
          ],
        })) as Array<{
          address: string
          blockNumber: string | null
          blockHash: string | null
          transactionHash: string | null
          transactionIndex: string | null
          logIndex: string | null
          topics: string[]
          data: string
          removed?: boolean
        }>

        return result.map<NeeruLog>((entry) => ({
          address: entry.address,
          blockNumber: entry.blockNumber ? BigInt(entry.blockNumber) : 0n,
          blockHash: entry.blockHash,
          transactionHash: entry.transactionHash,
          transactionIndex:
            entry.transactionIndex != null
              ? Number(BigInt(entry.transactionIndex))
              : null,
          logIndex:
            entry.logIndex != null ? Number(BigInt(entry.logIndex)) : null,
          topics: entry.topics,
          data: entry.data,
          removed: entry.removed === true,
        }))
      })
    },

    async multicall(args) {
      return withFallback('multicall', (client) =>
        client.multicall(args as Parameters<PublicClient['multicall']>[0]),
      ) as ReturnType<NeeruIndexerRpcClient['multicall']>
    },

    async readContract(args) {
      return withFallback('readContract', (client) =>
        client.readContract(
          args as Parameters<PublicClient['readContract']>[0],
        ),
      ) as ReturnType<NeeruIndexerRpcClient['readContract']>
    },

    async call(args: NeeruCallArgs): Promise<NeeruCallOutcome> {
      return withFallback('call', async (client): Promise<NeeruCallOutcome> => {
        try {
          const result = await client.call({
            account: args.from,
            to: args.to,
            data: args.data,
          })
          // viem returns { data: '0x' | undefined } on a successful call.
          return { status: 'ok', data: (result.data ?? '0x') as `0x${string}` }
        } catch (err) {
          // Contract-level revert: viem wraps as CallExecutionError with a
          // RawContractError cause carrying `data`. We only shortcut the flow
          // for contract reverts; RPC / network failures rethrow so
          // withFallback rotates to the next endpoint.
          const revertData = extractRevertData(err)
          if (revertData !== undefined) {
            return { status: 'revert', revertData }
          }
          throw err
        }
      })
    },
  } as NeeruIndexerRpcClient
}

// Returns:
//   - a Hex string (possibly '0x' for a reason-less revert) when the error
//     is a contract-level revert, so callers can inspect the 4-byte selector
//   - `null` when the underlying error looks like a revert but has no data
//   - `undefined` when the error is not a contract revert (RPC / network
//     failure); caller should treat as retryable and let withFallback rotate
export function extractRevertData(err: unknown): `0x${string}` | null | undefined {
  // Walk the cause chain looking for a RawContractError (or anything with
  // a `data` property matching viem's shape). We do not import viem's error
  // classes directly because their identity changes across major versions;
  // duck-typing on `.data` is safer.
  let node: unknown = err
  const seen = new Set<unknown>()
  while (node && typeof node === 'object' && !seen.has(node)) {
    seen.add(node)
    const rec = node as { data?: unknown; cause?: unknown; name?: unknown }
    if (typeof rec.data === 'string' && rec.data.startsWith('0x')) {
      return rec.data as `0x${string}`
    }
    if (rec.data && typeof rec.data === 'object') {
      const nested = (rec.data as { data?: unknown }).data
      if (typeof nested === 'string' && nested.startsWith('0x')) {
        return nested as `0x${string}`
      }
    }
    // If it walks like a revert but has no data, tag as null so caller can
    // still treat it as revert-without-selector.
    if (typeof rec.name === 'string' && /revert|contract/i.test(rec.name)) {
      // Continue walking; only return null if we exhaust the chain below.
    }
    node = rec.cause
  }
  // Fallback string match for providers that surface revert only in message.
  if (err instanceof Error && /execution reverted|revert/i.test(err.message)) {
    return null
  }
  return undefined
}
