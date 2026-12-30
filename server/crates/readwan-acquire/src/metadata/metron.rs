//! Metron: western comics, with the owner's own API token. 20 requests a minute and 5,000 a day.
//! A series here is one run, so the Batman that began in 1940 and the one from 2016 are two
//! records with their own years and volume numbers.

use std::time::Duration;

use reqwest::header::{AUTHORIZATION, HeaderMap};
use serde::Deserialize;
use url::Url;

use super::{
    Connection, Credit, EditionRecord, Limit, MAX_PAGES, MetadataError, MetadataProvider, Result,
    SearchQuery, Secret, WorkDetails, WorkRecord,
    http::{Api, bearer},
    numeric_id, text, web_url,
};
use crate::{
    clock::{BoxFuture, Clock},
    rules::containment::Span,
    types::{EditionKind, FormatFamily, Provider, UnitKind, WorkStatus},
};

const PROVIDER: Provider = Provider::Metron;
const SITE: &str = "https://metron.cloud";

#[derive(Debug)]
pub struct Metron(Api);

#[derive(Deserialize)]
struct Page<T> {
    next: Option<String>,
    count: Option<usize>,
    results: Vec<T>,
}

#[derive(Deserialize)]
struct Named {
    name: Option<String>,
}

/// A row in a list of series. Its name carries the year: "Batman (2016)".
#[derive(Deserialize)]
struct Row {
    gcd_id: Option<u64>,
    cv_id: Option<u64>,
    id: u64,
    series: Option<String>,
    series_type: Option<Named>,
    year_began: Option<i64>,
    volume: Option<i64>,
    issue_count: Option<u32>,
    publisher: Option<Named>,
}

#[derive(Deserialize)]
struct Source {
    source: Option<String>,
    url: Option<String>,
}

#[derive(Deserialize)]
struct Series {
    gcd_id: Option<u64>,
    cv_id: Option<u64>,
    id: u64,
    name: Option<String>,
    #[serde(default)]
    alt_names: Vec<String>,
    language: Option<String>,
    volume: Option<i64>,
    series_type: Option<Named>,
    status: Option<String>,
    publisher: Option<Named>,
    year_began: Option<i64>,
    desc: Option<String>,
    issue_count: Option<u32>,
    resource_url: Option<String>,
    #[serde(default)]
    attribution: Vec<Source>,
}

#[derive(Deserialize)]
struct Issue {
    id: u64,
    number: Option<String>,
    issue: Option<String>,
    cover_date: Option<String>,
    store_date: Option<String>,
    image: Option<String>,
}

/// What the numbers of a series count. A series of trade paperbacks counts books.
fn unit_of(series_type: Option<Named>) -> (EditionKind, Option<UnitKind>) {
    match series_type.and_then(|kind| text(kind.name)).as_deref() {
        Some("Trade Paperback" | "TPB") => (EditionKind::Tpb, Some(UnitKind::Volume)),
        Some("Omnibus") => (EditionKind::Omnibus, Some(UnitKind::Volume)),
        Some("Hardcover" | "Graphic Novel" | "HC") => {
            (EditionKind::Hardcover, Some(UnitKind::Volume))
        }
        Some("Single Issue" | "Ongoing Series" | "Limited Series" | "One-Shot") => {
            (EditionKind::Issue, Some(UnitKind::Issue))
        }
        _ => (EditionKind::Issue, None),
    }
}

impl Row {
    fn record(self) -> Option<WorkRecord> {
        let name = text(self.series)?;
        let (kind, unit_kind) = unit_of(self.series_type);
        let title = self
            .year_began
            .and_then(|year| name.strip_suffix(&format!(" ({year})")))
            .unwrap_or(&name);
        Some(WorkRecord {
            evidence: crate::rules::discover::Evidence {
                links: [
                    self.gcd_id.map(|n| (Provider::Gcd, n.to_string())),
                    self.cv_id.map(|n| (Provider::ComicVine, n.to_string())),
                ]
                .into_iter()
                .flatten()
                .collect(),
                ..Default::default()
            },
            provider: PROVIDER,
            external_id: self.id.to_string(),
            family: FormatFamily::Comic,
            title: title.to_owned(),
            aliases: vec![],
            creators: vec![],
            status: WorkStatus::Unknown,
            first_year: self.year_began,
            series_volume: self.volume,
            unit_kind,
            binding: Some(kind),
            unit_count: self.issue_count.map(|n| n as usize),
            latest_unit: None,
            publisher: self.publisher.and_then(|publisher| text(publisher.name)),
            cover_url: None,
            description: None,
            attribution_url: format!("{SITE}/series/{}/", self.id),
            credits: vec![],
        })
    }
}

impl Metron {
    pub fn new(token: &Secret, clock: std::sync::Arc<dyn Clock>) -> Result<Self> {
        let base = Url::parse("https://metron.cloud/api").expect("a constant address");
        Self::at(Connection { base, clock }, token)
    }

    pub fn at(connection: Connection, token: &Secret) -> Result<Self> {
        let headers = HeaderMap::from_iter([(AUTHORIZATION, bearer(PROVIDER, token)?)]);
        let limits = [
            Limit {
                requests: 20,
                window: Duration::from_secs(60),
                burst: 8,
            },
            Limit {
                requests: 5_000,
                window: Duration::from_secs(24 * 60 * 60),
                burst: 1_000,
            },
        ];
        Api::new(PROVIDER, connection, headers, &limits, &[]).map(Self)
    }

