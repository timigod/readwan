CREATE TABLE pending_publications (
  intent_id TEXT PRIMARY KEY REFERENCES acquisition_intents(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL UNIQUE REFERENCES acquisition_jobs(id),
  edition_id TEXT NOT NULL UNIQUE REFERENCES editions(id),
  path TEXT NOT NULL UNIQUE,
  reason TEXT,
  retry_at INTEGER DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS server_missing (
  edition_id TEXT PRIMARY KEY REFERENCES editions(id) ON DELETE CASCADE,
  shelf_id TEXT NOT NULL
) STRICT;

-- Legacy handoffs have an exact job suffix. Preserve the verified display metadata.
INSERT INTO pending_publications(intent_id,job_id,edition_id,path)
SELECT i.id,j.id,e.id,e.owned_library_edition_id
FROM acquisition_intents i JOIN acquisition_jobs j ON j.intent_id=i.id AND j.outcome='imported'
JOIN editions e ON e.work_id=i.work_id
WHERE i.state='imported' AND e.owned_library_edition_id LIKE '%/%'
AND (substr(e.owned_library_edition_id,-length(j.id)-5) IN ('-'||j.id||'.cbz','-'||j.id||'.pdf')
  OR substr(e.owned_library_edition_id,-length(j.id)-6)='-'||j.id||'.epub');
CREATE TEMP TABLE handoff_details AS SELECT * FROM file_details WHERE edition_id IN (SELECT edition_id FROM pending_publications);
UPDATE editions SET owned_library_edition_id=NULL WHERE id IN (SELECT edition_id FROM pending_publications);
INSERT INTO file_details SELECT * FROM handoff_details;
DROP TABLE handoff_details;
