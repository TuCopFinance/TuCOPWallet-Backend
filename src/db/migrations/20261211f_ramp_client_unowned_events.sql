-- Deposit and withdrawal notices for an account or address whose owner we do
-- not know yet (made before ownership was recorded, or the notice beat the
-- proxy). They wait here and are charged, in the same transaction, when the
-- owner is recorded. Kept 40 days so a whole month can still be matched.

CREATE TABLE IF NOT EXISTS ramp_client_unowned_events (
  event_id     TEXT PRIMARY KEY,
  type         TEXT NOT NULL CHECK (type IN ('deposit.received', 'withdraw.drained')),
  resource_id  TEXT NOT NULL,
  data         JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ramp_client_unowned_events_resource_idx
  ON ramp_client_unowned_events (resource_id);

CREATE INDEX IF NOT EXISTS ramp_client_unowned_events_created_idx
  ON ramp_client_unowned_events (created_at);
