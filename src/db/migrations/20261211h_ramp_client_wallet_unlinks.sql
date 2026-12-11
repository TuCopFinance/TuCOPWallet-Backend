-- Support unlinked a wallet from a document. Operations the wallet placed
-- before then no longer prove it, so a relinked wallet starts unproven.
CREATE TABLE IF NOT EXISTS ramp_client_wallet_unlinks (
  wallet_address  TEXT NOT NULL,
  client_key      TEXT NOT NULL,
  unlinked_at     TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (wallet_address, client_key)
);
