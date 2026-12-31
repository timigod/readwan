use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use readwan_acquire::{
    Error,
    rules::transitions::is_in_flight,
    state::Move,
    types::{FormatFamily, Provider, State, UnitKind},
};
use sqlx::FromRow;

use super::{Acquisition, follows};
use crate::{
    App, StartError,
    library::{Place, VerifiedBook, place_file},
};

const RETRY_AFTER_MS: i64 = 5 * 60 * 1000;
// Retry local storage on the same cadence as incoming imports, without
// re-running the download or changing the backoff for remote services.
const PUBLICATION_RETRY_MS: i64 = 5_000;
pub(super) const PUBLICATION_CONFLICT: &str = "The file conflicts with an existing library entry.";

#[derive(Default)]
struct FollowRetries {
    remote_until: HashMap<String, i64>,
    // A cache write can succeed before canonical adoption or planning fails.
    // Keep those references eligible even if their expiry is now in the future.
    failed_at: HashMap<String, i64>,
}

#[derive(FromRow)]
struct Published {
    id: String,
    work_id: String,
    work_key: Option<String>,
    quality_tier: Option<String>,
    replaces: Option<String>,
    path: String,
    intent_id: String,
    account_id: String,
    format_family: FormatFamily,
    layout_unknown: bool,
    canonical_title: String,
    unit_kind: UnitKind,
    number_start: f64,
    number_end: f64,
}

