CREATE TABLE IF NOT EXISTS agent_activity (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ts              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  credential_kind TEXT NOT NULL CHECK (credential_kind IN ('token','oauth')),
  credential_id   TEXT NOT NULL,
  label           TEXT NOT NULL,
  tool            TEXT NOT NULL,
  ok              INTEGER NOT NULL CHECK (ok IN (0,1)),
  duration_ms     INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0)
);
CREATE INDEX IF NOT EXISTS idx_agent_activity_user ON agent_activity(user_id, id DESC);
