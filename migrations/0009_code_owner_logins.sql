-- Personal logins that may identify a code owner outside their own namespace.
--
-- A login is chosen by its holder, so a login claimed after this migration names
-- a code owner only in repositories under that login; elsewhere CODEOWNERS lists
-- the verified subject. Logins already held are bound here to the principal that
-- holds them, so existing CODEOWNERS files keep working. Nothing adds rows later.
CREATE TABLE IF NOT EXISTS code_owner_logins (
  login         TEXT PRIMARY KEY COLLATE NOCASE,
  principal_id  TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE
);
INSERT OR IGNORE INTO code_owner_logins (login, principal_id)
  SELECT login, principal_id FROM owners
   WHERE type = 'user' AND principal_id IS NOT NULL;
