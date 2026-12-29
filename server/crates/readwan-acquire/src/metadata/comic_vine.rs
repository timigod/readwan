//! Comic Vine: western comics, with the owner's own key, for non-commercial use and with a link
//! on every page that shows its data. One request a second, and 200 an hour for each resource.
//! What Comic Vine calls a volume is a series: one run with its own start year.

use std::time::Duration;

use reqwest::{RequestBuilder, header::HeaderMap};
use serde::{Deserialize, de::DeserializeOwned};
use url::Url;

use super::{
    Connection, EditionRecord, Limit, MAX_PAGES, MetadataError, MetadataProvider, Result,
    SearchQuery, Secret, WorkDetails, WorkRecord, http::Api, numeric_id, plain_text, text, web_url,
    year_in,
};
use crate::{
    clock::{BoxFuture, Clock},
    rules::containment::Span,
    types::{EditionKind, FormatFamily, Provider, UnitKind, WorkStatus},
};

const PROVIDER: Provider = Provider::ComicVine;
const SITE: &str = "https://comicvine.gamespot.com";
const HOUR: Duration = Duration::from_secs(60 * 60);
/// The most a search returns.
const SEARCH_PAGE: u32 = 10;
const ISSUE_PAGE: usize = 100;
const VOLUME_FIELDS: &str =
    "id,name,aliases,start_year,publisher,image,site_detail_url,count_of_issues,description";

pub struct ComicVine {
    api: Api,
    key: Secret,
}

impl std::fmt::Debug for ComicVine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ComicVine")
            .field("key", &self.key)
            .finish_non_exhaustive()
    }
}

/// Everything comes with HTTP 200, and `status_code` says how it really went.
#[derive(Deserialize)]
struct Answer {
    status_code: i64,
    number_of_total_results: Option<usize>,
    #[serde(default)]
    results: serde_json::Value,
}

#[derive(Deserialize)]
struct Named {
    name: Option<String>,
}

#[derive(Deserialize)]
struct Image {
    super_url: Option<String>,
}

#[derive(Deserialize)]
struct Volume {
    id: u64,
    name: Option<String>,
    /// One name a line.
    aliases: Option<String>,
    start_year: Option<String>,
    publisher: Option<Named>,
    image: Option<Image>,
    site_detail_url: Option<String>,
    count_of_issues: Option<u32>,
    description: Option<String>,
}

#[derive(Deserialize)]
struct Issue {
    issue_number: Option<String>,
    name: Option<String>,
    cover_date: Option<String>,
    store_date: Option<String>,
    site_detail_url: Option<String>,
}

/// The page a record gives for itself, or at least the site it came from.
fn page_of(url: Option<String>) -> String {
    web_url(url)
        .filter(|url| url.starts_with(SITE))
        .unwrap_or_else(|| SITE.to_owned())
}

impl Volume {
    fn record(self) -> Option<WorkRecord> {
        Some(WorkRecord {
            evidence: Default::default(),
            provider: PROVIDER,
            external_id: self.id.to_string(),
            family: FormatFamily::Comic,
            title: text(self.name)?,
            aliases: self
                .aliases
                .iter()
                .flat_map(|names| names.lines())
                .filter_map(|n| text(Some(n.into())))
                .collect(),
            creators: vec![],
            status: WorkStatus::Unknown,
            first_year: self.start_year.as_deref().and_then(year_in),
            series_volume: None,
            unit_kind: Some(UnitKind::Issue),
            binding: Some(EditionKind::Issue),
            unit_count: self.count_of_issues.map(|n| n as usize),
            latest_unit: None,
            publisher: self.publisher.and_then(|publisher| text(publisher.name)),
            cover_url: web_url(self.image.and_then(|image| image.super_url)),
            description: self.description.as_deref().and_then(plain_text),
            attribution_url: page_of(self.site_detail_url),
            credits: vec![],
        })
    }
}

impl ComicVine {
    pub fn new(key: Secret, clock: std::sync::Arc<dyn Clock>) -> Result<Self> {
        let base = Url::parse(&format!("{SITE}/api")).expect("a constant address");
        Self::at(Connection { base, clock }, key)
    }

    pub fn at(connection: Connection, key: Secret) -> Result<Self> {
        if key.expose().trim().is_empty() {
            return Err(MetadataError::BadSettings(PROVIDER));
        }
        let limits = [Limit::spaced(1, Duration::from_secs(1))];
        let hourly = [Limit {
            requests: 200,
            window: HOUR,
            burst: 50,
        }];
        Ok(Self {
            api: Api::new(PROVIDER, connection, HeaderMap::new(), &limits, &hourly)?,
            key,
        })
    }

