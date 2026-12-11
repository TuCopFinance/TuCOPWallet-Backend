-- Per-client levels and limits for the TuCOPRamp proxy.
--
-- A client is either a P2P document ('doc:' + HMAC of type and number, the
-- document itself is never stored) or a Direct party ('party:' + pty_ id).
-- The two are not linked: TuCOPRamp gives us no shared identifier that is not
-- personal data.
--
-- Usage is never kept as a running counter. It is the sum of the operations
-- in ramp_client_operations whose status still counts, so a late or replayed
-- webhook only has to set a status and the totals stay right.

CREATE TABLE IF NOT EXISTS ramp_clients (
  client_key           TEXT PRIMARY KEY,
  -- Set by support. NULL means the level follows the promotion rules.
  manual_level         SMALLINT CHECK (manual_level BETWEEN 1 AND 4),
  -- Per-service limit overrides, same shape as one level of the config.
  overrides            JSONB,
  blocked              BOOLEAN NOT NULL DEFAULT false,
  verified             BOOLEAN NOT NULL DEFAULT false,
  last_incident_at     TIMESTAMPTZ,
  incident_count       INTEGER NOT NULL DEFAULT 0,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ramp_client_operations (
  operation_id   TEXT PRIMARY KEY,
  client_key     TEXT NOT NULL REFERENCES ramp_clients (client_key),
  service        TEXT NOT NULL
                 CHECK (service IN ('p2p_onramp', 'p2p_offramp', 'pay', 'withdraw', 'deposit')),
  -- COP for P2P (whole pesos), micro-USDC for the Direct services.
  amount_units   BIGINT NOT NULL CHECK (amount_units >= 0),
  status         TEXT NOT NULL,
  status_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ramp_client_operations_usage_idx
  ON ramp_client_operations (client_key, service, created_at);

-- Who owns a reusable Direct resource (withdrawal or deposit address), so the
-- notices about money moving through it, which carry no party, can be
-- charged to the right client.
CREATE TABLE IF NOT EXISTS ramp_client_resources (
  resource_id  TEXT PRIMARY KEY,
  client_key   TEXT NOT NULL REFERENCES ramp_clients (client_key),
  kind         TEXT NOT NULL CHECK (kind IN ('withdraw', 'deposit')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The P2P client behind a signing wallet, for GET /api/tucopramp/client-limits.
-- Set on every accepted order; the latest document used by a wallet wins.
CREATE TABLE IF NOT EXISTS ramp_client_wallets (
  wallet_address  TEXT PRIMARY KEY,
  client_key      TEXT NOT NULL REFERENCES ramp_clients (client_key),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
