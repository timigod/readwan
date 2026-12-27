-- The acquisition database. It is a file of its own: the library's database already has a table
-- named `editions`, and nothing here needs a transaction that spans both. Times are milliseconds
-- since the Unix epoch.

CREATE TABLE works (
  id TEXT PRIMARY KEY,
  format_family TEXT NOT NULL CHECK (format_family IN ('book', 'manga', 'webtoon', 'comic')),
  canonical_title TEXT NOT NULL,
  sort_title TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',   -- other names, for matching releases
  creators_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('ongoing', 'completed', 'hiatus', 'unknown')),
  cover_url TEXT,
  description TEXT,
  details_provider TEXT,                     -- who the cover and description came from; NULL if from here
  default_direction TEXT NOT NULL CHECK (default_direction IN ('ltr', 'rtl', 'vertical')),
  first_year INTEGER,
  series_volume INTEGER,                     -- 3 for the third comic series of this name
  latest_unit REAL,                          -- the highest number that is out
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX works_by_title ON works(format_family, sort_title);

-- What metadata providers said. All of it can be thrown away and asked for again. A row belongs
-- to no work until someone wants one made from it.
CREATE TABLE work_external_refs (
  id TEXT PRIMARY KEY,
  work_id TEXT REFERENCES works(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('open_library', 'hardcover', 'mangaupdates', 'metron', 'comic_vine')),
  external_id TEXT NOT NULL,
  attribution_url TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  has_editions INTEGER NOT NULL,             -- a search result knows less than a full record
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (provider, external_id)
) STRICT;
CREATE INDEX refs_by_work ON work_external_refs(work_id);
CREATE INDEX refs_by_expiry ON work_external_refs(expires_at);

-- Which records answered a search, so typing the same words again asks nobody.
CREATE TABLE metadata_searches (
  provider TEXT NOT NULL,
  query TEXT NOT NULL,
  external_ids_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (provider, query)
) STRICT, WITHOUT ROWID;

CREATE TABLE editions (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  edition_kind TEXT NOT NULL CHECK (edition_kind IN
    ('single_book', 'chapter', 'volume', 'tankobon', 'omnibus', 'issue', 'tpb', 'hardcover')),
  unit_kind TEXT NOT NULL CHECK (unit_kind IN ('book', 'volume', 'chapter', 'issue')),
  number_start REAL NOT NULL CHECK (number_start >= 0),
  number_end REAL NOT NULL,
  -- A collection's own number, when it is not the number of what it holds: the second deluxe
  -- edition of volumes 4 to 6.
  collection_number REAL,
  title TEXT,
  isbn TEXT,
  language TEXT,
  publisher TEXT,
  release_date TEXT,                         -- as much of YYYY-MM-DD as is known
  owned_library_edition_id TEXT,             -- the library's id for the file; NULL when we do not have it
  quality_score INTEGER,
  created_at INTEGER NOT NULL,
  CHECK (number_end >= number_start)
) STRICT;
CREATE INDEX editions_by_work ON editions(work_id, unit_kind, number_start);
CREATE INDEX editions_owned ON editions(owned_library_edition_id) WHERE owned_library_edition_id IS NOT NULL;

-- The smaller units an edition says it collects: volume 1 holds chapters 1 to 8.
CREATE TABLE edition_contents (
  edition_id TEXT NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
  unit_kind TEXT NOT NULL CHECK (unit_kind IN ('volume', 'chapter', 'issue')),
  number_start REAL NOT NULL CHECK (number_start >= 0),
  number_end REAL NOT NULL,
  PRIMARY KEY (edition_id, unit_kind, number_start),
  CHECK (number_end >= number_start)
) STRICT, WITHOUT ROWID;

CREATE TABLE follows (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  account_id TEXT,                           -- NULL when everyone shares it
  policy TEXT NOT NULL CHECK (policy IN ('pilot_rolling', 'all_released', 'ongoing_only')),
  lookahead_units INTEGER NOT NULL DEFAULT 1 CHECK (lookahead_units >= 0),
  prefetch_threshold_fraction REAL NOT NULL DEFAULT 0.60 CHECK (prefetch_threshold_fraction BETWEEN 0 AND 1),
  upgrade_chapters_to_volumes INTEGER NOT NULL DEFAULT 0 CHECK (upgrade_chapters_to_volumes IN (0, 1)),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  began_after REAL,                          -- the highest number that was out when the follow began
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX one_follow_each ON follows(work_id, ifnull(account_id, ''));

-- Something someone wants, and where it stands. `generation` goes up with every move, and a move
-- must name the generation it saw, so a worker that was overtaken cannot overwrite anything.
CREATE TABLE acquisition_intents (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE RESTRICT,
  account_id TEXT NOT NULL,
  follow_id TEXT REFERENCES follows(id) ON DELETE SET NULL,
  unit_kind TEXT NOT NULL CHECK (unit_kind IN ('book', 'volume', 'chapter', 'issue')),
  number_start REAL NOT NULL CHECK (number_start >= 0),
  number_end REAL NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('requested', 'approved', 'searching', 'queued', 'downloading', 'verifying',
    'imported', 'quarantined', 'failed_retryable', 'needs_manual', 'cancelled')),
  generation INTEGER NOT NULL DEFAULT 0,
  interruptions INTEGER NOT NULL DEFAULT 0,  -- restarts in a row that caught it at work
  note TEXT,                                 -- why it stands where it does, for the owner
  reading_started_at INTEGER,                -- when it stopped counting against the account's cap
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (number_end >= number_start)
) STRICT;
CREATE UNIQUE INDEX one_active_intent_each ON acquisition_intents(work_id, unit_kind, number_start, number_end)
  WHERE state NOT IN ('imported', 'cancelled');
CREATE INDEX intents_by_state ON acquisition_intents(state, created_at);
CREATE INDEX intents_by_account ON acquisition_intents(account_id, created_at);

-- One row for each try at an intent, from the start of the search to however it ended.
CREATE TABLE acquisition_jobs (
  id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL REFERENCES acquisition_intents(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  release_name TEXT,                         -- the copy that was chosen
  transfer_ref TEXT,                         -- how the transfer client calls it, to pick it up again
  outcome TEXT,                              -- the state the try ended in; NULL while it runs
  note TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (intent_id, attempt)
) STRICT;
CREATE UNIQUE INDEX one_open_job_each ON acquisition_jobs(intent_id) WHERE finished_at IS NULL;
