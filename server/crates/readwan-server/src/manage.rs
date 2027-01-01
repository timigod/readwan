//! Retire visible file links and journal the rest in the same library transaction.
//! Retaining the edition keeps foreign keys and per-reader history intact.
use crate::{
    App,
    acquire::{conflict, manager},
    db::now,
    error::{ApiError, Result, from_json},
    library, sync,
};
use axum::{
    Json,
    body::Bytes,
    extract::{Path, Query, State},
};
use readwan_auth::{Identity, Person};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::path::PathBuf;

type Reply = Result<Json<Value>>;
fn require(person: &Identity) -> Result<()> {
    if !manager(person.role) {
        return Err(ApiError::FORBIDDEN);
    }
    Ok(())
}
async fn live(db: &mut SqliteConnection, id: &str) -> Result<()> {
    if !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM server_files WHERE edition_id=? AND missing=0)")
        .bind(id)
        .fetch_one(db)
        .await?
    {
        return Err(ApiError::NOT_FOUND);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Completion {
    completed: bool,
    #[serde(default)]
    reset_progress: bool,
}
async fn mark(db: &mut SqliteConnection, account: &str, id: &str, op: Completion) -> Result<i64> {
    let rev = sync::tick(db, account).await?;
    let pos = if op.completed && !op.reset_progress { 1.0 } else { 0. };
    sqlx::query("INSERT INTO server_progress VALUES(?1,?2,1,?3,'',?4,1,?3,'',?5,?6,?7)
 ON CONFLICT(account_id,edition_id) DO UPDATE SET epoch=epoch+1,completed=?5,sync_revision=?6,updated_at=?7,
 resume_event_id=?4,resume_explicit=1,resume_fraction=CASE WHEN ?8 THEN 0 ELSE resume_fraction END,
 furthest_fraction=CASE WHEN ?8 THEN 0 WHEN ?5 THEN 1 ELSE furthest_fraction END,
 resume_canonical=CASE WHEN ?8 THEN '' ELSE resume_canonical END,furthest_canonical=CASE WHEN ?8 THEN '' ELSE furthest_canonical END")
 .bind(account).bind(id).bind(pos).bind(uuid::Uuid::now_v7().to_string()).bind(op.completed).bind(rev).bind(now()).bind(op.reset_progress).execute(db).await?;
    Ok(rev)
}
pub async fn completion(State(app): State<App>, Person(person): Person, Path(id): Path<String>, body: Bytes) -> Reply {
    let op: Completion = from_json(&body)?;
    let mut tx = app.library.db.begin().await?;
    live(&mut tx, &id).await?;
    let rev = mark(&mut tx, &person.account_id, &id, op).await?;
    let progress = sync::progress(&mut tx, &person.account_id, &id).await?;
    if app.acquisition.is_some() && progress.is_some() {
        sync::queue_follow(&mut tx, &readwan_auth::Principal::Person(person), &id).await?;
    }
    tx.commit().await?;
    if let Some(service) = &app.acquisition {
        service.drain_progress(&app).await;
    }
    Ok(Json(json!({"ok":true,"revision":rev,"progress":progress})))
}
pub async fn hide(State(app): State<App>, Person(person): Person, Path(id): Path<String>, body: Bytes) -> Reply {
    #[derive(Deserialize)]
    struct Hide {
        hidden: bool,
    }
    let Hide { hidden } = from_json(&body)?;
    let mut tx = app.library.db.begin().await?;
    live(&mut tx, &id).await?;
    let sql = if hidden {
        "INSERT OR IGNORE INTO server_hidden VALUES(?,?)"
    } else {
        "DELETE FROM server_hidden WHERE account_id=? AND edition_id=?"
    };
    sqlx::query(sql).bind(&person.account_id).bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true,"hidden":hidden})))
}

