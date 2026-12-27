-- A local file can have different credits and artwork from the work as a whole.
CREATE TABLE file_details (
  edition_id TEXT PRIMARY KEY REFERENCES editions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  author TEXT,
  cover_png BLOB
) STRICT, WITHOUT ROWID;

CREATE TRIGGER forget_file_details AFTER UPDATE OF owned_library_edition_id ON editions
WHEN NEW.owned_library_edition_id IS NOT OLD.owned_library_edition_id
BEGIN
  DELETE FROM file_details WHERE edition_id = NEW.id;
END;
