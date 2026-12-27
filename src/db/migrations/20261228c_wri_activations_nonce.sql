-- Which relay wallet signed, and with which nonce: once that nonce is used by
-- another transaction, this one can never be mined.
ALTER TABLE wri_activations ADD COLUMN IF NOT EXISTS relay_address TEXT;
ALTER TABLE wri_activations ADD COLUMN IF NOT EXISTS relay_nonce BIGINT;
