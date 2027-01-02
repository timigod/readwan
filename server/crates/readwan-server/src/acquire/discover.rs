use std::{collections::BTreeSet, time::Duration};

use axum::{
    Json,
    http::StatusCode,
    extract::{Path, Query, State},
};
use futures_util::future::join_all;
use readwan_acquire::{
    db::{NewEdition, NewRef, NewWork, Work},
    metadata::{MetadataError, SearchCategories, SearchQuery, WorkDetails, WorkRecord, apple_books},
    rules::{
        containment::{Span, satisfied},
        discover::{presentation, publisher},
        release::{Names, read_as},
        title::{Identity, key as title_key, same_person, same_work, words},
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
    lang: Option<String>,
    fresh: Option<u8>,
    #[serde(default)]
    adult: bool,
    #[serde(default)]
    doujinshi: bool,
}

// Keep qualifiers out of the catalogue query and out of the cache key. Different
// requests for the same series can then rank one cached answer differently.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SeriesQuery<'a> {
    title: &'a str,
    unit: Option<UnitKind>,
    binding: Option<EditionKind>,
}

fn last_word(text: &str) -> (&str, &str) {
    let (prefix, word) = text.rsplit_once(char::is_whitespace).unwrap_or(("", text));
    (prefix.trim_end(), word)
}

impl<'a> SeriesQuery<'a> {
    fn parse(text: &'a str) -> Self {
        let original = Self { title: text, unit: None, binding: None };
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
                _ => break,
            }
            if prefix.is_empty() {
                return original;
            }
            query.title = prefix;
        }
        query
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

