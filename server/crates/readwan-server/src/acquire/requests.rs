use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
};
use readwan_acquire::{
    Error,
    db::Work,
    rules::{containment::Span, stages::label, transitions::allowed},
    state::{Admission, Move, NewIntent},
    types::{FormatFamily, State as Stage, UnitKind},
};
use readwan_auth::{Identity, Person, Role};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Acquisition, Target, conflict, manager};
use crate::{
    App,
    error::{ApiError, Result, from_json},
};

type Reply = Result<Json<Value>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ask {
    #[serde(flatten)]
    target: Target,
    edition_id: Option<String>,
    #[serde(alias = "kind")]
    unit_kind: Option<UnitKind>,
    language: Option<String>,
    number: Option<f64>,
    span: Option<Span>,
}

impl Acquisition {
    async fn wanted_span(&self, work: &Work, ask: &Ask) -> Result<Span> {
        let invalid = || ApiError::bad("Choose a book, volume, issue or chapter.");
        if let Some(id) = &ask.edition_id {
            if let Some((kind, n)) = id.strip_prefix(&format!("{}-", work.id)).and_then(|s| s.split_once('-'))
                && let Some(unit) = UnitKind::ALL.iter().find(|u| u.as_str() == kind)
                && let Ok(n) = n.parse::<f64>()
            {
                let numbers = self.store.catalogue_numbers(work, *unit).await?;
                if ask.unit_kind.is_none_or(|k| k == *unit)
                    && (numbers.contains(&n)
                        || numbers.is_empty()
                            && *unit == work.default_unit.unwrap_or(work.format_family.default_unit())
                            && n >= 1.
                            && n <= work.latest_unit.unwrap_or(1.)
                            && n.fract() == 0.)
                {
                    return Span::one(*unit, n).ok_or_else(invalid);
                }
                return Err(invalid());
            }
            return self
                .store
                .editions(&work.id)
                .await?
                .into_iter()
                .find(|e| &e.id == id && ask.unit_kind.is_none_or(|k| e.holds.span.kind() == k))
                .map(|e| e.holds.span)
                .ok_or(ApiError::NOT_FOUND);
        }
        let span = match ask.span {
            Some(span) => span,
            None => {
                let kind = match ask.unit_kind.or(work.default_unit) {
                    Some(kind) => kind,
                    None => {
                        let editions = self.store.editions(&work.id).await?;
                        work.series_unit(editions.iter().map(|e| e.holds.span.kind()))
                    }
                };
                Span::one(kind, ask.number.unwrap_or(1.)).ok_or_else(invalid)?
            }
        };
        Self::validate_span(work, span)
    }

    pub(super) fn validate_span(work: &Work, span: Span) -> Result<Span> {
        let invalid = || ApiError::bad("Choose a book, volume, issue or chapter.");
        let valid = match work.format_family {
            FormatFamily::Book => span == Span::BOOK,
            FormatFamily::Manga | FormatFamily::Webtoon => {
                matches!(span.kind(), UnitKind::Volume | UnitKind::Chapter)
            }
            FormatFamily::Comic => matches!(span.kind(), UnitKind::Volume | UnitKind::Issue),
        };
        if !valid
            || work.format_family == FormatFamily::Comic && work.default_unit.is_some_and(|u| u != span.kind())
            || span.start() != span.end()
            || span.end() > 1_000_000.
        {
            return Err(invalid());
        }
        Ok(span)
    }

    pub(super) async fn ask(
        &self,
        account_id: &str,
        role: Role,
        work: &Work,
        span: Span,
        follow_id: Option<&str>,
        selection: (Option<&str>, bool),
    ) -> Result<Admission> {
        let answer = self
            .store
            .request_track(
                &NewIntent {
                    work_id: &work.id,
                    account_id,
                    span,
                    follow_id,
                    approved: manager(role) || self.auto_approve,
                    cap: self.cap(role),
                },
                selection.0,
                selection.1,
            )
            .await?;
        if matches!(answer, Admission::Created(_)) {
            self.wake.notify_one();
        }
        Ok(answer)
    }

