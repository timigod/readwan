//! One owner per store calls `Worker::start`, then drives approved and pending
//! intents with `run`. A pending remote job yields to the caller between polls.
mod progress;
mod selection;
mod sources;
pub use progress::{on_account_progress, on_reading_progress};
pub use sources::Sources;
use sources::{Route, Ticket};

use crate::{
    Error, Result, Store,
    db::{self, NewEdition},
    rules::containment::Collected,
    state::{Intent, Move, Recovery},
    transfers::Priority,
    types::{EditionKind, FollowPolicy, State, UnitKind},
    verifier::{Format, Outcome, Stage},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Mutex,
};

pub struct Worker {
    store: Store,
    root: PathBuf,
    sources: Sources,
    running: Mutex<HashSet<String>>,
}

// Prevent a concurrent poll from mistaking an in-progress submission for a
// crash. Dropping the future, including on cancellation, releases its claim.
struct Running<'a>(&'a Mutex<HashSet<String>>, &'a str);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().remove(self.1);
    }
}

#[derive(Serialize, Deserialize)]
struct Attempt {
    key: String,
    claim: Option<Format>,
    coverage: Option<Collected>,
    ticket: Option<Ticket>,
}

impl Worker {
    pub async fn start(store: Store, root: &Path, sources: Sources) -> Result<(Self, Recovery)> {
        let recovery = store.recover_inflight_jobs().await?;
        Ok((
            Self {
                store,
                root: root.into(),
                sources,
                running: Mutex::default(),
            },
            recovery,
        ))
    }

    async fn step(&self, intent: &Intent, step: Move<'_>) -> Result<Intent> {
        self.store
            .transition(&intent.id, intent.generation, &step)
            .await
    }

    async fn current(&self, seen: &Intent) -> Result<Intent> {
        let intent = self.store.intent(&seen.id).await?;
        if intent.generation != seen.generation {
            return Err(Error::Stale {
                state: intent.state,
                generation: intent.generation,
            });
        }
        Ok(intent)
    }

    /// Drive one request until it settles or its remote job needs another poll.
    /// Losing a generation fence always returns immediately to the caller.
    pub async fn run(&self, seen: Intent) -> Result<Intent> {
        use State::*;
        if !self.running.lock().unwrap().insert(seen.id.clone()) {
            return Err(Error::Busy);
        }
        let _running = Running(&self.running, &seen.id);
        let mut intent = self.current(&seen).await?;
        let wanted = self
            .store
            .wanted(&intent.work_id, intent.span, None)
            .await?;
        let title = &wanted.titles[0];
        let mut history = self.store.jobs_of(&intent.id).await?;
        let mut rejected: HashSet<_> = history
            .iter()
            .filter(|j| matches!(j.outcome, Some(Quarantined | FailedRetryable)))
            .filter_map(|j| serde_json::from_str::<Attempt>(j.transfer_ref.as_deref()?).ok())
            .map(|a| a.key)
            .collect();
        if matches!(intent.state, Queued | Downloading) {
            let job = history
                .pop()
                .filter(|j| j.outcome.is_none())
                .ok_or(Error::NotFound("open job"))?;
            let stage = Stage::new(&self.root, &job.id)?;
            let attempt = job
                .transfer_ref
                .as_deref()
                .and_then(|s| serde_json::from_str::<Attempt>(s).ok());
            if intent.state == Queued {
                intent = self.step(&intent, Move::to(Downloading)).await?;
            }
            if let Some(a) = &attempt {
                rejected.insert(a.key.clone());
            }
            intent = self
                .resume(intent, &stage, attempt.as_ref(), title, wanted.family)
                .await?;
            if !matches!(intent.state, Quarantined | FailedRetryable) {
                return Ok(intent);
            }
        }

        let backfill = if let Some(id) = &intent.follow_id {
            self.store
                .follows_of(&intent.work_id)
                .await?
                .iter()
                .any(|f| f.id == *id && f.policy == FollowPolicy::AllReleased)
        } else {
            false
        };
        let priority = Priority::for_request(intent.span, backfill);
        intent = self.step(&intent, Move::to(Searching)).await?;
        let offers = match self.sources.search(&intent.work_id, &wanted).await {
            Ok(v) => v,
            Err(_) => {
                return self
                    .step(
                        &intent,
                        Move::to(FailedRetryable).because("Search is unavailable."),
                    )
                    .await;
            }
        };
        let ranked: Vec<_> = offers.iter().map(|o| o.candidate.clone()).collect();
        while let Some(candidate) = selection::next(&ranked, &rejected) {
            let offer = offers
                .iter()
                .find(|o| o.candidate.id == candidate.id)
                .ok_or(Error::Response)?;
            if intent.state != Searching {
                intent = self.step(&intent, Move::to(Searching)).await?;
            }
            let mut attempt = Attempt {
                key: selection::key(&candidate.id),
                claim: offer.claim,
                coverage: offer.coverage.clone(),
                ticket: None,
            };
            rejected.insert(attempt.key.clone());
            let reference = serde_json::to_string(&attempt)?;
            intent = self
                .step(&intent, Move::to(Queued).transfer(&reference))
                .await?;
            let job = self
                .store
                .jobs_of(&intent.id)
                .await?
                .pop()
                .ok_or(Error::NotFound("job"))?;
            let stage = Stage::new(&self.root, &job.id)?;
            match self.sources.submit(offer, priority).await {
                Ok(ticket) => attempt.ticket = Some(ticket),
                Err(Error::DiskFloor) => {
                    return self
                        .step(
                            &intent,
                            Move::to(FailedRetryable)
                                .because("Insufficient disk space.")
                                .transfer(""),
                        )
                        .await;
                }
                Err(e) => {
                    intent = self
                        .step(&intent, Move::to(FailedRetryable).because(&e.to_string()))
                        .await?;
                    continue;
                }
            }
            let reference = serde_json::to_string(&attempt)?;
            intent = self
                .step(&intent, Move::to(Downloading).transfer(&reference))
                .await?;
            // A direct adapter streams during Downloading. Its opaque token
            // stays in memory and is never replayed after a restart.
            if let Route::Provider(client, descriptor) = &offer.route
                && let Err(e) = client.fetch(descriptor, &stage).await
            {
                intent = self
                    .step(&intent, Move::to(FailedRetryable).because(&e.to_string()))
                    .await?;
                continue;
            }
            intent = self
                .resume(intent, &stage, Some(&attempt), title, wanted.family)
                .await?;
            if !matches!(intent.state, Quarantined | FailedRetryable) {
                return Ok(intent);
            }
        }
        self.step(
            &intent,
            Move::to(NeedsManual).because("No more matching copies."),
        )
        .await
    }

