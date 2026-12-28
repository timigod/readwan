ALTER TABLE works ADD COLUMN binding TEXT
  CHECK (binding IN ('issue', 'tpb', 'hardcover', 'omnibus'));

-- Prefer the catalogue over a reader's imported copy. Leave unknown bindings open.
UPDATE works SET binding = (
  SELECT edition_kind FROM editions
  WHERE work_id = works.id AND edition_kind IN ('issue', 'tpb', 'hardcover', 'omnibus')
  ORDER BY owned_library_edition_id IS NOT NULL, created_at DESC, id LIMIT 1
) WHERE format_family = 'comic';

-- A previous match may have linked two different collections to the same work.
-- Keep its editions and follows intact. Re-adopt the other record on next use.
UPDATE work_external_refs SET work_id = NULL
WHERE has_editions AND CASE WHEN json_valid(payload_json) THEN
  json_extract(payload_json, '$[1][0].kind') != (SELECT binding FROM works WHERE id = work_id)
END;