    // Take one snapshot even as jobs change stage. Notes and transfer details never enter the view.
    pub(super) async fn views(&self, person: &Identity, id: Option<&str>) -> Result<Vec<Value>> {
        let admin = manager(person.role);
        let rows: Vec<RequestRow> = sqlx::query_as(
            "SELECT i.id, i.account_id, i.work_id, w.canonical_title, w.format_family,
                    i.unit_kind, i.number_start, i.number_end, i.state, i.note, i.created_at, i.updated_at, s.shelf_id,i.language,
                    EXISTS(SELECT 1 FROM server_imports a JOIN server_missing m USING(shelf_id) WHERE a.intent_id=i.id) offline,
                    pub.reason IS NOT NULL AND pub.retry_at IS NULL AS conflict,
                    pub.reason IS NOT NULL AND pub.retry_at IS NOT NULL AS retrying_publication,
                    (SELECT work_key FROM canonical_members WHERE work_id=i.work_id LIMIT 1) work_key,
                    (SELECT quality_tier FROM editions WHERE owned_library_edition_id=s.shelf_id LIMIT 1) quality_tier,
                    p.sample,p.sampled_at,p.advanced_at
             FROM acquisition_intents i JOIN works w ON w.id=i.work_id
             LEFT JOIN server_imports s ON s.intent_id=i.id AND EXISTS(SELECT 1 FROM editions e WHERE e.owned_library_edition_id=s.shelf_id)
             LEFT JOIN pending_publications pub ON pub.intent_id=i.id
             LEFT JOIN acquisition_jobs j ON j.intent_id=i.id AND j.finished_at IS NULL
             LEFT JOIN transfer_progress p ON p.intent_id=i.id AND p.job_id=j.id
             WHERE NOT EXISTS(SELECT 1 FROM retired_imports WHERE intent_id=i.id) AND (?1 IS NULL OR i.account_id=?1) AND (?2 IS NULL OR i.id=?2)
             ORDER BY i.created_at DESC, i.id DESC",
        )
        .bind((!admin).then_some(&person.account_id))
        .bind(id)
        .fetch_all(&self.db)
        .await?;
        Ok(rows.into_iter().map(|row| row.view(admin)).collect())
    }

    async fn view(&self, id: &str, person: &Identity) -> Result<Value> {
        self.views(person, Some(id)).await?.pop().ok_or(ApiError::NOT_FOUND)
    }
}

#[derive(sqlx::FromRow)]
struct RequestRow {
    id: String,
    account_id: String,
    work_id: String,
    canonical_title: String,
    format_family: FormatFamily,
    unit_kind: UnitKind,
    number_start: f64,
    number_end: f64,
    state: Stage,
    note: Option<String>,
    created_at: i64,
    updated_at: i64,
    shelf_id: Option<String>,
    offline: bool,
    conflict: bool,
    retrying_publication: bool,
    language: Option<String>,
    work_key: Option<String>,
    quality_tier: Option<String>,
    sample: Option<String>,
    sampled_at: Option<i64>,
    advanced_at: Option<i64>,
}

