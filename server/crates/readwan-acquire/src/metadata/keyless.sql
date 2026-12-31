-- SQLite cannot amend a CHECK in place. The migration runner owns the transaction.
CREATE TABLE work_external_refs_v9 (
  id TEXT PRIMARY KEY,
  work_id TEXT REFERENCES works(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('open_library', 'hardcover', 'mangaupdates', 'metron', 'comic_vine', 'gcd', 'anilist', 'apple_books', 'mangadex')),
  external_id TEXT NOT NULL,
  attribution_url TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  has_editions INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (provider, external_id)
) STRICT;
INSERT INTO work_external_refs_v9
  SELECT id, work_id, provider, external_id, attribution_url, payload_json, has_editions, fetched_at, expires_at
  FROM work_external_refs;
DROP TABLE work_external_refs;
ALTER TABLE work_external_refs_v9 RENAME TO work_external_refs;
CREATE INDEX refs_by_work ON work_external_refs(work_id);
CREATE INDEX refs_by_expiry ON work_external_refs(expires_at);
CREATE TRIGGER link_card AFTER UPDATE OF work_id ON work_external_refs WHEN NEW.work_id IS NOT NULL BEGIN
 UPDATE canonical_members SET work_id=NEW.work_id WHERE provider=NEW.provider AND external_id=NEW.external_id;
END;
