-- Challenges already used, kept until they would have expired anyway.
CREATE TABLE IF NOT EXISTS device_attest_challenges (
  challenge_id  TEXT PRIMARY KEY,
  expires_at    TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS device_attest_challenges_expires_idx
  ON device_attest_challenges (expires_at);

-- App Attest keys. The counter only goes up, so a copied assertion fails.
CREATE TABLE IF NOT EXISTS device_attest_keys (
  key_id        TEXT PRIMARY KEY,
  public_key    TEXT NOT NULL,
  counter       BIGINT NOT NULL DEFAULT 0,
  environment   TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- P2P orders created through the proxy, for the limits per wallet, device and
-- address. device_ref and ip_ref are keyed hashes, never the value itself.
CREATE TABLE IF NOT EXISTS device_ramp_orders (
  id               BIGSERIAL PRIMARY KEY,
  order_id         TEXT UNIQUE,
  wallet           TEXT NOT NULL,
  device_ref       TEXT,
  ip_ref           TEXT,
  idempotency_key  TEXT,
  status           TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS device_ramp_orders_wallet_idx ON device_ramp_orders (wallet, created_at);
CREATE INDEX IF NOT EXISTS device_ramp_orders_device_idx ON device_ramp_orders (device_ref, created_at);
CREATE INDEX IF NOT EXISTS device_ramp_orders_ip_idx ON device_ramp_orders (ip_ref, created_at);
