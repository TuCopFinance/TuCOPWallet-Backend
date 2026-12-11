-- Receipt log for the Direct, party and platform notices TuCOPRamp sends to
-- POST /api/tucopramp/webhooks/direct. The envelope id is stable across
-- retries, so it is the dedupe key: per-client limit accounting runs only the
-- first time an event is seen.

CREATE TABLE IF NOT EXISTS tucopramp_direct_webhook_events (
  event_id     TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
