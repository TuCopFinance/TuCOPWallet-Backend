-- The phone that asked, as the keyed hash its device session carries.
ALTER TABLE wri_activations ADD COLUMN IF NOT EXISTS device_ref TEXT;