    async fn resume(
        &self,
        mut intent: Intent,
        stage: &Stage,
        attempt: Option<&Attempt>,
        title: &str,
        family: crate::types::FormatFamily,
    ) -> Result<Intent> {
        use State::*;
        let claim = attempt.and_then(|a| a.claim);
        // Rename may have completed just before the SQLite commit was interrupted.
        let published = if intent.interruptions > 0 && !stage.file().exists() {
            stage.published(title)?
        } else {
            None
        };
        if !stage.file().exists() && published.is_none() {
            let Some(ticket) = attempt.and_then(|a| a.ticket.as_ref()) else {
                return self
                    .step(
                        &intent,
                        Move::to(FailedRetryable)
                            .because("Transfer interrupted before confirmation."),
                    )
                    .await;
            };
            match self.sources.collect(ticket, stage).await {
                Ok(true) => (),
                Ok(false) if !matches!(ticket, Ticket::Direct) => {
                    return self.current(&intent).await;
                }
                Ok(false) => {
                    return self
                        .step(
                            &intent,
                            Move::to(FailedRetryable).because("Staged file missing."),
                        )
                        .await;
                }
                Err(e) => {
                    return self
                        .step(&intent, Move::to(FailedRetryable).because(&e.to_string()))
                        .await;
                }
            }
        }
        intent = self.step(&intent, Move::to(Verifying)).await?;
        let copy = stage.clone();
        let checked = tokio::task::spawn_blocking(move || {
            copy.check(published.unwrap_or_else(|| copy.file()), family, claim)
        })
        .await
        .map_err(|_| Error::Storage)??;
        let mut tx = self.store.begin().await?;
        let mut step = Move::to(Imported);
        let note;
        if let Err(reason) = checked.verdict {
            note = reason.to_string();
            step = Move::to(Quarantined).because(&note);
        }
        // Validate generation before touching the library and hold the write
        // lock through publication. Roll back the database if the rename fails.
        let result = self
            .store
            .transition_in(&mut tx, &intent.id, intent.generation, &step)
            .await?;
        let outcome = stage.commit(title, &checked)?;
        if let Outcome::Imported(path) = outcome {
            let (_, mut details) = checked.verdict.map_err(|_| Error::Storage)?;
            if details.title == "Untitled" {
                details.title = title.into();
            }
            let work = db::work_by_id(&mut tx, &intent.work_id)
                .await?
                .ok_or(Error::NotFound("work"))?;
            if details.author.is_none() {
                details.author = readwan_archive::book_info::clean(&work.creators.0.join(", "));
            }
            let library_id = path.to_string_lossy();
            let holds = attempt
                .and_then(|a| a.coverage.clone())
                .unwrap_or(Collected {
                    span: intent.span,
                    contents: vec![],
                });
            let existing = db::editions_of(&mut tx, &intent.work_id)
                .await?
                .into_iter()
                .find(|e| {
                    e.matches_binding(work.binding)
                        && e.holds == holds
                        && e.owned_library_edition_id.is_none()
                });
            let edition_id = if let Some(edition) = existing {
                sqlx::query("UPDATE editions SET owned_library_edition_id=?, title=COALESCE(title, ?) WHERE id=?")
                    .bind(library_id.as_ref())
                    .bind(&details.title)
                    .bind(&edition.id)
                    .execute(&mut *tx)
                    .await?;
                edition.id
            } else {
                let kind = work.binding.unwrap_or(match holds.span.kind() {
                    UnitKind::Book => EditionKind::SingleBook,
                    UnitKind::Volume => EditionKind::Volume,
                    UnitKind::Issue => EditionKind::Issue,
                    UnitKind::Chapter => EditionKind::Chapter,
                });
                let mut edition = NewEdition::new(kind, holds.span)
                    .holding(holds.contents)
                    .owned_as(library_id);
                edition.title = Some(details.title.clone());
                db::insert_edition(&mut tx, &intent.work_id, &edition, self.store.now()).await?
            };
            sqlx::query("INSERT INTO file_details (edition_id, title, author, cover_png) VALUES (?, ?, ?, ?)")
                .bind(edition_id)
                .bind(details.title)
                .bind(details.author)
                .bind(details.cover_png)
                .execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(result)
    }
}
