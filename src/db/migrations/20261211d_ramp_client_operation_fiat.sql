-- Deposits reported in fiat (COP, BRL, MXN) keep the fiat amount and the rate
-- used to turn it into micro-USDC. With no rate at the time, fx_rate stays
-- NULL and amount_units 0 until a later conversion fills both.

ALTER TABLE ramp_client_operations ADD COLUMN IF NOT EXISTS fiat_amount NUMERIC;
ALTER TABLE ramp_client_operations ADD COLUMN IF NOT EXISTS fiat_currency TEXT;
ALTER TABLE ramp_client_operations ADD COLUMN IF NOT EXISTS fx_rate NUMERIC;
ALTER TABLE ramp_client_operations ADD COLUMN IF NOT EXISTS fx_rate_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS ramp_client_operations_unconverted_idx
  ON ramp_client_operations (fiat_currency)
  WHERE fiat_amount IS NOT NULL AND fx_rate IS NULL;
