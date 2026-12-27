//! Grand Comics Database (CC BY-SA 4.0). The series already lists the issues
//! and their variant covers. Only a detail view needs a single extra lookup.

use std::{cmp::Reverse, sync::Arc, time::Duration};

use serde::{Deserialize, de::DeserializeOwned};
use url::Url;

use super::{
    Connection, Credit, EditionRecord, Limit, MetadataError, MetadataProvider, Result, SearchQuery,
    Secret, WorkDetails, WorkRecord, http::Api, numeric_id, plain_text, text, web_url,
};
use crate::{
    clock::{BoxFuture, Clock},
    rules::{containment::Span, title::key},
    types::{EditionKind, FormatFamily, Provider, UnitKind, WorkStatus},
};

const PROVIDER: Provider = Provider::Gcd;
const SITE: &str = "https://www.comics.org";

#[derive(Debug)]
pub struct Gcd {
    api: Api,
    credentials: Option<(Secret, Secret)>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SearchResponse {
    Page { results: Vec<Series> },
    List(Vec<Series>),
}

#[derive(Deserialize)]
struct Series {
    api_url: Option<String>,
    id: Option<u64>,
    name: String,
    year_began: Option<i64>,
    year_ended: Option<i64>,
    is_current: Option<bool>,
    language: Option<String>,
    publisher: Option<String>,
    publishing_format: Option<String>,
    binding: Option<String>,
    notes: Option<String>,
    issue_descriptors: Option<Vec<String>>,
    active_issues: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Issue {
    cover: Option<String>,
    indicia_publisher: Option<String>,
    isbn: Option<String>,
    on_sale_date: Option<String>,
    notes: Option<String>,
}

// Only take the numeric part. Even an issue link from a mirror must never
// redirect a request (or its credentials) away from the configured API.
fn resource_id(link: &str, resource: &str) -> Option<u64> {
    let path = link.split(['?', '#']).next()?.trim_end_matches('/');
    let (parent, id) = path.rsplit_once('/')?;
    (parent.rsplit('/').next()? == resource).then(|| id.parse().ok())?
}

fn publisher_name(id: u64) -> Option<&'static str> {
    Some(match id {
        54 => "DC Comics",
        78 => "Marvel",
        709 => "Image Comics",
        273 => "Dark Horse Comics",
        2651 => "IDW Publishing",
        630 => "Vertigo",
        5855 => "BOOM! Studios",
        109 => "Dynamite Entertainment",
        1729 => "Valiant",
        942 => "Oni Press",
        _ => return None,
    })
}

fn edition_kind(format: &str) -> EditionKind {
    if ["omnibus", "compendium", "absolute"]
        .iter()
        .any(|s| format.contains(s))
    {
        EditionKind::Omnibus
    } else if format.contains("hardcover") || format.contains("hardback") {
        EditionKind::Hardcover
    } else if [
        "trade paperback",
        "tpb",
        "collected edition",
        "graphic novel",
    ]
    .iter()
    .any(|s| format.contains(s))
    {
        EditionKind::Tpb
    } else {
        EditionKind::Issue
    }
}

struct Entry {
    span: Span,
    title: Option<String>,
    id: Option<u64>,
    variant: bool,
}

impl Entry {
    fn parse(unit: UnitKind, descriptor: &str, link: Option<&String>) -> Option<Self> {
        let (primary, variant) = match descriptor.split_once('[') {
            Some((primary, _)) => (primary, true),
            None => (descriptor, false),
        };
        let (number, title) = match primary.split_once(" - ") {
            Some((number, title)) => (number, text(Some(title.to_owned()))),
            None => (primary, None),
        };
        let number = match number.trim().split_once('/') {
            Some((n, d)) => f64::from(n.parse::<u32>().ok()?) / f64::from(d.parse::<u32>().ok()?),
            None => number.trim().parse().ok()?,
        };
        Some(Self {
            span: Span::one(unit, number)?,
            title,
            id: link.and_then(|s| resource_id(s, "issue")),
            variant,
        })
    }
}

struct Run {
    work: WorkRecord,
    kind: EditionKind,
    entries: Vec<Entry>,
    language: Option<String>,
    publisher_id: Option<u64>,
    normalized: String,
    promotion: bool,
}

impl Series {
    fn parse(self) -> Option<Run> {
        let id = self
            .id
            .or_else(|| resource_id(self.api_url.as_deref()?, "series"))?;
        let title = text(Some(self.name))?;
        let normalized = key(&title);
        let format = format!(
            "{} {}",
            self.publishing_format.unwrap_or_default(),
            self.binding.unwrap_or_default()
        )
        .to_lowercase();
        let kind = edition_kind(&format);
        let unit = if kind == EditionKind::Issue {
            UnitKind::Issue
        } else {
            UnitKind::Volume
        };
        let links = self.active_issues.unwrap_or_default();
        let mut entries: Vec<_> = self
            .issue_descriptors
            .unwrap_or_default()
            .iter()
            .enumerate()
            .filter_map(|(i, name)| Entry::parse(unit, name, links.get(i)))
            .collect();
        // Stable sorting keeps the earliest cover when every entry has a bracket.
        entries.sort_by(|a, b| {
            a.span
                .start()
                .total_cmp(&b.span.start())
                .then(a.variant.cmp(&b.variant))
        });
        entries.dedup_by_key(|e| e.span);
        let publisher_id = self
            .publisher
            .as_deref()
            .and_then(|s| resource_id(s, "publisher"));
        let status = match self.is_current {
            Some(true) => WorkStatus::Ongoing,
            Some(false) => WorkStatus::Completed,
            None if self.year_ended.is_some() => WorkStatus::Completed,
            None if format.contains("ongoing") => WorkStatus::Ongoing,
            None => WorkStatus::Unknown,
        };
        let work = WorkRecord {
            provider: PROVIDER,
            external_id: id.to_string(),
            family: FormatFamily::Comic,
            title,
            aliases: vec![],
            creators: vec![],
            status,
            first_year: self.year_began,
            series_volume: None,
            latest_unit: entries.last().map(|e| e.span.end()),
            publisher: publisher_id.and_then(publisher_name).map(str::to_owned),
            cover_url: None,
            description: self.notes.as_deref().and_then(plain_text),
            attribution_url: format!("{SITE}/series/{id}/"),
            credits: vec![Credit {
                name: "Grand Comics Database".into(),
                url: format!("{SITE}/"),
            }],
        };
        Some(Run {
            work,
            kind,
            entries,
            publisher_id,
            normalized,
            language: text(self.language).map(|s| s.to_ascii_lowercase()),
            promotion: [
                "promotional",
                "giveaway",
                "promo comic",
                "free comic book day",
            ]
            .iter()
            .any(|s| format.contains(s)),
        })
    }
}

impl Run {
    fn duplicates(&self, other: &Self) -> bool {
        self.work.external_id == other.work.external_id
            || (matches!(
                (self.kind, other.kind),
                (EditionKind::Tpb, EditionKind::Hardcover)
                    | (EditionKind::Hardcover, EditionKind::Tpb)
            ) && self.normalized == other.normalized
                && self.work.first_year == other.work.first_year
                && self.language == other.language
                && self.publisher_id == other.publisher_id
                && self.entries.iter().any(|e| {
                    other
                        .entries
                        .binary_search_by(|f| f.span.start().total_cmp(&e.span.start()))
                        .is_ok()
                }))
    }