impl Acquisition {
    pub(crate) async fn run(self: Arc<Self>, app: App) {
        let _single_worker = self.running.lock().await;
        let mut jobs = tokio::task::JoinSet::new();
        let mut active = HashMap::new();
        let mut polls = HashMap::new();
        let mut failed = HashSet::new();
        const SLOTS: usize = 4;
        let mut refresh = Box::pin(async {
            let mut retry = FollowRetries::default();
            loop {
                self.drain_progress(&app).await;
                let health = &app.health.follow_refresh;
                match self.refresh_follow(&app, &mut retry).await {
                    Err(error) => {
                        health.tick(false);
                        tracing::warn!(%error, "Follow refresh storage failed. It will be retried.");
                    }
                    Ok(()) if retry.failed_at.is_empty() => health.tick(true),
                    Ok(()) => health.waiting_for_retry(),
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
        // File hashing and archive indexing must not delay transfer polls.
        let publication = tokio::sync::Notify::new();
        let mut publisher = Box::pin(async {
            loop {
                if self.publish(&app).await.is_err() {
                    app.health.publication.tick(false);
                    tracing::warn!("Publication will be retried.");
                }
                tokio::select! {
                    _ = publication.notified() => (),
                    _ = tokio::time::sleep(Duration::from_secs(2)) => (),
                }
            }
        });
        loop {
            if active.len() < SLOTS {
                polls.retain(|_, until| *until > tokio::time::Instant::now());
                let excluded: Vec<_> = active.values().chain(polls.keys()).cloned().collect();
                match self.due(&excluded, SLOTS - active.len()).await {
                    Err(error) => {
                        app.health.queue.tick(false);
                        tracing::warn!(%error, "Could not load due requests.");
                    }
                    Ok(due) => {
                        // A good poll cannot clear a failed transfer while it is
                        // active or waiting for retry. A full page may omit it too.
                        if due.len() < SLOTS - active.len() {
                            failed.retain(|id| excluded.contains(id) || due.iter().any(|(key, _)| key == id));
                        }
                        if failed.is_empty() {
                            app.health.queue.tick(true);
                        }
                        for (id, generation) in due {
                            let service = self.clone();
                            let key = id.clone();
                            let task = jobs.spawn(async move { service.drive(&id, generation).await });
                            active.insert(task.id(), key);
                        }
                    }
                }
            }
            tokio::select! {
                _ = &mut refresh => return,
                _ = &mut publisher => return,
                _ = self.wake.notified() => (),
                _ = tokio::time::sleep(Duration::from_secs(2)) => (),
                Some(result) = jobs.join_next_with_id(), if !jobs.is_empty() => {
                    let (task, outcome) = match result {
                        Ok(pair) => pair,
                        Err(e) => (e.id(), Err(e.into())),
                    };
                    if let Some(id) = active.remove(&task) {
                        let waiting = match outcome {
                            Ok(waiting) => {
                                failed.remove(&id);
                                waiting
                            }
                            Err(error) => {
                                app.health.queue.tick(false);
                                tracing::warn!(%error, "Request recovery failed. It will be retried.");
                                failed.insert(id.clone());
                                true
                            }
                        };
                        if waiting {
                            polls.insert(id, tokio::time::Instant::now() + Duration::from_secs(2));
                        }
                    }
                    publication.notify_one();
                }
            }
        }
    }

    // One due work per pass, oldest first. Failed lookups must neither monopolise
    // the queue nor mark stale metadata fresh for a reader opening the title.
    async fn refresh_follow(&self, app: &App, retry: &mut FollowRetries) -> Result<(), StartError> {
        let now = self.store.now();
        retry.remote_until.retain(|_, until| *until > now);
        let due: Option<(String, Provider, String)> = sqlx::query_as(
            "WITH deferred AS (SELECT key FROM json_each(?))
             SELECT r.id, r.provider, r.external_id FROM work_external_refs r
             LEFT JOIN json_each(?) failed ON failed.key = r.id
             WHERE (failed.key IS NOT NULL OR ((r.expires_at <= ? OR NOT r.has_editions) AND r.id NOT IN deferred))
               AND EXISTS (SELECT 1 FROM follows f WHERE f.work_id = r.work_id AND f.paused = 0)
             ORDER BY r.id IN deferred, coalesce(failed.value, r.expires_at), r.id LIMIT 1",
        )
        .bind(serde_json::to_string(&retry.remote_until)?)
        .bind(serde_json::to_string(&retry.failed_at)?)
        .bind(now)
        .fetch_optional(&self.db)
        .await?;
        let Some((key, provider, id)) = due else {
            // No active follow remains for any failed reference.
            retry.failed_at.clear();
            return Ok(());
        };
        // A provider outage after a storage error delays the retry, but
        // cannot clear the failure. Such references sort after runnable work.
        if retry.remote_until.contains_key(&key) {
            return Ok(());
        }
        match self.renew_follow(app, provider, &id).await {
            Ok(()) => {
                retry.failed_at.remove(&key);
            }
            Err(error) if follows::storage_failure(&error) => {
                retry.failed_at.insert(key, now);
                return Err(error.into());
            }
            Err(error) => {
                tracing::warn!(%error, "Catalogue lookup failed. Follow refresh will be retried.");
                retry.remote_until.insert(key, self.store.now() + RETRY_AFTER_MS);
            }
        }
        Ok(())
    }

    async fn due(&self, active: &[String], slots: usize) -> Result<Vec<(String, i64)>, StartError> {
        crate::check_database_dir(&self.db).await?;
        sqlx::query(
            "DELETE FROM server_retries WHERE NOT EXISTS (
            SELECT 1 FROM acquisition_intents i WHERE i.id=intent_id AND i.generation=server_retries.generation)",
        )
        .execute(&self.db)
        .await?;
        let due: Vec<(String, i64)> = sqlx::query_as(
            "SELECT i.id, i.generation FROM acquisition_intents i
             LEFT JOIN server_retries r ON i.id=r.intent_id AND i.generation=r.generation
             WHERE i.id NOT IN (SELECT value FROM json_each(?)) AND (i.state IN ('approved','queued','downloading','searching','verifying') OR r.intent_id IS NOT NULL
                OR (i.state='failed_retryable' AND i.updated_at <= ?))
             ORDER BY i.updated_at, i.id LIMIT ?",
        )
        .bind(serde_json::to_string(active)?)
        .bind(self.store.now() - RETRY_AFTER_MS).bind(slots as i64)
        .fetch_all(&self.db)
        .await?;
        Ok(due)
    }

    // Return whether this transfer needs another poll. Remote failures are
    // request outcomes, but local storage errors must reach queue health.
    async fn drive(&self, id: &str, generation: i64) -> Result<bool, StartError> {
        let intent = self.store.intent(id).await?;
        if intent.generation != generation {
            return Ok(intent.state == State::Downloading);
        }
        if matches!(intent.state, State::Searching | State::Verifying) {
            self.store.recover_abandoned(Some((id, generation))).await?;
        } else {
            match self.worker.run(intent).await {
                Ok(_) | Err(Error::Stale { .. } | Error::Busy) => (),
                Err(error @ (Error::Database(_) | Error::Storage | Error::Corrupt(_))) => return Err(error.into()),
                Err(_) => {
                    // Preserve the generation fence if the requester cancelled mid-transfer.
                    let current = self.store.intent(id).await?;
                    if is_in_flight(current.state) {
                        self.store.transition(id, current.generation, &Move::to(State::FailedRetryable)).await?;
                    }
                    tracing::warn!("A request could not finish.");
                }
            }
        }
        Ok(self.store.intent(id).await?.state == State::Downloading)
    }

    // The engine records a pending publication alongside the verified file.
    // Repeat this handoff after a crash on either side of the library commit.
    async fn publish(&self, app: &App) -> Result<(), StartError> {
        let files: Vec<Published> = sqlx::query_as(
            "SELECT e.id,e.work_id,e.quality_tier,i.replaces,(SELECT work_key FROM canonical_members WHERE work_id=e.work_id LIMIT 1) work_key, p.path, i.id AS intent_id, i.account_id,
                    w.format_family, w.canonical_title,
                    coalesce((SELECT min(coalesce(json_extract(record,'$.evidence.layout_unknown'),0))
                              FROM canonical_members WHERE work_id=e.work_id),0) AS layout_unknown,
                    e.unit_kind, e.number_start, e.number_end
             FROM acquisition_intents i JOIN works w ON w.id=i.work_id
             JOIN pending_publications p ON p.intent_id=i.id
             JOIN editions e ON e.id=p.edition_id AND e.work_id=i.work_id
             WHERE i.state='imported' AND p.retry_at<=? AND i.id NOT IN (SELECT intent_id FROM retired_imports)
             ORDER BY p.retry_at, i.id LIMIT 16",
        ).bind(self.store.now())
        .fetch_all(&self.db)
        .await?;
        if files.is_empty() {
            return self.refresh_publication_health(app).await;
        }
        for file in files {
            let id = file.intent_id.clone();
            if let Err(error) = self.index(app, file).await {
                let permanent = matches!(error.downcast_ref::<Error>(), Some(Error::UnsafePath))
                    || matches!(
                        error.downcast_ref::<crate::library::AddError>(),
                        Some(crate::library::AddError::Unusable(_))
                    );
                let reason = if permanent { PUBLICATION_CONFLICT } else { "Storage is temporarily unavailable." };
                sqlx::query("UPDATE pending_publications SET reason=?,retry_at=? WHERE intent_id=?")
                    .bind(reason)
                    .bind((!permanent).then(|| self.store.now() + PUBLICATION_RETRY_MS))
                    .bind(id)
                    .execute(&self.db)
                    .await?;
                tracing::warn!(reason);
                self.store.notify_phase_change();
                if !permanent {
                    app.health.publication.tick(false);
                    continue;
                }
            }
            self.refresh_publication_health(app).await?;
        }
        Ok(())
    }

    // An empty due batch or a different book landing cannot clear a storage
    // failure. Permanent conflicts wait for the owner, not a scheduled retry.
    async fn refresh_publication_health(&self, app: &App) -> Result<(), StartError> {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pending_publications p JOIN acquisition_intents i ON i.id=p.intent_id
             WHERE i.state='imported' AND p.reason IS NOT NULL AND p.retry_at IS NOT NULL
             AND i.id NOT IN (SELECT intent_id FROM retired_imports))",
        )
        .fetch_one(&self.db)
        .await?;
        if waiting {
            app.health.publication.waiting_for_retry();
        } else {
            app.health.publication.tick(true);
        }
        Ok(())
    }

    async fn index(&self, app: &App, file: Published) -> Result<(), StartError> {
        if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM retired_imports WHERE intent_id=?)")
            .bind(&file.intent_id)
            .fetch_one(&self.db)
            .await?
        {
            return Ok(());
        }
        let path = PathBuf::from(&file.path);
        if path.parent() != Some(self.published.as_path()) {
            return Err(Error::UnsafePath.into());
        }
        let name = Path::new(path.file_name().ok_or(Error::UnsafePath)?).to_owned();
        let target = app.library_dir.join(&name);
        let folder = app.library_dir.clone();
        let relative = name.clone();
        let placed = tokio::task::spawn_blocking(move || {
            if path.try_exists()? {
                if !path.symlink_metadata()?.is_file() || target.try_exists()? {
                    return Err(Error::UnsafePath);
                }
                match place_file(&path, &folder, &relative, false) {
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(Error::UnsafePath),
                    result => Ok(result?),
                }
            } else if target.symlink_metadata()?.is_file() {
                Ok(target)
            } else {
                Err(Error::Storage)
            }
        })
        .await??;
        let mut details = self.store.file_details(&file.id).await?.ok_or(Error::Storage)?;
        let title = details.title.clone();
        let series = (file.format_family != FormatFamily::Book).then_some(file.canonical_title);
        if series.as_ref() == Some(&details.title) {
            let unit = match file.unit_kind {
                UnitKind::Issue => "Issue",
                UnitKind::Chapter => "Chapter",
                UnitKind::Volume => "Volume",
                UnitKind::Book => "Book",
            };
            details.title.push_str(&format!(" {unit} {}", file.number_start));
            if file.number_end != file.number_start {
                details.title.push_str(&format!("-{}", file.number_end));
            }
        }
        if details.cover_png.is_none()
            && let Some(key) = &file.work_key
        {
            details.cover_png = super::covers::cached(&app.library.cover_path(&format!("discover/{key}"))).await;
        }
        if details.cover_png.is_none()
            && let Some(old) = &file.replaces
        {
            details.cover_png = super::covers::cached(&app.library.cover_path(old)).await;
        }
        let series_id = series.as_ref().map(|_| file.work_key.clone().unwrap_or(file.work_id));
        let track = crate::library::Track {
            series_id,
            ordinal: file.number_start,
            kind: file.unit_kind.as_str().to_owned(),
            tier: file.quality_tier,
            key: file.work_key.clone(),
        };
        let book = VerifiedBook {
            publication: crate::library::Publication {
                lock: self.handoff.clone(),
                db: self.db.clone(),
                intent_id: file.intent_id.clone(),
            },
            details: details.clone(),
            family: file.format_family,
            layout_unknown: file.layout_unknown,
            series,
            replaces: file.replaces.clone(),
            track,
        };
        let (indexed, handoff) = app.library.add_with_details(&placed, &name, Place::Here, Some(book)).await?;

        // Changing the ownership link clears file_details, so restore it for this same file in the transaction.
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let updated = sqlx::query(
            "UPDATE editions SET owned_library_edition_id=? WHERE id=? AND owned_library_edition_id IS NULL",
        )
        .bind(indexed.edition())
        .bind(&file.id)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(Error::Storage.into());
        }
        sqlx::query("INSERT INTO file_details(edition_id, title, author, cover_png) VALUES(?, ?, ?, ?)")
            .bind(file.id)
            .bind(details.title)
            .bind(details.author)
            .bind(details.cover_png)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO server_imports(intent_id, shelf_id) VALUES(?, ?)")
            .bind(&file.intent_id)
            .bind(indexed.edition())
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM pending_publications WHERE intent_id=?")
            .bind(&file.intent_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        drop(handoff);
        if file.replaces.is_some() {
            crate::manage::recover(app).await?;
        }
        if let Some(key) = file.work_key
            && !app.library.cover_path(indexed.edition()).is_file()
        {
            let app = app.clone();
            let id = indexed.edition().to_owned();
            tokio::spawn(async move {
                if let Some(bytes) = super::covers::load(&app, &key).await
                    && let Err(error) = save_cover(&app, &id, &bytes).await
                {
                    tracing::warn!(%error, "Could not save the optional cover.");
                }
            });
        }
        self.store.notify_phase_change();
        app.tell_ready(&file.intent_id, file.account_id, &title);
        Ok(())
    }
}

async fn save_cover(app: &App, id: &str, bytes: &[u8]) -> Result<(), StartError> {
    let mut tx = app.library.db.begin().await?;
    let changed = sqlx::query(
        "UPDATE server_editions SET has_cover=1, manifest_revision=manifest_revision+1
         WHERE id=? AND has_cover=0 AND EXISTS(SELECT 1 FROM server_files WHERE edition_id=? AND missing=0)",
    )
    .bind(id)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    if changed.rows_affected() == 1 {
        crate::library::write_whole(&app.library.cover_path(id), bytes)?;
        tx.commit().await?;
    }
    Ok(())
}
