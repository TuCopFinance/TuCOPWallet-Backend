// Wallet spec: `tasks/specs/wallet-consumer-spec.md` section "Hooks API v2"
// covers every endpoint mounted here (getPositions, getEarnPositions,
// getShortcuts, triggerShortcut). Any wire change (new shortcutId, new
// wallet-facing error code, changed body shape) must update that section
// AND the changelog at the top of the spec.
import { Router, type Request, type Response } from 'express'
import { getDb } from '../lib/db'
import { HEX_ADDRESS_RE } from '../lib/hex'
import { reportUpstreamFailure, setErrorTags } from '../lib/errorReporting'
import { createLogger } from '../lib/logger'
import {
  getPositions as getAllbridgePositions,
  getShortcuts as getAllbridgeShortcuts,
} from '../apps/allbridge'
import { APP_ID as ALLBRIDGE_APP_ID } from '../apps/allbridge/manifest'
import {
  _setSharedNeeruRpcForTests,
  getSharedNeeruRpc,
  type NeeruIndexerRpcClient,
} from '../neeru-indexer/rpc'
import { hooksApiConfigured } from './config'
import { recallLastGood, rememberLastGood, upstreamReason } from './lastGood'
import { mountNeeruDetailRoute } from './neeru/detail-route'
import {
  getNeeruEarnPositions,
  getNeeruHeldPositions,
} from './neeru/positions'
import { NEERU_APP_ID, getNeeruShortcuts } from './neeru/shortcuts'
import { dispatchAllbridge } from './trigger/allbridge'
import { dispatchNeeru } from './trigger/neeru'
import { TriggerUserError } from './trigger-error'
import type {
  EarnPosition,
  NetworkId,
  Position,
  ShortcutDefinition,
} from './neeru/types'

const router = Router()
const log = createLogger('routes:hooks-api')

const SUPPORTED_NETWORKS: ReadonlySet<NetworkId> = new Set(['celo-mainnet'])

// All Neeru request-serving routes + the boot-time warmup MUST share ONE
// rpc client so warmup's socket IS the socket the request will hit. See
// getSharedNeeruRpc() in neeru-indexer/rpc.ts for the rationale.
export function _setNeeruRpcForTests(client: NeeruIndexerRpcClient | null): void {
  _setSharedNeeruRpcForTests(client)
}

function asArray(raw: unknown): string[] {
  if (raw === undefined) return []
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string')
  }
  if (typeof raw === 'string') return [raw]
  return []
}

function parseNetworkIds(raw: unknown): NetworkId[] | null {
  const list = asArray(raw)
  if (list.length === 0) return null
  const out: NetworkId[] = []
  for (const v of list) {
    if (!SUPPORTED_NETWORKS.has(v as NetworkId)) {
      return null
    }
    out.push(v as NetworkId)
  }
  return out
}

function upstreamFailed<T>(
  res: Response,
  provider: 'allbridge' | 'neeru',
  action: 'positions' | 'earn_positions',
  key: string,
  err: unknown,
): T[] | undefined {
  const reason = upstreamReason(err)
  const cached = recallLastGood<T[]>(key)
  log.warn(
    JSON.stringify({
      event: 'positions_upstream_failure',
      provider,
      action,
      reason,
      served_last_good: cached !== undefined,
      detail: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    }),
  )
  setErrorTags(res, { provider, reason })
  reportUpstreamFailure({ feature: 'hooks_api', provider, action, status: reason, err })
  return cached
}

function validateAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (!HEX_ADDRESS_RE.test(raw)) return null
  return raw.toLowerCase()
}