    fn label(&mut self) {
        let label = match self.kind {
            EditionKind::Tpb => "Trade Paperback",
            EditionKind::Hardcover => "Hardcover",
            EditionKind::Omnibus => "Omnibus",
            _ => return,
        };
        self.work.publisher = Some(match &self.work.publisher {
            Some(name) => format!("{name} · {label}"),
            None => label.into(),
        });
    }

    fn details(mut self, issue: Option<Issue>) -> WorkDetails {
        let mut isbn = None;
        let mut date = None;
        if let Some(issue) = issue {
            self.work.cover_url = web_url(issue.cover);
            self.work.publisher = self
                .work
                .publisher
                .or_else(|| text(issue.indicia_publisher).filter(|name| !name.contains("://")));
            self.work.description = self
                .work
                .description
                .or_else(|| issue.notes.as_deref().and_then(plain_text));
            isbn = text(issue.isbn);
            date = text(issue.on_sale_date);
        }
        let publisher = self.work.publisher.clone();
        self.label();
        let editions = self
            .entries
            .into_iter()
            .map(|entry| EditionRecord {
                kind: self.kind,
                span: entry.span,
                title: entry.title,
                isbn: isbn.take(),
                release_date: date.take(),
                language: self.language.clone(),
                publisher: publisher.clone(),
                attribution_url: entry.id.map_or_else(
                    || self.work.attribution_url.clone(),
                    |id| format!("{SITE}/issue/{id}/"),
                ),
            })
            .collect();
        WorkDetails {
            work: self.work,
            editions,
        }
    }
}

impl Gcd {
    pub fn new(clock: Arc<dyn Clock>) -> Result<Self> {
        let base = Url::parse("https://www.comics.org/api").expect("a constant address");
        Self::at(Connection { base, clock })
    }