impl RequestRow {
    fn view(self, admin: bool) -> Value {
        // Imported in the acquisition store precedes the library commit.
        let stage =
            if self.state == Stage::Imported && self.shelf_id.is_none() { Stage::Verifying } else { self.state };
        let ready = self.state == Stage::Imported && self.shelf_id.is_some();
        let code = if self.offline {
            "offline"
        } else if self.conflict || self.retrying_publication {
            "needs_attention"
        } else if self.state == Stage::Requested {
            "queued"
        } else {
            readwan_acquire::rules::stages::phase(self.state, ready)
        };
        let display = if self.offline {
            "Offline"
        } else if self.conflict {
            "Needs attention"
        } else if self.retrying_publication {
            "Waiting to add to your library"
        } else {
            label(stage)
        };
        let mut row = json!({
            "id": self.id, "workId": self.work_id, "title": self.canonical_title,
            "formatFamily": self.format_family,
            "span": Span::new(self.unit_kind, self.number_start, self.number_end),
            "stage": display, "stageCode":code, "unitLabel":crate::catalog::unit_label(self.unit_kind.as_str(),self.number_start),
            "unitKind": self.unit_kind, "unitStart": self.number_start, "unitEnd": self.number_end,
            "editionId": self.shelf_id, "createdAt": self.created_at, "updatedAt": self.updated_at,
            "canCancel": allowed(self.state, Stage::Cancelled),
        });
        let mut phase = readwan_acquire::rules::stages::phase(self.state, ready);
        let sample: Value = if self.state == Stage::Downloading {
            self.sample.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
        } else {
            Value::Null
        };
        if let Some(p) = sample["phase"].as_str() {
            phase = p
        }
        let now = crate::db::now();
        let stalled = self.state == Stage::Downloading
            && (sample["stalled"] == true
                || now - self.sampled_at.unwrap_or(self.updated_at) > 6000
                || now - self.advanced_at.unwrap_or(self.updated_at) > 60000);
        // Only fixed reader messages cross the boundary, never a stored diagnostic.
        row["reason"] = json!(if self.conflict {
            Some(super::worker::PUBLICATION_CONFLICT)
        } else if self.retrying_publication {
            Some("Readwan couldn’t save the book. It will try again automatically.")
        } else {
            readwan_acquire::rules::stages::reason(stage, self.note.as_deref())
        });
        row["phase"] = json!(if self.offline || self.conflict || self.retrying_publication { code } else { phase });
        row["language"] = json!(self.language);
        row["workKey"] = json!(self.work_key);
        row["coverUrl"] = json!(self.work_key.map(|k| format!("/api/discover/cover/{k}")));
        row["qualityTier"] = json!(quality_tier(self.quality_tier.as_deref()));
        row["stalled"] = json!(stalled);
        for key in ["bytesDone", "bytesTotal", "rateBps", "etaSeconds", "percent"] {
            row[key] = sample[key].clone();
        }
        if stalled {
            row["etaSeconds"] = Value::Null;
            row["rateBps"] = Value::Null;
        }
        if ready {
            row["percent"] = json!(100);
        } else if let Some(p) = row["percent"].as_u64() {
            row["percent"] = json!(p.min(99));
        }
        if admin {
            let pending = self.state == Stage::Requested;
            let failed = retryable(self.state) || self.conflict;
            row["accountId"] = json!(self.account_id);
            row["canApprove"] = json!(pending);
            row["canDecline"] = json!(pending);
            row["canRetry"] = json!(failed);
            row["failed"] = json!(failed);
        }
        row
    }
}

pub(super) fn quality_tier(value: Option<&str>) -> Option<&'static str> {
    match value? {
        "S" | "M4" | "B4" | "C4" | "W3" => Some("S"),
        "A" | "M3" | "B3" | "C3" | "W2" => Some("A"),
        "B" | "M2" | "B2" | "C2" => Some("B"),
        "C" | "M1" | "B1" | "C1" | "W1" => Some("C"),
        _ => None,
    }
}

pub(super) fn retryable(state: Stage) -> bool {
    matches!(state, Stage::NeedsManual | Stage::Quarantined | Stage::FailedRetryable)
}

pub(super) async fn list(State(app): State<App>, Person(person): Person) -> Reply {
    let items = app.acquire().views(&person, None).await?;
    Ok(Json(json!({ "requests": items })))
}

pub(super) async fn create(
    State(app): State<App>,
    Person(person): Person,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    let service = app.acquire();
    let mut ask: Ask = from_json(&body)?;
    ask.target.unit_kind = ask.unit_kind;
    let mut language = super::requested_language(ask.language.as_deref())?;
    let work = service.resolve(&app, ask.target.clone()).await?;
    let span = service.wanted_span(&work, &ask).await?;
    if language.is_none()
        && let Some(id) = &ask.edition_id
    {
        let selected: Option<String> = sqlx::query_scalar("SELECT language FROM editions WHERE id=? AND work_id=?")
            .bind(id)
            .bind(&work.id)
            .fetch_optional(&service.db)
            .await?
            .flatten();
        language =
            selected.as_deref().and_then(|code| readwan_acquire::rules::release::language(code.split('-').next()?));
    }
    let (code, intent) = match service
        .ask(
            &person.account_id,
            person.role,
            &work,
            span,
            None,
            (language, ask.target.work_key.is_some() && ask.target.work_id.is_none() && ask.edition_id.is_none()),
        )
        .await?
    {
        Admission::CapReached { .. } => return Err(cap_reached()),
        Admission::AlreadyOwned => {
            return Err(ApiError::Refused(StatusCode::CONFLICT, "Already in the library."));
        }
        Admission::AlreadyActive(i) if i.account_id == person.account_id || manager(person.role) => (StatusCode::OK, i),
        Admission::AlreadyActive(_) => {
            return Err(ApiError::Refused(StatusCode::CONFLICT, "Already requested."));
        }
        Admission::Created(i) => (StatusCode::CREATED, i),
    };
    Ok((code, Json(service.view(&intent.id, &person).await?)))
}

