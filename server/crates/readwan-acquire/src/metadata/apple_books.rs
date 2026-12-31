//! One ebook search supplies both print families. Each store ID still identifies
//! a specific edition, even when the display title is the series name.
use super::{
    Connection, EditionRecord, Limit, MetadataError, MetadataProvider, Result, SearchQuery,
    WorkDetails, WorkRecord, http::Api, numeric_id, plain_text, year_in,
};
use crate::{
    clock::BoxFuture,
    rules::{
        containment::Span,
        discover::{Evidence, presentation::numbered_title},
        title::{key, words},
    },
    types::{EditionKind, FormatFamily, Provider, UnitKind, WorkStatus},
};
use serde::Deserialize;
use std::time::Duration;

const SOURCE: Provider = Provider::AppleBooks;
pub struct AppleBooks(Api);

#[derive(Deserialize)]
struct Response {
    results: Vec<serde_json::Value>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Listing {
    kind: String,
    track_id: u64,
    track_name: String,
    artist_name: String,
    genre_ids: Vec<String>,
    genres: Vec<String>,
    artwork_url100: String,
    release_date: String,
    description: String,
    user_rating_count: usize,
    track_explicitness: String,
}

impl Listing {
    fn details(self) -> Option<WorkDetails> {
        let name = self.track_name.trim();
        if self.kind != "ebook"
            || self.track_id == 0
            || name.is_empty()
            || self.genre_ids.iter().any(|id| id == "10016")
            || self.genres.iter().any(|g| g == "Manga")
        {
            return None;
        }
        let comic = self
            .genre_ids
            .iter()
            .any(|id| matches!(id.as_str(), "9026" | "10015"));
        let family = if comic {
            FormatFamily::Comic
        } else {
            FormatFamily::Book
        };
        let (mut title, mut unit, mut number) = (name, UnitKind::Book, 1);
        let mut run_year = None;
        if comic {
            unit = UnitKind::Volume;
            if let Some((base, n)) = name.rsplit_once('#')
                && let Ok(n) = n.trim().parse::<u16>()
            {
                title = base.trim_end();
                unit = UnitKind::Issue;
                number = n;
                if let Some((base, range)) =
                    title.strip_suffix(')').and_then(|s| s.rsplit_once('('))
                    && let Some(year) = year_in(range)
                    && range.chars().all(|c| {
                        c.is_ascii_digit() || matches!(c, '-' | ' ' | '\u{2013}' | '\u{2014}')
                    })
                {
                    run_year = Some(year);
                    title = base.trim_end();
                }
            } else if let Some((base, n)) = numbered_title(name) {
                title = base;
                number = n;
            }
        }
        let kind = match unit {
            UnitKind::Issue => EditionKind::Issue,
            UnitKind::Volume => EditionKind::Volume,
            _ => EditionKind::SingleBook,
        };
        if key(title).is_empty() {
            return None;
        }
        let attribution_url = format!("https://books.apple.com/us/book/id{}", self.track_id);
        let cover_url = self
            .artwork_url100
            .strip_suffix("/100x100bb.jpg")
            .map(|prefix| format!("{prefix}/600x600bb.jpg"));
        let creators = self
            .artist_name
            .split([',', '&'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        let date = year_in(&self.release_date);
        let work = WorkRecord {
            evidence: Evidence {
                popularity: self.user_rating_count,
                source_year: run_year,
                ..Default::default()
            },
            provider: SOURCE,
            external_id: self.track_id.to_string(),
            family,
            title: title.into(),
            creators,
            aliases: (title != name)
                .then(|| name.to_owned())
                .into_iter()
                .collect(),
            status: if comic {
                WorkStatus::Unknown
            } else {
                WorkStatus::Completed
            },
            first_year: run_year.or(date),
            series_volume: None,
            unit_kind: Some(unit),
            // Book and volume describe the edition, not a physical binding.
            binding: (unit == UnitKind::Issue).then_some(EditionKind::Issue),
            latest_unit: None,
            unit_count: None,
            publisher: None,
            cover_url,
            description: plain_text(&self.description),
            attribution_url: attribution_url.clone(),
            credits: vec![],
        };
        let edition = EditionRecord {
            kind,
            span: Span::one(unit, number.into())?,
            title: Some(name.to_owned()),
            isbn: None,
            language: None,
            publisher: None,
            release_date: date.map(|_| self.release_date),
            attribution_url,
        };
        Some(WorkDetails {
            work,
            editions: vec![edition],
            partial: false,
        })
    }
}

/// The original track name survives in the search record even after grouping.
pub fn listed_span(record: &WorkRecord) -> Option<Span> {
    let unit = record.unit_kind?;
    let name = record.aliases.first().unwrap_or(&record.title);
    let number = match unit {
        UnitKind::Issue => name.rsplit_once('#')?.1.trim().parse::<u16>().ok()?,
        UnitKind::Volume => numbered_title(name).map_or(1, |(_, n)| n),
        UnitKind::Book => 1,
        UnitKind::Chapter => return None,
    };
    Span::one(unit, number.into())
}

impl AppleBooks {
    pub fn at(connection: Connection) -> Result<Self> {
        Api::new(
            SOURCE,
            connection,
            Default::default(),
            &[Limit {
                requests: 20,
                window: Duration::from_secs(60),
                burst: 3,
            }],
            &[],
        )
        .map(Self)
    }
}
impl MetadataProvider for AppleBooks {
    fn provider(&self) -> Provider {
        SOURCE
    }
    fn families(&self) -> &'static [FormatFamily] {
        &[FormatFamily::Book, FormatFamily::Comic]
    }
    fn page<'a>(
        &'a self,
        q: &'a SearchQuery,
        _: Duration,
    ) -> BoxFuture<'a, Result<(Vec<WorkRecord>, bool)>> {
        Box::pin(async move {
            let req = self.0.get(&["search"])?.query(&[
                ("media", "ebook"),
                ("country", "us"),
                ("limit", "100"),
                ("term", q.text.as_str()),
            ]);
            let data: Response = self.0.json("search", req).await?;
            let mut hits: Vec<_> = data
                .results
                .into_iter()
                .filter_map(|item| serde_json::from_value::<Listing>(item).ok())
                .filter(|item| q.categories.adult || item.track_explicitness != "explicit")
                .filter_map(Listing::details)
                .collect();
            // The first issue is a better representative than a recent release.
            // Keep the original track for deliberate numbered searches.
            let query = words(&q.text);
            hits.sort_by_cached_key(|d| {
                let e = &d.editions[0];
                (
                    e.title.as_deref().is_none_or(|s| words(s) != query),
                    e.span.start() != 1.,
                    d.work.cover_url.is_none(),
                )
            });
            let mut seen = std::collections::HashSet::new();
            let mut first_issues = std::collections::HashSet::new();
            let rows = hits
                .into_iter()
                .filter(|d| {
                    let r = &d.work;
                    if q.year.is_some()
                        || r.unit_kind != Some(UnitKind::Issue)
                        || r.creators.is_empty()
                    {
                        return true;
                    }
                    let series = (key(&r.title), key(&r.creators[0]));
                    let e = &d.editions[0];
                    if e.span.start() == 1. {
                        first_issues.insert(series);
                        true
                    } else {
                        !first_issues.contains(&series)
                            || e.title.as_deref().is_some_and(|t| words(t) == query)
                    }
                })
                .map(|d| {
                    let mut row = d.work;
                    // The search cache treats an untyped comic as a legacy issue run.
                    // Retain the track discriminator until the edition is looked up.
                    if row.unit_kind == Some(UnitKind::Volume) {
                        row.binding = Some(EditionKind::Volume);
                    }
                    row
                })
                .filter(|r| {
                    let Some(lead) = r.creators.first() else {
                        return true;
                    };
                    seen.insert((
                        r.family,
                        key(&r.title),
                        key(lead),
                        r.unit_kind,
                        r.evidence.source_year,
                    ))
                })
                .collect();
            Ok((rows, false))
        })
    }
    fn fetch<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<WorkDetails>> {
        Box::pin(async move {
            let n = numeric_id(SOURCE, id)?;
            let data: Response = self
                .0
                .json("lookup", self.0.get(&["lookup"])?.query(&[("id", n)]))
                .await?;
            data.results
                .into_iter()
                .filter_map(|v| serde_json::from_value::<Listing>(v).ok())
                .find(|v| v.track_id == n)
                .and_then(Listing::details)
                .ok_or(MetadataError::NotFound(SOURCE))
        })
    }
}
