//! The server's own tables. They sit in the same file as the archive crate's page index, under a
//! `server_` prefix, so one query can join a book to its pages.

use std::{path::Path, time::Duration};

use sqlx::{
    Executor, Sqlite, SqlitePool, Transaction,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS server_editions (
  id TEXT PRIMARY KEY,                -- the first half of content_hash
  work_id TEXT NOT NULL,
  content_hash TEXT NOT NULL UNIQUE,  -- SHA-256 of the file
  format_family TEXT,
  served_partial_md5 TEXT,
  converted_mtime_ns INTEGER,
  partial_md5 TEXT NOT NULL,          -- how KOReader names the same file
  format TEXT NOT NULL CHECK (format IN ('manga', 'webtoon', 'comic', 'epub', 'pdf')),
  direction TEXT NOT NULL CHECK (direction IN ('ltr', 'rtl', 'vertical-rl')),
  title TEXT NOT NULL,
  creator TEXT,
  series TEXT,
  language TEXT,
  search_text TEXT NOT NULL,
  sort_key TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  page_count INTEGER,
  sections TEXT NOT NULL,             -- JSON; what a manifest lists as chapters for a book
  has_cover INTEGER NOT NULL,
  display_version INTEGER NOT NULL DEFAULT 0,
  archive_edition INTEGER,            -- editions.id for picture archives
  manifest_revision INTEGER NOT NULL DEFAULT 1,
  added_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS server_editions_by_md5 ON server_editions(partial_md5);
CREATE TABLE IF NOT EXISTS server_files (
  path TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES server_editions(id),
  len INTEGER NOT NULL,
  mtime_ns INTEGER NOT NULL,
  missing INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS server_files_by_edition ON server_files(edition_id, missing);

-- Reading state belongs to the account ids in the auth database.
CREATE TABLE IF NOT EXISTS server_sync_clock (
  account_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS server_sync_ops (
  account_id TEXT NOT NULL,
  op_id TEXT NOT NULL,
  PRIMARY KEY (account_id, op_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS server_progress (
  account_id TEXT NOT NULL,
  edition_id TEXT NOT NULL REFERENCES server_editions(id),
  epoch INTEGER NOT NULL,
  resume_fraction REAL NOT NULL,
  resume_canonical TEXT NOT NULL,
  resume_event_id TEXT NOT NULL,
  resume_explicit INTEGER NOT NULL,
  furthest_fraction REAL NOT NULL,
  furthest_canonical TEXT NOT NULL,
  completed INTEGER NOT NULL,
  sync_revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, edition_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS server_progress_by_revision ON server_progress(account_id, sync_revision);
CREATE TABLE IF NOT EXISTS server_annotations (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL,
  edition_id TEXT NOT NULL REFERENCES server_editions(id),
  anchor TEXT NOT NULL,
  quote TEXT NOT NULL,
  color TEXT NOT NULL,
  body TEXT NOT NULL,
  conflict_body TEXT,                 -- the last of conflict_bodies, for clients that know only one
  revision INTEGER NOT NULL,
  deleted_at INTEGER,                 -- a tombstone, kept for good
  sync_revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  conflict_bodies TEXT NOT NULL DEFAULT '[]', -- JSON; every text the reader has not settled yet
  PRIMARY KEY (account_id, id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS server_annotations_by_revision ON server_annotations(account_id, sync_revision);
CREATE TABLE IF NOT EXISTS server_koreader (
  account_id TEXT NOT NULL,
  edition_id TEXT NOT NULL REFERENCES server_editions(id),
  event_id TEXT NOT NULL,
  device TEXT NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (account_id, edition_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS server_hidden(account_id TEXT NOT NULL,edition_id TEXT NOT NULL REFERENCES server_editions(id),PRIMARY KEY(account_id,edition_id)) STRICT;
CREATE TABLE IF NOT EXISTS server_operations(operation_id TEXT NOT NULL,edition_id TEXT NOT NULL,paths TEXT NOT NULL,replacement TEXT,PRIMARY KEY(operation_id,edition_id)) STRICT;
CREATE TABLE IF NOT EXISTS server_follow_progress(
    account_id TEXT NOT NULL,edition_id TEXT NOT NULL,revision INTEGER NOT NULL,
    person INTEGER NOT NULL,retry_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(account_id,edition_id)
) STRICT;
CREATE TABLE IF NOT EXISTS server_tracks(edition_id TEXT PRIMARY KEY REFERENCES server_editions(id),series_id TEXT,ordinal REAL,unit_kind TEXT,quality_tier TEXT,work_key TEXT) STRICT;
CREATE INDEX IF NOT EXISTS server_tracks_next ON server_tracks(series_id,unit_kind,ordinal);
CREATE TABLE IF NOT EXISTS server_requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  title TEXT NOT NULL,
  creator TEXT,
  format TEXT,
  note TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'fulfilled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS server_requests_by_account ON server_requests(account_id, status);
CREATE TABLE IF NOT EXISTS server_deliveries (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES server_requests(id),
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,            -- NULL once delivered or given up
  delivered_at INTEGER,
  last_error TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS server_deliveries_due ON server_deliveries(next_attempt_at)
  WHERE next_attempt_at IS NOT NULL;
";

#[derive(Clone)]
pub struct Db {
    pub read: SqlitePool,
    write: SqlitePool,
}

impl Db {
    pub async fn open(path: &Path) -> sqlx::Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            // An acknowledged write has reached the disk.
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(Duration::from_secs(10));
        let write = SqlitePoolOptions::new().max_connections(1).connect_with(options.clone()).await?;
        write.execute(SCHEMA).await?;
        upgrade(&write).await?;
        let read = SqlitePoolOptions::new()
            .max_connections(8)
            .connect_with(options.create_if_missing(false).read_only(true))
            .await?;
        Ok(Self { read, write })
    }

    /// Takes SQLite's write lock at once, so what the transaction reads cannot change under it.
    pub async fn begin(&self) -> sqlx::Result<Transaction<'static, Sqlite>> {
        self.write.begin_with("BEGIN IMMEDIATE").await
    }
}

/// Bring a database made by an earlier version up to [`SCHEMA`].
async fn upgrade(write: &SqlitePool) -> sqlx::Result<()> {
    let mut db = write.begin_with("BEGIN IMMEDIATE").await?;
    if !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM pragma_table_info('server_editions') WHERE name = 'display_version')",
    )
    .fetch_one(&mut *db)
    .await?
    {
        db.execute("ALTER TABLE server_editions ADD COLUMN display_version INTEGER NOT NULL DEFAULT 0").await?;
    }
    for (column, migration) in [
        ("format_family", "ALTER TABLE server_editions ADD COLUMN format_family TEXT"),
        ("served_partial_md5", "ALTER TABLE server_editions ADD COLUMN served_partial_md5 TEXT"),
        ("converted_mtime_ns", "ALTER TABLE server_editions ADD COLUMN converted_mtime_ns INTEGER"),
    ] {
        if !sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM pragma_table_info('server_editions') WHERE name=?)")
            .bind(column).fetch_one(&mut *db).await?
        {
            db.execute(migration).await?;
        }
    }
    db.execute("CREATE INDEX IF NOT EXISTS server_editions_served_md5 ON server_editions(served_partial_md5)").await?;
    let current: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pragma_table_info('server_annotations') WHERE name = 'conflict_bodies')",
    )
    .fetch_one(&mut *db)
    .await?;
    if !current {
        // Notes used to keep one conflicting text. Carry it over.
        db.execute(
            "ALTER TABLE server_annotations ADD COLUMN conflict_bodies TEXT NOT NULL DEFAULT '[]';
             UPDATE server_annotations SET conflict_bodies = json_array(conflict_body)
             WHERE conflict_body IS NOT NULL;",
        )
        .await?;
    }
    // Sources include preserved originals that must never be used as served files.
    db.execute(
        "CREATE TABLE IF NOT EXISTS server_sources (
            path TEXT PRIMARY KEY,
            edition_id TEXT NOT NULL REFERENCES server_editions(id),
            content_hash TEXT NOT NULL,
            preserved INTEGER NOT NULL,
            removed INTEGER NOT NULL DEFAULT 0
         ) STRICT;
         CREATE INDEX IF NOT EXISTS server_sources_by_edition ON server_sources(edition_id);",
    ).await?;
    db.commit().await
}

/// Milliseconds since the Unix epoch.
pub fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}
