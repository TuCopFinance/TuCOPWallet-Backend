// Since 2026-12-17 TuCOPRamp takes a pay quote's amount only as
// destination_amount and answers 400 to amount_cop. App builds released before
// that still send amount_cop, with the same { amount, asset } shape, so their
// pay quotes are renamed here until those builds are gone. Removal: when the
// tucopramp_quote_bridge_total counter stays at zero.

const MAX_QUOTE_BODY_BYTES = 16 * 1024

export function bridgePayQuoteBody(body: Buffer | undefined): Buffer | null {
  if (!body || body.length === 0 || body.length > MAX_QUOTE_BODY_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const quote = parsed as Record<string, unknown>
  if (quote.product !== 'pay') return null
  if (!('amount_cop' in quote) || 'destination_amount' in quote) return null
  const renamed: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(quote)) {
    renamed[key === 'amount_cop' ? 'destination_amount' : key] = value
  }
  return Buffer.from(JSON.stringify(renamed), 'utf8')
}
