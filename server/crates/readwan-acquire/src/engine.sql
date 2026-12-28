CREATE TABLE canonical_works(work_key TEXT PRIMARY KEY) STRICT;
CREATE TABLE canonical_conflicts(work_key TEXT PRIMARY KEY REFERENCES canonical_works) STRICT;
CREATE TABLE canonical_members(
 provider TEXT NOT NULL, external_id TEXT NOT NULL, work_key TEXT NOT NULL REFERENCES canonical_works,
 work_id TEXT REFERENCES works ON DELETE SET NULL, record TEXT NOT NULL, PRIMARY KEY(provider,external_id)
) STRICT;
CREATE INDEX members_by_card ON canonical_members(work_key);
CREATE INDEX members_by_track ON canonical_members(work_id);
CREATE TABLE canonical_redirects(old_key TEXT PRIMARY KEY, work_key TEXT NOT NULL REFERENCES canonical_works) STRICT;
CREATE TRIGGER link_card AFTER UPDATE OF work_id ON work_external_refs WHEN NEW.work_id IS NOT NULL BEGIN
 UPDATE canonical_members SET work_id=NEW.work_id WHERE provider=NEW.provider AND external_id=NEW.external_id;
END;
ALTER TABLE follows ADD COLUMN language TEXT;
ALTER TABLE follows ADD COLUMN unit_kind TEXT;
ALTER TABLE acquisition_intents ADD COLUMN language TEXT;
ALTER TABLE acquisition_intents ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0;
ALTER TABLE acquisition_intents ADD COLUMN replaces TEXT;
ALTER TABLE acquisition_intents ADD COLUMN selected_candidate TEXT;
ALTER TABLE editions ADD COLUMN quality_tier TEXT;
ALTER TABLE editions ADD COLUMN candidate_id TEXT;
ALTER TABLE acquisition_jobs ADD COLUMN retained_tier TEXT;
DROP INDEX one_active_intent_each;
CREATE UNIQUE INDEX one_active_intent_each ON acquisition_intents(work_id,unit_kind,number_start,number_end,ifnull(language,''))
 WHERE state NOT IN ('imported','cancelled');
CREATE UNIQUE INDEX one_replacement ON acquisition_intents(replaces) WHERE state NOT IN ('imported','cancelled');
CREATE TABLE candidate_snapshots(intent_id TEXT NOT NULL REFERENCES acquisition_intents ON DELETE CASCADE,
 revision INTEGER NOT NULL, candidate_id TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(intent_id,candidate_id)) STRICT;
CREATE TABLE removal_suppression(work_id TEXT NOT NULL,unit_kind TEXT NOT NULL,lo REAL NOT NULL,hi REAL NOT NULL,
 PRIMARY KEY(work_id,unit_kind,lo,hi)) STRICT;
CREATE TABLE transfer_progress(intent_id TEXT NOT NULL REFERENCES acquisition_intents ON DELETE CASCADE,
 job_id TEXT NOT NULL REFERENCES acquisition_jobs ON DELETE CASCADE, sequence INTEGER NOT NULL, sample TEXT NOT NULL,
 sampled_at INTEGER NOT NULL, advanced_at INTEGER NOT NULL, PRIMARY KEY(intent_id,job_id)) STRICT;
CREATE TABLE blocked_candidates(work_id TEXT NOT NULL,candidate_id TEXT NOT NULL,PRIMARY KEY(work_id,candidate_id)) STRICT;
CREATE TABLE retired_imports(intent_id TEXT PRIMARY KEY REFERENCES acquisition_intents ON DELETE CASCADE) STRICT;
