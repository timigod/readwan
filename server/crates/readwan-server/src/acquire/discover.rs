use std::time::Duration;

use axum::{
    Json,
    extract::{Path, Query, State},
};
use futures_util::future::join_all;
use readwan_acquire::{
    db::{NewEdition, Work},
    metadata::{SearchQuery, WorkDetails, WorkRecord},
    rules::{
        containment::{Span, satisfied},
        release::{Names, read_as},
        title::{Identity, key, same_work},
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

// Keep qualifiers out of the catalogue query and out of the cache key. Different
// requests for the same series can then rank one cached answer differently.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SeriesQuery<'a> {
    title: &'a str,
    unit: Option<UnitKind>,
    binding: Option<EditionKind>,
    family: Option<FormatFamily>,
}

fn last_word(text: &str) -> (&str, &str) {
    let (prefix, word) = text.rsplit_once(char::is_whitespace).unwrap_or(("", text));
    (prefix.trim_end(), word)
}

impl<'a> SeriesQuery<'a> {
    fn parse(text: &'a str) -> Self {
        let original = Self { title: text, unit: None, binding: None, family: None };
        let mut query = original;
        loop {
            let (mut prefix, last) = last_word(query.title);
            let mut word = last.trim_end_matches('.').to_ascii_lowercase();
            if word.trim_start_matches('#').parse::<u32>().is_ok() {
                let (rest, before) = last_word(prefix);
                word = before.trim_end_matches('.').to_ascii_lowercase();
                if !matches!(word.as_str(), "vol" | "volume" | "issue") {
                    break;
                }
                prefix = rest;
            }
            match word.as_str() {
                "paperback" => {
                    let (rest, before) = last_word(prefix);
                    if !before.eq_ignore_ascii_case("trade") {
                        break;
                    }
                    prefix = rest;
                    query.binding.get_or_insert(EditionKind::Tpb);
                    query.unit.get_or_insert(UnitKind::Volume);
                }
                "tpb" | "hardcover" | "hc" | "omnibus" => {
                    query.binding.get_or_insert(match word.as_str() {
                        "omnibus" => EditionKind::Omnibus,
                        "tpb" => EditionKind::Tpb,
                        _ => EditionKind::Hardcover,
                    });
                    query.unit.get_or_insert(UnitKind::Volume);
                }
                "volumes" | "volume" | "vol" => {
                    query.unit.get_or_insert(UnitKind::Volume);
                }
                "issues" | "issue" => {
                    query.unit.get_or_insert(UnitKind::Issue);
                }
                "comics" | "comic" => {
                    query.family.get_or_insert(FormatFamily::Comic);
                }
                "manga" => {
                    query.family.get_or_insert(FormatFamily::Manga);
                }
                "webtoon" => {
                    query.family.get_or_insert(FormatFamily::Webtoon);
                }
                _ => break,
            }
            if prefix.is_empty() {
                return original;
            }
            query.title = prefix;
        }
        query
    }

    fn rank(&self, records: &mut [WorkRecord]) {
        let title = key(self.title);
        // Stable ties retain catalogue order, independent of which search finished first.
        records.sort_by_cached_key(|record| {
            (
                self.family.is_some_and(|family| family != record.family),
                self.unit.is_some_and(|unit| Some(unit) != record.unit_kind),
                key(&record.title) != title,
                self.binding.is_some_and(|kind| Some(kind) != record.binding),
            )
        });
    }
}

// A public catalogue link must not carry the credentials used to fetch the record.
pub(super) fn public_link(value: &str) -> Option<&str> {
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
        "unitKind": record.unit_kind, "latestUnit": record.latest_unit, "unitCount": record.unit_count, "publisher": readwan_acquire::rules::discover::publisher(record),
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
    fn matches(
        &self,
        wanted: FormatFamily,
        binding: Option<EditionKind>,
        identity: Identity<'_>,
    ) -> Option<(EditionKind, Span)> {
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
        if family == Comic
            && let Some(binding) = binding
        {
            let kind = release.collection.unwrap_or(EditionKind::Issue);
            if binding != kind {
                return None;
            }
            let (unit, numbers) = if kind == EditionKind::Issue {
                (UnitKind::Issue, release.issue.or(release.bare)?)
            } else {
                (UnitKind::Volume, release.volume.or(release.bare)?)
            };
            return Some((kind, Span::new(unit, numbers.start, numbers.end)?));
        }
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
        // Freeze conflicting observations before a refresh changes a track or plans a follow.
        self.remember(std::slice::from_ref(record)).await?;
        // Re-adopting a cached work replaces its unowned editions. Keep their IDs stable.
        let reference = self.store.cached_ref(provider, &record.external_id).await?.ok_or(ApiError::NOT_FOUND)?;
        let cached = match reference.work_id {
            Some(id) => self.store.work(&id).await?,
            None => None,
        };
        let refreshed = cached.as_ref().is_some_and(|work| work.updated_at < reference.fetched_at);
        let work = match cached {
            Some(work) if work.updated_at >= reference.fetched_at => work,
            _ => self.metadata.adopt(provider, &record.external_id).await?,
        };
        self.link_shelf(app, &work).await?;
        if refreshed {
            self.replan(&work).await?;
        }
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
            if let Some((kind, span)) = book.matches(work.format_family, work.binding, identity)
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
    let (title, year) = text
        .rsplit_once(' ')
        .and_then(|(s, y)| {
            if !y.starts_with('(')
                && y.parse::<i64>()
                    .ok()
                    .is_some_and(|year| year > i64::from(time::OffsetDateTime::now_utc().year()) + 1)
            {
                None
            } else {
                y.trim_matches(['(', ')'])
                    .parse::<u16>()
                    .ok()
                    .filter(|y| (1800..=2100).contains(y))
                    .map(|y| (s, Some(y)))
            }
        })
        .unwrap_or((text, None));
    let series = SeriesQuery::parse(title);
    let all = families.len() > 1;
    let searches = families.into_iter().map(|family| async move {
        let title = if family == FormatFamily::Book { text } else { series.title };
        let query = SearchQuery { family, text: title.to_owned(), year, limit: 25 };
        let lookup = service.metadata.search(&query);
        // A stalled catalogue should not hold up the other answers for its full retry cycle.
        let result = if all {
            tokio::time::timeout(Duration::from_secs(5), lookup).await.map_err(|_| {
                ApiError::Refused(axum::http::StatusCode::GATEWAY_TIMEOUT, "The catalogue took too long to respond.")
            })?
        } else {
            lookup.await
        };
        result.map_err(ApiError::from)
    });
    let mut records = Vec::new();
    let mut partial = false;
    let mut failed = None;
    let mut answered = false;
    for result in join_all(searches).await {
        match result {
            Ok(found) => {
                partial |= !found.failed.is_empty();
                answered = true;
                records.extend(found.works);
            }
            Err(error) => failed = Some(error),
        }
    }
    if !answered && let Some(error) = failed {
        return Err(error);
    }
    if all || series.unit.is_some() {
        series.rank(&mut records);
    }
    let shelf = local(&app).await?;
    let mut works = vec![];
    let mut providers = std::collections::BTreeMap::new();
    let order: std::collections::HashMap<_, _> =
        records.iter().enumerate().map(|(i, r)| ((r.provider, r.external_id.clone()), i)).collect();
    let mut groups = readwan_acquire::rules::discover::group(records);
    groups.sort_by_key(|g| {
        (
            g[0].evidence.doujinshi,
            year.is_some_and(|y| Some(y as i64) != g[0].first_year),
            g.iter().map(|r| order[&(r.provider, r.external_id.clone())]).min(),
        )
    });
    let mut emitted = std::collections::HashSet::new();
    for group in groups {
        let key = match service.remember(&group).await {
            Ok(key) => key,
            Err(ApiError::Refused(axum::http::StatusCode::CONFLICT, _)) => {
                partial = true;
                continue;
            }
            Err(e) => return Err(e),
        };
        if !emitted.insert(key.clone()) {
            continue;
        }
        let group = match service.members(&key).await {
            Ok(rows) => rows,
            Err(ApiError::Refused(axum::http::StatusCode::CONFLICT, _)) => {
                partial = true;
                continue;
            }
            Err(e) => return Err(e),
        };
        let record = group
            .iter()
            .min_by_key(|r| {
                (
                    series.unit.is_some_and(|u| r.unit_kind != Some(u)),
                    series.binding.is_some_and(|b| r.binding != Some(b)),
                    readwan_acquire::rules::discover::preference(r),
                )
            })
            .unwrap();
        let mut chosen = None;
        let (mut owned, mut active) = (false, false);
        for r in &group {
            providers.insert(r.provider, super::canonical::source(r));
            if let Some(id) = sqlx::query_scalar::<_, String>(
                "SELECT work_id FROM canonical_members WHERE provider=? AND external_id=? AND work_id IS NOT NULL",
            )
            .bind(r.provider)
            .bind(&r.external_id)
            .fetch_optional(&service.db)
            .await?
            {
                owned |= !service.store.held(&id).await?.is_empty();
                active |= !service.store.on_the_way(&id).await?.is_empty();
                if r == record {
                    chosen = Some(id)
                }
            }
            let identity = Identity { title: &r.title, creators: &r.creators, first_year: r.first_year };
            owned |= !r.creators.is_empty() && shelf.iter().any(|b| b.matches(r.family, r.binding, identity).is_some());
        }
        let mut card = summary(record, chosen.as_deref(), owned, active);
        let run = group.iter().find(|r| r.unit_kind == Some(UnitKind::Issue)).unwrap_or(record);
        card["firstYear"] = json!(run.first_year);
        super::canonical::enrich(&mut card, &key, &group);
        works.push(card);
    }
    Ok(Json(
        json!({"works":works,"providers":providers.into_values().collect::<Vec<_>>(),"partial":partial||failed.is_some()}),
    ))
}

pub(super) async fn details(
    State(app): State<App>,
    Person(person): Person,
    Path((name, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let provider = *Provider::ALL.iter().find(|p| p.as_str() == name).ok_or(ApiError::NOT_FOUND)?;
    Ok(Json(track(&app, &person, provider, &id).await?.0))
}

pub(super) async fn track(
    app: &App,
    person: &readwan_auth::Identity,
    provider: Provider,
    id: &str,
) -> Result<(Value, WorkRecord)> {
    let service = app.acquire();
    let (work, details) = service.adopt(app, provider, id).await?;
    let record = details.work;
    let held = service.store.held(&work.id).await?;
    let active = service.store.on_the_way(&work.id).await?;
    let mut result = summary(&record, Some(&work.id), !held.is_empty(), !active.is_empty());
    let key = service.remember(std::slice::from_ref(&record)).await?;
    super::canonical::enrich(&mut result, &key, std::slice::from_ref(&record));
    result["description"] = json!(record.description);
    result["aliases"] = json!(record.aliases);
    result["seriesVolume"] = json!(record.series_volume);
    let mut editions = Vec::new();
    let mut numbered = std::collections::HashSet::new();
    let stored = service.store.editions(&work.id).await?;
    let unit = work.series_unit(stored.iter().map(|e| e.holds.span.kind()));
    result["unitKind"] = json!(unit);
    for edition in stored.into_iter().filter(|e| e.matches_binding(work.binding)) {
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
        let count = record.latest_unit.unwrap_or(1.).clamp(0., 10_000.) as u32;
        for n in 1..=count {
            let span = Span::one(unit, n.into()).expect("positive unit");
            if !numbered.contains(&n) {
                editions.push((
                    span.start(),
                    json!({
                        "kind": record.binding.unwrap_or_else(|| edition_kind(unit)), "span": span, "attributionUrl": result["attributionUrl"],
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
    Ok((result, record))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn series_qualifiers_preserve_the_title_and_requested_unit() {
        use FormatFamily::{Comic, Manga, Webtoon};
        use UnitKind::{Issue, Volume};
        let title = "Ultimate Spider-Man";
        for (suffix, unit, family) in [
            ("volumes", Some(Volume), None),
            ("volume", Some(Volume), None),
            ("vol 1", Some(Volume), None),
            ("Vol. 02", Some(Volume), None),
            ("Volume 4", Some(Volume), None),
            ("TPB", Some(Volume), None),
            ("Trade   Paperback", Some(Volume), None),
            ("hardcover", Some(Volume), None),
            ("HC", Some(Volume), None),
            ("omnibus", Some(Volume), None),
            ("issues", Some(Issue), None),
            ("issue 25", Some(Issue), None),
            ("issue #1", Some(Issue), None),
            ("comic", None, Some(Comic)),
            ("comics", None, Some(Comic)),
            ("Manga", None, Some(Manga)),
            ("webtoon", None, Some(Webtoon)),
            ("COMICS vol 1", Some(Volume), Some(Comic)),
            ("TPB comic", Some(Volume), Some(Comic)),
        ] {
            let raw = format!("{title}  {suffix}");
            let binding = match suffix {
                "TPB" | "Trade   Paperback" | "TPB comic" => Some(EditionKind::Tpb),
                "hardcover" | "HC" => Some(EditionKind::Hardcover),
                "omnibus" => Some(EditionKind::Omnibus),
                _ => None,
            };
            assert_eq!(SeriesQuery::parse(&raw), SeriesQuery { title, unit, binding, family }, "{raw}");
        }
    }

    #[test]
    fn keep_titles_when_a_qualifier_is_internal_or_would_leave_nothing() {
        for title in [
            "Volume",
            "Vol 1",
            "trade paperback",
            "comic volumes",
            "issue #1",
            "Manga",
            "Ultimate Comics Spider-Man",
            "Manga Classics",
            "Issue Zero",
            "Paperbacks",
            "The Paperback",
            "Blade Runner 2049",
            "Batman 1",
            "Batman Comics 2",
            "バットマン",
        ] {
            assert_eq!(SeriesQuery::parse(title), SeriesQuery { title, unit: None, binding: None, family: None });
        }
    }

    #[test]
    fn ranking_prefers_requested_series_and_keeps_the_order_of_ties() {
        let record = |id: &str, title: &str, family: FormatFamily, unit_kind: Option<UnitKind>| WorkRecord {
            evidence: Default::default(),
            provider: Provider::Gcd,
            external_id: id.into(),
            family,
            unit_kind,
            title: title.into(),
            binding: match id {
                "trade" => Some(EditionKind::Tpb),
                "hardcover" => Some(EditionKind::Hardcover),
                _ => None,
            },
            creators: vec![],
            aliases: vec![],
            status: readwan_acquire::types::WorkStatus::Unknown,
            first_year: None,
            series_volume: None,
            latest_unit: None,
            unit_count: None,
            publisher: None,
            cover_url: None,
            description: None,
            attribution_url: String::new(),
            credits: vec![],
        };
        use FormatFamily::{Book, Comic, Manga};
        use UnitKind::{Issue, Volume};
        let works = [
            record("book", "Absolute Batman", Book, None),
            record("other", "Absolute Batman Annual", Manga, Some(Volume)),
            record("run", "Absolute Batman", Comic, Some(Issue)),
            record("trade", "Absolute Batman", Comic, Some(Volume)),
            record("hardcover", "Absolute Batman", Comic, Some(Volume)),
        ];
        let ranked = |q| {
            let mut result = works.clone();
            SeriesQuery::parse(q).rank(&mut result);
            result.map(|r| r.external_id)
        };
        assert_eq!(ranked("Absolute Batman HC")[0], "hardcover");
        assert_eq!(ranked("Absolute Batman TPB")[0], "trade");
        assert_eq!(ranked("Absolute Batman volumes"), ["trade", "hardcover", "other", "book", "run"]);
        assert_eq!(ranked("Absolute Batman issue 1"), ["run", "book", "trade", "hardcover", "other"]);
        assert_eq!(ranked("Absolute Batman comics"), ["run", "trade", "hardcover", "book", "other"]);
        assert_eq!(ranked("Absolute Batman manga"), ["other", "book", "run", "trade", "hardcover"]);
        assert_eq!(ranked("Absolute Batman"), ["book", "run", "trade", "hardcover", "other"]);
    }
}
