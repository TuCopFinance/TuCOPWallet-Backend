-- Pay quotes this backend answered, so the payment that uses one is charged
-- the quoted amount without trusting the wallet for it, also after a restart.
-- A row past expires_at is dead; the proxy deletes those as it adds new ones.
CREATE TABLE IF NOT EXISTS ramp_client_pay_quotes (
  quote_id       TEXT PRIMARY KEY,
  client_key     TEXT NOT NULL,
  amount_units   BIGINT NOT NULL CHECK (amount_units >= 0),
  fiat_amount    TEXT,
  fiat_currency  TEXT,
  expires_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ramp_client_pay_quotes_expires_idx
  ON ramp_client_pay_quotes (expires_at);