pub(super) fn cap_reached() -> ApiError {
    ApiError::Refused(StatusCode::CONFLICT, "Start reading a requested book or cancel a request to make room.")
}

pub(super) async fn approve(State(app): State<App>, Person(person): Person, Path(id): Path<String>) -> Reply {
    change(&app, &person, &id, Stage::Approved, true).await
}

pub(super) async fn decline(State(app): State<App>, Person(person): Person, Path(id): Path<String>) -> Reply {
    change(&app, &person, &id, Stage::Cancelled, true).await
}

pub(super) async fn cancel(State(app): State<App>, Person(person): Person, Path(id): Path<String>) -> Reply {
    change(&app, &person, &id, Stage::Cancelled, false).await
}

async fn change(app: &App, person: &Identity, id: &str, next: Stage, review: bool) -> Reply {
    if review && !manager(person.role) {
        return Err(ApiError::FORBIDDEN);
    }
    let service = app.acquire();
    loop {
        let intent = service.store.intent(id).await?;
        if !manager(person.role) && intent.account_id != person.account_id {
            return Err(ApiError::FORBIDDEN);
        }
        if review && intent.state != Stage::Requested {
            return Err(conflict());
        }
        // A cancellation still applies if the worker advanced in the meantime.
        // Re-read and recheck the permission and state. Never overwrite an import.
        match service.store.transition(id, intent.generation, &Move::to(next)).await {
            Err(Error::Stale { .. }) if !review => continue,
            outcome => {
                outcome?;
                break;
            }
        }
    }
    service.wake.notify_one();
    Ok(Json(service.view(id, person).await?))
}

pub(super) async fn retry(
    State(app): State<App>,
    Person(person): Person,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    if !manager(person.role) {
        return Err(ApiError::FORBIDDEN);
    }
    let service = app.acquire();
    let intent = service.store.intent(&id).await?;
    if intent.state == Stage::Imported
        && sqlx::query("UPDATE pending_publications SET retry_at=0,reason=NULL WHERE intent_id=? AND retry_at IS NULL")
            .bind(&id)
            .execute(&service.db)
            .await?
            .rows_affected()
            == 1
    {
        service.store.notify_phase_change();
        return Ok(StatusCode::ACCEPTED);
    }
    if !retryable(intent.state) {
        return Err(conflict());
    }
    // Worker::run owns the transition to Searching and creates the attempt.
    let inserted = sqlx::query(
        "INSERT INTO server_retries(intent_id, generation)
        SELECT id, generation FROM acquisition_intents WHERE id=? AND generation=?
        ON CONFLICT(intent_id) DO UPDATE SET generation=excluded.generation
        WHERE server_retries.generation < excluded.generation",
    )
    .bind(id)
    .bind(intent.generation)
    .execute(&service.db)
    .await?;
    if inserted.rows_affected() == 0 {
        return Err(conflict());
    }
    service.wake.notify_one();
    Ok(StatusCode::ACCEPTED)
}

