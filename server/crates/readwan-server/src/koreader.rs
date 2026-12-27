//! KOReader's progress sync, over the same reading position every other device uses.
//!
//! KOReader names a file by its partial MD5 and has no idea of epochs, so what it sends counts as
//! ordinary reading in the current epoch.

use axum::{
    Json,
    extract::{Path, State},
};
use bytes::Bytes;
use readwan_auth::{Principal, Scope};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    App,
    db::now,
    error::{ApiError, Result, from_json},
    library::{Format, Section},
    sync::{self, Locator, ProgressKind, ProgressOp},
};

const PREFIX: &str = "koreader:";

#[derive(sqlx::FromRow)]
struct Document {
    id: String,
    format: Format,
    page_count: Option<i64>,
    sections: String,
}

async fn document(app: &App, principal: &Principal, hash: &str) -> Result<Document> {
    let document: Document = sqlx::query_as(
        "SELECT id, format, page_count, sections FROM server_editions WHERE partial_md5 = ?
         ORDER BY added_at DESC, id LIMIT 1",
    )
    .bind(hash.to_ascii_lowercase())
    .fetch_optional(&app.library.db.read)
    .await?
    .ok_or(ApiError::NOT_FOUND)?;
    if !principal.may(Scope::Progress, document.format.name()) {
        return Err(ApiError::FORBIDDEN);
    }
    Ok(document)
}

/// KOReader calls this when someone signs in. Reaching it means the password was right.
pub async fn authorized(_: Principal) -> Json<Value> {
    Json(json!({ "authorized": "OK" }))
}

pub async fn read(State(app): State<App>, principal: Principal, Path(hash): Path<String>) -> Result<Json<Value>> {
    let document = document(&app, &principal, &hash).await?;
    let mut db = app.library.db.read.begin().await?;
    let account = principal.account_id();
    let Some(progress) = sync::progress(&mut db, account, &document.id).await? else {
        // What KOReader's own server answers for a book it has not seen.
        return Ok(Json(json!({})));
    };
    let resume = &progress.state.resume_locator;
    let Some(place) = place_for_koreader(&document, resume)? else { return Ok(Json(json!({}))) };
    // Name the device only when the position is the one it sent.
    let device: Option<(String, String)> = sqlx::query_as(
        "SELECT device, device_id FROM server_koreader WHERE account_id = ? AND edition_id = ? AND event_id = ?",
    )
    .bind(account)
    .bind(&document.id)
    .bind(&progress.state.resume_event_id)
    .fetch_optional(&mut *db)
    .await?;
    let (device, device_id) = device.unwrap_or_else(|| ("Readwan".to_owned(), "readwan".to_owned()));
    Ok(Json(json!({
        "document": hash,
        "progress": place,
        "percentage": resume.fraction,
        "device": device,
        "device_id": device_id,
        "timestamp": progress.updated_at / 1000,
    })))
}

/// The position in KOReader's own terms: a page number, or a place in the book's markup. A
/// position set elsewhere in a book opens at the start of the right section.
fn place_for_koreader(document: &Document, resume: &Locator) -> Result<Option<String>> {
    if let Some(own) = resume.canonical.strip_prefix(PREFIX) {
        return Ok(Some(own.to_owned()));
    }
    if document.format == Format::Epub {
        let sections: Vec<Section> = serde_json::from_str(&document.sections)?;
        let total: u64 = sections.iter().map(|s| s.weight).sum();
        let target = resume.fraction * total as f64;
        let mut before = 0;
        let index = sections.iter().position(|s| {
            before += s.weight;
            before as f64 > target
        });
        let number = index.unwrap_or(sections.len().saturating_sub(1)) + 1;
        return Ok(Some(format!("/body/DocFragment[{number}].0")));
    }
    let page = page_index(&resume.canonical)
        .map(|index| index + 1)
        .or_else(|| document.page_count.map(|count| ((resume.fraction * count as f64).round() as i64).clamp(1, count)));
    Ok(page.map(|page| page.to_string()))
}

