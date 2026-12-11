import { z } from 'zod'
import { env } from '../lib/env'

export const SERVICES = ['p2p_onramp', 'p2p_offramp', 'pay', 'withdraw', 'deposit'] as const
export type Service = (typeof SERVICES)[number]

export const P2P_SERVICES: ReadonlyArray<Service> = ['p2p_onramp', 'p2p_offramp']

export const LEVELS = [1, 2, 3, 4, 5] as const
export type Level = (typeof LEVELS)[number]
// The highest level the promotion rules can reach. The level above it is only
// ever given by hand (support), and only taken away by hand.
export const HIGHEST_AUTO_LEVEL = 4
export const TOP_LEVEL = 5

// Amounts are kept as bigint units: whole pesos for P2P, micro-USDC for the
// Direct services, so a USDC limit of "500" is 500_000_000 units.
export const USDC_DECIMALS = 6
export function currencyOf(service: Service): 'COP' | 'USDC' {
  return service === 'p2p_onramp' || service === 'p2p_offramp' ? 'COP' : 'USDC'
}
export function decimalsOf(service: Service): number {
  return currencyOf(service) === 'COP' ? 0 : USDC_DECIMALS
}

// Config amounts are plain decimal strings in the service currency, the same
// way the wallet shows them ("500", "1000000", "15.50").
const zAmount = z.string().regex(/^\d+(\.\d{1,6})?$/)

const zServiceLimits = z
  .object({
    min_per_operation: zAmount.nullable().default(null),
    max_per_operation: zAmount.nullable().default(null),
    day: zAmount,
    month: zAmount,
    max_open_operations: z.number().int().positive().nullable().default(null),
  })
  .strict()

const zLevel = z
  .object({
    name: z.string().min(1),
    // null: the service is not available at this level.
    services: z.record(z.enum(SERVICES), zServiceLimits.nullable()),
  })
  .strict()

const zRule = z
  .object({
    completed_operations: z.number().int().nonnegative(),
    days_since_first_operation: z.number().int().nonnegative(),
    // An incident inside this window keeps the client below this level, so a
    // fresh incident sends a client back to level 1.
    incident_free_days: z.number().int().nonnegative(),
    // A verified client (identity approved in the Direct ramp) reaches the
    // level without the history requirements, still subject to incidents.
    verified_shortcut: z.boolean().default(false),
  })
  .strict()

const zShare = z.number().gt(0).lte(1)

const zWindow = z.object({ day: zAmount, month: zAmount }).strict()

const zAggregate = z
  .object({
    // What TuCOPRamp lets the whole integrator move, per service.
    integrator: z.partialRecord(z.enum(SERVICES), zWindow),
    // Clients at the top level together may use at most this share of the
    // integrator day and month of a service.
    top_level_share: zShare.nullable().default(null),
    // Once the integrator month of a service is this full, clients at or
    // below pause_levels_up_to cannot use it until the next month.
    pause_low_levels_at: zShare.nullable().default(null),
    pause_levels_up_to: z.number().int().min(1).max(5).default(2),
    // Once the integrator month of a service is this full, warn the team.
    alert_at: zShare.nullable().default(null),
  })
  .strict()

const zConfig = z
  .object({
    levels: z.object({ 1: zLevel, 2: zLevel, 3: zLevel, 4: zLevel, 5: zLevel }).strict(),
    promotion: z.object({ 2: zRule, 3: zRule, 4: zRule }).strict(),
    // A client earned by the rules drops one level after this many days
    // without a completed operation. Levels set by hand do not drop.
    inactive_days: z.number().int().positive().nullable().default(null),
    // Up to this level a document may only be used from one wallet and a
    // wallet only for one document. 0 turns the rule off.
    one_wallet_per_document_up_to_level: z.number().int().min(0).max(5).default(0),
    aggregate: zAggregate.nullable().default(null),
  })
  .strict()

export type ServiceLimits = z.infer<typeof zServiceLimits>
export type LevelConfig = z.infer<typeof zLevel>
export type PromotionRule = z.infer<typeof zRule>
export type AggregateConfig = z.infer<typeof zAggregate>
export type ClientLevelsConfig = z.infer<typeof zConfig>
export type PromotedLevel = 2 | 3 | 4

export function isLevel(v: unknown): v is Level {
  return typeof v === 'number' && (LEVELS as readonly number[]).includes(v)
}

function p2p(min: string, max: string, day: string, month: string, open: number) {
  return {
    min_per_operation: min,
    max_per_operation: max,
    day,
    month,
    max_open_operations: open,
  }
}
function usdc(min: string | null, max: string | null, day: string, month: string) {
  return { min_per_operation: min, max_per_operation: max, day, month, max_open_operations: null }
}