pub(super) async fn events(State(app): State<App>, Person(person): Person) -> impl axum::response::IntoResponse {
    use axum::response::sse::{Event, KeepAlive, Sse};
    let auth = app.acquire().auth.changes();
    let phases = app.acquire().store.phase_changes();
    let shutdown = app.shutdown_signal();
    let tick = tokio::time::Instant::now();
    let stream = futures_util::stream::unfold(
        (app, person, None::<Vec<Value>>, Vec::<Value>::new(), 0i64, auth, phases, shutdown, tick),
        |(app, person, mut last, mut pending, mut revision, mut auth, mut phases, mut shutdown, mut tick)| async move {
            loop {
                if *shutdown.borrow() {
                    return None;
                }
                let service = app.acquire();
                if !service.auth.still_authorized(&person).await.ok()? {
                    return None;
                }
                if pending.is_empty() {
                    if last.is_some() {
                        // Phase changes wake the stream immediately. Only byte samples use the timer.
                        let timer = tokio::time::sleep_until(tick);
                        tokio::pin!(timer);
                        loop {
                            tokio::select! {
                                _ = shutdown.changed() => return None,
                                _ = &mut timer => break,
                                _ = phases.changed() => break,
                                _ = auth.changed() => {
                                    if !service.auth.still_authorized(&person).await.ok()? { return None; }
                                }
                            }
                        }
                    }
                    let mut current = service.views(&person, None).await.ok()?;
                    let now = tokio::time::Instant::now();
                    let sample = now >= tick;
                    if sample {
                        tick = now + std::time::Duration::from_secs(1);
                    }
                    if let Some(before) = &last {
                        let prior: std::collections::HashMap<_, _> =
                            before.iter().map(|r| (r["id"].as_str(), r)).collect();
                        for row in current.iter_mut().rev() {
                            if let Some(&previous) = prior.get(&row["id"].as_str()) {
                                if previous == row {
                                    continue;
                                }
                                // A phase change elsewhere must not bypass this stream's sample clock.
                                if !sample && previous["phase"] == row["phase"] {
                                    row.clone_from(previous);
                                    continue;
                                }
                            }
                            pending.push(row.clone());
                        }
                    }
                    let first = last.is_none();
                    last = Some(current);
                    if first {
                        revision = service.store.now();
                        let event = Event::default()
                            .event("snapshot")
                            .json_data(json!({"revision":revision,"requests":last}))
                            .ok()?;
                        if !service.auth.still_authorized(&person).await.ok()? {
                            return None;
                        }
                        return Some((
                            Ok::<_, std::convert::Infallible>(event),
                            (app, person, last, pending, revision, auth, phases, shutdown, tick),
                        ));
                    }
                }
                if let Some(row) = pending.pop() {
                    revision = service.store.now().max(revision + 1);
                    let event =
                        Event::default().event("update").json_data(json!({"revision":revision,"request":row})).ok()?;
                    if !service.auth.still_authorized(&person).await.ok()? {
                        return None;
                    }
                    return Some((Ok(event), (app, person, last, pending, revision, auth, phases, shutdown, tick)));
                }
            }
        },
    );
    Sse::new(stream).keep_alive(KeepAlive::default())
}

