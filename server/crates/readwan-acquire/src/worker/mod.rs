//! One owner per store calls `Worker::start`, then drives approved and pending
//! intents with `run`. A pending remote job yields to the caller between polls.
mod candidates;
mod progress;
mod selection;
use crate::rules::quality::Quality;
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
    selector: Option<Box<dyn crate::selector::CandidateSelector>>,
    picker: crate::selector::Picker,
    packs: tokio::sync::Mutex<()>,
}

// Prevent a concurrent poll from mistaking an in-progress submission for a
// crash. Dropping the future, including on cancellation, releases its claim.
struct Running<'a>(&'a Mutex<HashSet<String>>, &'a str);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().remove(self.1);
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Attempt {
    key: String,
    #[serde(default)]
    categories: Vec<u32>,
    #[serde(default)]
    pack: bool,
    #[serde(default)]
    resolved: Option<String>,
    #[serde(default)]
    prediction: Quality,
    #[serde(default)]
    score: i32,
    #[serde(default)]
    runner_up: Option<String>,
    claim: Option<Format>,
    coverage: Option<Collected>,
    ticket: Option<Ticket>,
}

impl Worker {
    pub async fn start(store: Store, root: &Path, sources: Sources) -> Result<(Self, Recovery)> {
        store.prepare_picks().await?;
        let recovery = store.recover_inflight_jobs().await?;
        Ok((
            Self {
                store,
                root: root.into(),
                sources,
                running: Mutex::default(),
                picker: Default::default(),
                selector: None,
                packs: Default::default(),
            },
            recovery,
        ))
    }

    pub fn set_selector(&mut self, selector: Box<dyn crate::selector::CandidateSelector>) {
        self.selector = Some(selector);
    }

