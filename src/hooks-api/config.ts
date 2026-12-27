import { env, readEnvAddress, ZERO_ADDRESS } from '../lib/env'
import { missingFnEnv } from '../neeru-indexer/abi'
import { createLogger } from '../lib/logger'

const log = createLogger('hooks-api:config')

export const NEERU_DEPOSIT_TOKEN_ADDRESS = readEnvAddress(
  'NEERU_DEPOSIT_TOKEN_ADDRESS',
  { lowercase: true },
)

export const NEERU_CATEGORY_IMAGE_URL_TEMPLATE =
  env.NEERU_CATEGORY_IMAGE_URL_TEMPLATE

export const NEERU_MANAGE_URL = env.NEERU_MANAGE_URL

export const NEERU_TERMS_URL = env.NEERU_TERMS_URL

export const NEERU_CONTRACT_CREATED_AT_ISO =
  env.NEERU_CONTRACT_CREATED_AT_ISO ?? null

export const NEERU_FREE_WINDOW_SECS = env.NEERU_FREE_WINDOW_SECS ?? null

const HOOKS_FN_KEYS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'i', 'j'] as const

const missingHooksFns = missingFnEnv(HOOKS_FN_KEYS)
if (NEERU_DEPOSIT_TOKEN_ADDRESS !== ZERO_ADDRESS && missingHooksFns.length > 0) {
  log.warn(`Neeru slice disabled, missing: ${missingHooksFns.join(', ')}`)
}

export function hooksApiConfigured(): boolean {
  return NEERU_DEPOSIT_TOKEN_ADDRESS !== ZERO_ADDRESS && missingHooksFns.length === 0
}

export function assertHooksApiConfig(): void {
  if (!hooksApiConfigured()) {
    throw new Error(
      NEERU_DEPOSIT_TOKEN_ADDRESS === ZERO_ADDRESS
        ? 'NEERU_DEPOSIT_TOKEN_ADDRESS not set'
        : `${missingHooksFns.join(', ')} not set`,
    )
  }
  if (!NEERU_CATEGORY_IMAGE_URL_TEMPLATE) {
    log.warn('NEERU_CATEGORY_IMAGE_URL_TEMPLATE not set; imageUrl will be empty')
  }
  if (!NEERU_MANAGE_URL) {
    log.warn('NEERU_MANAGE_URL not set; manageUrl will be empty')
  }
  if (!NEERU_TERMS_URL) {
    log.warn('NEERU_TERMS_URL not set; termsUrl will be empty')
  }
  if (!NEERU_CONTRACT_CREATED_AT_ISO) {
    log.warn(
      'NEERU_CONTRACT_CREATED_AT_ISO not set; contractCreatedAt will be null',
    )
  }
}

export function categoryImageUrl(category: number): string {
  if (!NEERU_CATEGORY_IMAGE_URL_TEMPLATE) return ''
  return NEERU_CATEGORY_IMAGE_URL_TEMPLATE.replace('{N}', String(category))
}
