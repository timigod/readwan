//! Reading position and annotations, following `packages/core/sync-contract.ts`.
//!
//! [`apply_progress`] and [`apply_annotation`] are the same functions as `applyProgressOp` and
//! `applyAnnotationOp` there. A test runs both over the same random operations.

use std::collections::{BTreeSet, HashMap};

use axum::{
    Json,
    extract::{Query, State},
};
use bytes::Bytes;
use readwan_auth::{Principal, Scope};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Row, SqliteConnection, sqlite::SqliteRow};

use crate::{
    App,
    db::now,
    error::{ApiError, Result, from_json},
    library::Format,
};

const MAX_OPS: usize = 500;
/// Largest integer a browser holds exactly.
const MAX_INTEGER: i64 = (1 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Locator {
    pub fraction: f64,
    pub canonical: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressState {
    pub epoch: i64,
    pub resume_locator: Locator,
    pub resume_event_id: String,
    pub resume_explicit: bool,
    pub furthest_locator: Locator,
    pub completed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgressKind {
    Passive,
    ExplicitResume,
    Restart,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressOp {
    /// Defaults to the operation's `opId`.
    #[serde(default)]
    pub event_id: String,
    pub epoch: i64,
    pub kind: ProgressKind,
    pub locator: Locator,
    #[serde(default)]
    pub completed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationState {
    pub id: String,
    pub anchor: String,
    pub quote: String,
    pub color: String,
    pub body: String,
    /// The last of `conflict_bodies`, for clients that know only one.
    pub conflict_body: Option<String>,
    /// Texts other devices wrote at the same time, oldest first, until someone settles them.
    #[serde(default)]
    pub conflict_bodies: Vec<String>,
    pub revision: i64,
    pub deleted: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum AnnotationOp {
    Upsert {
        id: String,
        base_revision: i64,
        anchor: String,
        quote: String,
        color: Option<String>,
        body: Option<String>,
        /// The reader saw every text and this one is the answer.
        #[serde(default)]
        resolve_conflicts: bool,
    },
    Delete {
        id: String,
        base_revision: i64,
    },
}

/// JavaScript compares strings by UTF-16 unit, which differs from Rust for some characters.
fn js_greater(a: &str, b: &str) -> bool {
    a.encode_utf16().gt(b.encode_utf16())
}

pub fn apply_progress(current: Option<&ProgressState>, op: &ProgressOp) -> ProgressState {
    let locator = Locator { fraction: op.locator.fraction.clamp(0.0, 1.0), canonical: op.locator.canonical.clone() };
    let current = match current {
        Some(current) if op.epoch <= current.epoch => current,
        _ => {
            return ProgressState {
                epoch: op.epoch,
                resume_locator: locator.clone(),
                resume_event_id: op.event_id.clone(),
                resume_explicit: op.kind == ProgressKind::ExplicitResume,
                furthest_locator: locator,
                completed: op.completed,
            };
        }
    };
    let mut next = current.clone();
    // An older reading, or a repeated restart, changes nothing.
    if op.epoch < current.epoch || op.kind == ProgressKind::Restart {
        return next;
    }
    let furthest = &current.furthest_locator;
    if locator.fraction > furthest.fraction
        || (locator.fraction == furthest.fraction && js_greater(&locator.canonical, &furthest.canonical))
    {
        next.furthest_locator = locator.clone();
    }
    next.completed |= op.completed;

    let newer = js_greater(&op.event_id, &current.resume_event_id);
    let moves = match op.kind {
        ProgressKind::ExplicitResume => !current.resume_explicit || newer,
        // Just reading on never overrides a place someone chose.
        _ => {
            let resume = current.resume_locator.fraction;
            !current.resume_explicit && (locator.fraction > resume || (locator.fraction == resume && newer))
        }
    };
    if moves {
        next.resume_locator = locator;
        next.resume_event_id = op.event_id.clone();
    }
    next.resume_explicit |= op.kind == ProgressKind::ExplicitResume;
    next
}

pub fn apply_annotation(current: Option<&AnnotationState>, op: &AnnotationOp) -> AnnotationState {
    match (op, current) {
        // Deletion is final. Bringing a note back takes a new id.
        (_, Some(current)) if current.deleted => current.clone(),
        (AnnotationOp::Delete { id, base_revision }, None) => AnnotationState {
            id: id.clone(),
            anchor: String::new(),
            quote: String::new(),
            color: String::new(),
            body: String::new(),
            conflict_body: None,
            conflict_bodies: Vec::new(),
            revision: base_revision + 1,
            deleted: true,
        },
        (AnnotationOp::Delete { base_revision, .. }, Some(current)) => AnnotationState {
            revision: current.revision.max(*base_revision) + 1,
            deleted: true,
            ..current.clone()
        },
        (AnnotationOp::Upsert { id, base_revision, anchor, quote, color, body, .. }, None) => AnnotationState {
            id: id.clone(),
            anchor: anchor.clone(),
            quote: quote.clone(),
            color: color.clone().unwrap_or_else(|| "amber".to_owned()),
            body: body.clone().unwrap_or_default(),
            conflict_body: None,
            conflict_bodies: Vec::new(),
            revision: base_revision + 1,
            deleted: false,
        },
        (AnnotationOp::Upsert { base_revision, color, body, resolve_conflicts, .. }, Some(current)) => {
            let mut next = current.clone();
            if let Some(color) = color {
                next.color = color.clone();
            }
            let concurrent = *base_revision < current.revision;
            if let Some(body) = body.as_ref().filter(|body| **body != current.body) {
                // Devices wrote at once: keep every text and let the person choose.
                if concurrent && !current.body.is_empty() {
                    if !next.conflict_bodies.contains(body) {
                        next.conflict_bodies.push(body.clone());
                    }
                } else {
                    next.body = body.clone();
                    next.conflict_bodies.retain(|kept| kept != body);
                }
            }
            // An answer given before the latest text arrived has not seen everything.
            if *resolve_conflicts && !concurrent {
                next.conflict_bodies.clear();
            }
            next.conflict_body = next.conflict_bodies.last().cloned();
            next.revision = current.revision.max(*base_revision) + 1;
            next
        }
    }
}

// --- storage ----------------------------------------------------------------------------------

/// A position as clients see it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub edition_id: String,
    #[serde(flatten)]
    pub state: ProgressState,
    pub sync_revision: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Annotation {
    pub edition_id: String,
    #[serde(flatten)]
    pub state: AnnotationState,
    pub deleted_at: Option<i64>,
    pub sync_revision: i64,
    pub updated_at: i64,
}

impl sqlx::FromRow<'_, SqliteRow> for Progress {
    fn from_row(row: &SqliteRow) -> sqlx::Result<Self> {
        Ok(Self {
            edition_id: row.try_get("edition_id")?,
            state: ProgressState {
                epoch: row.try_get("epoch")?,
                resume_locator: Locator {
                    fraction: row.try_get("resume_fraction")?,
                    canonical: row.try_get("resume_canonical")?,
                },
                resume_event_id: row.try_get("resume_event_id")?,
                resume_explicit: row.try_get("resume_explicit")?,
                furthest_locator: Locator {
                    fraction: row.try_get("furthest_fraction")?,
                    canonical: row.try_get("furthest_canonical")?,
                },
                completed: row.try_get("completed")?,
            },
            sync_revision: row.try_get("sync_revision")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

impl sqlx::FromRow<'_, SqliteRow> for Annotation {
    fn from_row(row: &SqliteRow) -> sqlx::Result<Self> {
        let deleted_at: Option<i64> = row.try_get("deleted_at")?;
        Ok(Self {
            edition_id: row.try_get("edition_id")?,
            state: AnnotationState {
                id: row.try_get("id")?,
                anchor: row.try_get("anchor")?,
                quote: row.try_get("quote")?,
                color: row.try_get("color")?,
                body: row.try_get("body")?,
                conflict_body: row.try_get("conflict_body")?,
                conflict_bodies: serde_json::from_str(row.try_get("conflict_bodies")?)
                    .map_err(|error| sqlx::Error::Decode(error.into()))?,
                revision: row.try_get("revision")?,
                deleted: deleted_at.is_some(),
            },
            deleted_at,
            sync_revision: row.try_get("sync_revision")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}

pub async fn progress(db: &mut SqliteConnection, account: &str, edition: &str) -> sqlx::Result<Option<Progress>> {
    sqlx::query_as("SELECT * FROM server_progress WHERE account_id = ? AND edition_id = ?")
        .bind(account)
        .bind(edition)
        .fetch_optional(db)
        .await
}

async fn annotation(db: &mut SqliteConnection, account: &str, id: &str) -> sqlx::Result<Option<Annotation>> {
    sqlx::query_as("SELECT * FROM server_annotations WHERE account_id = ? AND id = ?")
        .bind(account)
        .bind(id)
        .fetch_optional(db)
        .await
}

/// Each change to an account's state gets the next number, so a client can ask for "since then".
pub(crate) async fn tick(db: &mut SqliteConnection, account: &str) -> sqlx::Result<i64> {
    sqlx::query_scalar(
        "INSERT INTO server_sync_clock (account_id, revision) VALUES (?, 1)
         ON CONFLICT DO UPDATE SET revision = revision + 1 RETURNING revision",
    )
    .bind(account)
    .fetch_one(db)
    .await
}

/// Read, apply and save one progress change. Call it inside a write transaction.
pub async fn save_progress(
    db: &mut SqliteConnection,
    account: &str,
    edition: &str,
    op: &ProgressOp,
) -> sqlx::Result<bool> {
    let current = progress(db, account, edition).await?.map(|p| p.state);
    let next = apply_progress(current.as_ref(), op);
    if current.as_ref() == Some(&next) {
        return Ok(false);
    }
    let revision = tick(db, account).await?;
    sqlx::query(
        "INSERT OR REPLACE INTO server_progress (account_id, edition_id, epoch, resume_fraction, resume_canonical,
           resume_event_id, resume_explicit, furthest_fraction, furthest_canonical, completed, sync_revision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(account)
    .bind(edition)
    .bind(next.epoch)
    .bind(next.resume_locator.fraction)
    .bind(next.resume_locator.canonical)
    .bind(next.resume_event_id)
    .bind(next.resume_explicit)
    .bind(next.furthest_locator.fraction)
    .bind(next.furthest_locator.canonical)
    .bind(next.completed)
    .bind(revision)
    .bind(now())
    .execute(db)
    .await?;
    Ok(true)
}

pub(crate) async fn queue_follow(db: &mut SqliteConnection, principal: &Principal, edition: &str) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT OR REPLACE INTO server_follow_progress(account_id,edition_id,revision,person)
        SELECT account_id,edition_id,sync_revision,? FROM server_progress WHERE account_id=? AND edition_id=?",
    )
    .bind(matches!(principal, Principal::Person(_)))
    .bind(principal.account_id())
    .bind(edition)
    .execute(db)
    .await?;
    Ok(())
}

async fn save_annotation(
    db: &mut SqliteConnection,
    account: &str,
    edition: &str,
    current: Option<Annotation>,
    op: &AnnotationOp,
) -> sqlx::Result<()> {
    let next = apply_annotation(current.as_ref().map(|a| &a.state), op);
    if current.is_some_and(|a| a.state == next) {
        return Ok(());
    }
    let revision = tick(db, account).await?;
    let time = now();
    sqlx::query(
        "INSERT OR REPLACE INTO server_annotations (account_id, id, edition_id, anchor, quote, color, body,
           conflict_body, conflict_bodies, revision, deleted_at, sync_revision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(account)
    .bind(next.id)
    .bind(edition)
    .bind(next.anchor)
    .bind(next.quote)
    .bind(next.color)
    .bind(next.body)
    .bind(next.conflict_body)
    .bind(json!(next.conflict_bodies).to_string())
    .bind(next.revision)
    .bind(next.deleted.then_some(time))
    .bind(revision)
    .bind(time)
    .execute(db)
    .await?;
    Ok(())
}

// --- routes -----------------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct StateQuery {
    since_revision: Option<i64>,
    edition_id: Option<String>,
}

#[derive(Serialize)]
pub struct StateReply {
    /// Pass this back as `since_revision` to get only what changed later.
    revision: i64,
    progress: Vec<Progress>,
    /// Includes tombstones, so a device that was away learns what was deleted.
    annotations: Vec<Annotation>,
}

/// Formats this request may read or change the position of.
fn allowed(principal: &Principal) -> Result<String> {
    let allowed = formats_json(principal, Scope::Progress);
    if allowed == "[]" { Err(ApiError::FORBIDDEN) } else { Ok(allowed) }
}

/// The formats a request may use, as a JSON list for `json_each`.
pub fn formats_json(principal: &Principal, scope: Scope) -> String {
    let allowed: Vec<_> = Format::ALL.into_iter().filter(|f| principal.may(scope, f.name())).collect();
    json!(allowed).to_string()
}

pub async fn state(
    State(app): State<App>,
    principal: Principal,
    Query(query): Query<StateQuery>,
) -> Result<Json<StateReply>> {
    let formats = allowed(&principal)?;
    let account = principal.account_id();
    // One transaction, so the revision and the rows describe the same moment.
    let mut db = app.library.db.read.begin().await?;
    let revision: Option<i64> = sqlx::query_scalar("SELECT revision FROM server_sync_clock WHERE account_id = ?")
        .bind(account)
        .fetch_optional(&mut *db)
        .await?;
    macro_rules! changed {
        ($table:literal) => {
            sqlx::query_as(concat!(
                "SELECT s.* FROM ", $table, " s JOIN server_editions e ON e.id = s.edition_id
                 WHERE s.account_id = ?1 AND s.sync_revision > ?2 AND (?3 IS NULL OR s.edition_id = ?3)
                   AND e.format IN (SELECT value FROM json_each(?4)) ORDER BY s.sync_revision"
            ))
            .bind(account)
            .bind(query.since_revision.unwrap_or(0))
            .bind(&query.edition_id)
            .bind(&formats)
            .fetch_all(&mut *db)
            .await?
        };
    }
    let progress = changed!("server_progress");
    let annotations = changed!("server_annotations");
    Ok(Json(StateReply { revision: revision.unwrap_or(0), progress, annotations }))
}

#[derive(Deserialize)]
struct Batch {
    ops: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    op_id: String,
    edition_id: String,
    #[serde(flatten)]
    change: Change,
}

#[derive(Deserialize)]
#[serde(tag = "type", content = "op", rename_all = "lowercase")]
enum Change {
    Progress(ProgressOp),
    Annotation(AnnotationOp),
}

impl Envelope {
    fn check(&self) -> std::result::Result<(), &'static str> {
        let short = |text: &str| !text.is_empty() && text.len() <= 128;
        let count = |n: i64| (0..=MAX_INTEGER).contains(&n);
        if !short(&self.op_id) {
            return Err("opId must be 1 to 128 characters");
        }
        match &self.change {
            Change::Progress(op) => {
                if !count(op.epoch) || op.event_id.len() > 128 || op.locator.canonical.len() > 4096 {
                    return Err("the position is out of range");
                }
            }
            Change::Annotation(op) => {
                let (AnnotationOp::Upsert { id, base_revision, .. } | AnnotationOp::Delete { id, base_revision }) = op;
                // One spelling per id, or a deleted note could come back in capitals.
                if uuid::Uuid::parse_str(id).map(|u| u.to_string()).ok().as_ref() != Some(id) {
                    return Err("id must be a lowercase UUID");
                }
                if !count(*base_revision) {
                    return Err("baseRevision is out of range");
                }
                if let AnnotationOp::Upsert { anchor, quote, color, body, .. } = op
                    && (anchor.len() > 4096
                        || quote.len() > 16 << 10
                        || color.as_ref().is_some_and(|c| c.len() > 32)
                        || body.as_ref().is_some_and(|b| b.len() > 64 << 10))
                {
                    return Err("the annotation is too long");
                }
            }
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpResult {
    op_id: Value,
    /// `applied`, `duplicate` or `rejected`. The first two can leave the client's outbox.
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

/// Apply a batch in order, in one transaction. One bad operation is rejected on its own, so it
/// cannot hold up everything queued behind it.
pub async fn apply_ops(State(app): State<App>, principal: Principal, body: Bytes) -> Result<Json<Value>> {
    allowed(&principal)?;
    let batch: Batch = from_json(&body)?;
    if batch.ops.len() > MAX_OPS {
        return Err(ApiError::bad("Send at most 500 operations at once."));
    }
    let account = principal.account_id();
    let mut formats: HashMap<String, Option<Format>> = HashMap::new();
    let mut results = Vec::with_capacity(batch.ops.len());
    let mut changed_progress = false;
    let (mut positions, mut notes) = (BTreeSet::new(), BTreeSet::new());

    let mut db = app.library.db.begin().await?;
    for raw in batch.ops {
        let op_id = raw.get("opId").cloned().unwrap_or_default();
        let result = async {
            let Ok(mut op) = serde_json::from_value::<Envelope>(raw) else {
                return Ok::<_, sqlx::Error>(Err("the operation was not understood"));
            };
            if let Err(reason) = op.check() {
                return Ok(Err(reason));
            }
            if !formats.contains_key(&op.edition_id) {
                let format = sqlx::query_scalar("SELECT format FROM server_editions WHERE id = ?")
                    .bind(&op.edition_id)
                    .fetch_optional(&mut *db)
                    .await?;
                formats.insert(op.edition_id.clone(), format);
            }
            match formats[&op.edition_id] {
                Some(format) if principal.may(Scope::Progress, format.name()) => {}
                _ => return Ok(Err("this book is not in the library")),
            }
            let seen: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM server_sync_ops WHERE account_id = ? AND op_id = ?)")
                    .bind(account)
                    .bind(&op.op_id)
                    .fetch_one(&mut *db)
                    .await?;
            match &mut op.change {
                Change::Progress(change) => {
                    if change.event_id.is_empty() {
                        change.event_id.clone_from(&op.op_id);
                    }
                    if !seen && save_progress(&mut db, account, &op.edition_id, change).await? {
                        if app.acquisition.is_some() {
                            queue_follow(&mut db, &principal, &op.edition_id).await?;
                        }
                        changed_progress = true;
                    }
                    positions.insert(op.edition_id);
                }
                Change::Annotation(change) => {
                    let (AnnotationOp::Upsert { id, .. } | AnnotationOp::Delete { id, .. }) = &*change;
                    let current = annotation(&mut db, account, id).await?;
                    if current.as_ref().is_some_and(|a| a.edition_id != op.edition_id) {
                        return Ok(Err("this annotation belongs to another book"));
                    }
                    if !seen {
                        save_annotation(&mut db, account, &op.edition_id, current, change).await?;
                    }
                    notes.insert(id.clone());
                }
            }
            if !seen {
                sqlx::query("INSERT INTO server_sync_ops (account_id, op_id) VALUES (?, ?)")
                    .bind(account)
                    .bind(&op.op_id)
                    .execute(&mut *db)
                    .await?;
            }
            Ok(Ok(if seen { "duplicate" } else { "applied" }))
        }
        .await?;
        results.push(match result {
            Ok(status) => OpResult { op_id, status, reason: None },
            Err(reason) => OpResult { op_id, status: "rejected", reason: Some(reason) },
        });
    }

    // Answer with where everything touched now stands, so the client needs no second request.
    let mut progress_now = Vec::new();
    for edition in &positions {
        progress_now.extend(progress(&mut db, account, edition).await?);
    }
    let mut annotations = Vec::new();
    for id in &notes {
        annotations.extend(annotation(&mut db, account, id).await?);
    }
    let revision: Option<i64> = sqlx::query_scalar("SELECT revision FROM server_sync_clock WHERE account_id = ?")
        .bind(account)
        .fetch_optional(&mut *db)
        .await?;
    db.commit().await?;
    if changed_progress && let Some(service) = &app.acquisition {
        service.drain_progress(&app).await;
    }
    Ok(Json(json!({
        "revision": revision.unwrap_or(0),
        "results": results,
        "progress": progress_now,
        "annotations": annotations,
    })))
}
