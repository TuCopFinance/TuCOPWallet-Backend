import request from 'supertest'
import { keccak256, TransactionNotFoundError, TransactionReceiptNotFoundError } from 'viem'

const VALID_USER = '0x1234567890abcdef1234567890abcdef12345678'
const RELAY_ADDRESS = '0xfacefacefacefacefacefacefacefacefaceface'
const FIRST_EXECUTOR = '0xaE6a87E88b55644Eda54C3AA55B11944eE5E1DFe'
const BATCH_EXECUTOR = '0xa46cc63eBF4Bd77888AA327837d20b23A63a56B5'
const TARGET_CODE = '0x6001'
const SECRET = 's'.repeat(32)
const SIGNED = '0x04c0de'
const SAMPLE_TX_HASH = keccak256(SIGNED)

const mockGetTransactionCount = jest.fn()
const mockGetCode = jest.fn()
const mockGetTargetCode = jest.fn()
const mockGetBalance = jest.fn()
const mockPrepare = jest.fn()
const mockSendTransaction = jest.fn()
const mockGetTransaction = jest.fn()
const mockWaitForReceipt = jest.fn()
const mockRecoverAuthorizationAddress = jest.fn()

jest.mock('viem/utils', () => {
  const actual = jest.requireActual('viem/utils')
  return {
    ...actual,
    recoverAuthorizationAddress: (...args: unknown[]) =>
      mockRecoverAuthorizationAddress(...args),
  }
})

jest.mock('../lib/wriRelay', () => ({
  getRelayClients: () => ({
    account: { address: RELAY_ADDRESS },
    publicClient: {
      getTransactionCount: (...args: unknown[]) => mockGetTransactionCount(...args),
      getCode: (args: { address: string }) =>
        args.address === BATCH_EXECUTOR ? mockGetTargetCode() : mockGetCode(args),
      sendRawTransaction: (...args: unknown[]) => mockSendTransaction(...args),
      getTransaction: (...args: unknown[]) => mockGetTransaction(...args),
      getTransactionReceipt: async () => {
        throw new TransactionReceiptNotFoundError({ hash: SAMPLE_TX_HASH })
      },
      estimateFeesPerGas: async () => ({ maxFeePerGas: 200n, maxPriorityFeePerGas: 1n }),
      getBalance: (...args: unknown[]) => mockGetBalance(...args),
      waitForTransactionReceipt: (...args: unknown[]) => mockWaitForReceipt(...args),
    },
    walletClient: {
      chain: { id: 42220 },
      prepareTransactionRequest: async (tx: unknown) => mockPrepare(tx),
      signTransaction: async () => SIGNED,
    },
  }),
  _resetRelayClientsForTests: () => {},
}))

jest.mock('../lib/networks', () => ({
  ...jest.requireActual('../lib/networks'),
  DELEGATION_TARGET_CODE_HASH: jest.requireActual('viem').keccak256('0x6001'),
}))

jest.mock('../lib/redis', () => ({
  getRedis: () => null,
}))

const mockSentryCaptureMessage = jest.fn()
jest.mock('../lib/sentry', () => {
  const actual = jest.requireActual('../lib/sentry')
  return {
    ...actual,
    Sentry: {
      ...actual.Sentry,
      captureMessage: (...args: unknown[]) => mockSentryCaptureMessage(...args),
    },
  }
})

const mockReserve = jest.fn()
const mockRecordSigned = jest.fn()
const mockSettle = jest.fn()
const mockRelease = jest.fn()
const mockLock = jest.fn()
const LOCKED = { locked: true }
const mockHoldsMinimum = jest.fn()
const mockSettleLate = jest.fn()
jest.mock('../lib/wriActivations', () => ({
  isUnknownToNetwork: jest.requireActual('../lib/wriActivations').isUnknownToNetwork,
  withSendLock: (_db: unknown, work: (conn: unknown) => unknown) => mockLock(work),
  nextRelayNonce: async () => 9,
  releaseDropped: (_db: unknown, _client: unknown, input: unknown) => mockRelease(input),
  reserveActivation: (_db: unknown, input: unknown) => mockReserve(input),
  recordSigned: (conn: unknown, id: string, signed: unknown) => mockRecordSigned(conn, id, signed),
  settleLate: () => mockSettleLate(),
  settleActivation: (conn: unknown, id: string, outcome: unknown) => mockSettle(id, outcome, conn),
  holdsMinimum: () => mockHoldsMinimum(),
}))