/// The page in a `p:12` or `p:12/...` position. Counted from 0.
fn page_index(canonical: &str) -> Option<i64> {
    canonical.strip_prefix("p:")?.split('/').next()?.parse().ok().filter(|&index| index >= 0)
}

#[derive(Deserialize)]
struct Update {
    document: String,
    progress: Value,
    percentage: f64,
    #[serde(default)]
    device: String,
    #[serde(default)]
    device_id: String,
}

pub async fn write(State(app): State<App>, principal: Principal, body: Bytes) -> Result<Json<Value>> {
    let update: Update = from_json(&body)?;
    let document = document(&app, &principal, &update.document).await?;
    // Page numbers arrive as text or as a number, depending on the version.
    let place = match &update.progress {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => return Err(ApiError::bad("That request was not understood.")),
    };
    if place.len() > 2048 || update.device.len() > 200 || update.device_id.len() > 200 {
        return Err(ApiError::bad("That request was too long."));
    }
    let page = place.parse::<i64>().ok().filter(|&page| page > 0 && document.format != Format::Epub);
    let canonical = page.map_or_else(|| format!("{PREFIX}{place}"), |page| format!("p:{}", page - 1));

    let account = principal.account_id();
    let mut db = app.library.db.begin().await?;
    let epoch = sync::progress(&mut db, account, &document.id).await?.map_or(1, |p| p.state.epoch);
    let op = ProgressOp {
        event_id: uuid::Uuid::now_v7().to_string(),
        epoch,
        kind: ProgressKind::Passive,
        locator: Locator { fraction: update.percentage, canonical },
        completed: update.percentage >= 1.0,
    };
    sync::save_progress(&mut db, account, &document.id, &op).await?;
    sqlx::query(
        "INSERT OR REPLACE INTO server_koreader (account_id, edition_id, event_id, device, device_id)
         SELECT account_id, edition_id, resume_event_id, ?, ? FROM server_progress
         WHERE account_id = ? AND edition_id = ? AND resume_event_id = ?",
    )
    .bind(update.device)
    .bind(update.device_id)
    .bind(account)
    .bind(&document.id)
    .bind(op.event_id)
    .execute(&mut *db)
    .await?;
    db.commit().await?;
    Ok(Json(json!({ "document": update.document, "timestamp": now() / 1000 })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_from_elsewhere_become_places_koreader_can_open() {
        let sections: Vec<Section> =
            [100, 300, 600].map(|weight| Section { title: String::new(), weight }).to_vec();
        let book = |format, page_count| Document {
            id: String::new(),
            format,
            page_count,
            sections: serde_json::to_string(&sections).unwrap(),
        };
        let place = |document: &Document, fraction, canonical: &str| {
            place_for_koreader(document, &Locator { fraction, canonical: canonical.to_owned() }).unwrap()
        };
        let epub = book(Format::Epub, None);
        for (fraction, section) in [(0.0, 1), (0.099, 1), (0.1, 2), (0.5, 3), (1.0, 3)] {
            let expected = format!("/body/DocFragment[{section}].0");
            assert_eq!(place(&epub, fraction, "epubcfi(/6/4)").as_deref(), Some(&*expected), "{fraction}");
        }
        assert_eq!(place(&epub, 0.5, "koreader:/body/p[1]").as_deref(), Some("/body/p[1]"));
        let comic = book(Format::Manga, Some(20));
        assert_eq!(place(&comic, 0.9, "p:4").as_deref(), Some("5"));
        assert_eq!(place(&comic, 0.9, "p:4/panel:2").as_deref(), Some("5"));
        assert_eq!(place(&comic, 0.5, "other").as_deref(), Some("10"));
        assert_eq!(place(&book(Format::Pdf, None), 0.5, "other"), None);
    }
}
