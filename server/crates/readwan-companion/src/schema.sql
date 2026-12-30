CREATE TABLE IF NOT EXISTS companion_connections (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  audience TEXT NOT NULL CHECK (audience IN ('personal','friends')),
  provider_kind TEXT NOT NULL,
  base_url TEXT NOT NULL,
  secret_ciphertext_or_blob BLOB NOT NULL,
  refresh_token_blob BLOB,
  token_expires_at INTEGER,
  model_id TEXT NOT NULL,
  thinking_depth TEXT NOT NULL,
  supports_vision INTEGER NOT NULL,
  supports_thinking_depth INTEGER NOT NULL,
  catalog_json TEXT NOT NULL,
  managed INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  preset_json TEXT,
  model_chosen INTEGER NOT NULL DEFAULT 0,
  thinking_control TEXT NOT NULL DEFAULT 'none',
  automatic_depth INTEGER NOT NULL DEFAULT 0,
  UNIQUE(account_id, audience)
) STRICT;
-- Triggers cover existing databases as well as new ones.
CREATE TRIGGER IF NOT EXISTS companion_personal_insert BEFORE INSERT ON companion_connections
WHEN NEW.audience='friends' AND NEW.provider_kind NOT IN ('local','responses_api','messages_api','gemini_api')
BEGIN SELECT RAISE(ABORT, 'Personal subscription'); END;
CREATE TRIGGER IF NOT EXISTS companion_personal_update BEFORE UPDATE OF audience,provider_kind ON companion_connections
WHEN NEW.audience='friends' AND NEW.provider_kind NOT IN ('local','responses_api','messages_api','gemini_api')
BEGIN SELECT RAISE(ABORT, 'Personal subscription'); END;

CREATE TABLE IF NOT EXISTS companion_owner_settings (
  owner_account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  share_with_new_friends INTEGER NOT NULL DEFAULT 0,
  friends_model_id TEXT,
  friends_thinking_depth TEXT NOT NULL DEFAULT '',
  friends_thinking_control TEXT NOT NULL DEFAULT 'none',
  friends_automatic_depth INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS companion_friend_grants (
  owner_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  friend_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_account_id,friend_account_id)
) STRICT;
CREATE TABLE IF NOT EXISTS companion_usage_counters (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day_utc TEXT NOT NULL,
  question_count INTEGER NOT NULL,
  PRIMARY KEY (account_id,day_utc)
) STRICT;
CREATE TABLE IF NOT EXISTS companion_ops (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  op_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY(account_id, op_id),
  UNIQUE(account_id, revision)
) STRICT;
CREATE TABLE IF NOT EXISTS companion_threads (
  id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  edition_id TEXT NOT NULL,
  color TEXT,
  anchor_json BLOB NOT NULL,
  generation INTEGER NOT NULL,
  head INTEGER NOT NULL,
  deleted INTEGER NOT NULL,
  sync_revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(account_id,id)
) STRICT;
CREATE INDEX IF NOT EXISTS companion_changes ON companion_threads(account_id,sync_revision);
CREATE TABLE IF NOT EXISTS companion_turns (
  turn_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  question BLOB NOT NULL,
  answer BLOB NOT NULL,
  past_limit INTEGER NOT NULL,
  limit_label TEXT,
  evidence_fraction REAL NOT NULL,
  cited_pages_json TEXT NOT NULL,
  sync_revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(account_id,turn_id),
  UNIQUE(account_id,thread_id,seq),
  FOREIGN KEY(account_id,thread_id) REFERENCES companion_threads(account_id,id) ON DELETE CASCADE
) STRICT;

-- Runs in the sign-in store's own transaction, including revocations outside HTTP.
CREATE TRIGGER IF NOT EXISTS companion_revoke AFTER UPDATE OF revoked_at ON accounts
WHEN NEW.revoked_at IS NOT NULL BEGIN
  DELETE FROM companion_connections WHERE account_id=NEW.id;
  DELETE FROM companion_friend_grants WHERE owner_account_id=NEW.id OR friend_account_id=NEW.id;
  DELETE FROM companion_owner_settings WHERE owner_account_id=NEW.id;
  DELETE FROM companion_usage_counters WHERE account_id=NEW.id;
  DELETE FROM companion_turns WHERE account_id=NEW.id;
  DELETE FROM companion_threads WHERE account_id=NEW.id;
  DELETE FROM companion_ops WHERE account_id=NEW.id;
END;

-- Apply this setting once, when an invitation becomes a new account.
-- Replace the old friend-only trigger inside the startup transaction.
DROP TRIGGER IF EXISTS companion_new_friend;
CREATE TRIGGER companion_new_friend AFTER INSERT ON accounts
WHEN NEW.role!='owner' AND NEW.revoked_at IS NULL BEGIN
  INSERT INTO companion_friend_grants
  SELECT s.owner_account_id,NEW.id,1,NEW.created_at FROM companion_owner_settings s
  JOIN accounts a ON a.id=s.owner_account_id
  WHERE s.share_with_new_friends=1 AND a.role='owner' AND a.revoked_at IS NULL;
END;
