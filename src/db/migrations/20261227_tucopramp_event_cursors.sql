-- Last event feed sequence a background reader has applied, per reader.
CREATE TABLE IF NOT EXISTS tucopramp_event_cursors (
  name       TEXT PRIMARY KEY,
  seq        BIGINT NOT NULL CHECK (seq >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
