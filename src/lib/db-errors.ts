// Errors a later retry can get past: the connection, the server's load, a
// timeout, or a lost race with another transaction. Anything else (a bad
// payload, a constraint) fails the same way every time.
const TRANSIENT_CODES = new Set([
  '40001',
  '40P01',
  '53300',
  '53400',
  '57014',
  '57P01',
  '57P02',
  '57P03',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
])

const TRANSIENT_MESSAGE = /connection terminated|connection timeout|timeout exceeded|too many clients|Client has encountered a connection error/i

export function isTransientDbError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const code = (err as { code?: unknown }).code
  if (typeof code === 'string' && (code.startsWith('08') || TRANSIENT_CODES.has(code))) return true
  const message = (err as { message?: unknown }).message
  return typeof message === 'string' && TRANSIENT_MESSAGE.test(message)
}