const mockDb = jest.fn()
jest.mock('../lib/db', () => ({ ...jest.requireActual('../lib/db'), getDb: () => mockDb() }))

import { app } from '../app'
import { issueSession } from '../device-attestation/tokens'
import { _resetParsedEnvForTests } from '../lib/env'
import { _resetInMemoryStoreForTests } from '../lib/wriRateLimit'
import { wriRelayTxOutcomeTotal } from '../lib/metrics'
import { _resetRelayAlertThrottleForTests } from './wri'

const BATCH_EXECUTOR_DELEGATION_CODE = `0xef0100${BATCH_EXECUTOR.toLowerCase().slice(2)}`

function validBody(overrides: Record<string, unknown> = {}) {
  const baseAuth = {
    chainId: '0xa4ec',
    address: BATCH_EXECUTOR,
    nonce: '0x5',
    yParity: '0x0',
    r: '0x' + 'aa'.repeat(32),
    s: '0x' + 'bb'.repeat(32),
  }
  const { signedAuthorization: authOverrides, ...rest } = overrides
  return {
    userAddress: VALID_USER,
    ...rest,
    signedAuthorization: {
      ...baseAuth,
      ...((authOverrides as Record<string, unknown>) ?? {}),
    },
  }
}

function session(over: { wallet?: string; expiresIn?: number; secret?: string } = {}): string {
  const now = Math.floor(Date.now() / 1000)
  return issueSession(over.secret ?? SECRET, {
    wallet: over.wallet ?? VALID_USER,
    device: 'd'.repeat(32),
    platform: 'android',
    issuedAt: now,
    expiresAt: now + (over.expiresIn ?? 3600),
  })
}

function post(body: object, token: string | null = session()) {
  const req = request(app).post('/api/wri/delegate-relay')
  if (token !== null) req.set('X-TuCOP-Device-Session', token)
  return req.send(body)
}

function setEnv(values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  _resetParsedEnvForTests()
}

const RECEIPT = {
  status: 'success',
  transactionHash: SAMPLE_TX_HASH,
  gasUsed: 250_000n,
  effectiveGasPrice: 200_000_000_000n,
}

function setupHappyPathDefaults() {
  mockRecoverAuthorizationAddress.mockResolvedValue(VALID_USER)
  mockGetTransactionCount.mockResolvedValue(5)
  mockGetCode.mockResolvedValueOnce('0x')
  mockGetBalance.mockResolvedValue(10n * 10n ** 18n)
  mockSendTransaction.mockResolvedValue(SAMPLE_TX_HASH)
  mockWaitForReceipt.mockResolvedValue(RECEIPT)
  mockGetCode.mockResolvedValueOnce(BATCH_EXECUTOR_DELEGATION_CODE)
}