pub(crate) fn expected(headers: &axum::http::HeaderMap, body: &Value, query: Option<i64>) -> Result<Option<i64>> {
    let bad = || ApiError::bad("Invalid edition revision.");
    let mut expected = query;
    let header = headers
        .get("if-match")
        .map(|v| v.to_str().map_err(|_| bad())?.trim_matches('"').parse::<i64>().map_err(|_| bad()))
        .transpose()?;
    for value in [
        header,
        body.get("expectedRevision").map(|n| n.as_i64().ok_or_else(bad)).transpose()?,
        body.get("manifestRevision").map(|n| n.as_i64().ok_or_else(bad)).transpose()?,
    ]
    .into_iter()
    .flatten()
    {
        if expected.replace(value).is_some_and(|v| v != value) {
            return Err(bad());
        }
    }
    Ok(expected)
}
pub(crate) fn check_revision(expected: Option<i64>, current: i64) -> Result<()> {
    if expected.is_some_and(|v| v != current) {
        return Err(ApiError::StaleEdition(current));
    }
    Ok(())
}
async fn check_live(db: &mut SqliteConnection, id: &str, expected: Option<i64>) -> Result<()> {
    live(db, id).await?;
    let current =
        sqlx::query_scalar("SELECT manifest_revision FROM server_editions WHERE id=?").bind(id).fetch_one(db).await?;
    check_revision(expected, current)
}

pub async fn edit(
    State(app): State<App>,
    Person(person): Person,
    Path(id): Path<String>,
    headers: axum::http::HeaderMap,
    body: Bytes,
) -> Reply {
    require(&person)?;
    let patch: Value = from_json(&body)?;
    let mut e =
        crate::catalog::edition(&app, &readwan_auth::Principal::Person(person), readwan_auth::Scope::Browse, &id)
            .await?;
    check_revision(expected(&headers, &patch, None)?, e.manifest_revision)?;
    let invalid = || ApiError::bad("Check the book details.");
    let field = |key: &str, old: Option<String>| -> Result<Option<String>> {
        let Some(v) = patch.get(key) else {
            return Ok(old);
        };
        if v.is_null() {
            return Ok(None);
        }
        let s = v.as_str().ok_or_else(invalid)?.trim();
        if s.len() > 500 || s.chars().any(char::is_control) {
            return Err(invalid());
        }
        Ok((!s.is_empty()).then(|| s.to_owned()))
    };
    e.title = field("title", Some(e.title))?.ok_or_else(invalid)?;
    e.creator = field("creator", e.creator)?;
    e.series = field("series", e.series)?;
    e.language = field("language", e.language)?;
    e.direction = field("direction", Some(e.direction))?.ok_or_else(invalid)?;
    if !matches!(e.direction.as_str(), "rtl" | "ltr" | "vertical-rl") {
        return Err(invalid());
    }
    let work = library::work_id(&e.title, e.creator.as_deref(), e.series.as_deref());
    let ordinal = patch
        .get("seriesOrdinal")
        .filter(|n| !n.is_null())
        .map(|n| n.as_f64().filter(|v| *v >= 0. && *v <= 1e6).ok_or_else(invalid))
        .transpose()?;
    let art = if patch["refetchCover"] == true {
        let key: String =
            sqlx::query_scalar("SELECT work_key FROM server_tracks WHERE edition_id=? AND work_key IS NOT NULL")
                .bind(&id)
                .fetch_optional(&app.library.db.read)
                .await?
                .ok_or(ApiError::NOT_FOUND)?;
        if app.acquisition.is_none() {
            return Err(ApiError::NOT_FOUND);
        }
        Some(crate::acquire::covers::fetch(&app, &key, true).await.ok_or(ApiError::NOT_FOUND)?)
    } else {
        None
    };
    let mut tx = app.library.db.begin().await?;
    check_live(&mut tx, &id, Some(e.manifest_revision)).await?;
    let search = format!(
        "{}\n{}\n{}",
        e.title,
        e.creator.as_deref().unwrap_or_default(),
        e.series.as_deref().unwrap_or_default()
    )
    .to_lowercase();
    let revision:i64=sqlx::query_scalar("UPDATE server_editions SET title=?,creator=?,series=?,language=?,direction=?,work_id=?,search_text=?,sort_key=?,has_cover=has_cover OR ?,manifest_revision=manifest_revision+1 WHERE id=? AND manifest_revision=? RETURNING manifest_revision")
 .bind(&e.title).bind(e.creator).bind(&e.series).bind(e.language).bind(e.direction).bind(&work).bind(search).bind(library::sort_key(&e.title)).bind(art.is_some()).bind(&id).bind(e.manifest_revision).fetch_optional(&mut *tx).await?.ok_or_else(conflict)?;
    sqlx::query("INSERT INTO server_tracks(edition_id,series_id,ordinal) VALUES(?,?,?) ON CONFLICT(edition_id) DO UPDATE SET series_id=CASE WHEN ? THEN excluded.series_id ELSE series_id END,ordinal=CASE WHEN ? THEN excluded.ordinal ELSE ordinal END")
 .bind(&id).bind(e.series.as_ref().map(|_|&work)).bind(ordinal).bind(patch.get("series").is_some()).bind(patch.get("seriesOrdinal").is_some()).execute(&mut *tx).await?;
    if let Some(bytes) = art {
        library::write_whole(&app.library.cover_path(&id), &bytes)?
    }
    tx.commit().await?;
    Ok(Json(json!({"ok":true,"coverRevision":revision,"manifestRevision":revision})))
}

