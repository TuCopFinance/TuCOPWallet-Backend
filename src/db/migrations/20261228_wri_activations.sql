-- One row per EIP-7702 delegation the relay paid for or tried to pay for.
-- ip_ref is a keyed hash, never the address itself. cost_wei holds the most
-- the transaction can cost until its receipt says what it did cost.
CREATE TABLE IF NOT EXISTS wri_activations (
  id           BIGSERIAL PRIMARY KEY,
  user_address TEXT NOT NULL CHECK (user_address = lower(user_address)),
  executor     TEXT NOT NULL CHECK (executor = lower(executor)),
  ip_ref       TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'sent', 'not_sent', 'reverted', 'unverified', 'delegated')),
  cost_wei     NUMERIC(78, 0) NOT NULL CHECK (cost_wei >= 0),
  tx_hash      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Once per wallet and executor, unless nothing was ever sent.
CREATE UNIQUE INDEX IF NOT EXISTS wri_activations_once
  ON wri_activations (user_address, executor) WHERE status <> 'not_sent';

CREATE INDEX IF NOT EXISTS wri_activations_created_at ON wri_activations (created_at);
