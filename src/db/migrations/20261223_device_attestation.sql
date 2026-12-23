-- Device attestation for the ramp proxy (src/device-attestation). New tables
-- only. Identifiers are stored as SHA-256 hex, never as sent by the device.

-- Challenges already spent, kept until they would have expired anyway.
CREATE TABLE IF NOT EXISTS device_attest_challenges (
  challenge_ref  TEXT PRIMARY KEY,
  expires_at     TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS device_attest_challenges_expires_idx
  ON device_attest_challenges (expires_at);

-- App Attest public keys. The counter only goes up, so a copied assertion fails.
CREATE TABLE IF NOT EXISTS device_attest_keys (
  key_ref       TEXT PRIMARY KEY,
  public_key    TEXT NOT NULL,
  counter       BIGINT NOT NULL DEFAULT 0,
  environment   TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
