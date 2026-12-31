//! The catalogue: works, their editions, what providers said about them, and who follows them.
//!
//! Every write is one `BEGIN IMMEDIATE` transaction. It takes SQLite's write lock before it
//! reads, so what it decided on cannot change before it commits, whichever process or
//! connection the other writer is on.

use std::{path::Path, sync::Arc, time::Duration};

use sqlx::{
    Sqlite, SqliteConnection, SqlitePool, Transaction,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};

use crate::{
    clock::Clock,
    error::{Error, Result},
    rules::{
        containment::{Collected, Span},
        prefetch::{DEFAULT_THRESHOLD, FollowRule},
        scoring::{Collection, Wanted},
        title::{Identity, same_work, sort_title},
    },
    types::{Direction, EditionKind, FollowPolicy, FormatFamily, Provider, UnitKind, WorkStatus},
};

/// Each entry brings the database from one version to the next. Released entries never change.
const MIGRATIONS: &[&str] = &[
    include_str!("schema.sql"),
    include_str!("file_details.sql"),
    include_str!("gcd_provider.sql"),
    include_str!("default_unit.sql"),
    include_str!("binding.sql"),
    include_str!("engine.sql"),
    include_str!("anilist.sql"),
    include_str!("publication.sql"),
    include_str!("metadata/keyless.sql"),
];

#[derive(Clone)]
pub struct Store {
    pub(crate) phases: tokio::sync::watch::Sender<()>,
    pub(crate) pool: SqlitePool,
    pub(crate) clock: Arc<dyn Clock>,
}

/// A list stored as a JSON array.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TextList(pub Vec<String>);

impl TryFrom<String> for TextList {
    type Error = serde_json::Error;

    fn try_from(json: String) -> std::result::Result<Self, Self::Error> {
        serde_json::from_str(&json).map(Self)
    }
}