pub(crate) async fn retire(
    db: &mut SqliteConnection,
    id: &str,
    op: &str,
    replacement: Option<&str>,
) -> sqlx::Result<()> {
    let paths: Vec<String> =
        sqlx::query_scalar("SELECT path FROM server_files WHERE edition_id=?").bind(id).fetch_all(&mut *db).await?;
    if paths.is_empty() {
        return Err(sqlx::Error::RowNotFound);
    }
    sqlx::query("INSERT INTO server_operations VALUES(?,?,?,?)")
        .bind(op)
        .bind(id)
        .bind(json!(paths).to_string())
        .bind(replacement)
        .execute(&mut *db)
        .await?;
    if let Some(new) = replacement {
        let readers: Vec<String> = sqlx::query_scalar("SELECT account_id FROM server_progress WHERE edition_id=?")
            .bind(id)
            .fetch_all(&mut *db)
            .await?;
        for reader in readers {
            let rev = sync::tick(db, &reader).await?;
            sqlx::query("INSERT OR IGNORE INTO server_progress SELECT account_id,?,epoch+1,resume_fraction,'',resume_event_id,resume_explicit,furthest_fraction,'',completed,?,? FROM server_progress WHERE edition_id=? AND account_id=?").bind(new).bind(rev).bind(now()).bind(id).bind(reader).execute(&mut *db).await?;
        }
        sqlx::query("INSERT OR IGNORE INTO server_hidden SELECT account_id,? FROM server_hidden WHERE edition_id=?")
            .bind(new)
            .bind(id)
            .execute(&mut *db)
            .await?;
    }
    // Pre-migration links have only the edition's source hash prefix and
    // served hash. Do not fingerprint whatever happens to occupy a path now.
    sqlx::query(
        "INSERT OR IGNORE INTO server_sources(path,edition_id,content_hash,preserved)
         SELECT f.path,e.id,CASE WHEN lower(substr(f.path,-4))='.pdf' THEN e.id ELSE e.content_hash END,0
         FROM server_files f JOIN server_editions e ON e.id=f.edition_id WHERE e.id=?",
    ).bind(id).execute(&mut *db).await?;
    sqlx::query("UPDATE server_sources SET removed=1 WHERE edition_id=?")
        .bind(id).execute(&mut *db).await?;
    // An explicit re-add must only serve newly verified copies. Stale archive
    // locations would also make a later backup expect a deleted derivative.
    sqlx::query("DELETE FROM files WHERE edition_id=(
        SELECT archive_edition FROM server_editions WHERE id=? AND id<>substr(content_hash,1,32)
    )").bind(id).execute(&mut *db).await?;
    sqlx::query("DELETE FROM server_files WHERE edition_id=?").bind(id).execute(&mut *db).await?;
    sqlx::query(
        "UPDATE server_editions SET has_cover=0,display_version=0,manifest_revision=manifest_revision+1 WHERE id=?",
    )
    .bind(id)
    .execute(db)
    .await?;
    Ok(())
}
pub(crate) async fn recover(app: &App) -> Result<()> {
    let pending: Vec<(String, String, String, Option<String>)> =
        sqlx::query_as("SELECT * FROM server_operations").fetch_all(&app.library.db.read).await?;
    for (op, id, paths, replacement) in pending {
        if let Some(service) = &app.acquisition {
            let mut tx = service.db.begin_with("BEGIN IMMEDIATE").await?;
            if replacement.is_none() {
                sqlx::query("UPDATE acquisition_jobs SET outcome='cancelled',finished_at=? WHERE finished_at IS NULL AND intent_id IN (SELECT id FROM acquisition_intents WHERE replaces=? AND state NOT IN ('imported','cancelled'))").bind(now()).bind(&id).execute(&mut *tx).await?;
                sqlx::query("UPDATE acquisition_intents SET state='cancelled',generation=generation+1,updated_at=? WHERE replaces=? AND state NOT IN ('imported','cancelled')").bind(now()).bind(&id).execute(&mut *tx).await?;
                sqlx::query("INSERT OR IGNORE INTO retired_imports SELECT id FROM acquisition_intents WHERE replaces=? AND state='imported'").bind(&id).execute(&mut *tx).await?;
                sqlx::query("DELETE FROM pending_publications WHERE intent_id IN (SELECT id FROM acquisition_intents WHERE replaces=?)").bind(&id).execute(&mut *tx).await?;
                // Removing a collection also removes its proven contents. Keep a follow
                // from immediately requesting those units under a different track.
                sqlx::query(
                    "WITH removed AS (
                        SELECT * FROM editions WHERE owned_library_edition_id=?1
                        OR id IN (SELECT edition_id FROM server_missing WHERE shelf_id=?1)
                     ), coverage AS (
                        SELECT work_id,unit_kind,number_start,number_end FROM removed
                        UNION SELECT r.work_id,c.unit_kind,c.number_start,c.number_end
                          FROM removed r JOIN edition_contents c ON r.id=c.edition_id
                     )
                     INSERT OR IGNORE INTO removal_suppression
                     SELECT * FROM coverage
                     UNION SELECT b.work_id,c.unit_kind,c.number_start,c.number_end FROM coverage c
                        JOIN canonical_members a ON a.work_id=c.work_id
                        JOIN canonical_members b ON b.work_key=a.work_key
                        WHERE b.work_id IS NOT NULL AND c.unit_kind='issue'",
                )
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            }
            sqlx::query("INSERT OR IGNORE INTO retired_imports SELECT intent_id FROM server_imports WHERE shelf_id=?")
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("UPDATE acquisition_intents SET reading_started_at=coalesce(reading_started_at,?) WHERE id IN (SELECT intent_id FROM server_imports WHERE shelf_id=?)").bind(now()).bind(&id).execute(&mut *tx).await?;
            sqlx::query("UPDATE editions SET owned_library_edition_id=NULL,quality_score=NULL,quality_tier=NULL WHERE owned_library_edition_id=?").bind(&id).execute(&mut *tx).await?;
            sqlx::query("DELETE FROM server_missing WHERE shelf_id=?").bind(&id).execute(&mut *tx).await?;
            sqlx::query("DELETE FROM server_imports WHERE shelf_id=?").bind(&id).execute(&mut *tx).await?;
            tx.commit().await?;
        }
        let paths: Vec<PathBuf> = serde_json::from_str(&paths)?;
        let root = app.library_dir.clone();
        let cover = app.library.cover_path(&id);
        let converted_dir = app.library.converted_dir();
        let converted = app.library.converted_path(&id);
        let hashes: Vec<(String, String)> = sqlx::query_as(
            "SELECT path,content_hash FROM server_sources WHERE edition_id=? AND removed AND NOT preserved",
        ).bind(&id).fetch_all(&app.library.db.read).await?;
        let hashes: std::collections::HashMap<PathBuf, String> =
            hashes.into_iter().map(|(path, hash)| (path.into(), hash)).collect();
        let expected = id.clone();
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            // A recorded repack gets the same byte check as its aliases.
            let derived = (!paths.contains(&converted)).then_some(converted);
            for path in paths {
                // Older in-place repacks can also have a title-based path.
                if !(path.starts_with(&root) || path.starts_with(&converted_dir))
                    || !path.try_exists()?
                    || !path.symlink_metadata()?.is_file()
                    || path.canonicalize()? != path
                {
                    continue;
                }
                let hash = hashes.get(&path).unwrap_or(&expected);
                if library::sha256(&mut std::fs::File::open(&path)?)?.starts_with(hash) {
                    std::fs::remove_file(&path)?
                }
            }
            // PDF conversions are derived files, separate from the recorded source.
            for path in std::iter::once(cover).chain(derived) {
                if let Err(error) = std::fs::remove_file(path)
                    && error.kind() != std::io::ErrorKind::NotFound
                {
                    return Err(error);
                }
            }
            Ok(())
        })
        .await??;
        if app.acquisition.is_none() && app.acquire_path.try_exists()? {
            continue;
        }
        let mut tx = app.library.db.begin().await?;
        sqlx::query("DELETE FROM server_operations WHERE operation_id=? AND edition_id=?")
            .bind(op)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
    }
    Ok(())
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Delete {
    reset_progress: bool,
    preview: bool,
    #[serde(alias = "expected_revision")]
    expected_revision: Option<i64>,
}
pub async fn remove(
    State(app): State<App>,
    Person(person): Person,
    Path(id): Path<String>,
    Query(q): Query<Delete>,
    headers: axum::http::HeaderMap,
    body: Bytes,
) -> Reply {
    require(&person)?;
    let input = if body.is_empty() { json!({}) } else { from_json(&body)? };
    let revision = expected(&headers, &input, q.expected_revision)?;
    let _scan = app.importing.lock().await;
    let _worker = match &app.acquisition {
        Some(s) => Some(s.handoff.lock().await),
        None => None,
    };
    let op = uuid::Uuid::now_v7().to_string();
    let mut tx = app.library.db.begin().await?;
    check_live(&mut tx, &id, revision).await?;
    if q.reset_progress {
        mark(&mut tx, &person.account_id, &id, Completion { completed: false, reset_progress: true }).await?;
    }
    retire(&mut tx, &id, &op, None).await?;
    tx.commit().await?;
    recover(&app).await?;
    Ok(Json(json!({"ok":true,"operationId":op,"deletedEditionId":id})))
}
pub async fn remove_series(
    State(app): State<App>,
    Person(person): Person,
    Path(id): Path<String>,
    Query(q): Query<Delete>,
    body: Bytes,
) -> Reply {
    use sha2::{Digest, Sha256};
    require(&person)?;
    let _scan = app.importing.lock().await;
    let _worker = match &app.acquisition {
        Some(s) => Some(s.handoff.lock().await),
        None => None,
    };
    let mut tx = app.library.db.begin().await?;
    let members:Vec<(String,String,i64)>=sqlx::query_as("SELECT e.id,e.title,e.manifest_revision FROM server_editions e LEFT JOIN server_tracks t ON t.edition_id=e.id WHERE e.series IS NOT NULL AND coalesce(t.series_id,e.work_id)=? AND EXISTS(SELECT 1 FROM server_files WHERE edition_id=e.id AND missing=0) ORDER BY e.id").bind(&id).fetch_all(&mut *tx).await?;
    if members.is_empty() {
        return Err(ApiError::NOT_FOUND);
    }
    let mut follows = 0i64;
    let mut shared = vec![];
    if let Some(service) = &app.acquisition {
        for (edition, _, _) in &members {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM editions WHERE owned_library_edition_id=?")
                .bind(edition)
                .fetch_one(&service.db)
                .await?;
            if count > 1 {
                shared.push(edition)
            }
        }
        follows=sqlx::query_scalar("SELECT count(*) FROM follows WHERE work_id IN (SELECT work_id FROM editions WHERE owned_library_edition_id IN (SELECT json_extract(value,'$[0]') FROM json_each(?)))").bind(json!(members).to_string()).fetch_one(&service.db).await?;
    }
    let revision = library::hex(&Sha256::digest(json!([id, members, shared, follows]).to_string().as_bytes()));
    if q.preview {
        return Ok(Json(
            json!({"revision":revision,"memberCount":members.len(),"titles":members.iter().map(|m|&m.1).collect::<Vec<_>>(),"sharedEditions":shared,"followImpact":follows}),
        ));
    }
    let input: Value = from_json(&body)?;
    if input["revision"] != revision || !shared.is_empty() {
        return Err(conflict());
    }
    let op = uuid::Uuid::now_v7().to_string();
    for (edition, _, _) in &members {
        retire(&mut tx, edition, &op, None).await?;
    }
    tx.commit().await?;
    recover(&app).await?;
    Ok(Json(json!({"ok":true,"operationId":op,"deletedCount":members.len()})))
}
