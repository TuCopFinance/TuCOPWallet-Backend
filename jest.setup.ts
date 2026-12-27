// ETHERSCAN_API_KEY is required by lib/env's zod schema; any consumer that
// touches the `env` proxy triggers parseEnv() and would throw without this.
// Tests that exercise parseEnv error paths reset process.env locally.
process.env.ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY ?? 'test'

// Celo RPC fallback chain - required env vars in lib/env (no in-source
// defaults). Tests mock the actual RPC clients, so the URL strings here only
// satisfy zHttpsUrl validation; production URLs are kept verbatim so that an
// accidental hit to one in test output is recognisable.
process.env.PRIMARY_RPC_URL =
  process.env.PRIMARY_RPC_URL ?? 'https://rpc.celocolombia.org'
process.env.FORNO_URL = process.env.FORNO_URL ?? 'https://forno.celo.org'
process.env.ANKR_RPC_URL =
  process.env.ANKR_RPC_URL ?? 'https://rpc.ankr.com/celo'
process.env.DRPC_RPC_URL = process.env.DRPC_RPC_URL ?? 'https://celo.drpc.org'

process.env.NEERU_CONTRACT_ADDRESS =
  process.env.NEERU_CONTRACT_ADDRESS ??
  '0x000000000000000000000000000000000000beef'

process.env.NEERU_EVENT_A_TOPIC0 =
  process.env.NEERU_EVENT_A_TOPIC0 ??
  '0x1111111111111111111111111111111111111111111111111111111111111111'

process.env.NEERU_EVENT_B_TOPIC0 =
  process.env.NEERU_EVENT_B_TOPIC0 ??
  '0x2222222222222222222222222222222222222222222222222222222222222222'

process.env.NEERU_EVENT_C_TOPIC0 =
  process.env.NEERU_EVENT_C_TOPIC0 ??
  '0x3333333333333333333333333333333333333333333333333333333333333333'

process.env.NEERU_EVENT_D_TOPIC0 =
  process.env.NEERU_EVENT_D_TOPIC0 ??
  '0x4444444444444444444444444444444444444444444444444444444444444444'

process.env.NEERU_FN_A = process.env.NEERU_FN_A ?? 'fnA'
process.env.NEERU_FN_B = process.env.NEERU_FN_B ?? 'fnB'
process.env.NEERU_FN_C = process.env.NEERU_FN_C ?? 'fnC'
process.env.NEERU_FN_D = process.env.NEERU_FN_D ?? 'fnD'
process.env.NEERU_FN_E = process.env.NEERU_FN_E ?? 'fnE'
process.env.NEERU_FN_F = process.env.NEERU_FN_F ?? 'fnF'
process.env.NEERU_FN_G = process.env.NEERU_FN_G ?? 'fnG'
process.env.NEERU_FN_H = process.env.NEERU_FN_H ?? 'fnH'
process.env.NEERU_FN_I = process.env.NEERU_FN_I ?? 'fnI'
process.env.NEERU_FN_J = process.env.NEERU_FN_J ?? 'fnJ'

process.env.NEERU_INDEXER_GENESIS_BLOCK =
  process.env.NEERU_INDEXER_GENESIS_BLOCK ?? '1000'

process.env.NEERU_DEPOSIT_TOKEN_ADDRESS =
  process.env.NEERU_DEPOSIT_TOKEN_ADDRESS ??
  '0x000000000000000000000000000000000000c0fe'

process.env.NEERU_CATEGORY_IMAGE_URL_TEMPLATE =
  process.env.NEERU_CATEGORY_IMAGE_URL_TEMPLATE ??
  'https://cdn.example.test/neeru/category-{N}.png'

process.env.NEERU_MANAGE_URL =
  process.env.NEERU_MANAGE_URL ?? 'https://neerufinance.test/'

process.env.NEERU_TERMS_URL =
  process.env.NEERU_TERMS_URL ?? 'https://neerufinance.test/terms'

process.env.NEERU_CONTRACT_CREATED_AT_ISO =
  process.env.NEERU_CONTRACT_CREATED_AT_ISO ?? '2026-06-01T00:00:00.000Z'

// Public origin used by /api/tokens/info to compose absolute imageUrl for
// the wallet. Any https URL satisfies zHttpsUrl; production Railway sets
// this to the real deploy origin.
process.env.PUBLIC_BASE_URL =
  process.env.PUBLIC_BASE_URL ?? 'https://backend.test'

// Disable the WRI per-IP and global rate-limit tiers by default in jest so
// the existing test suite (which sends many requests against the same mocked
// IP and against null Redis) keeps working. Tests that exercise the new
// tiers set these env vars locally inside their describe block.
process.env.WRI_RELAY_PER_IP_LIMIT = process.env.WRI_RELAY_PER_IP_LIMIT ?? '0'
process.env.WRI_RELAY_GLOBAL_LIMIT = process.env.WRI_RELAY_GLOBAL_LIMIT ?? '0'
