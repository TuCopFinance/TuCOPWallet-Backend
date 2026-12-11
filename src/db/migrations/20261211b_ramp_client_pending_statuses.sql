-- Statuses that arrive by webhook before the proxy recorded the operation
-- they belong to. Applied and deleted once the operation is recorded.

CREATE TABLE IF NOT EXISTS ramp_client_pending_statuses (
  operation_id TEXT PRIMARY KEY,
  status       TEXT NOT NULL,
  status_at    TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ramp_client_pending_statuses_created_at_idx
  ON ramp_client_pending_statuses (created_at);
