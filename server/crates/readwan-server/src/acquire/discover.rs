use axum::{
    Json,
    extract::{Path, Query, State},
};
use readwan_acquire::{
    db::{NewEdition, Work},
    metadata::{SearchQuery, WorkDetails, WorkRecord},
    rules::{
        containment::{Span, satisfied},
        release::{Names, read_as},
        title::{Identity, same_work},
    },
    types::{EditionKind, FormatFamily, Provider, UnitKind},
};
use readwan_auth::Person;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Acquisition, follows};
use crate::{
    App,
    error::{ApiError, Result},
    library::Format,
};

#[derive(Deserialize)]
pub(super) struct Search {
    q: String,
    format: Option<String>,
}

// A public catalogue link must not carry the credentials used to fetch the record.
fn public_link(value: &str) -> Option<&str> {
    let url = url::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.password().is_some()
        || !url.username().is_empty()
        || url.query_pairs().any(|(name, _)| {
            matches!(
                name.to_ascii_lowercase().as_str(),
                "key" | "apikey" | "api_key" | "token" | "access_token" | "password" | "secret" | "signature"
            )
        })
    {
        return None;
    }
    Some(value)
}

fn summary(record: &WorkRecord, id: Option<&str>, owned: bool, active: bool) -> Value {
    let credits: Vec<_> = record.credits.iter().filter(|c| public_link(&c.url).is_some()).collect();
    json!({
        "provider": record.provider, "externalId": record.external_id, "workId": id,
        "formatFamily": record.family, "title": record.title, "creators": record.creators,
        "firstYear": record.first_year, "coverUrl": record.cover_url.as_deref().and_then(public_link), "status": record.status,
        "latestUnit": record.latest_unit, "publisher": record.publisher,
        "alreadyOwned": owned, "onTheWay": active,
        "attributionUrl": public_link(&record.attribution_url), "credits": credits,
    })
}

#[derive(sqlx::FromRow)]
struct Local {
    id: String,
    title: String,
    creator: Option<String>,
    series: Option<String>,
    format: Format,
}

impl Local {
    fn matches(&self, wanted: FormatFamily, identity: Identity<'_>) -> Option<(EditionKind, Span)> {
        use FormatFamily::*;
        let family = match self.format {
            Format::Pdf | Format::Epub => Book,
            Format::Manga => Manga,
            Format::Webtoon => Webtoon,
            Format::Comic => Comic,
        };
        if family != wanted {
            return None;
        }
        let names = self.creator.as_slice();
        let same = |title| same_work(Identity { title, creators: names, first_year: None }, identity);
        if family == Book {
            return same(&self.title).then_some((EditionKind::SingleBook, Span::BOOK));
        }
        let series = self.series.as_deref().unwrap_or(identity.title);
        if !same(series) {
            return None;
        }
        let release = read_as(
            &self.title,
            &Names { titles: vec![identity.title.to_owned()], creators: identity.creators.to_owned(), is_book: false },
        )?;
        let (kind, numbers) = if let Some(n) = release.volume {
            (UnitKind::Volume, n)
        } else if let Some(n) = release.chapter {
            (UnitKind::Chapter, n)
        } else {
            (family.default_unit(), release.issue.or(release.bare)?)
        };
        Some((edition_kind(kind), Span::new(kind, numbers.start, numbers.end)?))
    }
}

fn edition_kind(unit: UnitKind) -> EditionKind {
    match unit {
        UnitKind::Book => EditionKind::SingleBook,
        UnitKind::Volume => EditionKind::Volume,
        UnitKind::Issue => EditionKind::Issue,
        UnitKind::Chapter => EditionKind::Chapter,
    }
}

async fn local(app: &App) -> Result<Vec<Local>> {
    Ok(sqlx::query_as(
        "SELECT id, title, creator, series, format FROM server_editions e
         WHERE creator IS NOT NULL AND EXISTS (SELECT 1 FROM server_files f WHERE f.edition_id=e.id AND f.missing=0)",
    )
    .fetch_all(&app.library.db.read)
    .await?)
}

