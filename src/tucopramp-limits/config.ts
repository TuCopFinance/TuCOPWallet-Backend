import { z } from 'zod'
import { env } from '../lib/env'

export const SERVICES = ['p2p_onramp', 'p2p_offramp', 'pay', 'withdraw', 'deposit'] as const
export type Service = (typeof SERVICES)[number]

export const P2P_SERVICES: ReadonlyArray<Service> = ['p2p_onramp', 'p2p_offramp']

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
    incident_free_days: z.number().int().nonnegative(),
    // A verified client (identity approved in the Direct ramp) reaches the
    // level without the history requirements, still subject to incidents.
    verified_shortcut: z.boolean().default(false),
    // Drops back one level after this many days without a counted operation.
    inactive_days: z.number().int().positive().nullable().default(null),
  })
  .strict()

const zConfig = z
  .object({
    levels: z.object({ 1: zLevel, 2: zLevel, 3: zLevel, 4: zLevel }).strict(),
    promotion: z.object({ 2: zRule, 3: zRule }).strict(),
  })
  .strict()

export type ServiceLimits = z.infer<typeof zServiceLimits>
export type LevelConfig = z.infer<typeof zLevel>
export type PromotionRule = z.infer<typeof zRule>
export type ClientLevelsConfig = z.infer<typeof zConfig>
export type Level = 1 | 2 | 3 | 4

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

// The proposal of 2026-12-10, pending the owner's sign-off. Every number can
// be replaced through RAMP_CLIENT_LEVELS_JSON without a release.
export const DEFAULT_CONFIG: ClientLevelsConfig = {
  levels: {
    1: {
      name: 'nuevo',
      services: {
        p2p_onramp: p2p('100000', '500000', '1000000', '2000000', 1),
        p2p_offramp: p2p('100000', '500000', '1000000', '2000000', 1),
        pay: null,
        withdraw: null,
        deposit: null,
      },
    },
    2: {
      name: 'confiable',
      services: {
        p2p_onramp: p2p('100000', '1000000', '3000000', '10000000', 1),
        p2p_offramp: p2p('100000', '1000000', '3000000', '10000000', 1),
        pay: usdc('15', '100', '200', '500'),
        withdraw: usdc('50', '500', '1000', '2000'),
        deposit: usdc(null, null, '1000', '2000'),
      },
    },
    3: {
      name: 'frecuente',
      services: {
        p2p_onramp: p2p('100000', '2000000', '5000000', '20000000', 2),
        p2p_offramp: p2p('100000', '2000000', '5000000', '20000000', 2),
        pay: usdc('15', '200', '500', '1000'),
        withdraw: usdc('50', '1000', '2000', '5000'),
        deposit: usdc(null, null, '2000', '5000'),
      },
    },
    4: {
      name: 'comercio',
      services: {
        p2p_onramp: p2p('100000', '2000000', '10000000', '30000000', 3),
        p2p_offramp: p2p('100000', '2000000', '10000000', '30000000', 3),
        pay: usdc('15', '500', '1500', '4000'),
        withdraw: usdc('50', '2000', '5000', '15000'),
        deposit: usdc(null, null, '5000', '15000'),
      },
    },
  },
  promotion: {
    2: {
      completed_operations: 5,
      days_since_first_operation: 30,
      incident_free_days: 90,
      verified_shortcut: true,
      inactive_days: null,
    },
    3: {
      completed_operations: 20,
      days_since_first_operation: 90,
      incident_free_days: 60,
      verified_shortcut: false,
      inactive_days: 180,
    },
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