    async fn ask<T: DeserializeOwned>(
        &self,
        resource: &'static str,
        request: RequestBuilder,
    ) -> Result<(T, Option<usize>)> {
        self.ask_page(resource, request, false).await
    }

    async fn ask_page<T: DeserializeOwned>(
        &self,
        resource: &'static str,
        request: RequestBuilder,
        continuation: bool,
    ) -> Result<(T, Option<usize>)> {
        let request = request.query(&[("api_key", self.key.expose().trim()), ("format", "json")]);
        let answer: Answer = self
            .api
            .search_json(resource, request, continuation)
            .await?;
        match answer.status_code {
            1 => serde_json::from_value(answer.results)
                .map(|results| (results, answer.number_of_total_results))
                .map_err(|_| MetadataError::Malformed(PROVIDER)),
            100 => Err(MetadataError::Refused(PROVIDER)),
            101 => Err(MetadataError::NotFound(PROVIDER)),
            // Not in the documentation: the hourly allowance is used up.
            107 => Err(self.api.close_for(HOUR)),
            _ => Err(MetadataError::Malformed(PROVIDER)),
        }
    }

    async fn find(&self, q: &SearchQuery, budget: Duration) -> Result<(Vec<WorkRecord>, bool)> {
        super::paginate(
            PROVIDER,
            budget,
            |rows| rows.len() >= q.limit as usize,
            |page: super::PageNumber| async move {
                let request = self.api.get(&["search", ""])?.query(&[
                    ("resources", "volume"),
                    ("query", &q.text),
                    ("limit", &SEARCH_PAGE.to_string()),
                    ("field_list", VOLUME_FIELDS),
                    ("page", &(page.index + 1).to_string()),
                ]);
                let (volumes, total) = self
                    .ask_page::<Vec<Volume>>("search", request, page.index > 0)
                    .await?;
                let n = volumes.len();
                let more = total.is_some_and(|count| count > page.offset + n);
                Ok((
                    volumes.into_iter().filter_map(Volume::record).collect(),
                    page.next(n, more),
                ))
            },
        )
        .await
    }

    async fn details(&self, id: &str) -> Result<WorkDetails> {
        let id = numeric_id(PROVIDER, id)?;
        let request = self
            .api
            .get(&["volume", &format!("4050-{id}"), ""])?
            .query(&[("field_list", VOLUME_FIELDS)]);
        let (volume, _) = self.ask::<Volume>("volume", request).await?;
        let mut work = volume.record().ok_or(MetadataError::Malformed(PROVIDER))?;

        let mut complete = false;
        let mut issues: Vec<Issue> = Vec::new();
        for _ in 0..MAX_PAGES {
            let request = self.api.get(&["issues", ""])?.query(&[
                ("filter", format!("volume:{id}")),
                ("sort", "cover_date:asc".into()),
                ("limit", ISSUE_PAGE.to_string()),
                ("offset", issues.len().to_string()),
                (
                    "field_list",
                    "issue_number,name,cover_date,store_date,site_detail_url".into(),
                ),
            ]);
            let (page, total) = self.ask::<Vec<Issue>>("issues", request).await?;
            let size = page.len();
            issues.extend(page);
            complete = total.map_or(size < ISSUE_PAGE, |total| issues.len() >= total);
            if complete || size == 0 {
                break;
            }
        }
        let rows = issues.len();
        let mut editions: Vec<_> = issues
            .into_iter()
            .filter_map(|issue| {
                Some(EditionRecord {
                    kind: EditionKind::Issue,
                    span: Span::one(UnitKind::Issue, issue.issue_number?.parse().ok()?)?,
                    title: text(issue.name),
                    isbn: None,
                    language: None,
                    publisher: work.publisher.clone(),
                    release_date: text(issue.store_date).or(text(issue.cover_date)),
                    attribution_url: page_of(issue.site_detail_url),
                })
            })
            .collect();
        complete &= rows == editions.len();
        work.unit_count = super::numbered_editions(&mut editions, complete, work.unit_count);
        work.latest_unit = if complete {
            editions.last().map(|e| e.span.end())
        } else {
            None
        };
        Ok(WorkDetails {
            work,
            editions,
            partial: !complete,
        })
    }
}

impl MetadataProvider for ComicVine {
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
