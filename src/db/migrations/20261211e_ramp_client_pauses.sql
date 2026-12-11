-- A client whose deposits or withdrawals used up the day or month limit is
-- paused for that service until the window resets: the proxy refuses new or
-- re-enabled deposit accounts and withdrawal addresses meanwhile. Accounts and
-- addresses already open keep working upstream, so these limits are soft.
-- One row per client and service; a lifted pause keeps its row until the next.

CREATE TABLE IF NOT EXISTS ramp_client_pauses (
  client_key    TEXT NOT NULL REFERENCES ramp_clients (client_key),
  service       TEXT NOT NULL CHECK (service IN ('deposit', 'withdraw')),
  period        TEXT NOT NULL CHECK (period IN ('day', 'month')),
  paused_until  TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  lifted_at     TIMESTAMPTZ,
  PRIMARY KEY (client_key, service)
);

CREATE INDEX IF NOT EXISTS ramp_client_pauses_open_idx
  ON ramp_client_pauses (paused_until) WHERE lifted_at IS NULL;