router.get('/hooks-api/getPositions', async (req: Request, res: Response) => {
  const address = validateAddress(req.query.address)
  if (!address) {
    return res.status(400).json({ error: 'invalid address' })
  }

  const networkIdsRaw = req.query.networkIds
  const networkIds =
    networkIdsRaw === undefined
      ? (['celo-mainnet'] as NetworkId[])
      : parseNetworkIds(networkIdsRaw)
  if (networkIds === null) {
    return res.status(400).json({ error: 'invalid networkIds' })
  }

  const db = getDb()
  // Neeru requires a database; Allbridge does not. Mirror the project
  // pattern (transactions feed) that 503s when DB is not configured AND
  // the route's primary source depends on it. Here we soft-fail Neeru
  // and still try Allbridge so the wallet keeps working in dev without
  // a Postgres. Partial failures are flagged in `meta.partialFailure` so
  // the wallet can distinguish "no positions" from "indexer/api down".
  const out: Position[] = []
  const partialFailure: { allbridge?: boolean; neeru?: boolean } = {}

  if (networkIds.includes('celo-mainnet')) {
    try {
      const allbridge = await getAllbridgePositions({
        networkId: 'celo-mainnet',
        address,
      })
      rememberLastGood(`positions|allbridge|${address}`, allbridge)
      out.push(...allbridge)
    } catch (err) {
      const cached = upstreamFailed<Position>(res, 'allbridge', 'positions', `positions|allbridge|${address}`, err)
      if (cached) out.push(...cached)
      partialFailure.allbridge = true
    }
  }

  if (db && hooksApiConfigured() && networkIds.includes('celo-mainnet')) {
    try {
      const neeru = await getNeeruHeldPositions({
        address,
        db,
        rpc: getSharedNeeruRpc(),
      })
      rememberLastGood(`positions|neeru|${address}`, neeru)
      out.push(...neeru)
    } catch (err) {
      const cached = upstreamFailed<Position>(res, 'neeru', 'positions', `positions|neeru|${address}`, err)
      if (cached) out.push(...cached)
      partialFailure.neeru = true
    }
  }

  const body: {
    data: Position[]
    degraded?: true
    meta?: { partialFailure: typeof partialFailure }
  } = {
    data: out,
  }
  if (partialFailure.allbridge || partialFailure.neeru) {
    body.degraded = true
    body.meta = { partialFailure }
  }
  res.json(body)
})

router.get(
  '/hooks-api/getEarnPositions',
  async (req: Request, res: Response) => {
    let address: string | undefined
    if (req.query.address !== undefined) {
      const validated = validateAddress(req.query.address)
      if (!validated) {
        return res.status(400).json({ error: 'invalid address' })
      }
      address = validated
    }

    const networkIdsRaw = req.query.networkIds
    const networkIds =
      networkIdsRaw === undefined
        ? null
        : parseNetworkIds(networkIdsRaw)
    if (networkIdsRaw !== undefined && networkIds === null) {
      return res.status(400).json({ error: 'invalid networkIds' })
    }

    const supportedAppIds = asArray(req.query.supportedAppIds)
    const supportedPools = asArray(req.query.supportedPools)

    const wantAllbridge =
      supportedAppIds.length === 0 ||
      supportedAppIds.includes(ALLBRIDGE_APP_ID)
    const wantNeeru =
      supportedAppIds.length === 0 || supportedAppIds.includes(NEERU_APP_ID)

    const includeCelo = !networkIds || networkIds.includes('celo-mainnet')

    const out: EarnPosition[] = []
    const partialFailure: { allbridge?: boolean; neeru?: boolean } = {}

    if (wantAllbridge && includeCelo) {
      try {
        const allbridge = await getAllbridgePositions({
          networkId: 'celo-mainnet',
          address,
        })
        // Allbridge returns AppTokenPosition + ContractPosition; the
        // EarnPositions surface only emits the app-token entries.
        const earn = allbridge.filter((p) => p.type === 'app-token') as EarnPosition[]
        rememberLastGood(`earn|allbridge|${address ?? ''}`, earn)
        out.push(...earn)
      } catch (err) {
        const cached = upstreamFailed<EarnPosition>(
          res,
          'allbridge',
          'earn_positions',
          `earn|allbridge|${address ?? ''}`,
          err,
        )
        if (cached) out.push(...cached)
        partialFailure.allbridge = true
      }
    }

    if (wantNeeru && includeCelo && hooksApiConfigured()) {
      const db = getDb()
      if (!db) {
        log.warn(
          'neeru getEarnPositions skipped: DATABASE_URL not configured',
        )
        partialFailure.neeru = true
      } else {
        try {
          const neeru = await getNeeruEarnPositions({
            address,
            db,
            rpc: getSharedNeeruRpc(),
          })
          rememberLastGood(`earn|neeru|${address ?? ''}`, neeru)
          out.push(...neeru)
        } catch (err) {
          const cached = upstreamFailed<EarnPosition>(
            res,
            'neeru',
            'earn_positions',
            `earn|neeru|${address ?? ''}`,
            err,
          )
          if (cached) out.push(...cached)
          partialFailure.neeru = true
        }
      }
    }

    const filtered =
      supportedPools.length === 0
        ? out
        : out.filter((p) => supportedPools.includes(p.positionId))

    const body: {
      data: EarnPosition[]
      degraded?: true
      meta?: { partialFailure: typeof partialFailure }
    } = { data: filtered }
    if (partialFailure.allbridge || partialFailure.neeru) {
      body.degraded = true
      body.meta = { partialFailure }
    }
    res.json(body)
  },
)