pub(super) async fn candidates(State(app): State<App>, Person(person): Person, Path(id): Path<String>) -> Reply {
    if !manager(person.role) {
        return Err(ApiError::FORBIDDEN);
    }
    let service = app.acquire();
    let intent = service.store.intent(&id).await?;
    let rows:Vec<(i64,String,bool,bool)>=sqlx::query_as(
        "SELECT c.revision,c.snapshot,
          EXISTS(SELECT 1 FROM editions e WHERE e.work_id=i.work_id AND e.candidate_id=c.candidate_id AND e.owned_library_edition_id IS NOT NULL),
          EXISTS(SELECT 1 FROM blocked_candidates b WHERE b.work_id=i.work_id AND b.candidate_id=c.candidate_id)
         FROM candidate_snapshots c JOIN acquisition_intents i ON c.intent_id=i.id
         WHERE c.intent_id=? ORDER BY json_extract(snapshot,'$.eligible') DESC,json_extract(snapshot,'$.tier') DESC,json_extract(snapshot,'$.score') DESC,candidate_id")
        .bind(id).fetch_all(&service.db).await?;
    let revision = rows.first().map_or(intent.generation, |r| r.0);
    let mut candidates = Vec::new();
    for (_, raw, current, blocked) in rows {
        let mut c: Value = serde_json::from_str(&raw)?;
        let blocked = blocked || c["blocked"] == true;
        let eligible = c["eligible"] == true && !blocked && !current;
        c["eligible"] = json!(eligible);
        c["current"] = json!(current);
        c["blocked"] = json!(blocked);
        let reject = c["rejectReason"].take();
        c.as_object_mut().ok_or_else(conflict)?.remove("rejectReason");
        if !eligible && !current {
            c["reason"] = json!(if blocked {
                "This copy is unavailable."
            } else {
                match reject.as_str() {
                    Some("it is in another language") => "This copy is in a different language.",
                    Some("Readwan cannot open this kind of file") => "This file format is unsupported.",
                    _ => "This copy does not match your request.",
                }
            });
        }
        candidates.push(c);
    }
    Ok(Json(json!({"revision":revision,"candidates":candidates})))
}

async fn replacement(
    app: &App,
    person: &Identity,
    edition: &str,
    blacklist: bool,
    expected: Option<i64>,
    chosen: Option<(&str, i64, &str)>,
) -> Reply {
    let service = app.acquire();
    let _lock = service.handoff.lock().await;
    // Serialize against edits until the replacement intent has been committed.
    let library = app.library.db.begin().await?;
    let shelf = crate::catalog::edition(
        app,
        &readwan_auth::Principal::Person(person.clone()),
        readwan_auth::Scope::Browse,
        edition,
    )
    .await?;
    crate::manage::check_revision(expected, shelf.manifest_revision)?;
    // A manually imported book may never have gone through Discover.
    if chosen.is_none()
        && !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM editions WHERE owned_library_edition_id=?)")
            .bind(edition)
            .fetch_one(&service.db)
            .await?
    {
        use crate::library::Format;
        use readwan_acquire::{
            db::{NewEdition, NewWork},
            types::EditionKind,
        };
        let family = match shelf.format {
            Format::Epub | Format::Pdf => FormatFamily::Book,
            Format::Manga => FormatFamily::Manga,
            Format::Webtoon => FormatFamily::Webtoon,
            Format::Comic => FormatFamily::Comic,
        };
        let (title, span, kind) = if family == FormatFamily::Book {
            (shelf.title, Span::BOOK, EditionKind::SingleBook)
        } else {
            let (ordinal, unit): (Option<f64>, Option<UnitKind>) =
                sqlx::query_as("SELECT ordinal,unit_kind FROM server_tracks WHERE edition_id=?")
                    .bind(edition)
                    .fetch_optional(&app.library.db.read)
                    .await?
                    .unwrap_or_default();
            let marked = crate::catalog::marked_unit(&shelf.title);
            let unit = unit.or_else(|| marked.map(|(k, _)| k)).unwrap_or_else(|| family.default_unit());
            let n = ordinal.or_else(|| marked.map(|(_, n)| n)).ok_or_else(conflict)?;
            (
                shelf.series.ok_or_else(conflict)?,
                Span::one(unit, n).ok_or_else(conflict)?,
                match unit {
                    UnitKind::Issue => EditionKind::Issue,
                    UnitKind::Chapter => EditionKind::Chapter,
                    UnitKind::Volume => EditionKind::Volume,
                    UnitKind::Book => return Err(conflict()),
                },
            )
        };
        let mut work = NewWork::new(family, title);
        work.unit_kind = Some(span.kind());
        work.creators = shelf.creator.into_iter().collect();
        let mut linked = NewEdition::new(kind, span).owned_as(edition);
        linked.language = shelf
            .language
            .as_deref()
            .and_then(|l| readwan_acquire::rules::release::language(l.split('-').next()?))
            .map(String::from);
        service.store.link_local(&work, &linked).await?;
    }
    let mut tx = service.db.begin_with("BEGIN IMMEDIATE").await?;
    if let Some((source, revision, key)) = chosen {
        let ok:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM candidate_snapshots c JOIN server_imports s USING(intent_id) WHERE c.intent_id=? AND c.revision=? AND c.candidate_id=? AND s.shelf_id=? AND json_extract(snapshot,'$.eligible') AND NOT json_extract(snapshot,'$.blocked')
        AND NOT EXISTS(SELECT 1 FROM acquisition_intents i JOIN blocked_candidates b ON b.work_id=i.work_id WHERE i.id=c.intent_id AND b.candidate_id=c.candidate_id)
        AND NOT EXISTS(SELECT 1 FROM acquisition_intents i JOIN editions e ON e.work_id=i.work_id WHERE i.id=c.intent_id AND e.candidate_id=c.candidate_id AND e.owned_library_edition_id IS NOT NULL))").bind(source).bind(revision).bind(key).bind(edition).fetch_one(&mut *tx).await?;
        if !ok {
            return Err(conflict());
        }
    }
    let id = uuid::Uuid::now_v7().to_string();
    let inserted=sqlx::query("INSERT OR IGNORE INTO acquisition_intents(id,work_id,account_id,unit_kind,number_start,number_end,state,created_at,updated_at,language,replaces,selected_candidate)
 SELECT ?1,work_id,?2,unit_kind,number_start,number_end,'approved',?3,?3,language,?4,?5 FROM editions WHERE owned_library_edition_id=?4 ORDER BY id LIMIT 1")
 .bind(&id).bind(&person.account_id).bind(service.store.now()).bind(edition).bind(chosen.map(|x|x.2)).execute(&mut *tx).await?;
    if inserted.rows_affected() != 1 {
        return Err(conflict());
    }
    if blacklist {
        sqlx::query("INSERT OR IGNORE INTO blocked_candidates SELECT i.work_id,json_extract(j.transfer_ref,'$.key') FROM server_imports s JOIN acquisition_jobs j USING(intent_id) JOIN acquisition_intents i ON i.id=s.intent_id WHERE s.shelf_id=? AND j.outcome='imported' AND json_valid(j.transfer_ref)").bind(edition).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    library.commit().await?;
    service.store.notify_phase_change();
    service.wake.notify_one();
    Ok(Json(json!({"ok":true,"requestId":id,"request":service.view(&id,person).await?})))
}
pub(super) async fn replace(
    headers: axum::http::HeaderMap,
    State(app): State<App>,
    Person(person): Person,
    Path(id): Path<String>,
    body: Bytes,
) -> Reply {
    if !manager(person.role) {
        return Err(ApiError::FORBIDDEN);
    }
    let input: Value = if body.is_empty() { json!({}) } else { from_json(&body)? };
    replacement(
        &app,
        &person,
        &id,
        input["blacklistCurrent"] == true,
        crate::manage::expected(&headers, &input, None)?,
        None,
    )
    .await
}
pub(super) async fn grab(State(app): State<App>, Person(person): Person, Path(id): Path<String>, body: Bytes) -> Reply {
    if !manager(person.role) {
        return Err(ApiError::FORBIDDEN);
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Pick {
        candidate_id: String,
        revision: i64,
    }
    let Pick { candidate_id, revision } = from_json(&body)?;
    let service = app.acquire();
    let intent = service.store.intent(&id).await?;
    if intent.state == Stage::Imported {
        let edition: String = sqlx::query_scalar("SELECT shelf_id FROM server_imports WHERE intent_id=?")
            .bind(&id)
            .fetch_optional(&service.db)
            .await?
            .ok_or_else(conflict)?;
        return replacement(&app, &person, &edition, false, None, Some((&id, revision, &candidate_id))).await;
    }
    if !retryable(intent.state) {
        return Err(conflict());
    }
    let mut tx = service.db.begin_with("BEGIN IMMEDIATE").await?;
    let updated=sqlx::query("UPDATE acquisition_intents SET selected_candidate=?1,generation=generation+1 WHERE id=?2 AND generation=?3 AND state IN ('needs_manual','quarantined','failed_retryable') AND EXISTS(SELECT 1 FROM candidate_snapshots c WHERE intent_id=?2 AND candidate_id=?1 AND revision=?4 AND json_extract(snapshot,'$.eligible') AND NOT json_extract(snapshot,'$.blocked')
        AND NOT EXISTS(SELECT 1 FROM blocked_candidates b WHERE b.work_id=acquisition_intents.work_id AND b.candidate_id=c.candidate_id)
        AND NOT EXISTS(SELECT 1 FROM editions e WHERE e.work_id=acquisition_intents.work_id AND e.candidate_id=c.candidate_id AND e.owned_library_edition_id IS NOT NULL)) AND NOT EXISTS(SELECT 1 FROM server_retries WHERE intent_id=?2 AND generation=?3)").bind(&candidate_id).bind(&id).bind(intent.generation).bind(revision).execute(&mut *tx).await?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }
    sqlx::query("UPDATE candidate_snapshots SET revision=revision+1 WHERE intent_id=?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT OR REPLACE INTO server_retries VALUES(?,?)")
        .bind(&id)
        .bind(intent.generation + 1)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    service.store.notify_phase_change();
    service.wake.notify_one();
    Ok(Json(json!({"ok":true,"requestId":id,"request":service.view(&id,&person).await?})))
}
