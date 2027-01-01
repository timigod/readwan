use super::{Acquisition, Target, manager, requests::retryable};
use crate::{
    App,
    error::{ApiError, Result, from_json},
};
use axum::{Json, body::Bytes, extract::State};
use readwan_acquire::{
    rules::{containment::Span, transitions::allowed},
    state::{Admission, Move, NewIntent},
    types::{State as Stage, UnitKind},
};
use readwan_auth::{Identity, Person};
use serde::Deserialize;
use serde_json::{Value, json};

type Reply = Result<Json<Value>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Batch {
    work_id: Option<String>,
    work_key: Option<String>,
    units: Option<Vec<Unit>>,
    unit_kind: Option<UnitKind>,
    start: Option<u32>,
    end: Option<u32>,
    language: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Unit {
    kind: UnitKind,
    number: f64,
}

fn invalid() -> ApiError {
    ApiError::bad("Choose up to 50 books, volumes, issues or chapters.")
}

pub(super) async fn create(State(app): State<App>, Person(person): Person, body: Bytes) -> Reply {
    let batch: Batch = from_json(&body)?;
    let service = app.acquire();
    let units = match (batch.units, batch.unit_kind, batch.start, batch.end) {
        (Some(v), None, None, None) if (1..=50).contains(&v.len()) => v,
        (None, Some(kind), Some(lo), Some(hi)) if lo <= hi && hi - lo < 50 => {
            (lo..=hi).map(|n| Unit { kind, number: n.into() }).collect()
        }
        _ => return Err(invalid()),
    };
    let language = super::requested_language(batch.language.as_deref())?;
    let automatic = batch.work_id.is_none();
    let mut tracks = std::collections::HashMap::new();
    let mut requests = vec![];
    for unit in units {
        if let std::collections::hash_map::Entry::Vacant(entry) = tracks.entry(unit.kind) {
            let target = Target {
                work_id: batch.work_id.clone(),
                work_key: batch.work_key.clone(),
                unit_kind: Some(unit.kind),
                provider: None,
                external_id: None,
            };
            entry.insert(service.resolve(&app, target).await?);
        }
        let work = &tracks[&unit.kind];
        let span = Acquisition::validate_span(work, Span::one(unit.kind, unit.number).ok_or_else(invalid)?)?;
        if !requests.contains(&(work.id.clone(), span)) {
            requests.push((work.id.clone(), span));
        }
    }
    let mut tx = service.db.begin_with("BEGIN IMMEDIATE").await?;
    let batch_id = uuid::Uuid::now_v7().to_string();
    let mut created = vec![];
    let mut existing = vec![];
    let mut skipped = vec![];
    let mut ids = vec![];
    let admin = manager(person.role);
    for (work_id, span) in requests {
        let new = NewIntent {
            account_id: &person.account_id,
            work_id: &work_id,
            span,
            follow_id: None,
            approved: admin || service.auto_approve,
            cap: service.cap(person.role),
        };
        let reason = match service.store.request_in(&mut tx, &new, language, automatic).await? {
            Admission::Created(i) => {
                sqlx::query("INSERT INTO acquisition_batches(intent_id,batch_id) VALUES(?,?)")
                    .bind(&i.id)
                    .bind(&batch_id)
                    .execute(&mut *tx)
                    .await?;
                ids.push(i.id.clone());
                created.push(i.id);
                continue;
            }
            Admission::AlreadyActive(i) if admin || i.account_id == person.account_id => {
                ids.push(i.id.clone());
                existing.push(i.id);
                continue;
            }
            Admission::AlreadyActive(_) => "already_requested",
            Admission::AlreadyOwned => "already_owned",
            Admission::CapReached { .. } => "cap_reached",
        };
        skipped.push(json!({"kind":span.kind(),"number":span.start(),"reason":reason}));
    }
    tx.commit().await?;
    if !created.is_empty() {
        service.store.notify_phase_change();
        service.wake.notify_one();
    }
    let mut views = service.views(&person, None).await?;
    views.retain(|v| ids.iter().any(|id| v["id"] == *id));
    views.sort_by_key(|v| ids.iter().position(|id| v["id"] == *id));
    Ok(Json(
        json!({"created":created,"existing":existing,"skipped":skipped,"intents":views}),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Filter {
    work_id: Option<String>,
    work_key: Option<String>,
    intent_ids: Option<Vec<String>>,
}

pub(super) async fn cancel(State(app): State<App>, Person(person): Person, body: Bytes) -> Reply {
    change(app.acquire(), person, from_json(&body)?, false).await
}
pub(super) async fn retry(State(app): State<App>, Person(person): Person, body: Bytes) -> Reply {
    if !manager(person.role) {
        return Err(ApiError::FORBIDDEN);
    }
    change(app.acquire(), person, from_json(&body)?, true).await
}

async fn change(service: &Acquisition, person: Identity, filter: Filter, retry: bool) -> Reply {
    if filter.work_id.is_none() && filter.work_key.is_none() && filter.intent_ids.is_none()
        || filter
            .intent_ids
            .as_ref()
            .is_some_and(|v| v.is_empty() || v.len() > 500)
    {
        return Err(ApiError::bad("Choose a work or requests."));
    }
    let mut tx = service.db.begin_with("BEGIN IMMEDIATE").await?;
    let ids = filter.intent_ids.as_ref().map(serde_json::to_string).transpose()?;
    let rows: Vec<(String, String, Stage, i64)> = sqlx::query_as(
        "WITH card(k) AS (SELECT coalesce((SELECT work_key FROM canonical_redirects WHERE old_key=?1),?1))
         SELECT id,account_id,state,generation FROM acquisition_intents i
         WHERE (?1 IS NULL OR work_id IN (SELECT work_id FROM canonical_members WHERE work_key IN
            (SELECT k FROM card UNION SELECT track_key FROM display_tracks JOIN card ON work_key=k)))
         AND (?2 IS NULL OR work_id=?2) AND (?3 IS NULL OR id IN (SELECT value FROM json_each(?3)))
         AND (?4 IS NULL OR account_id=?4 OR ?3 IS NOT NULL) ORDER BY id",
    )
    .bind(filter.work_key)
    .bind(filter.work_id)
    .bind(ids)
    .bind((!manager(person.role)).then_some(&person.account_id))
    .fetch_all(&mut *tx)
    .await?;
    if !manager(person.role) && rows.iter().any(|(_, owner, _, _)| *owner != person.account_id) {
        return Err(ApiError::FORBIDDEN);
    }
    let mut changed = vec![];
    let mut kept = filter.intent_ids.unwrap_or_default();
    kept.sort();
    kept.dedup();
    for (id, _, state, generation) in rows {
        let ok = if !retry && allowed(state, Stage::Cancelled) {
            service
                .store
                .transition_in(&mut tx, &id, generation, &Move::to(Stage::Cancelled))
                .await?;
            true
        } else if retry && state == Stage::Imported {
            sqlx::query("UPDATE pending_publications SET retry_at=0,reason=NULL WHERE intent_id=? AND retry_at IS NULL")
                .bind(&id)
                .execute(&mut *tx)
                .await?
                .rows_affected()
                == 1
        } else if retry && retryable(state) {
            sqlx::query("INSERT INTO server_retries(intent_id,generation) VALUES(?,?)
                ON CONFLICT(intent_id) DO UPDATE SET generation=excluded.generation WHERE server_retries.generation<excluded.generation")
                .bind(&id).bind(generation).execute(&mut *tx).await?.rows_affected()==1
        } else {
            false
        };
        if ok {
            kept.retain(|v| *v != id);
            changed.push(id);
        } else if !kept.contains(&id) {
            kept.push(id);
        }
    }
    tx.commit().await?;
    if !changed.is_empty() {
        service.store.notify_phase_change();
        service.wake.notify_one();
    }
    Ok(Json(if retry {
        json!({"retried":changed,"skipped":kept})
    } else {
        json!({"cancelled":changed,"kept":kept})
    }))
}
