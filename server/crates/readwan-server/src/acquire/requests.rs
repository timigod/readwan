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
use readwan_auth::{Identity, Person};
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
    number: Option<f64>,
    span: Option<Span>,
}

impl Acquisition {
    async fn wanted_span(&self, work: &Work, ask: &Ask) -> Result<Span> {
        let invalid = || ApiError::bad("Choose a book, volume, issue or chapter.");
        if let Some(id) = &ask.edition_id {
            return self
                .store
                .editions(&work.id)
                .await?
                .into_iter()
                .find(|e| &e.id == id)
                .map(|e| e.holds.span)
                .ok_or(ApiError::NOT_FOUND);
        }
        let span = match ask.span {
            Some(span) => span,
            None => {
                let kind = match ask.unit_kind {
                    Some(kind) => kind,
                    None if work.format_family == FormatFamily::Comic => {
                        let editions = self.store.editions(&work.id).await?;
                        super::follows::series_unit(work.format_family, editions.iter().map(|e| e.holds.span.kind()))
                    }
                    None => work.format_family.default_unit(),
                };
                Span::one(kind, ask.number.unwrap_or(1.)).ok_or_else(invalid)?
            }
        };
        let valid = match work.format_family {
            FormatFamily::Book => span == Span::BOOK,
            FormatFamily::Manga | FormatFamily::Webtoon => matches!(span.kind(), UnitKind::Volume | UnitKind::Chapter),
            FormatFamily::Comic => matches!(span.kind(), UnitKind::Volume | UnitKind::Issue),
        };
        if !valid || span.start() != span.end() || span.end() > 1_000_000. {
            return Err(invalid());
        }
        Ok(span)
    }

    pub(super) async fn ask(
        &self,
        person: &Identity,
        work: &Work,
        span: Span,
        follow_id: Option<&str>,
    ) -> Result<Admission> {
        let answer = self
            .store
            .request(&NewIntent {
                work_id: &work.id,
                account_id: &person.account_id,
                span,
                follow_id,
                approved: manager(person) || self.auto_approve,
                cap: self.cap(person),
            })
            .await?;
        if matches!(answer, Admission::Created(_)) {
            self.wake.notify_one();
        }
        Ok(answer)
    }

    // Take one snapshot even as jobs change stage. Notes and transfer details never enter the view.
    async fn views(&self, person: &Identity, id: Option<&str>) -> Result<Vec<Value>> {
        let admin = manager(person);
        let rows: Vec<RequestRow> = sqlx::query_as(
            "SELECT i.id, i.account_id, i.work_id, w.canonical_title, w.format_family,
                    i.unit_kind, i.number_start, i.number_end, i.state, i.created_at, i.updated_at, s.shelf_id
             FROM acquisition_intents i JOIN works w ON w.id=i.work_id
             LEFT JOIN server_imports s ON s.intent_id=i.id
             WHERE (?1 IS NULL OR i.account_id=?1) AND (?2 IS NULL OR i.id=?2)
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
    created_at: i64,
    updated_at: i64,
    shelf_id: Option<String>,
}

impl RequestRow {
    fn view(self, admin: bool) -> Value {
        // Imported in the acquisition store precedes the library commit.
        let stage =
            if self.state == Stage::Imported && self.shelf_id.is_none() { Stage::Verifying } else { self.state };
        let mut row = json!({
            "id": self.id, "workId": self.work_id, "title": self.canonical_title,
            "formatFamily": self.format_family,
            "span": Span::new(self.unit_kind, self.number_start, self.number_end),
            "stage": label(stage), "editionId": self.shelf_id, "createdAt": self.created_at, "updatedAt": self.updated_at,
            "canCancel": allowed(self.state, Stage::Cancelled),
        });
        if admin {
            let pending = self.state == Stage::Requested;
            let failed = retryable(self.state);
            row["accountId"] = json!(self.account_id);
            row["canApprove"] = json!(pending);
            row["canDecline"] = json!(pending);
            row["canRetry"] = json!(failed);
            row["failed"] = json!(failed);
        }
        row
    }
}

fn retryable(state: Stage) -> bool {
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
    let ask: Ask = from_json(&body)?;
    let work = service.resolve(&app, ask.target.clone()).await?;
    let span = service.wanted_span(&work, &ask).await?;
    let (code, intent) = match service.ask(&person, &work, span, None).await? {
        Admission::CapReached { .. } => return Err(cap_reached()),
        Admission::AlreadyOwned => return Err(ApiError::Refused(StatusCode::CONFLICT, "Already in the library.")),
        Admission::AlreadyActive(i) if i.account_id == person.account_id || manager(&person) => (StatusCode::OK, i),
        Admission::AlreadyActive(_) => return Err(ApiError::Refused(StatusCode::CONFLICT, "Already requested.")),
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
    if review && !manager(person) {
        return Err(ApiError::FORBIDDEN);
    }
    let service = app.acquire();
    loop {
        let intent = service.store.intent(id).await?;
        if !manager(person) && intent.account_id != person.account_id {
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
    if !manager(&person) {
        return Err(ApiError::FORBIDDEN);
    }
    let service = app.acquire();
    let intent = service.store.intent(&id).await?;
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