    // Each intent verifies its own member under its own generation fence.
    // A sibling may share the remote ticket, never a staged file or a verdict.
    async fn shared_ticket(&self, intent: &Intent, key: &str) -> Result<Option<Ticket>> {
        let row:Option<String>=sqlx::query_scalar("SELECT j.transfer_ref FROM acquisition_jobs j JOIN acquisition_intents i ON i.id=j.intent_id
            WHERE i.work_id=? AND i.id!=? AND i.language IS ? AND i.unit_kind=? AND i.state IN ('downloading','verifying','imported')
            AND j.started_at>=? AND (j.outcome IS NULL OR j.outcome='imported')
            AND CASE WHEN json_valid(j.transfer_ref) THEN json_extract(j.transfer_ref,'$.key')=? AND json_extract(j.transfer_ref,'$.pack') END
            ORDER BY j.started_at DESC LIMIT 1")
            .bind(&intent.work_id).bind(&intent.id).bind(&intent.language).bind(intent.span.kind())
            .bind(intent.created_at-60_000).bind(key).fetch_optional(&self.store.pool).await?;
        Ok(row
            .and_then(|r| serde_json::from_str::<Attempt>(&r).ok()?.ticket)
            .filter(|t| !matches!(t, Ticket::Direct)))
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
        let wanted = if intent.automatic {
            self.store
                .automatic_wanted(&intent.work_id, intent.span, intent.language.as_deref())
                .await?
        } else {
            self.store
                .wanted(&intent.work_id, intent.span, intent.language.as_deref())
                .await?
        };

        let mut history = self.store.jobs_of(&intent.id).await?;
        let mut rejected: HashSet<_> = history
            .iter()
            .filter(|j| {
                matches!(j.outcome, Some(Quarantined | FailedRetryable))
                    || j.note.as_deref() == Some(crate::rules::stages::IDENTITY)
            })
            .filter_map(|j| serde_json::from_str::<Attempt>(j.transfer_ref.as_deref()?).ok())
            .map(|a| a.key)
            .collect();
        let blocked: Vec<String> = sqlx::query_scalar(
            "SELECT candidate_id FROM blocked_candidates WHERE work_id=?1
             UNION SELECT candidate_id FROM editions WHERE owned_library_edition_id=?2
               AND work_id=?1 AND candidate_id IS NOT NULL",
        )
        .bind(&intent.work_id)
        .bind(&intent.replaces)
        .fetch_all(&self.store.pool)
        .await?;
        rejected.extend(blocked);
        if matches!(intent.state, Queued | Downloading) {
            let job = history
                .pop()
                .filter(|j| j.outcome.is_none())
                .ok_or(Error::NotFound("open job"))?;
            let mut stage = Stage::new(&self.root, &job.id)?.tracked(&self.store, &intent.id);
            let attempt = job
                .transfer_ref
                .as_deref()
                .and_then(|s| serde_json::from_str::<Attempt>(s).ok());
            if intent.state == Queued {
                intent = self.step(&intent, Move::to(Downloading)).await?;
            }
            if let Some(a) = &attempt {
                stage.pack = a.pack;
                stage.resolved.clone_from(&a.resolved);
                rejected.insert(a.key.clone());
            }
            intent = self
                .resume(intent, &stage, attempt.as_ref(), &wanted)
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
        let (offers, all) = match self.sources.search(self, &intent, &wanted, &rejected).await {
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
        self.snapshots(&intent, &wanted, &all, &rejected, &offers)
            .await?;
        let ranked: Vec<_> = offers
            .into_iter()
            .map(|o| (selection::key(&o.offer.candidate.id), o))
            .filter(|(id, _)| {
                intent
                    .selected_candidate
                    .as_ref()
                    .is_none_or(|selected| selected == id)
            })
            .collect();
        let mut inspected = self
            .store
            .jobs_of(&intent.id)
            .await?
            .iter()
            .filter(|j| j.outcome == Some(Quarantined))
            .count();
        let mut best = self.reserve(&intent).await?;
        while let Some((key, matched)) = selection::next(&ranked, &rejected) {
            if inspected >= 3 && intent.selected_candidate.is_none() {
                break;
            }
            let offer = &matched.offer;
            if intent.state != Searching {
                intent = self.step(&intent, Move::to(Searching)).await?;
            }
            let prediction = matched.prediction;
            if best.as_ref().is_some_and(|(tier, _, _)| {
                tier.as_str() >= prediction.tier(wanted.family, intent.span.kind())
            }) {
                break;
            }
            rejected.insert(key.clone());
            let runner_up = selection::next(&ranked, &rejected).map(|(_, next)| {
                next.prediction
                    .tier(wanted.family, intent.span.kind())
                    .to_owned()
            });
            let pack = matched.coverage.span.whole_units() > 1.
                && !matches!(offer.route, Route::Provider(..));
            let mut attempt = Attempt {
                resolved: matched
                    .resolved
                    .as_ref()
                    .map(|_| crate::selector::digest(&offer.candidate.name)),
                categories: offer.candidate.categories.clone(),
                pack,
                prediction,
                score: matched.score,
                runner_up,
                key: key.clone(),
                claim: offer.claim,
                coverage: Some(matched.coverage.clone()),
                ticket: None,
            };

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
            let mut stage = Stage::new(&self.root, &job.id)?.tracked(&self.store, &intent.id);
            stage.pack = pack;
            stage.resolved.clone_from(&attempt.resolved);
            let guard = if pack {
                Some(self.packs.lock().await)
            } else {
                None
            };
            self.current(&intent).await?;
            let shared = if pack {
                self.shared_ticket(&intent, key).await?
            } else {
                None
            };
            let blocked:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM blocked_candidates WHERE work_id=? AND candidate_id=?)")
                .bind(&intent.work_id).bind(key).fetch_one(&self.store.pool).await?;
            let still_eligible = if let Some((resolved, scope)) = &matched.resolved {
                let active = match &self.selector {
                    Some(selector) => tokio::time::timeout(
                        std::time::Duration::from_secs(5),
                        selector.scope(&intent.account_id),
                    )
                    .await
                    .ok()
                    .flatten(),
                    None => None,
                };
                active.as_ref() == Some(scope)
                    && crate::rules::scoring::unresolved(&wanted, &offer.candidate)
                        .is_some_and(|r| r.release == *resolved)
            } else {
                crate::rules::scoring::judge(&wanted, &offer.candidate).is_ok()
            };
            self.current(&intent).await?;
            if blocked || !still_eligible {
                return self
                    .step(
                        &intent,
                        Move::to(NeedsManual).because(crate::rules::stages::IDENTITY),
                    )
                    .await;
            }
            match if let Some(ticket) = shared {
                Ok(ticket)
            } else {
                self.sources.submit(offer, priority).await
            } {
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
            drop(guard);
            // A direct adapter streams during Downloading. Its opaque token
            // stays in memory and is never replayed after a restart.
            if let Route::Provider(client, descriptor) = &offer.route
                && let Err(e) = client.fetch_for(descriptor, &stage, Some(&wanted)).await
            {
                if matches!(e, Error::AmbiguousPack) {
                    return self
                        .step(
                            &intent,
                            Move::to(NeedsManual).because(crate::rules::stages::PACK),
                        )
                        .await;
                }
                intent = self
                    .step(&intent, Move::to(FailedRetryable).because(&e.to_string()))
                    .await?;
                continue;
            }
            intent = self.resume(intent, &stage, Some(&attempt), &wanted).await?;
            if !matches!(intent.state, Quarantined | FailedRetryable) {
                return Ok(intent);
            }
            inspected += usize::from(intent.state == Quarantined);
            best = self.reserve(&intent).await?;
        }
        if let Some((_, saved, mut attempt)) = best {
            // Recheck the retained bytes behind a fresh generation fence. No second fetch.
            if intent.state != Searching {
                intent = self.step(&intent, Move::to(Searching)).await?;
            }
            attempt.runner_up = None;
            attempt.ticket = Some(Ticket::Direct);
            let reference = serde_json::to_string(&attempt)?;
            intent = self
                .step(&intent, Move::to(Queued).transfer(&reference))
                .await?;
            let job = self
                .store
                .jobs_of(&intent.id)
                .await?
                .pop()
                .ok_or(Error::Storage)?;
            let stage = Stage::new(&self.root, &job.id)?;
            stage.copy_from(&saved.file()).await?;
            intent = self.step(&intent, Move::to(Downloading)).await?;
            return self.resume(intent, &stage, Some(&attempt), &wanted).await;
        }
        let reason = if !self.sources.can_download() && inspected == 0 {
            crate::rules::stages::CONFIGURATION
        } else if inspected > 0 {
            crate::rules::stages::INCOMPLETE
        } else {
            crate::rules::stages::no_match(&wanted, &all)
        };
        self.step(&intent, Move::to(NeedsManual).because(reason))
            .await
    }

    // Only a fully checked copy can enter the reserve. Do not override an explicit pick.
    async fn reserve(&self, intent: &Intent) -> Result<Option<(String, Stage, Attempt)>> {
        if intent.selected_candidate.is_some() {
            return Ok(None);
        }
        let row: Option<(String, String, String)> = sqlx::query_as(
            "SELECT retained_tier,id,transfer_ref FROM acquisition_jobs
             WHERE intent_id=? AND outcome='quarantined' AND retained_tier IS NOT NULL
             ORDER BY retained_tier DESC, attempt LIMIT 1",
        )
        .bind(&intent.id)
        .fetch_optional(&self.store.pool)
        .await?;
        let Some((tier, job, reference)) = row else {
            return Ok(None);
        };
        let stage = Stage::new(&self.root, &job)?;
        if !stage.file().try_exists()? {
            return Ok(None);
        }
        Ok(Some((tier, stage, serde_json::from_str(&reference)?)))
    }

    async fn resume(
        &self,
        mut intent: Intent,
        stage: &Stage,
        attempt: Option<&Attempt>,
        wanted: &crate::rules::scoring::Wanted,
    ) -> Result<Intent> {
        use State::*;
        let title = &wanted.titles[0];
        let family = wanted.family;
        let claim = attempt.and_then(|a| a.claim);
        // Rename may have completed just before the SQLite commit was interrupted.
        let published = if intent.interruptions > 0 && !stage.file().exists() {
            stage.published(title)?
        } else {
            None
        };
        // A job queued before restart can already be known to cover a wider run.
        // Refuse it before collection, or quarantine bytes already staged below.
        let wider_run = wanted.standalone
            && attempt
                .and_then(|a| a.coverage.as_ref())
                .is_some_and(|coverage| coverage.span != wanted.unit.span);
        if !stage.file().exists() && published.is_none() {
            if wider_run {
                return self
                    .step(
                        &intent,
                        Move::to(NeedsManual).because(crate::rules::stages::IDENTITY),
                    )
                    .await;
            }
            let Some(ticket) = attempt.and_then(|a| a.ticket.as_ref()) else {
                return self
                    .step(
                        &intent,
                        Move::to(FailedRetryable)
                            .because("Transfer interrupted before confirmation."),
                    )
                    .await;
            };
            match self
                .sources
                .collect(
                    ticket,
                    stage,
                    wanted,
                    attempt.map_or(&[], |a| a.categories.as_slice()),
                )
                .await
            {
                Ok(true) => (),
                Err(Error::AmbiguousPack) => {
                    return self
                        .step(
                            &intent,
                            Move::to(NeedsManual).because(crate::rules::stages::PACK),
                        )
                        .await;
                }
                Err(Error::NotFound("transfer"))
                    if self.store.now() - intent.updated_at < 30000 =>
                {
                    return self.current(&intent).await;
                }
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
        let mut selected;
        let attempt = if let Some(a) = attempt
            && stage.directory().join("single-unit").try_exists()?
        {
            selected = a.clone();
            selected.coverage = Some(wanted.unit.clone());
            Some(&selected)
        } else {
            attempt
        };
        let updated = attempt.map(serde_json::to_string).transpose()?;
        let mut verifying = Move::to(Verifying);
        verifying.transfer_ref = updated.as_deref();
        intent = self.step(&intent, verifying).await?;
        let copy = stage.clone();
        let mut checked = tokio::task::spawn_blocking(move || {
            copy.check(published.unwrap_or_else(|| copy.file()), family, claim)
        })
        .await
        .map_err(|_| Error::Storage)??;
        let mut tier = None;
        let mut score = 0;
        if let Ok((format, details)) = &checked.verdict {
            let coverage = attempt
                .and_then(|a| a.coverage.as_ref())
                .unwrap_or(&wanted.unit);
            // ComicInfo can name a set in the subtitle or number as well as the series.
            let collection = wanted.standalone
                && [
                    Some(details.title.as_str()),
                    details.series.as_deref(),
                    details.number.as_deref(),
                ]
                .into_iter()
                .flatten()
                .any(|field| crate::rules::pack::collection_label(wanted, field));
            if wider_run || collection || details.conflicts(*format, wanted, coverage) {
                let mut tx = self.store.begin().await?;
                let result = self
                    .store
                    .transition_in(
                        &mut tx,
                        &intent.id,
                        intent.generation,
                        &Move::to(NeedsManual).because(crate::rules::stages::IDENTITY),
                    )
                    .await?;
                if let Some(attempt) = attempt {
                    sqlx::query("UPDATE candidate_snapshots SET snapshot=json_set(snapshot,'$.blocked',json('true'),'$.eligible',json('false')) WHERE intent_id=? AND candidate_id=?")
                        .bind(&intent.id).bind(&attempt.key).execute(&mut *tx).await?;
                }
                checked.verdict = Err(crate::verifier::Failure::Mismatch);
                stage.commit(title, &checked)?;
                tx.commit().await?;
                return Ok(result);
            }
            let claim = attempt.map(|a| a.prediction).unwrap_or_default();
            let measured = details.quality.measured(claim, details.cover_png.is_some());
            let kind = attempt
                .and_then(|a| a.coverage.as_ref())
                .map_or(intent.span.kind(), |c| c.span.kind());
            let actual = measured.tier(family, kind);
            tier = Some(actual);
            score = attempt.map_or(0, |a| a.score);
            let wrong_language = intent
                .language
                .as_deref()
                .zip(details.language.as_deref())
                .is_some_and(|(want, found)| found != want);
            let same = if let Some(old) = &intent.replaces {
                let path = checked.path.clone();
                let digest = tokio::task::spawn_blocking(move || -> Result<String> {
                    use sha2::{Digest, Sha256};
                    let mut h = Sha256::new();
                    use std::io::Read;
                    let mut f = std::fs::File::open(path)?;
                    let mut buf = vec![0; 65536];
                    loop {
                        let n = f.read(&mut buf)?;
                        if n == 0 {
                            break;
                        }
                        h.update(&buf[..n]);
                    }
                    Ok(hex::encode(h.finalize()))
                })
                .await
                .map_err(|_| Error::Storage)??;
                digest.starts_with(old)
            } else {
                false
            };
            let retry = actual < claim.tier(family, kind)
                && attempt
                    .and_then(|a| a.runner_up.as_deref())
                    .is_some_and(|next| next > actual)
                && self
                    .store
                    .jobs_of(&intent.id)
                    .await?
                    .iter()
                    .filter(|j| j.outcome == Some(Quarantined))
                    .count()
                    < 2;
            if wrong_language || same {
                checked.verdict = Err(crate::verifier::Failure::Mismatch);
            } else if retry
                || self
                    .reserve(&intent)
                    .await?
                    .is_some_and(|(tier, _, _)| tier.as_str() > actual)
            {
                let mut tx = self.store.begin().await?;
                let step = Move::to(Quarantined).because("Checking a higher rated copy.");
                let result = self
                    .store
                    .transition_in(&mut tx, &intent.id, intent.generation, &step)
                    .await?;
                sqlx::query("UPDATE acquisition_jobs SET retained_tier=? WHERE id=?")
                    .bind(actual)
                    .bind(stage.job_id())
                    .execute(&mut *tx)
                    .await?;
                if let Some(a) = attempt {
                    sqlx::query("UPDATE candidate_snapshots SET snapshot=json_set(snapshot,'$.tier',?) WHERE intent_id=? AND candidate_id=?")
                        .bind(actual).bind(&intent.id).bind(&a.key).execute(&mut *tx).await?;
                }
                tx.commit().await?;
                return Ok(result);
            }
        }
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
        if let Some(a) = attempt {
            sqlx::query("UPDATE candidate_snapshots SET snapshot=json_set(snapshot,'$.current',json(?),'$.blocked',json(?),'$.eligible',json('false'),'$.tier',coalesce(?,json_extract(snapshot,'$.tier'))) WHERE intent_id=? AND candidate_id=?").bind(checked.verdict.is_ok().to_string()).bind(checked.verdict.is_err().to_string()).bind(tier).bind(&intent.id).bind(&a.key).execute(&mut *tx).await?;
        }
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
            let reserved:Vec<String>=sqlx::query_scalar("SELECT id FROM editions WHERE work_id=? AND id IN (SELECT edition_id FROM pending_publications UNION SELECT edition_id FROM server_missing)").bind(&intent.work_id).fetch_all(&mut *tx).await?;
            let existing = db::editions_of(&mut tx, &intent.work_id)
                .await?
                .into_iter()
                .find(|e| {
                    e.matches_binding(work.binding)
                        && e.holds == holds
                        && e.language
                            .as_ref()
                            .zip(details.language.as_ref().or(intent.language.as_ref()))
                            .is_none_or(|(a, b)| a == b)
                        && e.owned_library_edition_id.is_none()
                        && !reserved.contains(&e.id)
                });
            let edition_id = if let Some(edition) = existing {
                sqlx::query("UPDATE editions SET title=COALESCE(title, ?) WHERE id=?")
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
                let mut edition = NewEdition::new(kind, holds.span).holding(holds.contents);
                edition.title = Some(details.title.clone());
                db::insert_edition(&mut tx, &intent.work_id, &edition, self.store.now()).await?
            };
            sqlx::query("UPDATE editions SET quality_tier=?,quality_score=?,language=coalesce(?,language),candidate_id=? WHERE id=?")
                .bind(tier)
                .bind(score)
                .bind(details.language.or(intent.language))
                .bind(attempt.map(|a| &a.key))
                .bind(&edition_id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("INSERT INTO pending_publications(intent_id,job_id,edition_id,path) VALUES(?,?,?,?)")
                .bind(&intent.id).bind(stage.job_id()).bind(&edition_id).bind(library_id.as_ref()).execute(&mut *tx).await?;
            sqlx::query("INSERT INTO file_details (edition_id, title, author, cover_png) VALUES (?, ?, ?, ?)")
                .bind(edition_id)
                .bind(details.title)
                .bind(details.author)
                .bind(details.cover_png)
                .execute(&mut *tx).await?;
        }
        tx.commit().await?;
        self.store.notify_phase_change();
        if result.state == Imported {
            let retained: Vec<String> = sqlx::query_scalar(
                "SELECT id FROM acquisition_jobs WHERE intent_id=? AND retained_tier IS NOT NULL",
            )
            .bind(&result.id)
            .fetch_all(&self.store.pool)
            .await
            .unwrap_or_default();
            for job in retained {
                if let Ok(saved) = Stage::new(&self.root, &job) {
                    let _ = tokio::fs::remove_file(saved.file()).await;
                }
            }
        }
        Ok(result)
    }
}
