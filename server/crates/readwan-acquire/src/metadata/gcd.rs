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

pub struct Gcd {
    details: super::Pacer,
    api: Api,
    credentials: Option<(Secret, Secret)>,
}

impl std::fmt::Debug for Gcd {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Gcd").finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SearchResponse {
    Page {
        results: Vec<Series>,
        next: Option<String>,
    },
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
    country: Option<String>,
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
    } else if format.contains("hardcover")
        || format.contains("hardback")
        || format.contains("hard cover")
    {
        EditionKind::Hardcover
    } else if [
        "paperback",
        "softcover",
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
        let descriptor = if descriptor.starts_with('[') {
            descriptor.replacen('[', "", 1).replacen(']', "", 1)
        } else {
            descriptor.to_owned()
        };
        let descriptor = descriptor.as_str();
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
    normalized: String,
    promotion: bool,
    partial: bool,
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
        let descriptors = self.issue_descriptors.unwrap_or_default();
        let specials = descriptors
            .iter()
            .filter(|s| Entry::parse(unit, s, None).is_none())
            .cloned()
            .collect();
        let partial = links.len() > descriptors.len();
        let aligned = descriptors.len() == links.len();
        let mut entries: Vec<_> = descriptors
            .iter()
            .enumerate()
            .filter_map(|(i, name)| Entry::parse(unit, name, links.get(i).filter(|_| aligned)))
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
            evidence: crate::rules::discover::Evidence {
                language: self.language.as_ref().map(|s| s.to_ascii_lowercase()),
                country: self.country,
                publisher_id,
                specials,
                labels: entries.iter().filter_map(|e| e.title.clone()).collect(),
                ..Default::default()
            },
            provider: PROVIDER,
            external_id: id.to_string(),
            family: FormatFamily::Comic,
            title,
            aliases: vec![],
            creators: vec![],
            status,
            first_year: self.year_began,
            series_volume: None,
            unit_kind: Some(unit),
            binding: Some(kind),
            unit_count: (!entries.is_empty()).then_some(entries.len()),
            latest_unit: entries.last().filter(|_| !partial).map(|e| e.span.end()),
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
            normalized,
            partial,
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
            || (self.kind != EditionKind::Issue
                && self.kind == other.kind
                && self.normalized == other.normalized
                && self.work.first_year == other.work.first_year
                && self.work.evidence == other.work.evidence
                && !self.entries.is_empty()
                && self
                    .entries
                    .iter()
                    .map(|e| e.span)
                    .eq(other.entries.iter().map(|e| e.span)))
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
            if self.kind != EditionKind::Issue
                && let Some(notes) = issue.notes.as_deref()
                && let Some((year, issues)) = super::super::rules::discover::collection_note(
                    notes,
                    &self.work.title,
                    self.work.publisher.as_deref(),
                )
            {
                self.work.evidence.source_year = Some(year);
                self.work.evidence.first_contents = vec![issues];
            }
            isbn = text(issue.isbn);
            self.work.evidence.isbns.extend(isbn.clone());
            date = text(issue.on_sale_date);
        }
        let publisher = self.work.publisher.clone();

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
            // Unnumbered specials remain in the evidence even when there is no numeric span.
            partial: self.partial,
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
        // A cover can cost two detail requests per card. Keep their old
        // allowance separate so they cannot drain a whole typing session.
        let hourly = Limit {
            requests: 100,
            window: Duration::from_secs(3600),
            burst: 25,
        };
        let details = super::Pacer::new(connection.clock.clone(), Duration::ZERO, &[hourly]);
        let limits = [
            Limit {
                requests: 3,
                window: Duration::from_secs(1),
                burst: 2,
            },
            // Still at most 100 in any hour (60 upfront + 40 refills).
            Limit {
                burst: 60,
                ..hourly
            },
        ];
        let api = Api::new(PROVIDER, connection, Default::default(), &limits, &[])?;
        Ok(Self {
            details,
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
        self.details
            .turn()
            .await
            .map_err(|retry_after| MetadataError::Busy {
                provider: PROVIDER,
                retry_after,
            })?;
        let mut request = self.api.get(path)?.query(&[("format", "json")]);
        if let Some((user, password)) = &self.credentials {
            request = request.basic_auth(user.expose(), Some(password.expose()));
        }
        self.api.json_once("gcd", request).await
    }

    async fn find(&self, query: &SearchQuery, budget: Duration) -> Result<(Vec<WorkRecord>, bool)> {
        let name = query.text.trim();
        let (mut runs, partial) = super::paginate(
            PROVIDER,
            budget,
            |runs: &[Run]| {
                // Only usable, distinct runs fill this window. A page of foreign
                // translations must not hide the requested language on the next page.
                let mut selected: Vec<&Run> = vec![];
                for run in runs {
                    if query
                        .language
                        .as_deref()
                        .is_none_or(|l| run.language.as_deref().is_none_or(|lang| lang == l))
                        && !selected.iter().any(|prior| run.duplicates(prior))
                    {
                        selected.push(run);
                        if selected.len() >= query.limit as usize {
                            return true;
                        }
                    }
                }
                false
            },
            |link: String| async move {
                let params = super::continuation(PROVIDER, &link)?;
                let mut request = if let Some(year) = query.year {
                    self.api
                        .get(&["series", "name", name, "year", &year.to_string(), ""])?
                } else {
                    self.api.get(&["series", "name", name, ""])?
                }
                .query(&[("format", "json")])
                .query(&params);
                if let Some((user, password)) = &self.credentials {
                    request = request.basic_auth(user.expose(), Some(password.expose()));
                }
                let (series, next) = match self
                    .api
                    .search_json("gcd", request, !link.is_empty())
                    .await?
                {
                    SearchResponse::Page { results, next } => (results, next),
                    SearchResponse::List(results) => (results, None),
                };
                let next = super::next_cursor(&series, next);
                let runs = series
                    .into_iter()
                    .filter(|s| {
                        query
                            .year
                            .is_none_or(|y| s.year_began == Some(i64::from(y)))
                    })
                    .filter_map(Series::parse)
                    .collect();
                Ok((runs, next))
            },
        )
        .await?;
        let title = key(&query.text);
        runs.sort_by_cached_key(|r| {
            (
                query
                    .language
                    .as_deref()
                    .is_some_and(|l| r.language.as_deref() != Some(l)),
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
        Ok((selected.into_iter().map(|r| r.work).collect(), partial))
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

#[cfg(test)]
mod golden {
    use super::*;
    #[test]
    fn descriptors_071_to_077() {
        let parse = |items: Vec<String>| {
            serde_json::from_value::<Series>(serde_json::json!({"name":"Absolute Batman","id":216143,"issue_descriptors":items,"active_issues":["/issue/7/"]})).unwrap().parse().unwrap()
        };
        let run = parse(
            (0..301)
                .map(|n| format!("{} [variant {n}]", n % 25 + 1))
                .collect(),
        );
        assert_eq!(run.work.unit_count, Some(25));
        let list = |s: &str| parse(s.split(',').map(String::from).collect());
        assert_eq!(list("[1],1 [variant],1").entries.len(), 1);
        assert_eq!(list("0").entries[0].span.start(), 0.);
        assert_eq!(list("1/2").entries[0].span.start(), 0.5);
        let run = list("1,3,Special");
        assert_eq!(run.work.latest_unit, Some(3.));
        assert_eq!(run.work.unit_count, Some(2));
        assert_eq!(run.work.evidence.specials, ["Special"]);
        assert!(run.entries.iter().all(|e| e.id.is_none()));
    }
}
