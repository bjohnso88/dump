-- Claude connector (MCP) login: OAuth clients, one-time codes and tokens. Only hashes of codes and
-- tokens are stored. key_fp ties a token to the AUTH_TOKEN it was granted under, so changing
-- AUTH_TOKEN signs every connector out too.
CREATE TABLE oauth_clients (
  id            TEXT PRIMARY KEY,
  name          TEXT,
  redirect_uris TEXT NOT NULL,   -- JSON array
  created_at    INTEGER NOT NULL
);

CREATE TABLE oauth_codes (
  hash          TEXT PRIMARY KEY,
  client_id     TEXT NOT NULL,
  redirect_uri  TEXT NOT NULL,
  challenge     TEXT NOT NULL,   -- PKCE S256
  key_fp        TEXT NOT NULL,
  expires_at    INTEGER NOT NULL
);

CREATE TABLE oauth_tokens (
  hash          TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,   -- 'access' | 'refresh'
  client_id     TEXT NOT NULL,
  key_fp        TEXT NOT NULL,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX oauth_tokens_exp ON oauth_tokens (expires_at);