// The proposal of 2026-12-11, sized for the TuCOPRamp growth tier and pending
// the owner's sign-off. Every number can be replaced through
// RAMP_CLIENT_LEVELS_JSON without a release.
export const DEFAULT_CONFIG: ClientLevelsConfig = {
  levels: {
    1: {
      name: 'nuevo',
      services: {
        p2p_onramp: p2p('100000', '500000', '1000000', '2000000', 1),
        p2p_offramp: p2p('100000', '300000', '500000', '1000000', 1),
        pay: null,
        withdraw: null,
        deposit: null,
      },
    },
    2: {
      name: 'basico',
      services: {
        p2p_onramp: p2p('100000', '1000000', '2000000', '5000000', 1),
        p2p_offramp: p2p('100000', '1000000', '2000000', '5000000', 1),
        pay: usdc('15', '100', '200', '500'),
        withdraw: usdc('50', '500', '1000', '2000'),
        deposit: usdc(null, null, '1000', '2000'),
      },
    },
    3: {
      name: 'confiable',
      services: {
        p2p_onramp: p2p('100000', '1000000', '3000000', '10000000', 1),
        p2p_offramp: p2p('100000', '1000000', '3000000', '10000000', 1),
        pay: usdc('15', '200', '500', '1500'),
        withdraw: usdc('50', '1000', '2000', '5000'),
        deposit: usdc(null, null, '2000', '5000'),
      },
    },
    4: {
      name: 'frecuente',
      services: {
        p2p_onramp: p2p('100000', '3000000', '10000000', '30000000', 2),
        p2p_offramp: p2p('100000', '3000000', '10000000', '30000000', 2),
        pay: usdc('15', '500', '1500', '4000'),
        withdraw: usdc('50', '2500', '5000', '15000'),
        deposit: usdc(null, null, '5000', '15000'),
      },
    },
    5: {
      name: 'comercio',
      services: {
        p2p_onramp: p2p('100000', '10000000', '40000000', '75000000', 3),
        p2p_offramp: p2p('100000', '10000000', '40000000', '75000000', 3),
        pay: usdc('15', '2000', '5000', '10500'),
        withdraw: usdc('50', '5000', '20000', '45000'),
        deposit: usdc(null, null, '20000', '45000'),
      },
    },
  },
  promotion: {
    2: {
      completed_operations: 3,
      days_since_first_operation: 7,
      incident_free_days: 90,
      verified_shortcut: true,
    },
    3: {
      completed_operations: 5,
      days_since_first_operation: 30,
      incident_free_days: 90,
      verified_shortcut: false,
    },
    4: {
      completed_operations: 20,
      days_since_first_operation: 90,
      incident_free_days: 60,
      verified_shortcut: false,
    },
  },
  inactive_days: 180,
  // Off: a new wallet of the same document runs on level-1 amounts until its
  // first completed operation, then inherits the level.
  one_wallet_per_document_up_to_level: 0,
  aggregate: {
    // TuCOPRamp growth tier.
    integrator: {
      p2p_onramp: { day: '200000000', month: '500000000' },
      p2p_offramp: { day: '200000000', month: '500000000' },
      pay: { day: '30000', month: '70000' },
      withdraw: { day: '100000', month: '300000' },
      deposit: { day: '100000', month: '300000' },
    },
    top_level_share: 0.4,
    pause_low_levels_at: 0.8,
    pause_levels_up_to: 2,
    alert_at: 0.7,
  },
}

export class ClientLevelsConfigError extends Error {}

let cached: { raw: string | undefined; config: ClientLevelsConfig } | null = null

export function getClientLevelsConfig(): ClientLevelsConfig {
  const raw = env.RAMP_CLIENT_LEVELS_JSON
  if (cached && cached.raw === raw) return cached.config
  let config = DEFAULT_CONFIG
  if (raw && raw.trim().length > 0) {
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      throw new ClientLevelsConfigError('RAMP_CLIENT_LEVELS_JSON is not valid JSON')
    }
    const parsed = zConfig.safeParse(json)
    if (!parsed.success) {
      throw new ClientLevelsConfigError(
        `RAMP_CLIENT_LEVELS_JSON is invalid: ${parsed.error.issues
          .map((i) => `${i.path.join('.')} ${i.message}`)
          .join('; ')}`,
      )
    }
    config = parsed.data
  }
  cached = { raw, config }
  return config
}

export function parseServiceOverrides(value: unknown): Partial<Record<Service, ServiceLimits>> {
  const parsed = z.partialRecord(z.enum(SERVICES), zServiceLimits).safeParse(value ?? {})
  return parsed.success ? parsed.data : {}
}

export function validateServiceOverrides(
  value: unknown,
): { ok: true; value: Partial<Record<Service, ServiceLimits>> } | { ok: false; error: string } {
  const parsed = z.partialRecord(z.enum(SERVICES), zServiceLimits).safeParse(value)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') }
  }
  return { ok: true, value: parsed.data }
}

export function toUnits(amount: string, service: Service): bigint {
  const decimals = decimalsOf(service)
  const [whole, frac = ''] = amount.split('.')
  if (frac.length > decimals) {
    throw new RangeError(`amount ${amount} has more than ${decimals} decimals`)
  }
  return BigInt(whole ?? '0') * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0')
}

export function fromUnits(units: bigint, service: Service): string {
  const decimals = decimalsOf(service)
  if (decimals === 0) return units.toString()
  const negative = units < 0n
  const abs = negative ? -units : units
  const base = 10n ** BigInt(decimals)
  const whole = abs / base
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`
}
