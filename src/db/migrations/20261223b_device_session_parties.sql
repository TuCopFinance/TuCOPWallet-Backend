-- Which party a device session was first used with (src/device-attestation).
-- New table only. Both columns are hashes, never the session or party id.
CREATE TABLE IF NOT EXISTS device_session_parties (
  session_ref  TEXT PRIMARY KEY,
  party_ref    TEXT NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS device_session_parties_expires_idx
  ON device_session_parties (expires_at);
