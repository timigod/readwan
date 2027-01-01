//! KOReader's progress sync, over the same reading position every other device uses.
//!
//! KOReader names a file by its partial MD5 and has no idea of epochs, so what it sends counts for
//! the current epoch.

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
    sync::{self, Locator, ProgressKind, ProgressOp, ProgressState},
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
        "SELECT id, format, page_count, sections FROM server_editions e
         WHERE (e.partial_md5 = ?1 OR e.served_partial_md5 = ?1)
         AND EXISTS (SELECT 1 FROM server_files f WHERE f.edition_id = e.id AND f.missing = 0)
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

/// Digits in the counter that starts an event id, as `makeEventId` in the web app writes it.
const COUNTER_WIDTH: usize = 11;

/// An id that sorts after the last one, and that the web app can count on from. An id in any other
/// form would outrank every place chosen in the web app from then on.
fn next_event_id(previous: Option<&ProgressState>) -> String {
    let last = previous.map_or("", |p| p.resume_event_id.as_str());
    let counter = last
        .split_once('-')
        .map(|(counter, _)| counter)
        .filter(|c| c.len() == COUNTER_WIDTH && c.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_lowercase()))
        .and_then(|counter| u64::from_str_radix(counter, 36).ok());
    if counter.is_none() && previous.is_some_and(|p| p.resume_explicit) {
        // Some other client's id. All that can be done is to come after it.
        let mut next = last.to_owned();
        match next.pop() {
            Some(end @ ' '..='}') => next.push(char::from(end as u8 + 1)),
            end => next.extend(end.into_iter().chain(['0'])),
        }
        return next;
    }
    let mut rest = counter.unwrap_or(0) + 1;
    let mut digits = [b'0'; COUNTER_WIDTH];
    for digit in digits.iter_mut().rev() {
        *digit = b"0123456789abcdefghijklmnopqrstuvwxyz"[(rest % 36) as usize];
        rest /= 36;
    }
    format!("{}-{}", String::from_utf8_lossy(&digits), uuid::Uuid::now_v7())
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
    let previous = sync::progress(&mut db, account, &document.id).await?.map(|p| p.state);
    let op = ProgressOp {
        event_id: next_event_id(previous.as_ref()),
        epoch: previous.as_ref().map_or(1, |p| p.epoch),
        // Where KOReader stands is where someone is reading. Reading on needs no more than that,
        // but only a chosen place replaces another one or goes back.
        kind: match previous {
            Some(p) if p.resume_explicit || update.percentage < p.resume_locator.fraction => {
                ProgressKind::ExplicitResume
            }
            _ => ProgressKind::Passive,
        },
        locator: Locator { fraction: update.percentage, canonical },
        completed: update.percentage >= 1.0,
    };
    if sync::save_progress(&mut db, account, &document.id, &op).await? && app.acquisition.is_some() {
        sync::queue_follow(&mut db, &principal, &document.id).await?;
    }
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
    if let Some(service) = &app.acquisition {
        service.drain_progress(&app).await;
    }
    Ok(Json(json!({ "document": update.document, "timestamp": now() / 1000 })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_ids_come_after_the_last_one_and_can_be_counted_on() {
        let state = |id: &str, resume_explicit| {
            let locator = Locator { fraction: 0.5, canonical: "p:1".to_owned() };
            ProgressState {
                epoch: 1,
                resume_locator: locator.clone(),
                resume_event_id: id.to_owned(),
                resume_explicit,
                furthest_locator: locator,
                completed: false,
            }
        };
        assert!(next_event_id(None).starts_with("00000000001-"));
        for (last, next) in
            [("00000000009-ffff", "0000000000a-"), ("0000000000z-ffff", "00000000010-"), ("00zzzzzzzzz-f", "01000000000-")]
        {
            for explicit in [false, true] {
                let id = next_event_id(Some(&state(last, explicit)));
                assert!(id.starts_with(next) && id.as_str() > last, "{id} after {last}");
            }
        }
        // Reading on carries any id, so counting can start afresh.
        let old = "019b5e3a-1c2d-7000-8000-00000000000f";
        assert!(next_event_id(Some(&state(old, false))).starts_with("00000000001-"));
        for other in ["z", "}", "~", "\u{e9}", old, "", "0000000000A-x"] {
            let mut last = other.to_owned();
            for _ in 0..200 {
                let id = next_event_id(Some(&state(&last, true)));
                assert!(id > last, "{id} after {last}");
                last = id;
            }
            assert!(last.len() < other.len() + 10, "{last}");
        }
    }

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