    async fn find(&self, q: &SearchQuery, budget: Duration) -> Result<(Vec<WorkRecord>, bool)> {
        super::paginate(
            PROVIDER,
            budget,
            |rows| rows.len() >= q.limit as usize,
            |link: String| async move {
                let params = super::continuation(PROVIDER, &link)?;
                let mut request = self
                    .0
                    .get(&["series", ""])?
                    .query(&[("q", &q.text)])
                    .query(&params);
                if let Some(year) = q.year {
                    request = request.query(&[("year_began", year)]);
                }
                let page: Page<Row> = self
                    .0
                    .search_json("series", request, !link.is_empty())
                    .await?;
                let next = super::next_cursor(&page.results, page.next);
                Ok((
                    page.results.into_iter().filter_map(Row::record).collect(),
                    next,
                ))
            },
        )
        .await
    }

    async fn details(&self, id: &str) -> Result<WorkDetails> {
        let id = numeric_id(PROVIDER, id)?.to_string();
        let series: Series = self
            .0
            .json("series", self.0.get(&["series", &id, ""])?)
            .await?;
        let (kind, unit_kind) = unit_of(series.series_type);
        let unit = unit_kind.unwrap_or(UnitKind::Issue);
        let publisher = series.publisher.and_then(|publisher| text(publisher.name));

        let mut complete = false;
        let mut issues: Vec<Issue> = Vec::new();
        for page in 1..=MAX_PAGES {
            let request = self
                .0
                .get(&["series", &id, "issue_list", ""])?
                .query(&[("page", page)]);
            let answer: Page<Issue> = self.0.json("series", request).await?;
            if answer.results.is_empty() {
                complete = true;
                break;
            }
            issues.extend(answer.results);
            if answer.next.is_none() {
                complete = answer.count.is_none_or(|count| issues.len() >= count);
                break;
            }
        }
        let cover_url = issues.iter().find_map(|issue| web_url(issue.image.clone()));
        let rows = issues.len();
        let mut editions: Vec<_> = issues
            .into_iter()
            // Numbers like "1.MU" have no place in an order.
            .filter_map(|issue| {
                Some(EditionRecord {
                    kind,
                    span: Span::one(unit, issue.number?.parse().ok()?)?,
                    title: text(issue.issue),
                    isbn: None,
                    language: text(series.language.clone()),
                    publisher: publisher.clone(),
                    release_date: text(issue.store_date).or(text(issue.cover_date)),
                    attribution_url: format!("{SITE}/issue/{}/", issue.id),
                })
            })
            .collect();
        complete &= rows == editions.len();
        let count = super::numbered_editions(
            &mut editions,
            complete,
            series.issue_count.map(|n| n as usize),
        );
        let highest = editions
            .iter()
            .map(|edition| edition.span.end())
            .reduce(f64::max);
        let page = format!("{SITE}/series/{}/", series.id);
        let work = WorkRecord {
            evidence: crate::rules::discover::Evidence {
                links: [
                    series.gcd_id.map(|n| (Provider::Gcd, n.to_string())),
                    series.cv_id.map(|n| (Provider::ComicVine, n.to_string())),
                ]
                .into_iter()
                .flatten()
                .collect(),
                ..Default::default()
            },
            provider: PROVIDER,
            external_id: id,
            family: FormatFamily::Comic,
            title: text(series.name).ok_or(MetadataError::Malformed(PROVIDER))?,
            aliases: series.alt_names,
            creators: vec![],
            status: match series.status.as_deref() {
                Some("Ongoing") => WorkStatus::Ongoing,
                Some("Completed" | "Cancelled") => WorkStatus::Completed,
                Some("Hiatus") => WorkStatus::Hiatus,
                _ => WorkStatus::Unknown,
            },
            first_year: series.year_began,
            series_volume: series.volume,
            unit_kind,
            binding: Some(kind),
            unit_count: count,
            latest_unit: highest.filter(|_| complete),
            publisher,
            cover_url,
            description: text(series.desc),
            attribution_url: web_url(series.resource_url)
                .filter(|url| url.starts_with(SITE))
                .unwrap_or(page),
            credits: series
                .attribution
                .into_iter()
                .filter_map(|source| {
                    Some(Credit {
                        name: text(source.source)?,
                        url: web_url(source.url)?,
                    })
                })
                .collect(),
        };
        Ok(WorkDetails {
            work,
            editions,
            partial: !complete,
        })
    }
}

impl MetadataProvider for Metron {
    fn provider(&self) -> Provider {
        PROVIDER
    }

    fn families(&self) -> &'static [FormatFamily] {
        &[FormatFamily::Comic]
    }

    fn page<'a>(
        &'a self,
        q: &'a SearchQuery,
        budget: Duration,
    ) -> BoxFuture<'a, Result<(Vec<WorkRecord>, bool)>> {
        Box::pin(self.find(q, budget))
    }

    fn fetch<'a>(&'a self, external_id: &'a str) -> BoxFuture<'a, Result<WorkDetails>> {
        Box::pin(self.details(external_id))
    }
}