impl Acquisition {
    pub(super) async fn adopt(&self, app: &App, provider: Provider, id: &str) -> Result<(Work, WorkDetails)> {
        let details = self.metadata.fetch(provider, id).await?;
        let record = &details.work;
        let _guard = self.catalogue.lock().await;
        // Re-adopting a cached work replaces its unowned editions. Keep their IDs stable.
        let reference = self.store.cached_ref(provider, &record.external_id).await?.ok_or(ApiError::NOT_FOUND)?;
        let cached = match reference.work_id {
            Some(id) => self.store.work(&id).await?,
            None => None,
        };
        let work = match cached {
            Some(work) if work.updated_at >= reference.fetched_at => work,
            _ => self.metadata.adopt(provider, &record.external_id).await?,
        };
        self.link_shelf(app, &work).await?;
        Ok((work, details))
    }

    // Also check a request made from an older search after a manual import.
    pub(super) async fn link_shelf(&self, app: &App, work: &Work) -> Result<()> {
        if work.creators.0.is_empty() {
            return Ok(());
        }
        let identity =
            Identity { title: &work.canonical_title, creators: &work.creators.0, first_year: work.first_year };
        let mut held = self.store.held(&work.id).await?;
        for book in local(app).await? {
            if let Some((kind, span)) = book.matches(work.format_family, identity)
                && !satisfied(&span, &held)
            {
                self.store.add_edition(&work.id, &NewEdition::new(kind, span).owned_as(book.id)).await?;
                held.push(span);
            }
        }
        Ok(())
    }

    // A disconnected disk should stop counting as owned. Keep the link so that a
    // remount restores the same edition, including collections that span many units.
    pub(crate) async fn sync_missing(&self, app: &App) -> sqlx::Result<()> {
        let _guard = self.catalogue.lock().await;
        let missing: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM server_editions e WHERE NOT EXISTS
             (SELECT 1 FROM server_files f WHERE f.edition_id=e.id AND f.missing=0)",
        )
        .fetch_all(&app.library.db.read)
        .await?;
        let missing = json!(missing).to_string();
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query(
            "INSERT OR IGNORE INTO server_missing(edition_id, shelf_id)
            SELECT id, owned_library_edition_id FROM editions
            WHERE owned_library_edition_id IN (SELECT value FROM json_each(?))",
        )
        .bind(&missing)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE editions SET owned_library_edition_id=NULL, quality_score=NULL
            WHERE owned_library_edition_id IN (SELECT value FROM json_each(?))",
        )
        .bind(&missing)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE editions AS e SET owned_library_edition_id=m.shelf_id FROM server_missing m
            WHERE m.edition_id=e.id AND e.owned_library_edition_id IS NULL
              AND m.shelf_id NOT IN (SELECT value FROM json_each(?))",
        )
        .bind(&missing)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM server_missing WHERE edition_id IN
            (SELECT id FROM editions WHERE owned_library_edition_id IS NOT NULL)",
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }
}