    pub fn at(connection: Connection) -> Result<Self> {
        let limits = [
            Limit::spaced(1, Duration::from_secs(1)),
            Limit {
                requests: 60,
                window: Duration::from_secs(3600),
                burst: 12,
            },
        ];
        let api = Api::new(PROVIDER, connection, Default::default(), &limits, &[])?;
        Ok(Self {
            api,
            credentials: None,
        })
    }

    pub fn with_basic_auth(mut self, username: Secret, password: Secret) -> Result<Self> {
        if username.expose().trim().is_empty()
            || username.expose().contains(':')
            || password.expose().trim().is_empty()
        {
            return Err(MetadataError::BadSettings(PROVIDER));
        }
        self.credentials = Some((username, password));
        Ok(self)
    }

    async fn get<T: DeserializeOwned>(&self, path: &[&str]) -> Result<T> {
        let mut request = self.api.get(path)?.query(&[("format", "json")]);
        if let Some((user, password)) = &self.credentials {
            request = request.basic_auth(user.expose(), Some(password.expose()));
        }
        self.api.json_once("gcd", request).await
    }

    async fn find(&self, query: &SearchQuery) -> Result<Vec<WorkRecord>> {
        let response = self.get(&["series", "name", query.text.trim(), ""]).await?;
        let series = match response {
            SearchResponse::Page { results } | SearchResponse::List(results) => results,
        };
        let title = key(&query.text);
        let mut runs: Vec<_> = series.into_iter().filter_map(Series::parse).collect();
        runs.sort_by_cached_key(|r| {
            (
                r.language.as_deref() != Some("en"),
                r.promotion,
                r.normalized != title,
                !r.normalized.starts_with(&title),
                Reverse(r.work.first_year),
                r.kind == EditionKind::Hardcover,
                Reverse(r.entries.len()),
                r.work.external_id.clone(),
            )
        });
        let mut selected = Vec::new();
        for run in runs {
            if selected.len() >= query.limit as usize {
                break;
            }
            if !selected.iter().any(|other| run.duplicates(other)) {
                selected.push(run);
            }
        }
        Ok(selected
            .into_iter()
            .map(|mut r| {
                r.label();
                r.work
            })
            .collect())
    }

    async fn details(&self, id: &str) -> Result<WorkDetails> {
        let id = numeric_id(PROVIDER, id)?.to_string();
        let series: Series = self.get(&["series", &id, ""]).await?;
        let run = series
            .parse()
            .filter(|r| r.work.external_id == id)
            .ok_or(MetadataError::Malformed(PROVIDER))?;
        let issue = match run.entries.first().and_then(|entry| entry.id) {
            Some(id) => self.get(&["issue", &id.to_string(), ""]).await.ok(),
            None => None,
        };
        Ok(run.details(issue))
    }
}

impl MetadataProvider for Gcd {
    fn provider(&self) -> Provider {
        PROVIDER
    }
    fn families(&self) -> &'static [FormatFamily] {
        &[FormatFamily::Comic]
    }
    fn search<'a>(&'a self, query: &'a SearchQuery) -> BoxFuture<'a, Result<Vec<WorkRecord>>> {
        Box::pin(self.find(query))
    }
    fn fetch<'a>(&'a self, external_id: &'a str) -> BoxFuture<'a, Result<WorkDetails>> {
        Box::pin(self.details(external_id))
    }
}