fn summary(record: &WorkRecord, group: &[WorkRecord], id: Option<&str>, owned: bool, active: bool) -> Value {
    let mut names = std::collections::HashSet::new();
    let credits: Vec<_> = record
        .credits
        .iter()
        .filter(|c| public_link(&c.url).is_some() && names.insert(c.name.trim().to_lowercase()))
        .collect();
    json!({
        "provider": record.provider, "externalId": record.external_id, "workId": id,
        "layoutUnknown": record.evidence.layout_unknown, "formatFamily": record.family, "title": record.title, "subtitle": record.card_subtitle(group), "creators": record.creators,
        "firstYear": record.first_year, "coverUrl": record.cover_url.as_deref().and_then(public_link), "status": record.status,
        "unitKind": record.unit_kind, "latestUnit": record.latest_unit, "unitCount": record.unit_count, "publisher": publisher(record),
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

// Older Apple cache entries used edition kinds as work bindings.
fn work_binding(binding: Option<EditionKind>) -> Option<EditionKind> {
    binding.filter(|k| !matches!(k, EditionKind::SingleBook | EditionKind::Volume))
}

impl Local {
    fn matches(
        &self,
        wanted: FormatFamily,
        binding: Option<EditionKind>,
        identity: Identity<'_>,
        publishers: &[String],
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
            let base = title_key(presentation::book_base(&self.title));
            let matches = !base.is_empty()
                && base == title_key(presentation::book_base(identity.title))
                && names.iter().any(|name| identity.creators.iter().any(|c| presentation::book_credit(name, c)));
            return matches.then_some((EditionKind::SingleBook, Span::BOOK));
        }
        let series = self.series.as_deref().unwrap_or(identity.title);
        if !same(series) {
            return None;
        }
        let release = read_as(
            &self.title,
            &Names {
                titles: vec![identity.title.to_owned()],
                creators: identity.creators.to_owned(),
                publishers: publishers.to_vec(),
                is_book: false,
            },
        )?;
        let binding = work_binding(binding);
        if release.collection == Some(EditionKind::Omnibus) && binding != release.collection {
            return None;
        }
        if (family == Comic || release.collection == Some(EditionKind::Omnibus))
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

fn listing(record: &WorkRecord) -> NewWork {
    NewWork {
        aliases: record.aliases.clone(),
        creators: record.creators.clone(),
        status: record.status,
        cover_url: record.cover_url.clone(),
        description: record.description.clone(),
        first_year: record.first_year,
        series_volume: record.series_volume,
        latest_unit: record.latest_unit,
        unit_kind: record.unit_kind,
        binding: work_binding(record.binding),
        ..NewWork::new(record.family, &record.title)
    }
}

impl Acquisition {
    pub(super) async fn adopt(&self, app: &App, provider: Provider, id: &str) -> Result<(Work, WorkDetails)> {
        let details = self.metadata.fetch(provider, id).await?;
        self.adopt_details(app, details).await
    }

    async fn adopt_details(&self, app: &App, details: WorkDetails) -> Result<(Work, WorkDetails)> {
        let provider = details.work.provider;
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
            // A store track is one exact edition. Use the fetched copy directly,
            // including records cached before book and volume bindings were fixed.
            _ if provider == Provider::AppleBooks => {
                let editions: Vec<_> = details
                    .editions
                    .iter()
                    .map(|e| NewEdition {
                        title: e.title.clone(),
                        release_date: e.release_date.clone(),
                        ..NewEdition::new(e.kind, e.span)
                    })
                    .collect();
                self.store.link_work(provider, &record.external_id, &listing(record), &editions).await?
            }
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
        let publishers = self.store.publishers(&work.id).await?;
        let mut held = self.store.held(&work.id).await?;
        for book in local(app).await? {
            if let Some((kind, span)) = book.matches(work.format_family, work.binding, identity, &publishers)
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

pub(super) async fn search(State(app): State<App>, _: Person, Query(input): Query<Search>) -> Result<(StatusCode, Json<Value>)> {
    let service = app.acquire();
    let text = input.q.trim();
    if text.is_empty() || text.len() > 300 {
        return Err(ApiError::bad("Enter a title or author."));
    }
    let families = match input.format.as_deref().unwrap_or("") {
        "" => FormatFamily::ALL.to_vec(),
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
    let lang = input.lang.as_deref().unwrap_or("").trim().to_ascii_lowercase();
    let lang = match lang.as_str() {
        "" => Some("en"),
        "any" | "all" => None,
        v => Some(readwan_acquire::rules::release::language(v).unwrap_or(v)),
    };
    let requested = if all { None } else { families.first().copied() };
    // Keep provider outages until the final reader-visible window is known.
    // A lost continuation is always partial, even with usable results.
    let mut interrupted = BTreeSet::new();
    let mut outages = BTreeSet::new();
    let mut observe =
        |family, result: readwan_acquire::metadata::Result<readwan_acquire::metadata::Search>| match result {
            Ok(page) => {
                if page.partial {
                    interrupted.insert(family);
                }
                if !page.failed.is_empty() {
                    outages.insert(family);
                }
                Ok(page.works)
            }
            Err(error) => {
                outages.insert(family);
                Err(error)
            }
        };
    let categories = SearchCategories { adult: input.adult, doujinshi: input.doujinshi };
    let fresh = input.fresh == Some(1);
    // Catalogue retries spend the remainder of the first pass, never a fresh timeout.
    let start = tokio::time::Instant::now();
    // An explicit retry for one family has no sibling results to hold up.
    // Allow that catalogue its existing 2s and 4s service backoffs.
    let budget = Duration::from_millis(if fresh && !all { 6800 } else { 4800 });
    // Leave time for the second lookup even if an unrelated catalogue stalls.
    let variants = presentation::doubled_letters(series.title);
    let recoverable = presentation::short_query(series.title) && series.title.len() >= 3;
    let initial_budget = if all && (!variants.is_empty() || recoverable) { budget / 2 } else { budget };
    let searches = families.iter().copied().map(|family| async move {
        let title = if family == FormatFamily::Book { text } else { series.title };
        let query = SearchQuery {
            categories,
            family,
            language: lang.map(str::to_owned),
            text: title.to_owned(),
            year,
            limit: 25,
        };
        service.metadata.search_for(&query, text, initial_budget, fresh).await
    });
    let mut records = Vec::new();
    let mut failed = None;
    let mut answered = false;
    for (family, result) in families.iter().copied().zip(join_all(searches).await) {
        match observe(family, result) {
            Ok(rows) => {
                answered = true;
                records.extend(rows);
            }
            Err(error) => failed = Some(error),
        }
    }
    if !answered && let Some(error) = failed {
        let error = ApiError::from(error);
        let ApiError::Refused(status, _) = error else { return Err(error) };
        return Ok((status, Json(json!({"error":error.to_string(),"works":[], "partial":true,
            "queriedFamilies":families,"failedFamilies":families,"partialFamilies":[],"unansweredFamilies":families}))));
    }
    // Only a complete, attested spelling can trigger a second search.
    // A compound may supply the witness when the rest was misspelled.
    let retry = |family, text: String| async move {
        let query = SearchQuery { categories, family, language: lang.map(str::to_owned), text, year, limit: 25 };
        service.metadata.search_page(&query, budget.saturating_sub(start.elapsed()), false).await
    };
    // A catalogue abbreviation is already a match. A speculative spelling
    // must not replace it before presentation can compare the whole cards.
    let mut abbreviated = records.iter().any(|r| {
        presentation::abbreviates(series.title, r)
            && r.cover_url.is_some()
            && !r.creators.is_empty()
            && !lang.is_some_and(|l| presentation::foreign_edition(r, l))
    });
    if !abbreviated && let Some(hint) = presentation::abbreviation_hint(&records, series.title, lang) {
        let lookups = families.iter().map(|&family| retry(family, hint.clone()));
        let mut matches = Vec::new();
        for (&family, result) in families.iter().zip(join_all(lookups).await) {
            if let Ok(rows) = observe(family, result) {
                matches.extend(rows.into_iter().filter(|r| {
                    title_key(&r.title) == title_key(&hint)
                        && presentation::abbreviates(series.title, r)
                        && !r.creators.is_empty()
                        && r.cover_url.is_some()
                        && !lang.is_some_and(|l| presentation::foreign_edition(r, l))
                }));
            }
        }
        // A complete wrapper is itself a credited edition. Keep its ID and
        // full listing when no catalogue supplies the bare series title.
        if matches.is_empty() {
            for row in &mut records {
                if let Some(title) = presentation::series_title(&row.title, series.title)
                    && !row.creators.is_empty() && row.cover_url.is_some()
                    && !lang.is_some_and(|l| presentation::foreign_edition(row, l))
                {
                    row.aliases.push(std::mem::replace(&mut row.title, title));
                    abbreviated = true;
                }
            }
        } else {
            records.extend(matches);
            abbreviated = true;
        }
    }
    let byline = records.iter().any(|r| presentation::matches_byline(series.title, r));
    let mut spelling = if abbreviated || byline {
        None
    } else {
        presentation::spelling(&records, series.title, lang)
    };
    // A partial title or a volume from another family cannot veto recovery.
    // Only promote a speculative lookup after a catalogue returns its full,
    // credited title. Keep the first pass intact if none does.
    let mut probed = false;
    if !abbreviated
        && spelling.is_none()
        && !variants.is_empty()
        // A confirmed byline is part of the search. Retrying a misspelled
        // author can replace the chosen edition in the catalogue cache.
        && !byline
    {
        let missing: Vec<_> = families
            .iter()
            .copied()
            .filter(|&family| {
                !records.iter().any(|r| r.family == family && presentation::title_witness(r, series.title, lang))
            })
            .collect();
        let mut witnesses = Vec::new();
        let probes: Vec<_> = variants.iter().flat_map(|v| missing.iter().map(move |&f| (f, v))).collect();
        let lookups = probes.iter().map(|&(family, variant)| retry(family, variant.clone()));
        for (&(family, variant), result) in probes.iter().zip(join_all(lookups).await) {
            if let Ok(rows) = observe(family, result) {
                witnesses.extend(rows.into_iter().filter(|row| presentation::title_witness(row, variant, lang)));
            }
        }
        // Preserve an independently attested literal title. Otherwise rank
        // the recovered run ahead of isolated store editions.
        if missing.len() == families.len()
            && let Some(winner) = witnesses.iter().max_by_key(|r| {
                (r.unit_count.is_some_and(|n| n > 1), r.cover_url.is_some(), r.evidence.popularity)
            })
        {
            spelling = Some(winner.title.clone());
            probed = true;
        }
        records.extend(witnesses);
    }
    if spelling.is_none()
        && !byline
        && families.contains(&FormatFamily::Book)
        && words(series.title).len() > 1
        && !records.iter().any(|r| words(&r.title).concat() == words(series.title).concat())
        && let Some(compound) =
            series.title.split_whitespace().find(|part| words(part).len() > 1 && *part != series.title)
        && let Ok(hints) = observe(FormatFamily::Book, retry(FormatFamily::Book, compound.to_owned()).await)
    {
        spelling = presentation::spelling(&hints, series.title, lang);
        records.extend(hints.into_iter().filter(|r| presentation::matches_byline(series.title, r)));
    }
    if !abbreviated
        && spelling.is_none()
        && families.contains(&FormatFamily::Book)
        && !records.iter().any(|r| r.family == FormatFamily::Book && presentation::title_witness(r, series.title, lang))
        && let Some(expression) = presentation::transpositions(series.title)
    {
        let q = SearchQuery {
            categories,
            family: FormatFamily::Book,
            text: expression,
            language: lang.map(str::to_owned),
            year,
            limit: 10,
        };
        let result = service.metadata.title_witnesses(&q, budget.saturating_sub(start.elapsed()), fresh).await;
        if let Ok(rows) = observe(FormatFamily::Book, result)
            && let Some(hint) = presentation::spelling(&rows, series.title, lang)
            && let Some(hit) = presentation::recovered_book(&rows, &records, series.title, &hint)
        {
            records.push(hit);
            spelling = Some(hint);
        }
    }
    let credit = records
        .iter()
        .filter(|row| row.family == FormatFamily::Book)
        .find_map(|row| presentation::credited_title(series.title, row))
        .map(str::to_owned);
    if !probed && let Some(hint) = spelling.as_ref().or(credit.as_ref()) {
        let targets: Vec<_> = families
            .iter()
            .copied()
            .filter(|f| {
                if credit.is_some() && spelling.is_none() {
                    return *f != FormatFamily::Book || !records.iter().any(|r| {
                        r.family == *f && title_key(&r.title) == title_key(hint) && r.cover_url.is_some()
                            && presentation::matches_byline(series.title, r)
                    });
                }
                *f == FormatFamily::Book
                    || !records
                        .iter()
                        .any(|r| r.family == *f && !r.creators.is_empty() && words(&r.title) == words(hint))
            })
            .collect();
        let retries = targets.iter().map(|&family| retry(family, hint.clone()));
        for (&family, result) in targets.iter().zip(join_all(retries).await) {
            if let Ok(rows) = observe(family, result) {
                records.extend(rows.into_iter().filter(|r| {
                    words(&r.title).concat() == words(hint).concat()
                        || title_key(&r.title) == title_key(hint)
                        || r.aliases.iter().any(|a| words(a).concat() == words(hint).concat())
                }));
            }
        }
    }
    if let Some(hint) = &spelling
        && words(series.title).len() == 1
        && !records.iter().any(|r| {
            words(&r.title) == words(hint)
                && (r.family != FormatFamily::Book
                    || presentation::recovered_book(std::slice::from_ref(r), &records, series.title, hint).is_some())
        })
    {
        spelling = None;
    }
    let mut seen = std::collections::HashSet::new();
    records.retain(|r| seen.insert((r.provider, r.external_id.clone())));
    let shelf = local(&app).await?;
    let mut works = vec![];
    let mut providers = std::collections::BTreeMap::new();
    let ranked_title = spelling.as_deref().unwrap_or(series.title);
    if all && year.is_none() && series.unit.is_none() {
        presentation::relevant(&mut records, ranked_title);
    }
    let mut groups = presentation::present(records, ranked_title, lang, year.map(i64::from), requested, series.unit);
    presentation::focus(&mut groups, ranked_title);
    if all && year.is_none() && series.unit.is_none() {
        presentation::refine(&mut groups, ranked_title);
    }
    let (mut cards, conflicts) = service.remember_batch(&groups).await?;
    let q = words(ranked_title).concat();
    let deadline = (tokio::time::Instant::now() + Duration::from_millis(1250)).min(start + Duration::from_millis(6000));
    const INLINE_COVERS: usize = 20;
    // Stored display tracks can include editions from an earlier unrestricted search.
    if let Some(lang) = lang {
        cards.retain_mut(|(_, saved)| {
            saved.rows.retain(|row| !presentation::foreign_edition(row, lang));
            !saved.rows.is_empty()
        });
    }
    cards.truncate(INLINE_COVERS);
    let artwork =
        join_all(cards.iter().map(|(key, saved)| super::covers::artwork(&app, key, &saved.rows, Some(deadline)))).await;
    for ((key, saved), art) in cards.into_iter().zip(artwork) {
        let group = saved.rows;
        let record = group
            .iter()
            .min_by_key(|r| {
                (
                    r.family != group[0].family,
                    series.unit.is_some_and(|u| r.unit_kind != Some(u)),
                    series.binding.is_some_and(|b| r.binding != Some(b)),
                    readwan_acquire::rules::discover::preference(r),
                )
            })
            .unwrap();
        let chosen = saved.ids.get(&(record.provider, record.external_id.clone()));
        let mut owned = saved.owned;
        for r in &group {
            providers.insert(r.provider, super::canonical::source(r));
            let identity = Identity { title: &r.title, creators: &r.creators, first_year: r.first_year };
            if !owned && !r.creators.is_empty() && !shelf.is_empty() {
                let publishers = match saved.ids.get(&(r.provider, r.external_id.clone())) {
                    Some(id) => service.store.publishers(id).await?,
                    None => publisher(r).map(str::to_owned).into_iter().collect(),
                };
                owned = shelf.iter().any(|b| b.matches(r.family, r.binding, identity, &publishers).is_some());
            }
        }
        let mut card = summary(record, &group, chosen.map(String::as_str), owned, saved.active);
        let run =
            group.iter().find(|r| r.family == record.family && r.unit_kind == Some(UnitKind::Issue)).unwrap_or(record);
        card["firstYear"] = json!(run.first_year);
        super::canonical::enrich(&mut card, &key, &group, art);
        card["sources"] = super::canonical::sources(std::iter::once(record).chain(&group));
        let mut tier = presentation::match_tier(run, &q, year.map(i64::from));
        if group.iter().any(|r| presentation::matches_byline(series.title, r)) {
            tier.1 = 0;
        } else if group.iter().any(|r| presentation::abbreviates(ranked_title, r)) {
            tier.1 = tier.1.min(1);
        }
        let original = groups.iter().map(|c| &c[0][0]).find(|book| {
            book.family == FormatFamily::Book
                && book.evidence.popularity > 1
                && book.first_year.zip(run.first_year).is_some_and(|(b, r)| b < r)
                && title_key(&book.title) == title_key(&run.title)
                && book.creators.first().is_some_and(|author| {
                    run.creators.iter().any(|credit| same_person(&words(author), &words(credit)))
                })
        });
        // The card shows a single credit. Surface the adaptation's own
        // contributor while preserving the complete catalogue credits.
        if matches!(run.family, FormatFamily::Manga | FormatFamily::Webtoon)
            && let Some(book) = original
            && let Some(i) = run.creators.iter().position(|name| {
                !book.creators.iter().any(|author| same_person(&words(author), &words(name)))
            })
        {
            let mut creators = run.creators.clone();
            creators[..=i].rotate_right(1);
            card["creators"] = json!(creators);
        }
        // Among covered peers, distinguish established works from isolated namesakes.
        let established = !run.creators.is_empty()
            && match run.family {
                FormatFamily::Comic => {
                    run.provider == Provider::AppleBooks && run.evidence.popularity > 1
                        || run.unit_kind == Some(UnitKind::Issue)
                            && group.iter().any(|r| r.unit_kind == Some(UnitKind::Volume))
                }
                // Open Library counts editions on the work itself. Splitting a
                // namesake across two records must not give it extra priority.
                FormatFamily::Book => group.iter().any(|r| {
                    r.evidence.popularity > 1 && (r.provider == Provider::OpenLibrary || group.len() > 1)
                        || r.provider == Provider::AppleBooks && r.evidence.popularity >= 100
                }),
                FormatFamily::Manga | FormatFamily::Webtoon => {
                    // A later adaptation may credit the original author. Its votes
                    // cannot displace the earlier, independently published work.
                    (run.evidence.popularity > 1
                        || run.unit_count.is_some_and(|n| n > 1)
                        || run.evidence.chapters.is_some_and(|n| n > 1))
                        && art != super::covers::Artwork::Missing
                        && original.is_none()
                }
            };
        let direct = presentation::numbered_series_stem(&record.title)
            .is_some_and(|(stem, _)| stem == title_key(ranked_title));
        works.push((tier, art, direct, established, card));
    }
    use super::covers::Artwork;
    // A title or alias must also match the requested year to displace a bare exact hit.
    let exact = |tier: &(bool, u8, bool)| !tier.0 && tier.1 <= 1 && !tier.2;
    works.sort_by_key(|(tier, art, _, established, _)| {
        let missing = *art == Artwork::Missing;
        (tier.2, missing, !(*established && exact(tier)), *tier)
    });
    // Apply the same fallback to the combined page and each format tab.
    // Never charge a reader's own work against the placeholder limit.
    let covered = works.iter().any(|(_, art, _, _, _)| *art != Artwork::Missing);
    // If several bare issue runs tie, keep the best match and the
    // newest alternative. An intervening reprint must not hide a reboot.
    if !covered && year.is_none() && series.unit.is_none()
        && let Some((_, _, _, _, first)) = works.first()
        && first["formatFamily"] == "comic"
        && let Some((index, _)) = works.iter().enumerate().skip(1)
            .filter(|(_, (tier, _, _, _, card))| exact(tier) && card["unitKind"] == "issue"
                && card["title"] == first["title"] && card["firstYear"].is_number())
            .max_by_key(|(_, (_, _, _, _, card))| card["firstYear"].as_i64())
    {
        works[1..=index].rotate_right(1);
    }
    let mut missing = 0;
    works.retain(|(tier, art, direct, _, card)| {
        if *art != Artwork::Missing || card["alreadyOwned"] == true || card["onTheWay"] == true {
            return true;
        }
        if !(exact(tier) || !covered && *direct) {
            return false;
        }
        missing += 1;
        missing <= 2
    });
    if all {
        works.truncate(12);
    }
    let works: Vec<_> = works.into_iter().map(|(_, _, _, _, card)| card).collect();
    let visible = |family: &FormatFamily| works.iter().any(|card| card["formatFamily"] == family.as_str());
    let unanswered_families: Vec<_> = outages.iter().copied().filter(|f| !visible(f)).collect();
    let mut failed_families = interrupted;
    failed_families.extend(outages);
    let partial_families: Vec<_> = failed_families.iter().copied().filter(visible).collect();
    let partial = conflicts || !failed_families.is_empty();
    Ok((StatusCode::OK, Json(
        json!({"works":works,"queriedFamilies":families,"failedFamilies":failed_families,"partialFamilies":partial_families,"unansweredFamilies":unanswered_families,"providers":providers.into_values().collect::<Vec<_>>(),"partial":partial}),
    )))
}

pub(super) async fn details(
    State(app): State<App>,
    Person(person): Person,
    Path((name, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let provider = *Provider::ALL.iter().find(|p| p.as_str() == name).ok_or(ApiError::NOT_FOUND)?;
    let (work, details) = app.acquire().adopt(&app, provider, &id).await?;
    Ok(Json(track(&app, &person, work, details, false).await?.0))
}

pub(super) async fn live_track(
    app: &App,
    person: &readwan_auth::Identity,
    row: &WorkRecord,
    deadline: tokio::time::Instant,
) -> Result<Option<(Value, WorkRecord)>> {
    let service = app.acquire();
    let fetch = service.metadata.fetch(row.provider, &row.external_id);
    let details = match tokio::time::timeout_at(deadline, fetch).await {
        Ok(Ok(details)) => details,
        Ok(Err(error @ MetadataError::Cache(_))) => return Err(ApiError::internal(error)),
        _ => return Ok(None),
    };
    // An interrupted book listing can trigger another provider read at adoption.
    let (work, details) = match service.adopt_details(app, details).await {
        Err(ApiError::Refused(axum::http::StatusCode::BAD_GATEWAY, _)) => return Ok(None),
        result => result?,
    };
    track(app, person, work, details, false).await.map(Some)
}

pub(super) async fn saved_track(
    app: &App,
    person: &readwan_auth::Identity,
    row: &WorkRecord,
    required: bool,
) -> Result<Option<(Value, WorkRecord)>> {
    let service = app.acquire();
    let guard = service.catalogue.lock().await;
    let id: Option<String> = sqlx::query_scalar(
        "SELECT coalesce(m.work_id,r.work_id) FROM canonical_members m
         LEFT JOIN work_external_refs r USING(provider,external_id)
         WHERE m.provider=? AND m.external_id=? AND NOT EXISTS
         (SELECT 1 FROM canonical_conflicts WHERE work_key=m.work_key)",
    )
    .bind(row.provider)
    .bind(&row.external_id)
    .fetch_optional(&service.db)
    .await?
    .ok_or_else(super::conflict)?;
    let mut record = row.clone();
    let work = if let Some(id) = id {
        let work = service.work(&id).await?;
        record.description = work.description.clone().or(record.description);
        record.first_year = work.first_year.or(record.first_year);
        record.cover_url = work.cover_url.clone().or(record.cover_url);
        if !work.creators.0.is_empty() {
            record.creators.clone_from(&work.creators.0);
        }
        work
    } else if required {
        // Partial search pages and expired caches may have only a canonical
        // member. Restore its attribution without caching an empty edition list.
        if service.store.cached_ref(row.provider, &row.external_id).await?.is_none() {
            service
                .store
                .cache_refs(&[NewRef {
                    provider: row.provider,
                    external_id: row.external_id.clone(),
                    attribution_url: row.attribution_url.clone(),
                    payload_json: serde_json::to_string(&(row, None::<()>, false))?,
                    has_editions: false,
                    ttl: Duration::from_secs(60),
                }])
                .await?;
        }
        service.store.link_work(row.provider, &row.external_id, &listing(row), &[]).await?
    } else {
        return Ok(None);
    };
    service.link_shelf(app, &work).await?;
    drop(guard);
    let details = WorkDetails { work: record, editions: vec![], partial: true };
    track(app, person, work, details, true).await.map(Some)
}

async fn track(
    app: &App,
    person: &readwan_auth::Identity,
    work: Work,
    details: WorkDetails,
    fallback: bool,
) -> Result<(Value, WorkRecord)> {
    let service = app.acquire();
    let detail_partial = details.partial;
    let observed = details.observed_latest();
    let record = details.work;
    let held = service.store.held(&work.id).await?;
    let active = service.store.on_the_way(&work.id).await?;
    let group = std::slice::from_ref(&record);
    let mut result = summary(&record, group, Some(&work.id), !held.is_empty(), !active.is_empty());
    let key = service.remember(group).await?;
    let artwork = super::covers::artwork(app, &key, group, None).await;
    super::canonical::enrich(&mut result, &key, group, artwork);
    result["description"] = json!(record.description);
    result["partial"] = json!(
        detail_partial || (record.family != FormatFamily::Book && record.latest_unit.is_some_and(|n| n > 10000.))
    );
    result["observedLatestUnit"] = json!(observed);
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
    if fallback && editions.is_empty() {
        let span = if record.provider == Provider::AppleBooks {
            apple_books::listed_span(&record)
        } else {
            Span::one(unit, 1.)
        };
        if let Some(span) = span {
            editions.push((
                span.start(),
                json!({
                    "kind": work.binding.unwrap_or_else(|| edition_kind(unit)), "span": span,
                    "attributionUrl": result["attributionUrl"],
                    "alreadyOwned": satisfied(&span, &held), "onTheWay": satisfied(&span, &active),
                }),
            ));
        }
    }
    // Some catalogues give just a count. Supply numbered choices without inventing release details.
    if details.editions.is_empty() && !detail_partial {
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
    fn numbered_editions_and_middle_initials_match_the_shelf_but_other_authors_do_not() {
        let book = Local {
            id: "seed".into(),
            title: "Calculus Made Easy, 2nd Edition".into(),
            creator: Some("Silvanus Phillips Thompson".into()),
            series: None,
            format: Format::Pdf,
        };
        for (title, creator, owned) in [
            ("Calculus Made Easy", "Silvanus Phillips Thompson", true),
            ("Calculus Made Easy", "Silvanus P. Thompson", true),
            ("Calculus Made Easy", "Silvanus Paul Thompson", false),
            ("Calculus Made Easy", "Silvanus A. Thompson", false),
            ("Calculus Made Easy", "Ken Blair", false),
            ("Calculus Made Easy, Vol. 2", "Silvanus Phillips Thompson", false),
            ("Calculus Made Easy: Exercises", "Silvanus Phillips Thompson", false),
        ] {
            let identity = Identity { title, creators: &[creator.into()], first_year: Some(1914) };
            assert_eq!(book.matches(FormatFamily::Book, None, identity, &[]).is_some(), owned, "{title} {creator}");
        }
    }

    #[test]
    fn legacy_edition_kinds_do_not_restrict_local_volume_matches() {
        let book = Local {
            id: "local".into(),
            title: "Absolute Batman Vol 3".into(),
            creator: Some("Scott Snyder".into()),
            series: Some("Absolute Batman".into()),
            format: Format::Comic,
        };
        let identity = Identity { title: "Absolute Batman", creators: book.creator.as_slice(), first_year: None };
        for binding in [None, Some(EditionKind::Volume), Some(EditionKind::SingleBook)] {
            let (kind, span) = book.matches(FormatFamily::Comic, binding, identity, &[]).unwrap();
            assert_eq!(kind, EditionKind::Volume);
            assert_eq!(span.start(), 3.);
        }
        assert!(book.matches(FormatFamily::Comic, Some(EditionKind::Hardcover), identity, &[]).is_none());
    }

    #[test]
    fn series_qualifiers_preserve_the_title_and_requested_unit() {
        use UnitKind::{Issue, Volume};
        let title = "Ultimate Spider-Man";
        for (suffix, unit) in [
            ("volumes", Some(Volume)),
            ("volume", Some(Volume)),
            ("vol 1", Some(Volume)),
            ("Vol. 02", Some(Volume)),
            ("Volume 4", Some(Volume)),
            ("TPB", Some(Volume)),
            ("Trade   Paperback", Some(Volume)),
            ("hardcover", Some(Volume)),
            ("HC", Some(Volume)),
            ("omnibus", Some(Volume)),
            ("issues", Some(Issue)),
            ("issue 25", Some(Issue)),
            ("issue #1", Some(Issue)),
        ] {
            let raw = format!("{title}  {suffix}");
            let binding = match suffix {
                "TPB" | "Trade   Paperback" => Some(EditionKind::Tpb),
                "hardcover" | "HC" => Some(EditionKind::Hardcover),
                "omnibus" => Some(EditionKind::Omnibus),
                _ => None,
            };
            assert_eq!(SeriesQuery::parse(&raw), SeriesQuery { title, unit, binding }, "{raw}");
        }
    }

    #[test]
    fn keep_titles_when_a_qualifier_is_internal_or_would_leave_nothing() {
        for title in [
            "Volume",
            "Vol 1",
            "trade paperback",
            "Action Comics",
            "Detective Comics",
            "A Comic",
            "The Book",
            "The Manga",
            "The Webtoon",
            "Webtoon",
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
            assert_eq!(SeriesQuery::parse(title), SeriesQuery { title, unit: None, binding: None });
        }
    }
}
