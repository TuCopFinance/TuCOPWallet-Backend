-- Webhook events acknowledged without being processed because they failed
-- for a non-transient reason. Ids only, no payload: support refetches the
-- event upstream by id and replays it.

CREATE TABLE IF NOT EXISTS tucopramp_webhook_dead_letters (
  id           BIGSERIAL PRIMARY KEY,
  source       TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  type         TEXT NOT NULL,
  error        TEXT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, event_id)
);