describe('POST /api/wri/delegate-relay', () => {
  beforeEach(() => {
    mockGetTransactionCount.mockReset()
    mockGetTargetCode.mockReset().mockResolvedValue(TARGET_CODE)
    mockGetCode.mockReset()
    mockGetBalance.mockReset()
    mockSendTransaction.mockReset()
    mockWaitForReceipt.mockReset()
    mockRecoverAuthorizationAddress.mockReset()
    _resetInMemoryStoreForTests()
    _resetRelayAlertThrottleForTests()
    mockSentryCaptureMessage.mockReset()
    mockReserve.mockReset().mockResolvedValue({ id: '7' })
    mockPrepare.mockReset()
    mockGetTransaction.mockReset()
    mockRecordSigned.mockReset().mockResolvedValue(undefined)
    mockSettle.mockReset().mockResolvedValue(undefined)
    mockRelease.mockReset().mockResolvedValue(false)
    mockLock.mockReset().mockImplementation((work) => work(LOCKED))
    mockHoldsMinimum.mockReset().mockResolvedValue(true)
    mockDb.mockReset().mockReturnValue({})
    setEnv({
      WRI_DELEGATE_RELAY_ENABLED: 'true',
      DEVICE_SESSION_SECRET: SECRET,
    })
  })

  afterAll(() => {
    setEnv({
      WRI_DELEGATE_RELAY_ENABLED: undefined,
      DEVICE_SESSION_SECRET: undefined,
    })
  })

  describe('who and what it pays for', () => {
    const settled = () => mockSettle.mock.calls.map(([id, outcome]) => [id, outcome.status, outcome.costWei])

    it.each([
      ['the switch is off', { WRI_DELEGATE_RELAY_ENABLED: 'false' }],
      ['the switch is missing', { WRI_DELEGATE_RELAY_ENABLED: undefined }],
      ['the switch is not exactly true', { WRI_DELEGATE_RELAY_ENABLED: '1' }],
    ])('delegates nobody when %s', async (_label, values) => {
      setupHappyPathDefaults()
      setEnv(values)
      const res = await post(validBody())
      expect(res.status).toBe(503)
      expect(res.body.error).toBe('activation disabled')
      expect(mockSendTransaction).not.toHaveBeenCalled()
    })

    it('reads the switch again on each request', async () => {
      setupHappyPathDefaults()
      process.env.WRI_DELEGATE_RELAY_ENABLED = 'false'
      expect((await post(validBody())).status).toBe(503)
      process.env.WRI_DELEGATE_RELAY_ENABLED = 'true'
      expect((await post(validBody())).status).toBe(200)
    })

    it.each([
      ['the first executor', FIRST_EXECUTOR],
      ['the v0.8 account', '0xe6Cae83BdE06E4c305530e199D7217f42808555B'],
      ['no contract, which clears the wallet', '0x' + '0'.repeat(40)],
    ])('refuses %s as a target', async (_label, address) => {
      setupHappyPathDefaults()
      const res = await post(validBody({ signedAuthorization: { address } }))
      expect([res.status, res.body.error]).toEqual([400, 'invalid delegation target'])
      expect(mockSendTransaction).not.toHaveBeenCalled()
    })

    it.each(['0x0', '0x', '0x1'])('refuses an authorization for chain %s', async (chainId) => {
      setupHappyPathDefaults()
      const res = await post(validBody({ signedAuthorization: { chainId } }))
      expect([res.status, res.body.error]).toEqual([400, 'invalid chainId'])
      expect(mockSendTransaction).not.toHaveBeenCalled()
    })

    it.each<[string, () => unknown, number, string]>([
      ['is not the expected one', () => mockGetTargetCode.mockResolvedValue('0x6002'), 503, 'delegation target unverified'],
      ['is missing', () => mockGetTargetCode.mockResolvedValue(undefined), 503, 'delegation target unverified'],
      ['cannot be read', () => mockGetTargetCode.mockRejectedValue(new Error('x')), 502, 'rpc unavailable'],
    ])('sends nothing when the code at the target %s', async (_label, arrange, status, error) => {
      setupHappyPathDefaults()
      arrange()
      const res = await post(validBody())
      expect([res.status, res.body.error]).toEqual([status, error])
      expect(mockReserve).not.toHaveBeenCalled()
      expect(mockSendTransaction).not.toHaveBeenCalled()
    })

    it.each<[string, () => string | null, string]>([
      ['no session', () => null, 'device session required'],
      ['garbage', () => 'nonsense', 'device session invalid'],
      ['a session signed with another secret', () => session({ secret: 'x'.repeat(32) }), 'device session invalid'],
      ['a session of another wallet', () => session({ wallet: '0x' + '9'.repeat(40) }), 'device session invalid'],
      ['an expired session', () => session({ expiresIn: -1 }), 'device session expired'],
    ])('answers 401 to %s, whatever the attestation mode', async (_label, token, error) => {
      setupHappyPathDefaults()
      const res = await post(validBody(), token())
      expect(res.status).toBe(401)
      expect(res.body.error).toBe(error)
      expect(mockGetTransactionCount).not.toHaveBeenCalled()
    })

    it.each([
      ['the session secret', () => setEnv({ DEVICE_SESSION_SECRET: undefined })],
      ['the database', () => mockDb.mockReturnValue(null)],
    ])('answers 503 without %s', async (_label, remove) => {
      setupHappyPathDefaults()
      remove()
      const res = await post(validBody())
      expect(res.status).toBe(503)
      expect(mockSendTransaction).not.toHaveBeenCalled()
    })

    it.each<[string, () => unknown, number, string]>([
      ['holds too little', () => mockHoldsMinimum.mockResolvedValue(false), 403, 'wallet balance too low'],
      ['has unreadable balances', () => mockHoldsMinimum.mockRejectedValue(new Error('x')), 503, 'wallet balance unavailable'],
    ])('pays nothing for a wallet that %s', async (_label, arrange, status, error) => {
      setupHappyPathDefaults()
      arrange()
      const res = await post(validBody())
      expect([res.status, res.body.error]).toEqual([status, error])
      expect(mockReserve).not.toHaveBeenCalled()
    })

    it.each([
      ['already_used', 409, 'activation already used'],
      ['ip_limit', 429, 'activation limit reached'],
      ['device_limit', 429, 'activation limit reached'],
      ['hourly_limit', 429, 'activations busy'],
      ['daily_budget', 503, 'activations paused'],
    ])('sends nothing on %s', async (refused, status, error) => {
      setupHappyPathDefaults()
      mockReserve.mockResolvedValue({ refused })
      const res = await post(validBody())
      expect([res.status, res.body.error]).toEqual([status, error])
      expect(res.headers['retry-after'] === undefined).toBe(refused === 'already_used')
      expect(mockSendTransaction).not.toHaveBeenCalled()
    })

    it('sends nothing when the records are down', async () => {
      setupHappyPathDefaults()
      mockReserve.mockRejectedValue(new Error('down'))
      const res = await post(validBody())
      expect([res.status, res.body.error]).toEqual([503, 'activation store unavailable'])
      expect(mockSendTransaction).not.toHaveBeenCalled()
    })

    it('reserves the most it can cost, then records the real cost', async () => {
      setupHappyPathDefaults()
      expect((await post(validBody())).status).toBe(200)
      expect(mockReserve.mock.calls[0][0]).toMatchObject({ executor: BATCH_EXECUTOR, maxCostWei: 200_000_000n })
      expect(mockReserve.mock.calls[0][0].ipRef).toMatch(/^[0-9a-f]{32}$/)
      expect(mockPrepare.mock.calls[0][0]).toMatchObject({ gas: 1_000_000n, maxFeePerGas: 200n })
      expect(mockReserve.mock.calls[0][0].deviceRef).toBe('d'.repeat(32))
      expect(settled()).toEqual([['7', 'delegated', 50_000_000_000_000_000n]])
    })

    it('records the hash before the transaction goes out', async () => {
      setupHappyPathDefaults()
      expect((await post(validBody())).status).toBe(200)
      expect(mockPrepare.mock.calls[0][0]).toMatchObject({ nonce: 9 })
      expect(mockRecordSigned).toHaveBeenCalledWith(LOCKED, '7', {
        txHash: SAMPLE_TX_HASH,
        relay: RELAY_ADDRESS,
        nonce: 9,
      })
      expect(mockRecordSigned.mock.invocationCallOrder[0]).toBeLessThan(
        mockSendTransaction.mock.invocationCallOrder[0]!,
      )
    })

    it.each([
      ['can not be prepared', () => mockPrepare.mockImplementation(() => { throw new Error('x') })],
      ['can not be recorded', () => mockRecordSigned.mockRejectedValue(new Error('x'))],
      ['finds the relay busy', () => mockLock.mockRejectedValue(new Error('relay is busy'))],
    ])('sends nothing and frees the reservation when it %s', async (_label, arrange) => {
      setupHappyPathDefaults()
      arrange()
      expect((await post(validBody())).status).toBe(502)
      expect(mockSendTransaction).not.toHaveBeenCalled()
      expect(settled()).toEqual([['7', 'not_sent', 0n]])
    })

    it('frees the reservation when the send fails and the network has no such transaction', async () => {
      setupHappyPathDefaults()
      mockSendTransaction.mockRejectedValue(new Error('refused'))
      mockGetTransaction.mockRejectedValue(new TransactionNotFoundError({ hash: SAMPLE_TX_HASH }))
      const res = await post(validBody())
      expect([res.status, res.body.error]).toEqual([502, 'relay tx submission failed'])
      expect(mockGetTransaction).toHaveBeenCalledTimes(3)
      expect(mockGetTransaction).toHaveBeenCalledWith({ hash: SAMPLE_TX_HASH })
      expect(mockSettle.mock.calls[0][2]).toBe(LOCKED)
      expect(settled()).toEqual([['7', 'not_sent', 0n]])
    })

    it('tries once more when the earlier transaction of the wallet was dropped', async () => {
      setupHappyPathDefaults()
      mockReserve.mockResolvedValueOnce({ refused: 'already_used' })
      mockRelease.mockResolvedValue(true)
      expect((await post(validBody())).status).toBe(200)
      expect(mockRelease).toHaveBeenCalledWith({
        userAddress: VALID_USER,
        executor: BATCH_EXECUTOR,
        relay: RELAY_ADDRESS,
      })
      expect(mockReserve).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['pays when settling late receipts makes room in the budget', 1, 200, 2],
      ['stays paused when there was nothing to settle', 0, 503, 1],
    ])('%s', async (_label, settled, status, asked) => {
      setupHappyPathDefaults()
      mockReserve.mockResolvedValueOnce({ refused: 'daily_budget' })
      mockSettleLate.mockResolvedValue(settled)
      expect((await post(validBody())).status).toBe(status)
      expect(mockReserve).toHaveBeenCalledTimes(asked)
    })

    it('carries on when the send fails but the network has it', async () => {
      setupHappyPathDefaults()
      mockSendTransaction.mockRejectedValue(new Error('timeout'))
      mockGetTransaction
        .mockRejectedValueOnce(new TransactionNotFoundError({ hash: SAMPLE_TX_HASH }))
        .mockResolvedValue({ hash: SAMPLE_TX_HASH })
      const res = await post(validBody())
      expect([res.status, res.body.status]).toEqual([200, 'delegated'])
      expect(settled()).toEqual([['7', 'delegated', 50_000_000_000_000_000n]])
    })

    it.each(['success', 'reverted'])('lets the wallet try again when another transaction took its nonce (%s)', async (status) => {
      setupHappyPathDefaults()
      mockWaitForReceipt.mockResolvedValue({ ...RECEIPT, status, transactionHash: '0x' + 'ab'.repeat(32) })
      const res = await post(validBody())
      expect([res.status, res.body.error]).toEqual([502, 'relay tx submission failed'])
      expect(settled()).toEqual([['7', 'not_sent', 0n]])
    })

    it('lets the wallet ask again at once only when nothing was sent', async () => {
      setupHappyPathDefaults()
      mockGetCode.mockReset().mockResolvedValue('0x')
      mockRecordSigned.mockRejectedValueOnce(new Error('x'))
      expect((await post(validBody())).status).toBe(502)
      mockWaitForReceipt.mockRejectedValue(new Error('timeout'))
      const inDoubt = await post(validBody())
      expect([inDoubt.status, inDoubt.body.error]).toEqual([502, 'relay tx unconfirmed'])
      const again = await post(validBody())
      expect([again.status, again.body.error]).toEqual([429, 'address rate limited'])
    })

    it('counts it as sent when nobody can tell', async () => {
      setupHappyPathDefaults()
      mockSendTransaction.mockRejectedValue(new Error('timeout'))
      mockGetTransaction.mockRejectedValue(new Error('rpc down'))
      mockWaitForReceipt.mockRejectedValue(new Error('timeout'))
      const res = await post(validBody())
      expect([res.status, res.body.error]).toEqual([502, 'relay tx unconfirmed'])
      expect(settled()).toEqual([])
    })

    it('keeps the full cost counted when the receipt never came', async () => {
      setupHappyPathDefaults()
      mockWaitForReceipt.mockRejectedValue(new Error('timeout'))
      const res = await post(validBody())
      expect([res.status, res.body.error]).toEqual([502, 'relay tx unconfirmed'])
      expect(settled()).toEqual([])
    })

    it('moves a wallet from the first executor to the current one', async () => {
      setupHappyPathDefaults()
      mockGetCode.mockReset()
      mockGetCode
        .mockResolvedValueOnce(`0xef0100${FIRST_EXECUTOR.slice(2).toLowerCase()}`)
        .mockResolvedValueOnce(BATCH_EXECUTOR_DELEGATION_CODE)
      const res = await post(validBody())
      expect(res.body.status).toBe('delegated')
    })

    it.each(['0x6080', `0xef0100${'9'.repeat(40)}`])('leaves a wallet with other code alone (%s)', async (code) => {
      setupHappyPathDefaults()
      mockGetCode.mockReset()
      mockGetCode.mockResolvedValue(code)
      const res = await post(validBody())
      expect([res.status, res.body.error]).toEqual([409, 'wallet has other code'])
    })

    it('still pays under 1 CELO, with an alert that names no address', async () => {
      setupHappyPathDefaults()
      mockGetBalance.mockResolvedValue(900_000_000_000_000_000n)
      expect((await post(validBody())).status).toBe(200)
      expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(1)
      expect(mockSentryCaptureMessage.mock.calls[0][1].tags.severity).toBe('low')
      expect(JSON.stringify(mockSentryCaptureMessage.mock.calls)).not.toMatch(/0x[0-9a-f]{40}/i)
    })
  })

  it('rejects invalid userAddress', async () => {
    const body = validBody({ userAddress: '0xnothex' })
    const res = await post(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/userAddress/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('rejects chainId !== 42220', async () => {
    const body = validBody({
      signedAuthorization: { chainId: '0x1' },
    })
    const res = await post(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/chainId/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('rejects delegation to a non-TuCop contract address', async () => {
    const body = validBody({
      signedAuthorization: {
        address: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      },
    })
    const res = await post(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/delegation target/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('rejects signature whose recovered signer != userAddress', async () => {
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(
      '0x0000000000000000000000000000000000000bad',
    )
    const res = await post(validBody())
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/signature/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('rejects nonce mismatch (delta > 1)', async () => {
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(2)
    const res = await post(validBody())
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/nonce/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('rejects nonce delta of -1 (stale auth)', async () => {
    // validBody nonce is '0x5' (5); on-chain at 6 => delta = -1
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(6)
    const res = await post(validBody())
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/nonce/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('rejects nonce delta of +1 (future auth)', async () => {
    // validBody nonce is '0x5' (5); on-chain at 4 => delta = +1
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(4)
    const res = await post(validBody())
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/nonce/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('returns already_delegated fast path when user is already delegated', async () => {
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(5)
    mockGetCode.mockResolvedValueOnce(BATCH_EXECUTOR_DELEGATION_CODE)

    const res = await post(validBody())
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      status: 'already_delegated',
      userAddress: VALID_USER,
      delegatedTo: BATCH_EXECUTOR,
    })
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('rejects truncated r (not 32-byte hex)', async () => {
    const body = validBody({
      signedAuthorization: { r: '0x' },
    })
    const res = await post(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/signedAuthorization/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('rejects truncated s (not 32-byte hex)', async () => {
    const body = validBody({
      signedAuthorization: { s: '0x' + 'bb'.repeat(31) },
    })
    const res = await post(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/signedAuthorization/i)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('rate-limits same address within 5 min', async () => {
    setupHappyPathDefaults()
    const first = await post(validBody())
    expect(first.status).toBe(200)

    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(5)
    mockGetCode.mockResolvedValueOnce('0x')
    mockGetBalance.mockResolvedValueOnce(10n * 10n ** 18n)

    const second = await post(validBody())
    expect(second.status).toBe(429)
    expect(second.body.error).toMatch(/rate limited/i)
    expect(second.headers['retry-after']).toBeDefined()
  })

  it('returns 503 when relay wallet balance is below threshold', async () => {
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(5)
    mockGetCode.mockResolvedValueOnce('0x')
    mockGetBalance.mockResolvedValueOnce(1000n)

    const res = await post(validBody())
    expect(res.status).toBe(503)
    expect(res.body.error).toBe('relay balance too low')
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('balance-low: fires ONE Sentry captureMessage per (address, severity) throttle window', async () => {
    // First balance-low request: fires. Second: throttled. Third with a
    // critical-severity balance: fires again (severity escalation resets
    // the throttle key). No private key material appears anywhere in
    // the emitted payload.
    mockSentryCaptureMessage.mockClear()

    // Request 1: warning severity (balance between critical and min)
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(5)
    mockGetCode.mockResolvedValueOnce('0x')
    mockGetBalance.mockResolvedValueOnce(200000000000000000n) // 0.2 CELO
    const r1 = await post(validBody())
    expect(r1.status).toBe(503)
    expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(1)
    const [msg1, opts1] = mockSentryCaptureMessage.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ]
    expect(msg1).toBe('wri_relay_balance_low')
    expect(opts1.level).toBe('warning')
    expect(opts1.fingerprint).toEqual([
      'wri_relay_balance_low',
      'warning',
    ])
    const extra1 = opts1.extra as Record<string, unknown>
    expect(JSON.stringify(extra1)).not.toMatch(/private|secret|walletPk|WRI_RELAY_PK|0x[a-f0-9]{64}/i)
    expect(JSON.stringify(opts1)).not.toContain(RELAY_ADDRESS)
    expect(extra1.balanceWei).toBe('200000000000000000')

    // Request 2: same severity within throttle window -> no new event
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(5)
    mockGetCode.mockResolvedValueOnce('0x')
    mockGetBalance.mockResolvedValueOnce(200000000000000000n)
    const r2 = await post(validBody())
    expect(r2.status).toBe(503)
    expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(1)

    // Request 3: critical severity (below CRITICAL) -> fires (new throttle key)
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(5)
    mockGetCode.mockResolvedValueOnce('0x')
    mockGetBalance.mockResolvedValueOnce(50000000000000000n) // 0.05 CELO
    const r3 = await post(validBody())
    expect(r3.status).toBe(503)
    expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(2)
    const [msg3, opts3] = mockSentryCaptureMessage.mock.calls[1] as [
      string,
      Record<string, unknown>,
    ]
    expect(msg3).toBe('wri_relay_balance_low')
    expect(opts3.level).toBe('error')
    expect(opts3.fingerprint).toEqual([
      'wri_relay_balance_low',
      'critical',
    ])
  })

  it('happy path: submits tx, waits for receipt, verifies delegation, returns 200', async () => {
    setupHappyPathDefaults()
    const res = await post(validBody())
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      status: 'delegated',
      txHash: SAMPLE_TX_HASH,
      userAddress: VALID_USER,
      delegatedTo: BATCH_EXECUTOR,
    })

    expect(mockSendTransaction).toHaveBeenCalledTimes(1)
    expect(mockSendTransaction.mock.calls[0]?.[0]).toEqual({ serializedTransaction: SIGNED })
    const call = mockPrepare.mock.calls[0]?.[0] as Record<string, unknown>
    expect(call.value).toBe(0n)
    expect(call.to).toBe(RELAY_ADDRESS)
    const authList = call.authorizationList as Array<Record<string, unknown>>
    expect(authList).toHaveLength(1)
    expect(authList[0]).toMatchObject({
      address: BATCH_EXECUTOR,
      chainId: 42220,
      nonce: 5,
      yParity: 0,
    })
  })

  it('returns 502 if receipt status is failure', async () => {
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(5)
    mockGetCode.mockResolvedValueOnce('0x')
    mockGetBalance.mockResolvedValueOnce(10n * 10n ** 18n)
    mockSendTransaction.mockResolvedValueOnce(SAMPLE_TX_HASH)
    mockWaitForReceipt.mockResolvedValueOnce({ ...RECEIPT, status: 'reverted' })

    const res = await post(validBody())
    expect(res.status).toBe(502)
    expect(res.body.error).toMatch(/reverted/i)
  })

  it('returns 502 if post-mining code does not show our delegation after retries', async () => {
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(5)
    mockGetCode.mockResolvedValueOnce('0x')
    mockGetBalance.mockResolvedValueOnce(10n * 10n ** 18n)
    mockSendTransaction.mockResolvedValueOnce(SAMPLE_TX_HASH)
    mockWaitForReceipt.mockResolvedValueOnce(RECEIPT)
    mockGetCode.mockResolvedValue('0x')

    const res = await post(validBody())
    expect(res.status).toBe(502)
    expect(res.body.error).toMatch(/unverified/i)
    expect(mockGetCode).toHaveBeenCalledTimes(5)
  })

  it('succeeds after post-mining state lag (retry resolves on 2nd attempt)', async () => {
    mockRecoverAuthorizationAddress.mockResolvedValueOnce(VALID_USER)
    mockGetTransactionCount.mockResolvedValueOnce(5)
    mockGetCode
      .mockResolvedValueOnce('0x')
      .mockResolvedValueOnce('0x')
      .mockResolvedValueOnce(BATCH_EXECUTOR_DELEGATION_CODE)
    mockGetBalance.mockResolvedValueOnce(10n * 10n ** 18n)
    mockSendTransaction.mockResolvedValueOnce(SAMPLE_TX_HASH)
    mockWaitForReceipt.mockResolvedValueOnce(RECEIPT)

    const res = await post(validBody())
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      status: 'delegated',
      txHash: SAMPLE_TX_HASH,
      userAddress: VALID_USER,
      delegatedTo: BATCH_EXECUTOR,
    })
    expect(mockGetCode).toHaveBeenCalledTimes(3)
  })

  it('counts every answer by outcome', async () => {
    const count = async (outcome: string): Promise<number> =>
      (await wriRelayTxOutcomeTotal.get()).values.find((v) => v.labels.outcome === outcome)?.value ?? 0
    const [mismatch, delegated] = [await count('nonce_mismatch'), await count('delegated')]

    mockRecoverAuthorizationAddress.mockResolvedValue(VALID_USER)
    mockGetTransactionCount.mockResolvedValue(6)
    const refused = await post(validBody())
    expect(refused.status).toBe(400)
    expect(refused.body).toEqual({ error: 'nonce mismatch' })

    setupHappyPathDefaults()
    const ok = await post(validBody())
    expect(ok.status).toBe(200)

    expect(await count('nonce_mismatch')).toBe(mismatch + 1)
    expect(await count('delegated')).toBe(delegated + 1)
  })
})
