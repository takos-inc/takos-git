-- Personal access tokens: a credential of one person for Git over HTTPS only.
--
-- The value is shown once and never stored; `token_hash` is its SHA-256 and
-- `token_hint` its last four characters, which only help its owner recognise it.
-- Revoking a token deletes the row. Deleting a principal deletes its tokens.
CREATE TABLE IF NOT EXISTS personal_access_tokens (
  id            TEXT PRIMARY KEY,
  principal_id  TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  permission    TEXT NOT NULL CHECK (permission IN ('read', 'write')),
  token_hash    TEXT NOT NULL UNIQUE,
  token_hint    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_personal_access_tokens_principal
  ON personal_access_tokens(principal_id, expires_at);

-- When Accounts last confirmed this person in a browser session, and whether
-- they belonged to this app at that moment. A token cannot ask Accounts itself,
-- so it works only while this evidence is recent. Older Worker versions neither
-- read nor write these columns.
ALTER TABLE principals ADD COLUMN session_verified_at INTEGER;
ALTER TABLE principals ADD COLUMN session_app_member INTEGER NOT NULL DEFAULT 0;
