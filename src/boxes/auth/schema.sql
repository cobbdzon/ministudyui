-- auth.db schema (own user_version, starting at 1). Stores identities, wrapped
-- DEKs, invites and agent-token wraps. No study content and no unwrapped keys.
CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(username) BETWEEN 3 AND 32),
  is_admin      INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0,1)),
  recovery_id   TEXT NOT NULL UNIQUE,
  disabled_at   TEXT,
  session_epoch INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE key_wraps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('passphrase','recovery')),
  wrap       TEXT NOT NULL,
  salt       TEXT NOT NULL,
  N          INTEGER NOT NULL,
  r          INTEGER NOT NULL,
  p          INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, kind)
);
CREATE TABLE invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash  TEXT NOT NULL UNIQUE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  used_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE agent_tokens (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_id      TEXT NOT NULL UNIQUE,
  wrap          TEXT NOT NULL,
  salt          TEXT NOT NULL,
  mode          TEXT NOT NULL CHECK (mode IN ('read','write')),
  label         TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at  TEXT,
  revoked_at    TEXT
);
CREATE INDEX idx_agent_tokens_user ON agent_tokens(user_id);
CREATE TABLE oauth_clients (
  id                         INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id                  TEXT NOT NULL UNIQUE,
  client_secret_hash         TEXT,
  source                     TEXT NOT NULL CHECK (source IN ('dcr','manual')),
  client_name                TEXT NOT NULL CHECK (length(client_name) BETWEEN 1 AND 100),
  redirect_uris_json         TEXT NOT NULL,
  scope                      TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL CHECK (token_endpoint_auth_method IN ('none','client_secret_post','client_secret_basic')),
  created_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at               TEXT
);
CREATE INDEX idx_oauth_clients_created ON oauth_clients(created_at);

CREATE TABLE oauth_grants (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id     TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  mode          TEXT NOT NULL CHECK (mode IN ('read','write')),
  scope         TEXT NOT NULL,
  resource      TEXT NOT NULL,
  refresh_wrap  TEXT,
  refresh_salt  TEXT,
  activated_at  TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at  TEXT,
  revoked_at    TEXT
);
CREATE INDEX idx_oauth_grants_lookup ON oauth_grants(user_id, client_id, resource);
CREATE INDEX idx_oauth_grants_activated ON oauth_grants(activated_at);

CREATE TABLE oauth_access_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  grant_id     INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  token_id     TEXT NOT NULL UNIQUE,
  wrap         TEXT NOT NULL,
  salt         TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  revoked_at   TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at TEXT
);
CREATE INDEX idx_oauth_access_grant ON oauth_access_tokens(grant_id);
CREATE INDEX idx_oauth_access_expires ON oauth_access_tokens(expires_at);

CREATE TABLE oauth_refresh_tokens (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  grant_id    INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TEXT NOT NULL,
  consumed_at TEXT,
  replaced_by TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_oauth_refresh_grant ON oauth_refresh_tokens(grant_id);
CREATE INDEX idx_oauth_refresh_expires ON oauth_refresh_tokens(expires_at);

CREATE TABLE oauth_codes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id         TEXT NOT NULL UNIQUE,
  code_hash       TEXT NOT NULL UNIQUE,
  client_id       TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grant_id        INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  redirect_uri    TEXT NOT NULL,
  code_challenge  TEXT NOT NULL CHECK (length(code_challenge) = 43),
  scope           TEXT NOT NULL,
  mode            TEXT NOT NULL CHECK (mode IN ('read','write')),
  resource        TEXT NOT NULL,
  pending_wrap    TEXT,
  pending_salt    TEXT,
  expires_at      TEXT NOT NULL,
  consumed_at     TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_oauth_codes_expires ON oauth_codes(expires_at);

CREATE TABLE agent_activity (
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
CREATE INDEX idx_agent_activity_user ON agent_activity(user_id, id DESC);
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
