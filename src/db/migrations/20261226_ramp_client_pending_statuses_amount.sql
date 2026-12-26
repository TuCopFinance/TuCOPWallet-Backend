-- The corrected amount a parked status carries, applied with it.
ALTER TABLE ramp_client_pending_statuses ADD COLUMN IF NOT EXISTS amount_units BIGINT;
