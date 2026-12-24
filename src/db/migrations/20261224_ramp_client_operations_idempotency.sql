-- The Idempotency-Key of the request that made a hold, so a retry of the
-- same request that gets the operation back can drop the holds before it.
ALTER TABLE ramp_client_operations ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
CREATE INDEX IF NOT EXISTS ramp_client_operations_idempotency_idx
  ON ramp_client_operations (client_key, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