pub(super) async fn search(State(app): State<App>, _: Person, Query(input): Query<Search>) -> Result<Json<Value>> {
    let service = app.acquire();
    let text = input.q.trim();
    if text.is_empty() || text.len() > 300 {
        return Err(ApiError::bad("Enter a title or author."));
    }
    let families = match input.format.as_deref().unwrap_or("") {
        "" => service.metadata.families(),
        "pdf" | "epub" => vec![FormatFamily::Book],
        format => {
            vec![*FormatFamily::ALL.iter().find(|f| f.as_str() == format).ok_or(ApiError::bad("Unknown format."))?]
        }
    };
    let mut works = Vec::new();
    let mut failed = None;
    let mut answered = false;
    let shelf = local(&app).await?;
    for family in families {
        let query = SearchQuery { family, text: text.to_owned(), year: None, limit: 25 };
        let result = match service.metadata.search(&query).await {
            Ok(found) => found,
            Err(error) => {
                failed = Some(error);
                continue;
            }
        };
        answered = true;
        for record in result.works {
            let id = service.store.cached_ref(record.provider, &record.external_id).await?.and_then(|r| r.work_id);
            let (owned, active) = if let Some(id) = &id {
                (!service.store.held(id).await?.is_empty(), !service.store.on_the_way(id).await?.is_empty())
            } else {
                (false, false)
            };
            let identity = Identity { title: &record.title, creators: &record.creators, first_year: record.first_year };
            let owned = owned
                || !record.creators.is_empty() && shelf.iter().any(|b| b.matches(record.family, identity).is_some());
            works.push(summary(&record, id.as_deref(), owned, active));
        }
    }
    if !answered && let Some(error) = failed {
        return Err(error.into());
    }
    Ok(Json(json!({ "works": works })))
}

pub(super) async fn details(
    State(app): State<App>,
    Person(person): Person,
    Path((name, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let service = app.acquire();
    let provider = *Provider::ALL.iter().find(|p| p.as_str() == name).ok_or(ApiError::NOT_FOUND)?;
    let (work, details) = service.adopt(&app, provider, &id).await?;
    let record = details.work;
    let held = service.store.held(&work.id).await?;
    let active = service.store.on_the_way(&work.id).await?;
    let mut result = summary(&record, Some(&work.id), !held.is_empty(), !active.is_empty());
    result["description"] = json!(record.description);
    result["aliases"] = json!(record.aliases);
    result["seriesVolume"] = json!(record.series_volume);
    let mut editions = Vec::new();
    let mut numbered = std::collections::HashSet::new();
    let unit = work.format_family.default_unit();
    for edition in service.store.editions(&work.id).await? {
        let span = edition.holds.span;
        if span.kind() == unit && span.start() == span.end() && span.start().fract() == 0. {
            numbered.insert(span.start() as u32);
        }
        let source =
            details.editions.iter().find(|e| e.span == span && e.isbn == edition.isbn && e.title == edition.title);
        let link = source.map_or(&record.attribution_url, |e| &e.attribution_url);
        editions.push((span.start(), json!({
            "editionId": edition.id, "kind": edition.kind, "span": span, "contents": edition.holds.contents,
            "title": edition.title, "isbn": edition.isbn, "language": edition.language, "publisher": edition.publisher,
            "releaseDate": edition.release_date, "attributionUrl": public_link(link).or_else(|| public_link(&record.attribution_url)),
            "alreadyOwned": satisfied(&span, &held), "onTheWay": satisfied(&span, &active),
        })));
    }
    // Some catalogues give just a count. Supply numbered choices without inventing release details.
    if details.editions.is_empty() {
        let count = record.latest_unit.unwrap_or(1.).clamp(1., 10_000.) as u32;
        for n in 1..=count {
            let span = Span::one(unit, n.into()).expect("positive unit");
            if !numbered.contains(&n) {
                editions.push((
                    span.start(),
                    json!({
                        "kind": edition_kind(unit), "span": span, "attributionUrl": result["attributionUrl"],
                        "alreadyOwned": satisfied(&span, &held), "onTheWay": satisfied(&span, &active),
                    }),
                ));
            }
        }
    }
    editions.sort_by(|a, b| a.0.total_cmp(&b.0));
    result["editions"] = Value::Array(editions.into_iter().map(|(_, value)| value).collect());
    result["follow"] = service
        .store
        .follows_of(&work.id)
        .await?
        .iter()
        .find(|f| f.account_id.as_ref() == Some(&person.account_id))
        .map(|f| follows::view(f, &work))
        .unwrap_or(Value::Null);
    Ok(Json(result))
}