#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct Work {
    pub id: String,
    pub format_family: FormatFamily,
    pub canonical_title: String,
    pub sort_title: String,
    #[sqlx(rename = "aliases_json", try_from = "String")]
    pub aliases: TextList,
    #[sqlx(rename = "creators_json", try_from = "String")]
    pub creators: TextList,
    pub status: WorkStatus,
    pub cover_url: Option<String>,
    pub description: Option<String>,
    /// Whose cover and description these are. They are shown with a link to that provider.
    pub details_provider: Option<Provider>,
    pub default_direction: Direction,
    pub default_unit: Option<UnitKind>,
    pub first_year: Option<i64>,
    pub series_volume: Option<i64>,
    pub latest_unit: Option<f64>,
    pub binding: Option<EditionKind>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Work {
    /// Older works may have only their numbered editions to identify a collected run.
    pub fn series_unit(&self, mut kinds: impl Iterator<Item = UnitKind>) -> UnitKind {
        self.default_unit
            .or_else(|| {
                kinds
                    .next()
                    .filter(|first| kinds.all(|kind| kind == *first))
            })
            .unwrap_or_else(|| self.format_family.default_unit())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NewWork {
    pub family: FormatFamily,
    pub title: String,
    pub aliases: Vec<String>,
    pub creators: Vec<String>,
    pub status: WorkStatus,
    pub cover_url: Option<String>,
    pub description: Option<String>,
    /// `None` uses the usual direction of the family.
    pub direction: Option<Direction>,
    pub unit_kind: Option<UnitKind>,
    pub first_year: Option<i64>,
    pub series_volume: Option<i64>,
    pub latest_unit: Option<f64>,
    pub binding: Option<EditionKind>,
}

impl NewWork {
    pub fn new(family: FormatFamily, title: impl Into<String>) -> Self {
        Self {
            family,
            title: title.into(),
            aliases: vec![],
            creators: vec![],
            status: WorkStatus::Unknown,
            cover_url: None,
            description: None,
            direction: None,
            unit_kind: None,
            first_year: None,
            series_volume: None,
            latest_unit: None,
            binding: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct ExternalRef {
    pub id: String,
    pub work_id: Option<String>,
    pub provider: Provider,
    pub external_id: String,
    pub attribution_url: String,
    pub payload_json: String,
    pub has_editions: bool,
    pub fetched_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NewRef {
    pub provider: Provider,
    pub external_id: String,
    pub attribution_url: String,
    pub payload_json: String,
    pub has_editions: bool,
    pub ttl: Duration,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Edition {
    pub id: String,
    pub work_id: String,
    pub kind: EditionKind,
    /// What it is, and the smaller units it collects.
    pub holds: Collected,
    pub collection_number: Option<f64>,
    pub title: Option<String>,
    pub isbn: Option<String>,
    pub language: Option<String>,
    pub publisher: Option<String>,
    pub release_date: Option<String>,
    pub owned_library_edition_id: Option<String>,
    pub quality_tier: Option<String>,
    pub quality_score: Option<i64>,
    pub created_at: i64,
}

impl Edition {
    /// Collection numbers are local to a binding. An issue can still be held
    /// by a trade whose table of contents explicitly lists it.
    pub fn matches_binding(&self, binding: Option<EditionKind>) -> bool {
        match binding {
            None | Some(EditionKind::Issue) => true,
            Some(kind) => self.kind == kind || self.kind == EditionKind::Volume,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct NewEdition {
    pub kind: EditionKind,
    pub holds: Collected,
    pub collection_number: Option<f64>,
    pub title: Option<String>,
    pub isbn: Option<String>,
    pub language: Option<String>,
    pub publisher: Option<String>,
    pub release_date: Option<String>,
    pub owned_library_edition_id: Option<String>,
    pub quality_score: Option<i64>,
}

impl NewEdition {
    pub fn new(kind: EditionKind, span: Span) -> Self {
        Self {
            kind,
            holds: Collected {
                span,
                contents: vec![],
            },
            collection_number: None,
            title: None,
            isbn: None,
            language: None,
            publisher: None,
            release_date: None,
            owned_library_edition_id: None,
            quality_score: None,
        }
    }

    pub fn holding(mut self, contents: Vec<Span>) -> Self {
        self.holds.contents = contents;
        self
    }

    pub fn owned_as(mut self, library_edition_id: impl Into<String>) -> Self {
        self.owned_library_edition_id = Some(library_edition_id.into());
        self
    }
}

#[derive(sqlx::FromRow)]
struct EditionRow {
    id: String,
    work_id: String,
    edition_kind: EditionKind,
    unit_kind: UnitKind,
    number_start: f64,
    number_end: f64,
    collection_number: Option<f64>,
    title: Option<String>,
    isbn: Option<String>,
    language: Option<String>,
    publisher: Option<String>,
    release_date: Option<String>,
    owned_library_edition_id: Option<String>,
    quality_tier: Option<String>,
    quality_score: Option<i64>,
    created_at: i64,
}

#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct Follow {
    pub language: Option<String>,
    pub unit_kind: Option<UnitKind>,
    pub id: String,
    pub work_id: String,
    /// `None` when the whole server shares it.
    pub account_id: Option<String>,
    pub policy: FollowPolicy,
    pub lookahead_units: u32,
    pub prefetch_threshold_fraction: f64,
    pub upgrade_chapters_to_volumes: bool,
    pub paused: bool,
    pub began_after: Option<f64>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Follow {
    pub fn rule(&self) -> FollowRule {
        FollowRule {
            policy: self.policy,
            lookahead: self.lookahead_units,
            threshold: self.prefetch_threshold_fraction,
            upgrade_to_volumes: self.upgrade_chapters_to_volumes,
            paused: self.paused,
            began_after: self.began_after,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct FollowSettings {
    pub policy: FollowPolicy,
    pub lookahead_units: u32,
    pub prefetch_threshold_fraction: f64,
    pub upgrade_chapters_to_volumes: bool,
    pub paused: bool,
}

impl Default for FollowSettings {
    fn default() -> Self {
        Self {
            policy: FollowPolicy::PilotRolling,
            lookahead_units: 1,
            prefetch_threshold_fraction: DEFAULT_THRESHOLD,
            upgrade_chapters_to_volumes: false,
            paused: false,
        }
    }
}

pub(crate) fn new_id() -> String {
    uuid::Uuid::now_v7().to_string()
}

impl Store {
    /// Open the database file, making it when there is none.
    pub async fn open(path: &Path, clock: Arc<dyn Clock>) -> Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            // A request that was accepted survives a power cut.
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(Duration::from_secs(10));
        let pool = SqlitePoolOptions::new()
            .max_connections(8)
            .connect_with(options)
            .await?;
        Self::on_pool(pool, clock).await
    }

    /// Use a pool someone else opened. Its connections must enforce foreign keys.
    pub async fn on_pool(pool: SqlitePool, clock: Arc<dyn Clock>) -> Result<Self> {
        let store = Self {
            pool,
            clock,
            phases: tokio::sync::watch::channel(()).0,
        };
        store.migrate().await?;
        Ok(store)
    }

    async fn migrate(&self) -> Result<()> {
        let mut tx = self.begin().await?;
        let enforced: bool = sqlx::query_scalar("PRAGMA foreign_keys")
            .fetch_one(&mut *tx)
            .await?;
        if !enforced {
            return Err(Error::ForeignKeysOff);
        }
        sqlx::raw_sql(
            "CREATE TABLE IF NOT EXISTS acquire_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT",
        )
        .execute(&mut *tx)
        .await?;
        let found: i64 =
            sqlx::query_scalar("SELECT ifnull(max(version), 0) FROM acquire_migrations")
                .fetch_one(&mut *tx)
                .await?;
        let known = MIGRATIONS.len() as i64;
        if found > known {
            return Err(Error::NewerSchema { found, known });
        }
        for (version, migration) in (1..).zip(MIGRATIONS).skip(found as usize) {
            sqlx::raw_sql(*migration).execute(&mut *tx).await?;
            sqlx::query("INSERT INTO acquire_migrations (version, applied_at) VALUES (?, ?)")
                .bind(version)
                .bind(self.clock.now())
                .execute(&mut *tx)
                .await?;
        }
        Ok(tx.commit().await?)
    }

    /// Start a write. Dropping it without `commit` undoes everything.
    pub(crate) async fn begin(&self) -> Result<Transaction<'static, Sqlite>> {
        Ok(self.pool.begin_with("BEGIN IMMEDIATE").await?)
    }

    pub fn now(&self) -> i64 {
        self.clock.now()
    }

    // Works

    pub async fn add_work(&self, work: &NewWork) -> Result<Work> {
        let mut tx = self.begin().await?;
        let id = insert_work(&mut tx, work, None, work.binding, self.now()).await?;
        let work = work_by_id(&mut tx, &id)
            .await?
            .ok_or(Error::NotFound("work"))?;
        tx.commit().await?;
        Ok(work)
    }

    pub async fn work(&self, id: &str) -> Result<Option<Work>> {
        work_by_id(&mut *self.pool.acquire().await?, id).await
    }

    /// Make a work of a provider's record, or find the one it already is, and tie the two
    /// together. A record whose tie was thrown away with the cache finds its work again by
    /// title, year and creators.
    ///
    /// A work that was there before keeps its names. Its cover, description and known editions
    /// are brought up to date.
    pub async fn link_work(
        &self,
        provider: Provider,
        external_id: &str,
        work: &NewWork,
        editions: &[NewEdition],
    ) -> Result<Work> {
        self.link_listing(provider, external_id, work, editions, false)
            .await
    }

    pub(crate) async fn link_listing(
        &self,
        provider: Provider,
        external_id: &str,
        work: &NewWork,
        editions: &[NewEdition],
        partial: bool,
    ) -> Result<Work> {
        let now = self.now();
        let mut tx = self.begin().await?;
        let binding = work.binding.or_else(|| {
            let kind = editions.first()?.kind;
            (work.family == FormatFamily::Comic
                && matches!(
                    kind,
                    EditionKind::Tpb
                        | EditionKind::Omnibus
                        | EditionKind::Hardcover
                        | EditionKind::Issue
                )
                && editions.iter().all(|e| e.kind == kind))
            .then_some(kind)
        });
        let tied: Option<String> = sqlx::query_scalar(
            "SELECT work_id FROM work_external_refs JOIN works w ON w.id = work_id
             WHERE provider = ?1 AND external_id = ?2 AND (?3 IS NULL OR w.binding IS NULL OR w.binding = ?3)",
        )
        .bind(provider)
        .bind(external_id)
        .bind(binding)
        .fetch_optional(&mut *tx)
        .await?;
        let known = match tied {
            Some(id) => Some(id),
            None => {
                let tracked: Option<Option<String>> = sqlx::query_scalar(
                    "SELECT work_id FROM canonical_members WHERE provider=? AND external_id=?",
                )
                .bind(provider)
                .bind(external_id)
                .fetch_optional(&mut *tx)
                .await?;
                match tracked {
                    Some(id) => id,
                    None => find_same_work(&mut tx, work, editions, binding).await?,
                }
            }
        };
        let id = match known {
            Some(id) => {
                sqlx::query(
                    "UPDATE works SET cover_url = ifnull(?, cover_url), description = ifnull(?, description),
                       details_provider = ?, latest_unit = CASE WHEN format_family='comic' THEN ? ELSE ifnull(?,latest_unit) END, default_unit = ifnull(?, default_unit),
                       binding = ifnull(binding, ?), first_year = ifnull(first_year, ?), series_volume = ifnull(series_volume, ?),
                       status = CASE WHEN ? = 'unknown' THEN status ELSE ? END, updated_at = ? WHERE id = ?",
                )
                .bind(&work.cover_url)
                .bind(&work.description)
                .bind(provider)
                .bind(work.latest_unit)
                .bind(work.latest_unit)
                .bind(work.unit_kind)
                .bind(binding)
                .bind(work.first_year)
                .bind(work.series_volume)
                .bind(work.status)
                .bind(work.status)
                .bind(now)
                .bind(&id)
                .execute(&mut *tx)
                .await?;
                id
            }
            None => insert_work(&mut tx, work, Some(provider), binding, now).await?,
        };
        let tied = sqlx::query(
            "UPDATE work_external_refs SET work_id = ? WHERE provider = ? AND external_id = ?",
        )
        .bind(&id)
        .bind(provider)
        .bind(external_id)
        .execute(&mut *tx)
        .await?;
        if tied.rows_affected() == 0 {
            // Without the record there is no link to show beside the provider's words.
            return Err(Error::NotFound("provider record"));
        }
        if !editions.is_empty() {
            // A truncated listing cannot withdraw editions beyond the observed range.
            let observed: Vec<_> = editions
                .iter()
                .filter(|_| partial)
                .map(|e| {
                    (
                        e.kind,
                        e.holds.span.kind(),
                        e.holds.span.start(),
                        e.holds.span.end(),
                        &e.isbn,
                        &e.title,
                    )
                })
                .collect();
            sqlx::query(
                "DELETE FROM editions WHERE work_id = ? AND owned_library_edition_id IS NULL
                 AND id NOT IN (SELECT edition_id FROM pending_publications)
                 AND id NOT IN (SELECT edition_id FROM server_missing)
                 AND (NOT ? OR EXISTS(SELECT 1 FROM json_each(?) j
                    WHERE j.value->>0=edition_kind AND j.value->>1=unit_kind
                      AND j.value->>2=number_start AND j.value->>3=number_end
                      AND j.value->>4 IS isbn AND j.value->>5 IS title))",
            )
            .bind(&id)
            .bind(partial)
            .bind(serde_json::to_string(&observed)?)
            .execute(&mut *tx)
            .await?;
            for edition in editions {
                insert_edition(&mut tx, &id, edition, now).await?;
            }
        }
        let work = work_by_id(&mut tx, &id)
            .await?
            .ok_or(Error::NotFound("work"))?;
        tx.commit().await?;
        Ok(work)
    }

    // What providers said

    /// Keep provider records. A search result does not replace a full record that is still
    /// fresh. A record stays tied to its work.
    pub async fn cache_refs(&self, refs: &[NewRef]) -> Result<()> {
        let now = self.now();
        let mut tx = self.begin().await?;
        // A shared catalogue page can contain many editions. Keep their
        // writes in one transaction without a round trip per listing.
        for chunk in refs.chunks(100) {
            let mut insert = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
                "INSERT INTO work_external_refs
                   (id, provider, external_id, attribution_url, payload_json, has_editions, fetched_at, expires_at) ",
            );
            insert.push_values(chunk, |mut row, r| {
                row.push_bind(new_id())
                    .push_bind(r.provider)
                    .push_bind(&r.external_id)
                    .push_bind(&r.attribution_url)
                    .push_bind(&r.payload_json)
                    .push_bind(r.has_editions)
                    .push_bind(now)
                    .push_bind(now + r.ttl.as_millis() as i64);
            });
            insert.push(
                " ON CONFLICT (provider, external_id) DO UPDATE SET attribution_url = excluded.attribution_url,
                   payload_json = excluded.payload_json, has_editions = excluded.has_editions,
                   fetched_at = excluded.fetched_at, expires_at = excluded.expires_at
                 WHERE excluded.has_editions OR NOT has_editions OR expires_at <= excluded.fetched_at",
            );
            insert.build().execute(&mut *tx).await?;
        }
        Ok(tx.commit().await?)
    }

    /// A record that has not expired.
    pub async fn cached_ref(
        &self,
        provider: Provider,
        external_id: &str,
    ) -> Result<Option<ExternalRef>> {
        Ok(sqlx::query_as(
            "SELECT * FROM work_external_refs WHERE provider = ? AND external_id = ? AND expires_at > ?",
        )
        .bind(provider)
        .bind(external_id)
        .bind(self.now())
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Every record tied to a work, for its attribution links.
    pub async fn refs_of(&self, work_id: &str) -> Result<Vec<ExternalRef>> {
        Ok(sqlx::query_as(
            "SELECT * FROM work_external_refs WHERE work_id = ? ORDER BY provider, external_id",
        )
        .bind(work_id)
        .fetch_all(&self.pool)
        .await?)
    }

    pub(crate) async fn cache_search(
        &self,
        provider: Provider,
        query: &str,
        ids: &[String],
        ttl: Duration,
    ) -> Result<()> {
        sqlx::query("INSERT OR REPLACE INTO metadata_searches (provider, query, external_ids_json, expires_at) VALUES (?, ?, ?, ?)")
            .bind(provider)
            .bind(query)
            .bind(serde_json::to_string(ids)?)
            .bind(self.now() + ttl.as_millis() as i64)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// The records that answered this search, in the provider's order. `None` when it was not
    /// asked lately or when any of them is gone.
    pub(crate) async fn cached_search(
        &self,
        provider: Provider,
        query: &str,
    ) -> Result<Option<Vec<ExternalRef>>> {
        let ids: Option<String> = sqlx::query_scalar(
            "SELECT external_ids_json FROM metadata_searches WHERE provider = ? AND query = ? AND expires_at > ?",
        )
        .bind(provider)
        .bind(query)
        .bind(self.now())
        .fetch_optional(&self.pool)
        .await?;
        let Some(ids) = ids else { return Ok(None) };
        let expected = serde_json::from_str::<Vec<String>>(&ids)?.len();
        let refs = sqlx::query_as(
            "SELECT r.* FROM json_each(?) j
             JOIN work_external_refs r ON r.provider = ? AND r.external_id = j.value
             WHERE r.expires_at > ? ORDER BY j.key",
        )
        .bind(ids)
        .bind(provider)
        .bind(self.now())
        .fetch_all(&self.pool)
        .await?;
        Ok((refs.len() == expected).then_some(refs))
    }

    /// Throw away what has expired. Returns how many records went.
    pub async fn purge_expired_refs(&self) -> Result<u64> {
        let now = self.now();
        let mut tx = self.begin().await?;
        sqlx::query("DELETE FROM metadata_searches WHERE expires_at <= ?")
            .bind(now)
            .execute(&mut *tx)
            .await?;
        let gone = sqlx::query("DELETE FROM work_external_refs WHERE expires_at <= ?")
            .bind(now)
            .execute(&mut *tx)
            .await?;
        forget_unattributed_details(&mut tx).await?;
        tx.commit().await?;
        Ok(gone.rows_affected())
    }

    /// Throw away everything one provider said. Works, follows, requests and editions stay.
    pub async fn purge_provider_cache(&self, provider: Provider) -> Result<u64> {
        let mut tx = self.begin().await?;
        sqlx::query("DELETE FROM metadata_searches WHERE provider = ?")
            .bind(provider)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM canonical_members WHERE provider=?")
            .bind(provider)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM canonical_conflicts WHERE NOT EXISTS (SELECT 1 FROM canonical_members m WHERE m.work_key=canonical_conflicts.work_key)")
            .execute(&mut *tx).await?;
        let gone = sqlx::query("DELETE FROM work_external_refs WHERE provider = ?")
            .bind(provider)
            .execute(&mut *tx)
            .await?;
        forget_unattributed_details(&mut tx).await?;
        tx.commit().await?;
        Ok(gone.rows_affected())
    }

    // Editions
    pub async fn link_local(&self, work: &NewWork, edition: &NewEdition) -> Result<()> {
        let mut tx = self.begin().await?;
        let now = self.now();
        let id = insert_work(&mut tx, work, None, work.binding, now).await?;
        insert_edition(&mut tx, &id, edition, now).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn add_edition(&self, work_id: &str, edition: &NewEdition) -> Result<Edition> {
        let mut tx = self.begin().await?;
        work_by_id(&mut tx, work_id)
            .await?
            .ok_or(Error::NotFound("work"))?;
        let id = insert_edition(&mut tx, work_id, edition, self.now()).await?;
        tx.commit().await?;
        let editions = self.editions(work_id).await?;
        editions
            .into_iter()
            .find(|edition| edition.id == id)
            .ok_or(Error::NotFound("edition"))
    }

    pub async fn editions(&self, work_id: &str) -> Result<Vec<Edition>> {
        editions_of(&mut *self.pool.acquire().await?, work_id).await
    }

    /// Credits and artwork from the verified copy, independent of remote
    /// catalogue metadata. Removed with the file's ownership link.
    pub async fn file_details(
        &self,
        edition_id: &str,
    ) -> Result<Option<crate::verifier::BookDetails>> {
        Ok(
            sqlx::query_as(
                "SELECT title, author, cover_png FROM file_details WHERE edition_id = ?",
            )
            .bind(edition_id)
            .fetch_optional(&self.pool)
            .await?,
        )
    }

    /// The library no longer has this file. The edition stays known and can be asked for again.
    pub async fn disown(&self, library_edition_id: &str) -> Result<u64> {
        let changed = sqlx::query(
            "UPDATE editions SET owned_library_edition_id = NULL, quality_score = NULL,quality_tier=NULL WHERE owned_library_edition_id = ?",
        )
        .bind(library_edition_id)
        .execute(&self.pool)
        .await?;
        Ok(changed.rows_affected())
    }

    // Follows

    /// Follow a work, or change how it is followed. `account_id` of `None` is for everyone.
    pub async fn follow(
        &self,
        work_id: &str,
        account_id: Option<&str>,
        settings: &FollowSettings,
    ) -> Result<Follow> {
        self.follow_track(work_id, account_id, settings, None, None, None)
            .await
    }

    /// Move an account's canonical selection and its settings in one transaction.
    /// Existing jobs retain their original work and identity.
    pub async fn follow_track(
        &self,
        work_id: &str,
        account_id: Option<&str>,
        settings: &FollowSettings,
        unit: Option<UnitKind>,
        language: Option<&str>,
        previous: Option<&str>,
    ) -> Result<Follow> {
        let now = self.now();
        let mut tx = self.begin().await?;
        let work = work_by_id(&mut tx, work_id)
            .await?
            .ok_or(Error::NotFound("work"))?;
        if let Some(account) = account_id {
            let existing:Option<String>=sqlx::query_scalar("SELECT f.id FROM follows f WHERE f.account_id=?1 AND (f.id=?2 OR f.work_id=?3 OR f.work_id IN (SELECT work_id FROM canonical_members WHERE work_key IN (SELECT work_key FROM canonical_members WHERE work_id=?3))) ORDER BY f.id=?2 DESC,f.created_at LIMIT 1")
              .bind(account).bind(previous).bind(work_id).fetch_optional(&mut *tx).await?;
            if previous.is_some() && existing.as_deref() != previous {
                return Err(Error::NotFound("follow"));
            }
            if let Some(id) = existing {
                sqlx::query("DELETE FROM follows WHERE account_id=?1 AND id!=?2 AND (work_id=?3 OR work_id IN (SELECT work_id FROM canonical_members WHERE work_key IN (SELECT work_key FROM canonical_members WHERE work_id=?3)))")
                   .bind(account).bind(&id).bind(work_id).execute(&mut *tx).await?;
                sqlx::query("UPDATE follows SET work_id=?,began_after=? WHERE id=? AND (work_id!=? OR unit_kind IS NOT ?)")
                .bind(work_id).bind(work.latest_unit.unwrap_or(1.)).bind(id).bind(work_id).bind(unit).execute(&mut *tx).await?;
            }
        }
        let follow = sqlx::query_as(
            "INSERT INTO follows (id, work_id, account_id, policy, lookahead_units, prefetch_threshold_fraction,
               upgrade_chapters_to_volumes, paused, began_after, created_at, updated_at,unit_kind,language)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?,?)
             ON CONFLICT (work_id, ifnull(account_id, '')) DO UPDATE SET policy = excluded.policy,
               began_after = CASE WHEN excluded.policy = 'ongoing_only' AND follows.policy != 'ongoing_only'
                                  THEN excluded.began_after ELSE follows.began_after END,
               lookahead_units = excluded.lookahead_units,
               prefetch_threshold_fraction = excluded.prefetch_threshold_fraction,
               upgrade_chapters_to_volumes = excluded.upgrade_chapters_to_volumes,
               unit_kind=excluded.unit_kind,language=excluded.language,paused = excluded.paused, updated_at = excluded.updated_at
             RETURNING *",
        )
        .bind(new_id())
        .bind(work_id)
        .bind(account_id)
        .bind(settings.policy)
        .bind(settings.lookahead_units)
        .bind(settings.prefetch_threshold_fraction)
        .bind(settings.upgrade_chapters_to_volumes)
        .bind(settings.paused)
        .bind(work.latest_unit.unwrap_or(1.))
        .bind(now)
        .bind(now)
        .bind(unit).bind(language)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(follow)
    }

    /// Stop following. What was already asked for goes on.
    pub async fn unfollow(&self, follow_id: &str) -> Result<()> {
        let gone = sqlx::query("DELETE FROM follows WHERE id = ?")
            .bind(follow_id)
            .execute(&self.pool)
            .await?;
        if gone.rows_affected() == 0 {
            Err(Error::NotFound("follow"))
        } else {
            Ok(())
        }
    }

    pub async fn follows_of(&self, work_id: &str) -> Result<Vec<Follow>> {
        Ok(
            sqlx::query_as("SELECT * FROM follows WHERE work_id = ? ORDER BY created_at, id")
                .bind(work_id)
                .fetch_all(&self.pool)
                .await?,
        )
    }

    /// Automatic selection admits a second binding only on positive content evidence.
    pub async fn automatic_wanted(
        &self,
        id: &str,
        span: Span,
        language: Option<&str>,
    ) -> Result<Wanted> {
        use crate::rules::discover::{Alternative, alternative};
        let mut wanted = self.wanted(id, span, language).await?;
        let Some(binding @ (EditionKind::Tpb | EditionKind::Hardcover)) = wanted.binding else {
            return Ok(wanted);
        };
        if wanted.unit.contents.is_empty() {
            return Ok(wanted);
        }
        let other:Vec<String>=sqlx::query_scalar("SELECT DISTINCT work_id FROM canonical_members WHERE work_id!=?1 AND work_key IN (SELECT work_key FROM canonical_members WHERE work_id=?1)").bind(id).fetch_all(&self.pool).await?;
        for sibling in other {
            for edition in self.editions(&sibling).await? {
                if language
                    .zip(edition.language.as_deref())
                    .is_some_and(|(a, b)| a != b)
                {
                    continue;
                }
                if alternative(
                    &wanted.unit,
                    &edition.holds,
                    (binding, edition.kind),
                    (wanted.edition_title.as_deref(), edition.title.as_deref()),
                ) == Alternative::Equivalent
                {
                    wanted.binding = None;
                    wanted.collections.push(Collection {
                        kind: edition.kind,
                        number: span.start(),
                        holds: edition.holds.contents,
                    });
                    return Ok(wanted);
                }
            }
        }
        Ok(wanted)
    }

    /// The same catalogue evidence is used for shelf files and search results.
    pub async fn publishers(&self, work_id: &str) -> Result<Vec<String>> {
        let mut db = self.pool.acquire().await?;
        publishers_of(&mut db, work_id).await
    }

    /// What to look for: one unit of a work, with everything the catalogue knows that tells it
    /// from its namesakes.
    pub async fn wanted(
        &self,
        work_id: &str,
        span: Span,
        language: Option<&str>,
    ) -> Result<Wanted> {
        let mut db = self.pool.acquire().await?;
        let work = work_by_id(&mut db, work_id)
            .await?
            .ok_or(Error::NotFound("work"))?;
        let mut editions = editions_of(&mut db, work_id).await?;
        editions.retain(|edition| edition.matches_binding(work.binding));
        let has_namesake: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM works w WHERE format_family = ? AND sort_title = ? AND id != ?
                AND NOT EXISTS(SELECT 1 FROM canonical_members a JOIN canonical_members b USING(work_key) WHERE a.work_id=w.id AND b.work_id=?3)
                AND (format_family != 'comic' OR w.default_unit = ?4 OR (w.default_unit IS NULL AND
                     (NOT EXISTS (SELECT 1 FROM editions WHERE work_id = w.id)
                      OR EXISTS (SELECT 1 FROM editions WHERE work_id = w.id AND unit_kind = ?4)))))",
        )
        .bind(work.format_family)
        .bind(&work.sort_title)
        .bind(work_id)
        .bind(span.kind())
        .fetch_one(&mut *db)
        .await?;
        let unit = editions
            .iter()
            .find(|edition| edition.holds.span == span && !edition.holds.contents.is_empty());
        let collections = editions.iter().filter_map(|edition| {
            // A numbered collection holds what it says it collects, or the run it spans.
            let numbered = edition
                .collection_number
                .map(|number| (number, edition.holds.spans().collect()));
            let volume = (!edition.holds.contents.is_empty())
                .then(|| (edition.holds.span.start(), edition.holds.contents.clone()));
            let (number, holds) = numbered.or(volume)?;
            Some(Collection {
                kind: edition.kind,
                number,
                holds,
            })
        });
        let standalone = work.format_family == FormatFamily::Book
            || (span.end() <= 1.0
                && work.latest_unit.is_none_or(|n| n <= 1.0)
                && (editions.is_empty()
                    || (work.status == WorkStatus::Completed
                        && editions.iter().all(|edition| edition.holds.span == span))));
        Ok(Wanted {
            family: work.format_family,
            binding: work.binding,
            publishers: publishers_of(&mut db, work_id).await?,
            edition_title: editions
                .iter()
                .filter(|e| e.holds.span == span)
                .find_map(|e| e.title.clone()),
            titles: [vec![work.canonical_title], work.aliases.0].concat(),
            creators: work.creators.0,
            first_year: work.first_year.and_then(|year| year.try_into().ok()),
            issue_year: editions
                .iter()
                .filter(|e| span.kind() == UnitKind::Issue && e.holds.span == span)
                .find_map(|e| e.release_date.as_deref()?.get(..4)?.parse().ok()),
            series_volume: work.series_volume.and_then(|volume| volume.try_into().ok()),
            has_namesake,
            standalone,
            unit: unit.map_or(
                Collected {
                    span,
                    contents: vec![],
                },
                |edition| edition.holds.clone(),
            ),
            collections: collections.collect(),
            language: language.map(str::to_owned),
        })
    }
}

// References store (work, editions, partial), canonical members store the work itself.
// A shared display card alone is not a link to this acquisition track.
async fn publishers_of(db: &mut SqliteConnection, work_id: &str) -> Result<Vec<String>> {
    let credits: Vec<String> = sqlx::query_scalar(
        "WITH credits(name) AS (
            SELECT publisher FROM editions WHERE work_id = ?1
            UNION SELECT payload_json ->> '$[0].publisher' FROM work_external_refs
                WHERE work_id = ?1 AND json_valid(payload_json)
            UNION SELECT record ->> '$.publisher' FROM canonical_members
                WHERE work_id = ?1 AND json_valid(record)
        ) SELECT name FROM credits WHERE typeof(name) = 'text' ORDER BY name",
    )
    .bind(work_id)
    .fetch_all(db)
    .await?;
    Ok(credits
        .iter()
        .filter_map(|credit| crate::rules::discover::publisher_name(credit))
        .map(str::to_owned)
        .collect())
}

pub(crate) async fn work_by_id(db: &mut SqliteConnection, id: &str) -> Result<Option<Work>> {
    Ok(sqlx::query_as("SELECT * FROM works WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await?)
}

async fn insert_work(
    db: &mut SqliteConnection,
    work: &NewWork,
    from: Option<Provider>,
    binding: Option<EditionKind>,
    now: i64,
) -> Result<String> {
    let id = new_id();
    sqlx::query(
        "INSERT INTO works (id, format_family, canonical_title, sort_title, aliases_json, creators_json, status, cover_url,
           description, details_provider, default_direction, default_unit, binding, first_year, series_volume, latest_unit, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(work.family)
    .bind(&work.title)
    .bind(sort_title(&work.title))
    .bind(serde_json::to_string(&work.aliases)?)
    .bind(serde_json::to_string(&work.creators)?)
    .bind(work.status)
    .bind(&work.cover_url)
    .bind(&work.description)
    .bind(from)
    .bind(work.direction.unwrap_or(work.family.default_direction()))
    .bind(work.unit_kind)
    .bind(binding)
    .bind(work.first_year)
    .bind(work.series_volume)
    .bind(work.latest_unit)
    .bind(now)
    .bind(now)
    .execute(db)
    .await?;
    Ok(id)
}

async fn find_same_work(
    db: &mut SqliteConnection,
    work: &NewWork,
    editions: &[NewEdition],
    binding: Option<EditionKind>,
) -> Result<Option<String>> {
    // An issue run and its collected volumes can begin in the same year.
    let unit = work
        .unit_kind
        .or_else(|| {
            editions
                .first()
                .map(|e| e.holds.span.kind())
                .filter(|kind| editions.iter().all(|e| e.holds.span.kind() == *kind))
        })
        .filter(|_| work.family == FormatFamily::Comic);
    let namesakes: Vec<Work> = sqlx::query_as(
        "SELECT * FROM works w WHERE format_family = ?1 AND sort_title = ?2
            AND (?3 IS NULL OR w.default_unit = ?3 OR (w.default_unit IS NULL AND
                 (NOT EXISTS (SELECT 1 FROM editions WHERE work_id = w.id)
                  OR EXISTS (SELECT 1 FROM editions WHERE work_id = w.id AND unit_kind = ?3))))
            AND (?4 IS NULL OR w.binding IS NULL OR w.binding = ?4)
         ORDER BY w.binding IS NULL, id",
    )
    .bind(work.family)
    .bind(sort_title(&work.title))
    .bind(unit)
    .bind(binding)
    .fetch_all(db)
    .await?;
    let new = Identity {
        title: &work.title,
        first_year: work.first_year,
        creators: &work.creators,
    };
    Ok(namesakes
        .into_iter()
        .find(|old| {
            // A matching year cannot override conflicting author credits.
            if work.family == FormatFamily::Book
                && !work.creators.is_empty()
                && !old.creators.0.is_empty()
                && !same_work(
                    new,
                    Identity {
                        title: &old.canonical_title,
                        first_year: None,
                        creators: &old.creators.0,
                    },
                )
            {
                return false;
            }
            same_work(
                new,
                Identity {
                    title: &old.canonical_title,
                    first_year: old.first_year,
                    creators: &old.creators.0,
                },
            )
        })
        .map(|old| old.id))
}

/// A provider's cover and description may only be shown with a link to it. When its last record
/// for a work goes, they go too.
async fn forget_unattributed_details(db: &mut SqliteConnection) -> Result<()> {
    sqlx::query(
        "UPDATE works SET cover_url = NULL, description = NULL, details_provider = NULL
         WHERE details_provider IS NOT NULL AND NOT EXISTS
           (SELECT 1 FROM work_external_refs r WHERE r.work_id = works.id AND r.provider = works.details_provider)",
    )
    .execute(db)
    .await?;
    Ok(())
}

pub(crate) async fn insert_edition(
    db: &mut SqliteConnection,
    work_id: &str,
    edition: &NewEdition,
    now: i64,
) -> Result<String> {
    let id = new_id();
    let span = edition.holds.span;
    sqlx::query(
        "INSERT INTO editions (id, work_id, edition_kind, unit_kind, number_start, number_end, collection_number, title,
           isbn, language, publisher, release_date, owned_library_edition_id, quality_score, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(work_id)
    .bind(edition.kind)
    .bind(span.kind())
    .bind(span.start())
    .bind(span.end())
    .bind(edition.collection_number)
    .bind(&edition.title)
    .bind(&edition.isbn)
    .bind(&edition.language)
    .bind(&edition.publisher)
    .bind(&edition.release_date)
    .bind(&edition.owned_library_edition_id)
    .bind(edition.quality_score)
    .bind(now)
    .execute(&mut *db)
    .await?;
    for part in &edition.holds.contents {
        sqlx::query("INSERT INTO edition_contents (edition_id, unit_kind, number_start, number_end) VALUES (?, ?, ?, ?)")
            .bind(&id)
            .bind(part.kind())
            .bind(part.start())
            .bind(part.end())
            .execute(&mut *db)
            .await?;
    }
    Ok(id)
}

pub(crate) fn span_of(kind: UnitKind, start: f64, end: f64) -> Result<Span> {
    Span::new(kind, start, end)
        .ok_or_else(|| Error::Database(sqlx::Error::Decode("not a span".into())))
}

pub(crate) async fn editions_of(db: &mut SqliteConnection, work_id: &str) -> Result<Vec<Edition>> {
    let rows: Vec<EditionRow> = sqlx::query_as(
        "SELECT * FROM editions WHERE work_id = ? ORDER BY unit_kind, number_start, number_end, id",
    )
    .bind(work_id)
    .fetch_all(&mut *db)
    .await?;
    let parts: Vec<(String, UnitKind, f64, f64)> = sqlx::query_as(
        "SELECT c.edition_id, c.unit_kind, c.number_start, c.number_end FROM edition_contents c
         JOIN editions e ON e.id = c.edition_id WHERE e.work_id = ? ORDER BY c.edition_id, c.unit_kind, c.number_start",
    )
    .bind(work_id)
    .fetch_all(&mut *db)
    .await?;
    rows.into_iter()
        .map(|row| {
            let contents = parts.iter().filter(|(id, ..)| *id == row.id);
            Ok(Edition {
                holds: Collected {
                    span: span_of(row.unit_kind, row.number_start, row.number_end)?,
                    contents: contents
                        .map(|(_, kind, start, end)| span_of(*kind, *start, *end))
                        .collect::<Result<_>>()?,
                },
                id: row.id,
                work_id: row.work_id,
                kind: row.edition_kind,
                collection_number: row.collection_number,
                title: row.title,
                isbn: row.isbn,
                language: row.language,
                publisher: row.publisher,
                release_date: row.release_date,
                owned_library_edition_id: row.owned_library_edition_id,
                quality_tier: row.quality_tier,
                quality_score: row.quality_score,
                created_at: row.created_at,
            })
        })
        .collect()
}
