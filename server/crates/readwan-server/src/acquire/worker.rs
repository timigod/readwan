use std::{
    collections::HashMap,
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

use super::Acquisition;
use crate::{
    App, StartError,
    library::{Place, VerifiedBook, move_into},
};

const RETRY_AFTER_MS: i64 = 5 * 60 * 1000;

#[derive(FromRow)]
struct Published {
    id: String,
    path: String,
    intent_id: String,
    account_id: String,
    format_family: FormatFamily,
    canonical_title: String,
    unit_kind: UnitKind,
    number_start: f64,
    number_end: f64,
}

impl Acquisition {
    pub(crate) async fn run(self: Arc<Self>, app: App) {
        let _single_worker = self.running.lock().await;
        let mut retry = HashMap::new();
        loop {
            if self.publish(&app).await.is_err() || self.drive(&app).await.is_err() {
                tracing::warn!("Some requests could not be processed. Will try again.");
            }
            if self.refresh_follow(&app, &mut retry).await.is_err() {
                tracing::warn!("Could not refresh a followed series. Will try again.");
            }
            let _ = tokio::time::timeout(Duration::from_secs(5), self.wake.notified()).await;
        }
    }

    // One due work per pass, oldest first. Failed lookups must neither monopolise
    // the queue nor mark stale metadata fresh for a reader opening the title.
    async fn refresh_follow(&self, app: &App, retry: &mut HashMap<String, i64>) -> Result<(), StartError> {
        let now = self.store.now();
        retry.retain(|_, until| *until > now);
        let due: Option<(String, Provider, String)> = sqlx::query_as(
            "SELECT r.id, r.provider, r.external_id FROM work_external_refs r
             WHERE (r.expires_at <= ? OR NOT r.has_editions)
               AND EXISTS (SELECT 1 FROM follows f WHERE f.work_id = r.work_id AND f.paused = 0)
               AND r.id NOT IN (SELECT key FROM json_each(?))
             ORDER BY r.expires_at, r.id LIMIT 1",
        )
        .bind(now)
        .bind(serde_json::to_string(retry)?)
        .fetch_optional(&self.db)
        .await?;
        if let Some((key, provider, id)) = due
            && let Err(error) = self.adopt(app, provider, &id).await
        {
            retry.insert(key, now + RETRY_AFTER_MS);
            return Err(error.into());
        }
        Ok(())
    }

    async fn drive(&self, app: &App) -> Result<(), StartError> {
        sqlx::query(
            "DELETE FROM server_retries WHERE NOT EXISTS (
            SELECT 1 FROM acquisition_intents i WHERE i.id=intent_id AND i.generation=server_retries.generation)",
        )
        .execute(&self.db)
        .await?;
        let due: Vec<(String, i64)> = sqlx::query_as(
            "SELECT i.id, i.generation FROM acquisition_intents i
             LEFT JOIN server_retries r ON i.id=r.intent_id AND i.generation=r.generation
             WHERE i.state IN ('approved','queued','downloading') OR r.intent_id IS NOT NULL
                OR (i.state='failed_retryable' AND i.updated_at <= ?)
             ORDER BY i.created_at, i.id",
        )
        .bind(self.store.now() - RETRY_AFTER_MS)
        .fetch_all(&self.db)
        .await?;
        for (id, generation) in due {
            let intent = self.store.intent(&id).await?;
            if intent.generation != generation {
                continue;
            }
            match self.worker.run(intent).await {
                Ok(i) if i.state == State::Imported => self.publish(app).await?,
                Ok(_) | Err(Error::Stale { .. } | Error::Busy) => (),
                Err(_) => {
                    // Preserve the generation fence if the requester cancelled mid-transfer.
                    let current = self.store.intent(&id).await?;
                    if is_in_flight(current.state) {
                        let _ = self.store.transition(&id, current.generation, &Move::to(State::FailedRetryable)).await;
                    }
                    tracing::warn!("A request could not finish.");
                }
            }
        }
        Ok(())
    }

    // The engine commits the verified file first. Its basename includes the job id.
    // Repeat this handoff after a crash on either side of the library commit.
    async fn publish(&self, app: &App) -> Result<(), StartError> {
        let files: Vec<Published> = sqlx::query_as(
            "SELECT e.id, e.owned_library_edition_id AS path, i.id AS intent_id, i.account_id,
                    w.format_family, w.canonical_title, e.unit_kind, e.number_start, e.number_end
             FROM acquisition_intents i JOIN works w ON w.id=i.work_id
             JOIN acquisition_jobs j ON j.intent_id=i.id AND j.outcome='imported'
             JOIN editions e ON e.work_id=i.work_id AND instr(e.owned_library_edition_id, j.id)>0
             WHERE i.state='imported' AND NOT EXISTS
                (SELECT 1 FROM server_imports s WHERE s.intent_id=i.id)",
        )
        .fetch_all(&self.db)
        .await?;
        for file in files {
            if self.index(app, file).await.is_err() {
                tracing::warn!("A verified book could not be added to the shelf. Will try again.");
            }
        }
        Ok(())
    }

    async fn index(&self, app: &App, file: Published) -> Result<(), StartError> {
        // Exclude a concurrent library scan while the verified metadata is being attached.
        let _handoff = self.handoff.lock().await;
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
                Ok(move_into(&path, &folder, &relative)?)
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
        let book = VerifiedBook { details: details.clone(), family: file.format_family, series };
        let indexed = app.library.add_with_details(&placed, &name, Place::Here, Some(book)).await?;

        // Replace the engine's temporary path with the library's content ID. Changing the
        // ownership link clears file_details, so restore it for this same file in the transaction.
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let updated =
            sqlx::query("UPDATE editions SET owned_library_edition_id=? WHERE id=? AND owned_library_edition_id=?")
                .bind(indexed.edition())
                .bind(&file.id)
                .bind(file.path)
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
        tx.commit().await?;
        app.tell_ready(&file.intent_id, file.account_id, &title);
        Ok(())
    }
}
