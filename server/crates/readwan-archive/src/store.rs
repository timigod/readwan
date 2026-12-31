//! SQLite library store.
//!
//! One connection does all the writing. It takes jobs from two queues and always empties the
//! interactive one (sign-in, revocation, reading progress) before starting the next background
//! import job. Background jobs are kept short, so the wait is at most one of them. Reads use
//! their own read-only pool and are never blocked in WAL mode.

mod upgrade;

use std::{
    path::Path,
    pin::Pin,
    time::{Duration, Instant},
};

use readwan_core::ReadingDirection;
use sha2::{Digest, Sha256};
use sqlx::{
    Connection, Executor, SqliteConnection, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};
use tokio::sync::{mpsc, oneshot};

use crate::{
    PageLocation,
    import::{AnalysedEdition, AnalysedPage},
    zip_index::{CompressionMethod, FileStamp},
};

/// First SQLite release with the WAL-reset corruption fix.
pub const MIN_SQLITE_VERSION: (u32, u32, u32) = (3, 51, 3);
/// Pages written per background transaction.
const PAGES_PER_BATCH: usize = 64;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  auth_epoch INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  device_limit INTEGER            -- NULL means unlimited
) STRICT;
CREATE TABLE IF NOT EXISTS devices (
  token_hash BLOB PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  auth_epoch INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS devices_by_account ON devices(account_id);
CREATE TABLE IF NOT EXISTS editions (
  id INTEGER PRIMARY KEY,
  content_hash TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  direction TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS edition_display (
  edition_id INTEGER PRIMARY KEY REFERENCES editions(id) ON DELETE CASCADE,
  author TEXT,
  cover_page INTEGER NOT NULL CHECK (cover_page >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  edition_id INTEGER NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
  len INTEGER NOT NULL,
  mtime_ns INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS files_by_edition ON files(edition_id);
CREATE TABLE IF NOT EXISTS pages (
  edition_id INTEGER NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
  page_index INTEGER NOT NULL,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  data_offset INTEGER NOT NULL,
  compressed_length INTEGER NOT NULL,
  decoded_length INTEGER NOT NULL,
  deflated INTEGER NOT NULL,
  crc32 INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  is_greyscale INTEGER NOT NULL,
  crop_rect TEXT,
  spread_with INTEGER,
  geometry TEXT NOT NULL,
  PRIMARY KEY (edition_id, page_index)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS progress (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  edition_id INTEGER NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  resume_page INTEGER NOT NULL,
  furthest_page INTEGER NOT NULL,
  PRIMARY KEY (account_id, edition_id)
) STRICT, WITHOUT ROWID;
";

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error(transparent)]
    Sql(#[from] sqlx::Error),
    #[error("linked SQLite {found} is older than the required 3.51.3")]
    SqliteTooOld { found: String },
    #[error("the database writer has stopped")]
    WriterStopped,
    #[error("not signed in, or access was revoked")]
    Unauthorized,
    #[error("this account already has its {limit} allowed devices")]
    DeviceLimit { limit: i64 },
    #[error("no such account, edition or page")]
    NotFound,
}

type Result<T> = std::result::Result<T, StoreError>;
type JobFuture<'c, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'c>>;
type Job = Box<dyn for<'c> FnOnce(&'c mut SqliteConnection) -> Pin<Box<dyn Future<Output = ()> + Send + 'c>> + Send>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lane {
    Interactive,
    Background,
}

/// A signed-in device's secret. Only its hash is stored.
#[derive(Clone, PartialEq, Eq)]
pub struct DeviceToken(pub [u8; 32]);

impl DeviceToken {
    fn hash(&self) -> Vec<u8> {
        Sha256::digest(self.0).to_vec()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Session {
    pub account: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredPage {
    pub path: String,
    pub stamp: FileStamp,
    pub media_type: String,
    pub location: PageLocation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Progress {
    /// Goes up each time the reader starts the book again.
    pub epoch: i64,
    pub resume_page: u32,
    pub furthest_page: u32,
}

#[derive(Clone)]
pub struct Store {
    interactive: mpsc::Sender<Job>,
    background: mpsc::Sender<Job>,
    readers: SqlitePool,
    sqlite_version: String,
}

impl Store {
    pub async fn open(path: &Path) -> Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            // An acknowledged write has reached the disk, not just the page cache.
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(Duration::from_secs(10));
        let mut writer = SqliteConnection::connect_with(&options).await?;
        let sqlite_version: String = sqlx::query_scalar("SELECT sqlite_version()").fetch_one(&mut writer).await?;
        if !is_new_enough(&sqlite_version) {
            return Err(StoreError::SqliteTooOld { found: sqlite_version });
        }
        writer.execute(SCHEMA).await?;

        let readers = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(options.create_if_missing(false).read_only(true))
            .await?;
        let (interactive, interactive_jobs) = mpsc::channel(256);
        // A short queue makes scan threads wait instead of piling finished editions up in memory.
        let (background, background_jobs) = mpsc::channel(2);
        tokio::spawn(run_writer(writer, interactive_jobs, background_jobs));
        let store = Self { interactive, background, readers, sqlite_version };
        let worker = store.clone();
        tokio::spawn(async move {
            if let Err(error) = worker.upgrade_stale_geometry().await {
                eprintln!("Panel refresh failed: {error}");
            }
        });
        Ok(store)
    }

    pub fn sqlite_version(&self) -> &str {
        &self.sqlite_version
    }

    /// Run `work` in its own `BEGIN IMMEDIATE` transaction on the writer connection.
    async fn write<T, F>(&self, lane: Lane, work: F) -> Result<T>
    where
        T: Send + 'static,
        F: for<'c> FnOnce(&'c mut SqliteConnection) -> JobFuture<'c, T> + Send + 'static,
    {
        let (reply, result) = oneshot::channel();
        let job: Job = Box::new(move |conn| {
            Box::pin(async move {
                // The caller may have gone away; the write still counts.
                let _ = reply.send(in_transaction(conn, work).await);
            })
        });
        let queue = match lane {
            Lane::Interactive => &self.interactive,
            Lane::Background => &self.background,
        };
        queue.send(job).await.map_err(|_| StoreError::WriterStopped)?;
        result.await.map_err(|_| StoreError::WriterStopped)?
    }

    // --- accounts -------------------------------------------------------------------------

    pub async fn create_account(&self, name: &str, device_limit: Option<u32>) -> Result<i64> {
        let name = name.to_owned();
        self.write(Lane::Interactive, move |c| {
            Box::pin(async move {
                let done = sqlx::query("INSERT INTO accounts (name, device_limit) VALUES (?, ?)")
                    .bind(name)
                    .bind(device_limit)
                    .execute(c)
                    .await?;
                Ok(done.last_insert_rowid())
            })
        })
        .await
    }

    /// Add a device. Counting and inserting happen in one write transaction, so two devices
    /// racing for the last place cannot both get it.
    pub async fn add_device(&self, account: i64, name: &str) -> Result<DeviceToken> {
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret).expect("the operating system provides randomness");
        let token = DeviceToken(secret);
        let (hash, name) = (token.hash(), name.to_owned());
        self.write(Lane::Interactive, move |c| {
            Box::pin(async move {
                let (epoch, limit, in_use): (i64, Option<i64>, i64) = sqlx::query_as(
                    "SELECT auth_epoch, device_limit,
                       (SELECT count(*) FROM devices d WHERE d.account_id = a.id AND d.auth_epoch = a.auth_epoch)
                     FROM accounts a WHERE id = ? AND revoked = 0",
                )
                .bind(account)
                .fetch_optional(&mut *c)
                .await?
                .ok_or(StoreError::Unauthorized)?;
                if let Some(limit) = limit.filter(|&l| in_use >= l) {
                    return Err(StoreError::DeviceLimit { limit });
                }
                sqlx::query("INSERT INTO devices (token_hash, account_id, name, auth_epoch) VALUES (?, ?, ?, ?)")
                    .bind(hash)
                    .bind(account)
                    .bind(name)
                    .bind(epoch)
                    .execute(c)
                    .await?;
                Ok(())
            })
        })
        .await?;
        Ok(token)
    }

    /// End every session of an account in one transaction. Returns a moment after the commit:
    /// any request that starts later is refused.
    pub async fn revoke_account(&self, account: i64) -> Result<Instant> {
        self.write(Lane::Interactive, move |c| {
            Box::pin(async move {
                let done = sqlx::query("UPDATE accounts SET auth_epoch = auth_epoch + 1, revoked = 1 WHERE id = ?")
                    .bind(account)
                    .execute(&mut *c)
                    .await?;
                if done.rows_affected() == 0 {
                    return Err(StoreError::NotFound);
                }
                sqlx::query("DELETE FROM devices WHERE account_id = ?").bind(account).execute(c).await?;
                Ok(())
            })
        })
        .await?;
        Ok(Instant::now())
    }

    /// Checked against the database on every request; there is no cache to go stale.
    pub async fn authorize(&self, token: &DeviceToken) -> Result<Session> {
        let account = sqlx::query_scalar(AUTHORIZE).bind(token.hash()).fetch_optional(&self.readers).await?;
        account.map(|account| Session { account }).ok_or(StoreError::Unauthorized)
    }

    // --- reading --------------------------------------------------------------------------

    /// Save progress. Access is checked inside the write itself, so a revocation that commits
    /// first wins even over a request already on its way.
    pub async fn save_progress(&self, token: &DeviceToken, edition: i64, p: Progress) -> Result<()> {
        let hash = token.hash();
        self.write(Lane::Interactive, move |c| {
            Box::pin(async move {
                let saved = sqlx::query(
                    "INSERT INTO progress (account_id, edition_id, epoch, resume_page, furthest_page)
                     SELECT a.id, e.id, ?3, ?4, max(?4, ?5)
                     FROM devices d
                     JOIN accounts a ON a.id = d.account_id AND a.auth_epoch = d.auth_epoch AND a.revoked = 0
                     JOIN editions e ON e.id = ?2 AND e.ready = 1 AND e.page_count > max(?4, ?5)
                     WHERE d.token_hash = ?1
                     ON CONFLICT DO UPDATE SET
                       resume_page = excluded.resume_page,
                       furthest_page = CASE WHEN excluded.epoch > epoch THEN excluded.furthest_page
                                            ELSE max(furthest_page, excluded.furthest_page) END,
                       epoch = excluded.epoch
                     WHERE excluded.epoch >= epoch",
                )
                .bind(&hash)
                .bind(edition)
                .bind(p.epoch)
                .bind(p.resume_page)
                .bind(p.furthest_page)
                .execute(&mut *c)
                .await?;
                if saved.rows_affected() > 0 {
                    return Ok(());
                }
                // Nothing written: refused, no such page, or an older reading, which is fine.
                let account: Option<i64> =
                    sqlx::query_scalar(AUTHORIZE).bind(hash).fetch_optional(&mut *c).await?;
                account.ok_or(StoreError::Unauthorized)?;
                let known: Option<i64> =
                    sqlx::query_scalar("SELECT id FROM editions WHERE id = ? AND ready = 1 AND page_count > ?")
                        .bind(edition)
                        .bind(p.resume_page.max(p.furthest_page))
                        .fetch_optional(c)
                        .await?;
                known.map(|_| ()).ok_or(StoreError::NotFound)
            })
        })
        .await
    }

    pub async fn progress(&self, session: Session, edition: i64) -> Result<Option<Progress>> {
        let row: Option<(i64, u32, u32)> = sqlx::query_as(
            "SELECT epoch, resume_page, furthest_page FROM progress WHERE account_id = ? AND edition_id = ?",
        )
        .bind(session.account)
        .bind(edition)
        .fetch_optional(&self.readers)
        .await?;
        Ok(row.map(|(epoch, resume_page, furthest_page)| Progress { epoch, resume_page, furthest_page }))
    }

    /// Find a page for a signed-in device. Access and lookup are one statement: they see the same
    /// moment of the database, and a page turn costs a single round trip.
    pub async fn page(&self, token: &DeviceToken, edition: i64, page: u32) -> Result<StoredPage> {
        type Row = (String, i64, i64, String, i64, i64, i64, bool, u32);
        let row: Option<Row> = sqlx::query_as(
            "SELECT f.path, f.len, f.mtime_ns, p.media_type, p.data_offset, p.compressed_length,
                    p.decoded_length, p.deflated, p.crc32
             FROM devices d
             JOIN accounts a ON a.id = d.account_id AND a.auth_epoch = d.auth_epoch AND a.revoked = 0
             JOIN editions e ON e.id = ?2 AND e.ready = 1
             JOIN pages p ON p.edition_id = e.id AND p.page_index = ?3
             JOIN files f ON f.edition_id = e.id
             WHERE d.token_hash = ?1 LIMIT 1",
        )
        .bind(token.hash())
        .bind(edition)
        .bind(page)
        .fetch_optional(&self.readers)
        .await?;
        let Some((path, len, mtime_ns, media_type, offset, compressed, decoded, deflated, crc32)) = row else {
            self.authorize(token).await?;
            return Err(StoreError::NotFound);
        };
        Ok(StoredPage {
            path,
            stamp: FileStamp { len: len as u64, mtime_ns },
            media_type,
            location: PageLocation {
                data_offset: offset as u64,
                compressed_length: compressed as u64,
                decoded_length: decoded as u64,
                method: if deflated { CompressionMethod::Deflated } else { CompressionMethod::Stored },
                crc32,
            },
        })
    }

    /// The page's stored geometry manifest, as JSON.
    pub async fn geometry(&self, edition: i64, page: u32) -> Result<String> {
        sqlx::query_scalar(
            "SELECT geometry FROM pages p JOIN editions e ON e.id = p.edition_id
             WHERE edition_id = ? AND page_index = ? AND ready = 1",
        )
        .bind(edition)
        .bind(page)
        .fetch_optional(&self.readers)
        .await?
        .ok_or(StoreError::NotFound)
    }

    /// Editions that can be read now, as `(id, page_count, whether the first page is deflated)`.
    /// One whose only file was replaced by different bytes is left out, but keeps its progress.
    pub async fn editions(&self) -> Result<Vec<(i64, u32, bool)>> {
        Ok(sqlx::query_as(
            "SELECT e.id, e.page_count, p.deflated FROM editions e
             JOIN pages p ON p.edition_id = e.id AND p.page_index = 0
             WHERE e.ready = 1 AND EXISTS (SELECT 1 FROM files f WHERE f.edition_id = e.id) ORDER BY e.id",
        )
        .fetch_all(&self.readers)
        .await?)
    }

    /// The cover references an existing page. Read its bytes through the
    /// ordinary authenticated page reader, with no duplicate image in SQLite.
    pub async fn book_info(&self, edition: i64) -> Result<(crate::book_info::BookInfo, u32)> {
        let (title, author, cover): (String, Option<String>, u32) = sqlx::query_as(
            "SELECT e.title, d.author, d.cover_page FROM editions e JOIN edition_display d
             ON d.edition_id = e.id WHERE e.id = ? AND e.ready = 1",
        )
        .bind(edition).fetch_optional(&self.readers).await?.ok_or(StoreError::NotFound)?;
        Ok((crate::book_info::BookInfo { title, author }, cover))
    }

    // --- import ---------------------------------------------------------------------------

    pub(crate) async fn edition_for_file(&self, path: &Path, stamp: FileStamp) -> Result<Option<i64>> {
        Ok(sqlx::query_scalar(
            "SELECT e.id FROM files f JOIN editions e ON e.id = f.edition_id
             JOIN edition_display d ON d.edition_id = e.id
             WHERE f.path = ? AND f.len = ? AND f.mtime_ns = ? AND e.ready = 1",
        )
        .bind(path_text(path))
        .bind(stamp.len as i64)
        .bind(stamp.mtime_ns)
        .fetch_optional(&self.readers)
        .await?)
    }

    /// Point `path` at the edition with these bytes, if there is one.
    pub(crate) async fn link_file(&self, path: &Path, stamp: FileStamp, hash: &str) -> Result<Option<i64>> {
        let (path, hash) = (path_text(path), hash.to_owned());
        self.write(Lane::Background, move |c| {
            Box::pin(async move {
                let edition: Option<i64> =
                    sqlx::query_scalar("SELECT id FROM editions JOIN edition_display d ON d.edition_id = editions.id
                        WHERE content_hash = ? AND ready = 1")
                        .bind(hash)
                        .fetch_optional(&mut *c)
                        .await?;
                if let Some(edition) = edition {
                    upsert_file(c, &path, edition, stamp).await?;
                }
                Ok(edition)
            })
        })
        .await
    }

    /// Store an edition and return `(id, whether it is new)`. Large editions go in as several
    /// short transactions and only become visible with the last one. An import that was cut
    /// short is picked up again by running it again.
    pub(crate) async fn add_edition(
        &self,
        path: &Path,
        stamp: FileStamp,
        edition: AnalysedEdition,
    ) -> Result<(i64, bool)> {
        let AnalysedEdition { content_hash, title, author, cover_page, direction, pages } = edition;
        let page_count = pages.len() as i64;
        let direction = match direction {
            ReadingDirection::Ltr => "ltr",
            ReadingDirection::Rtl => "rtl",
            ReadingDirection::VerticalRl => "vertical-rl",
        };
        let mut batches = Vec::new();
        let mut rest = pages.into_iter().enumerate().peekable();
        while rest.peek().is_some() {
            batches.push(rest.by_ref().take(PAGES_PER_BATCH).collect::<Vec<_>>());
        }
        let last = batches.len().saturating_sub(1);
        let mut outcome = (0, false);
        for (i, batch) in batches.into_iter().enumerate() {
            let (hash, title, file) = (content_hash.clone(), title.clone(), path_text(path));
            let author = author.clone();
            outcome = self
                .write(Lane::Background, move |c| {
                    Box::pin(async move {
                        sqlx::query(
                            "INSERT INTO editions (content_hash, title, direction, page_count)
                             VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
                        )
                        .bind(&hash)
                        .bind(&title)
                        .bind(direction)
                        .bind(page_count)
                        .execute(&mut *c)
                        .await?;
                        let (id, ready): (i64, bool) =
                            sqlx::query_as("SELECT id, ready FROM editions WHERE content_hash = ?")
                                .bind(&hash)
                                .fetch_one(&mut *c)
                                .await?;
                        if !ready {
                            for (index, page) in &batch {
                                insert_page(c, id, *index, page).await?;
                            }
                        }
                        // Older imports have pages and reading progress, but no
                        // display record. Refresh those fields on the next scan.
                        if i == last || ready {
                            let added = sqlx::query(
                                "INSERT OR IGNORE INTO edition_display (edition_id, author, cover_page) VALUES (?, ?, ?)",
                            ).bind(id).bind(author).bind(cover_page).execute(&mut *c).await?;
                            if ready && added.rows_affected() != 0 {
                                sqlx::query("UPDATE editions SET title = ? WHERE id = ?")
                                    .bind(title).bind(id).execute(&mut *c).await?;
                            }
                        }
                        if i == last {
                            upsert_file(c, &file, id, stamp).await?;
                            sqlx::query("UPDATE editions SET ready = 1 WHERE id = ?").bind(id).execute(c).await?;
                        }
                        Ok((id, !ready))
                    })
                })
                .await?;
            if !outcome.1 && i != last {
                // Another importer finished the same bytes first: only the path is left to add.
                let id = self.link_file(path, stamp, &content_hash).await?;
                return Ok((id.ok_or(StoreError::NotFound)?, false));
            }
        }
        Ok(outcome)
    }
}

const AUTHORIZE: &str = "SELECT a.id FROM devices d JOIN accounts a ON a.id = d.account_id
     WHERE d.token_hash = ? AND d.auth_epoch = a.auth_epoch AND a.revoked = 0";

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

async fn upsert_file(c: &mut SqliteConnection, path: &str, edition: i64, stamp: FileStamp) -> Result<()> {
    sqlx::query(
        "INSERT INTO files (path, edition_id, len, mtime_ns) VALUES (?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET edition_id = excluded.edition_id, len = excluded.len, mtime_ns = excluded.mtime_ns",
    )
    .bind(path)
    .bind(edition)
    .bind(stamp.len as i64)
    .bind(stamp.mtime_ns)
    .execute(c)
    .await?;
    Ok(())
}

async fn insert_page(c: &mut SqliteConnection, edition: i64, index: usize, page: &AnalysedPage) -> Result<()> {
    let json = |v: serde_json::Result<String>| v.map_err(|e| StoreError::Sql(sqlx::Error::Encode(Box::new(e))));
    let g = &page.geometry;
    let crop = g.crop_rect.map(|r| json(serde_json::to_string(&r))).transpose()?;
    sqlx::query(
        "INSERT OR REPLACE INTO pages (edition_id, page_index, name, media_type, data_offset, compressed_length,
           decoded_length, deflated, crc32, width, height, is_greyscale, crop_rect, spread_with, geometry)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(edition)
    .bind(index as i64)
    .bind(&page.name)
    .bind(page.media_type)
    .bind(page.location.data_offset as i64)
    .bind(page.location.compressed_length as i64)
    .bind(page.location.decoded_length as i64)
    .bind(page.location.method == CompressionMethod::Deflated)
    .bind(page.location.crc32)
    .bind(g.width)
    .bind(g.height)
    .bind(g.is_greyscale)
    .bind(crop)
    .bind(page.spread_with)
    .bind(json(serde_json::to_string(g))?)
    .execute(c)
    .await?;
    Ok(())
}

async fn in_transaction<T>(
    conn: &mut SqliteConnection,
    work: impl for<'c> FnOnce(&'c mut SqliteConnection) -> JobFuture<'c, T>,
) -> Result<T> {
    conn.execute("BEGIN IMMEDIATE").await?;
    let result = match work(&mut *conn).await {
        Ok(value) => conn.execute("COMMIT").await.map(|_| value).map_err(StoreError::from),
        Err(e) => Err(e),
    };
    if result.is_err() {
        // Fails harmlessly if SQLite has already rolled back.
        let _ = conn.execute("ROLLBACK").await;
    }
    result
}

async fn run_writer(
    mut conn: SqliteConnection,
    mut interactive: mpsc::Receiver<Job>,
    mut background: mpsc::Receiver<Job>,
) {
    loop {
        // `biased` polls in order: background work starts only when no interactive job waits.
        let job = tokio::select! {
            biased;
            Some(job) = interactive.recv() => job,
            Some(job) = background.recv() => job,
            else => break,
        };
        job(&mut conn).await;
    }
    let _ = conn.close().await;
}

fn is_new_enough(version: &str) -> bool {
    let mut parts = version.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    let mut next = || parts.next().unwrap_or(0);
    (next(), next(), next()) >= MIN_SQLITE_VERSION
}

#[cfg(test)]
mod tests;
