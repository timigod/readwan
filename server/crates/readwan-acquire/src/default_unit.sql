ALTER TABLE works ADD COLUMN default_unit TEXT
  CHECK (default_unit IN ('book', 'volume', 'chapter', 'issue'));

-- A previously adopted trade may have no numbered editions. Recover its unit
-- from the linked catalogue details while they are still available.
UPDATE works SET default_unit = (
  SELECT CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$[0].unit_kind') END AS unit
  FROM work_external_refs
  WHERE work_id = works.id AND has_editions AND unit IN ('volume', 'issue')
  ORDER BY fetched_at DESC, id LIMIT 1
)
WHERE format_family = 'comic' AND NOT EXISTS (SELECT 1 FROM editions WHERE work_id = works.id);
