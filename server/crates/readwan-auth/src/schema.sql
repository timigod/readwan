CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'friend')),
  -- NULL is Unlimited.
  device_limit INTEGER CHECK (device_limit BETWEEN 1 AND 5),
  auth_epoch INTEGER NOT NULL DEFAULT 1,
  invited_by TEXT REFERENCES accounts(id),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  credential_id TEXT NOT NULL UNIQUE,
  passkey_json TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS credentials_by_account ON credentials(account_id);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pwa', 'browser', 'opds', 'koreader', 'kobo')),
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS active_devices ON devices(account_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS sessions (
  id_digest TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  -- A Safari tab and the Home Screen app of one phone may share a device: one session each.
  surface TEXT NOT NULL CHECK (surface IN ('browser', 'pwa')),
  auth_epoch INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (device_id, surface)
) STRICT;
CREATE INDEX IF NOT EXISTS sessions_by_account ON sessions(account_id);

CREATE TABLE IF NOT EXISTS protocol_grants (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  secret_digest TEXT NOT NULL UNIQUE,
  protocol TEXT NOT NULL CHECK (protocol IN ('opds', 'koreader', 'kobo', 'api')),
  scopes_json TEXT NOT NULL,
  library_ids_json TEXT NOT NULL,
  auth_epoch INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS grants_by_account ON protocol_grants(account_id);
CREATE INDEX IF NOT EXISTS grants_by_device ON protocol_grants(device_id);

CREATE TABLE IF NOT EXISTS invites (
  id_digest TEXT PRIMARY KEY,
  -- NULL when the link was made on the server itself.
  issuer_id TEXT REFERENCES accounts(id),
  label TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'friend')),
  device_limit INTEGER CHECK (device_limit BETWEEN 1 AND 5),
  kind TEXT NOT NULL CHECK (kind IN ('invite', 'recovery', 'add_device')),
  target_account_id TEXT REFERENCES accounts(id),
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  cancelled_at INTEGER,
  CHECK ((kind = 'invite') = (target_account_id IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS invites_by_issuer ON invites(issuer_id);
CREATE INDEX IF NOT EXISTS invites_by_target ON invites(target_account_id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  preference TEXT NOT NULL CHECK (preference IN ('all', 'mine', 'off')),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS push_by_account ON push_subscriptions(account_id);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS ceremonies (
  id_digest TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('register', 'login', 'replace_device')),
  payload_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ceremonies_by_expiry ON ceremonies(expires_at);
