-- A P2P document is typed by the caller and not checked upstream, so a wallet
-- only speaks for a document once it completed an operation for it
-- (proven_at). Until then the wallet runs on its own small share and cannot
-- lock the document's other wallets out.

ALTER TABLE ramp_client_wallets ADD COLUMN IF NOT EXISTS proven_at TIMESTAMPTZ;

-- The signing wallet of a P2P order, so its holds can be told apart.
ALTER TABLE ramp_client_operations ADD COLUMN IF NOT EXISTS wallet_address TEXT;

CREATE INDEX IF NOT EXISTS ramp_client_operations_wallet_idx
  ON ramp_client_operations (client_key, wallet_address)
  WHERE wallet_address IS NOT NULL;

-- Links made before this migration: a document with a single wallet and a
-- completed operation can only have completed it from that wallet.
UPDATE ramp_client_wallets w
   SET proven_at = now()
 WHERE w.proven_at IS NULL
   AND (SELECT count(*) FROM ramp_client_wallets x WHERE x.client_key = w.client_key) = 1
   AND EXISTS (
     SELECT 1 FROM ramp_client_operations o
      WHERE o.client_key = w.client_key
        AND o.status IN ('COMPLETED', 'completed')
   );

-- Every support change, with what it changed and who made it.
CREATE TABLE IF NOT EXISTS ramp_client_admin_log (
  id           BIGSERIAL PRIMARY KEY,
  client_hash  TEXT NOT NULL,
  actor        TEXT,
  change       JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ramp_client_admin_log_client_idx
  ON ramp_client_admin_log (client_hash, created_at);
