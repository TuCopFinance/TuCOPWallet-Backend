-- Five client levels (the fifth only given by hand), and an index for the
-- per-service totals over all clients that the integrator-wide rules read.

ALTER TABLE ramp_clients DROP CONSTRAINT IF EXISTS ramp_clients_manual_level_check;
ALTER TABLE ramp_clients
  ADD CONSTRAINT ramp_clients_manual_level_check CHECK (manual_level BETWEEN 1 AND 5);

CREATE INDEX IF NOT EXISTS ramp_client_operations_service_idx
  ON ramp_client_operations (service, created_at);