router.get(
  '/hooks-api/v2/getShortcuts',
  async (req: Request, res: Response) => {
    const networkIdsRaw = req.query.networkIds
    const networkIds =
      networkIdsRaw === undefined
        ? null
        : parseNetworkIds(networkIdsRaw)
    if (networkIdsRaw !== undefined && networkIds === null) {
      return res.status(400).json({ error: 'invalid networkIds' })
    }

    const all: ShortcutDefinition[] = [
      ...getAllbridgeShortcuts(),
      ...getNeeruShortcuts(),
    ]

    const filtered =
      networkIds === null
        ? all
        : all.filter((s) =>
            s.networkIds.some((n) => networkIds.includes(n)),
          )

    res.json({ data: filtered })
  },
)

// Error codes the trigger builders throw. When one of these surfaces it
// is the wallet's fault (invalid input, stale UI state) and we map to a
// 400. Anything else is treated as an upstream / infra failure and the
// underlying message is logged but never echoed.
const TRIGGER_USER_ERROR_CODES: ReadonlySet<string> = new Set([
  'INVALID_CATEGORY',
  'INVALID_AMOUNT',
  'DEPOSITS_PAUSED',
  'GLOBAL_CAP_EXCEEDED',
  'CATEGORY_CAP_EXCEEDED',
  'RATE_NOT_SET',
  'AMOUNT_BELOW_MIN',
  'POSITION_NOT_FOUND',
  'POSITION_NOT_OWNED',
  'POSITION_ALREADY_CLOSED',
  'NEERU_NOT_CONFIGURED',
])

interface TriggerShortcutBody {
  address?: unknown
  appId?: unknown
  networkId?: unknown
  shortcutId?: unknown
  [key: string]: unknown
}

router.post('/hooks-api/triggerShortcut', async (req, res) => {
  const body = (req.body ?? {}) as TriggerShortcutBody

  const address = validateAddress(body.address)
  if (!address) {
    return res.status(400).json({ error: 'invalid address' })
  }

  if (body.networkId !== 'celo-mainnet') {
    return res.status(400).json({ error: 'unsupported networkId' })
  }

  if (typeof body.shortcutId !== 'string' || body.shortcutId.length === 0) {
    return res.status(400).json({ error: 'invalid shortcutId' })
  }
  const shortcutId = body.shortcutId

  if (body.appId !== ALLBRIDGE_APP_ID && body.appId !== NEERU_APP_ID) {
    return res.status(400).json({ error: 'unknown appId' })
  }
  const appId = body.appId

  try {
    const dispatched =
      appId === ALLBRIDGE_APP_ID
        ? await dispatchAllbridge(shortcutId, address, body)
        : await dispatchNeeru(shortcutId, address, body, {
            rpc: getSharedNeeruRpc(),
          })

    if (!dispatched.ok) {
      return res.status(dispatched.status).json({ error: dispatched.error })
    }

    const payload = dispatched.payload as {
      transactions: unknown[]
      dataProps?: Record<string, unknown>
    }
    return res.json({
      data: {
        transactions: payload.transactions,
        dataProps: payload.dataProps ?? {},
      },
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (TRIGGER_USER_ERROR_CODES.has(message)) {
      const details = err instanceof TriggerUserError ? err.details : {}
      return res.status(400).json({ ...details, error: message })
    }
    log.warn(`triggerShortcut failed appId=${String(appId)} shortcutId=${shortcutId}: ${message}`)
    return res.status(502).json({ error: 'shortcut build failed' })
  }
})

mountNeeruDetailRoute(router)

export { router as hooksApiRouter }
