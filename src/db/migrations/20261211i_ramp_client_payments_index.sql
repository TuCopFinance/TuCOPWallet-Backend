-- A client's payments, newest first, for the payment history.
CREATE INDEX IF NOT EXISTS ramp_client_operations_payments_idx
  ON ramp_client_operations (client_key, service, created_at DESC, operation_id DESC);
