//! Catalogue records from the services that keep them.
//!
//! Each provider sits behind [`MetadataProvider`]. [`MetadataRouter`] picks the ones that know a
//! format, remembers what they said, and copes with the ones nobody has a key for. Every record
//! carries a link to the page it came from, and that link is shown wherever the record is.

pub mod anilist;
pub mod comic_vine;
mod display;
pub mod gcd;
pub mod hardcover;
pub(crate) mod http;
pub mod mangaupdates;
pub mod metron;
pub mod open_library;
mod pacer;
mod router;

use std::{sync::Arc, time::Duration};

use serde::{Deserialize, Serialize};
use url::Url;

pub use pacer::{Limit, Pacer};
pub use router::{MetadataRouter, Search};

use crate::{
    clock::{BoxFuture, Clock},
    rules::{containment::Span, title::words},
    types::{EditionKind, FormatFamily, Provider, UnitKind, WorkStatus},
};

pub type Result<T> = std::result::Result<T, MetadataError>;

/// Why a provider gave no answer. None of these ever holds a key, an address or anything the
/// provider wrote.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum MetadataError {
    #[error("no metadata source is set up for {}", .0.as_str())]
    NotConfigured(FormatFamily),
    #[error("{} has no such record", .0.as_str())]
    NotFound(Provider),
    #[error("{} did not accept the credentials", .0.as_str())]
    Refused(Provider),
    /// It asked us to wait longer than a person would.
    #[error("{} is busy, try again in {} s", .provider.as_str(), .retry_after.as_secs())]
    Busy {
        provider: Provider,
        retry_after: Duration,
    },
    #[error("{} could not be reached", .0.as_str())]
    Unreachable(Provider),
    #[error("{} answered with HTTP {status}", .provider.as_str())]
    Status { provider: Provider, status: u16 },
    #[error("{} sent something unreadable", .0.as_str())]
    Malformed(Provider),
    #[error("the {} settings are not usable", .0.as_str())]
    BadSettings(Provider),
    #[error("the metadata cache failed: {0}")]
    Cache(String),
}

/// A key or token. It prints as `[redacted]`, so it cannot reach a log by way of `Debug`.
#[derive(Clone)]
pub struct Secret(String);

impl Secret {
    pub fn new(secret: impl Into<String>) -> Self {
        Self(secret.into())
    }

    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[redacted]")
    }
}

/// How to reach a provider. Only tests change the address or the clock.
#[derive(Clone)]
pub struct Connection {
    pub base: Url,
    pub clock: Arc<dyn Clock>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchQuery {
    pub language: Option<String>,
    pub family: FormatFamily,
    pub text: String,
    /// The year a series began, to tell namesakes apart.
    pub year: Option<u16>,
    pub limit: u32,
}

// These are catalogue categories, never inferred from a title or synopsis.
#[derive(Clone, Copy)]
struct SearchCategories {
    adult: bool,
    doujinshi: bool,
}

impl SearchCategories {
    fn requested(query: &SearchQuery) -> Self {
        let terms = words(&query.text);
        Self {
            adult: terms
                .iter()
                .any(|s| matches!(s.as_str(), "adult" | "hentai")),
            doujinshi: terms.iter().any(|s| s == "doujinshi"),
        }
    }

    fn allows(self, category: &str) -> bool {
        match category.to_ascii_lowercase().as_str() {
            "adult" | "hentai" => self.adult,
            "doujinshi" => self.doujinshi,
            _ => true,
        }
    }
}

/// A work as a provider describes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkRecord {
    #[serde(default)]
    pub evidence: crate::rules::discover::Evidence,
    pub provider: Provider,
    pub external_id: String,
    pub family: FormatFamily,
    pub title: String,
    pub aliases: Vec<String>,
    pub creators: Vec<String>,
    pub status: WorkStatus,
    pub first_year: Option<i64>,
    pub series_volume: Option<i64>,
    /// What the series numbers count, when the catalogue says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit_kind: Option<UnitKind>,
    /// The binding of a comic run, including collections without numbered editions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding: Option<EditionKind>,
    /// The highest number that is out.
    pub latest_unit: Option<f64>,
    /// Distinct releases, which need not start at one or have consecutive numbers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit_count: Option<usize>,
    pub publisher: Option<String>,
    pub cover_url: Option<String>,
    pub description: Option<String>,
    /// The page on the provider's site. Shown wherever the record is.
    pub attribution_url: String,
    /// Whose words the provider itself built on. They are credited too.
    pub credits: Vec<Credit>,
}

// Keep the canonical title unchanged. The full title is already part of
// search identity and survives both the provider and canonical caches.
fn full_title(title: &str, subtitle: Option<String>) -> Option<String> {
    let subtitle = text(subtitle)?;
    let suffix = words(&subtitle);
    (!suffix.is_empty() && !words(title).ends_with(&suffix)).then(|| format!("{title}: {subtitle}"))
}

impl WorkRecord {
    /// Book catalogues preserve the full title as an alias of the short title.
    pub fn subtitle(&self) -> Option<&str> {
        if self.family != FormatFamily::Book {
            return None;
        }
        let title = words(&self.title);
        let key = title.concat();
        self.aliases.iter().find_map(|alias| {
            let suffix = Self::title_suffix(alias, &key)?.trim();
            let parts = words(suffix);
            (!parts.is_empty() && !title.ends_with(&parts)).then_some(suffix)
        })
    }

    /// A bare lead can use a matching book's subtitle, never a serial's print label.
    pub fn card_subtitle<'a>(&'a self, members: &'a [Self]) -> Option<&'a str> {
        if self.family != FormatFamily::Book {
            return None;
        }
        self.subtitle().or_else(|| {
            let title = words(&self.title);
            members
                .iter()
                .filter(|member| member.provider != self.provider && words(&member.title) == title)
                .find_map(Self::subtitle)
        })
    }

    pub(crate) fn title_suffix<'a>(full: &'a str, key: &str) -> Option<&'a str> {
        full.match_indices([';', ':']).find_map(|(i, _)| {
            (!key.is_empty() && words(&full[..i]).concat() == key).then_some(&full[i + 1..])
        })
    }

    /// Apply the same display conventions to fresh listings and saved records.
    pub fn clean_display(&mut self) {
        self.title = display::title(&self.title);
        for alias in &mut self.aliases {
            *alias = display::title(alias);
        }
        display::creators(&mut self.creators);
    }

    /// A detail page can list fewer printings than the search index.
    pub fn include_isbns<'a>(&mut self, numbers: impl IntoIterator<Item = &'a String>) {
        let mut seen: std::collections::HashSet<_> = self.evidence.isbns.iter().collect();
        let extra: Vec<_> = numbers
            .into_iter()
            .filter(|n| seen.insert(n))
            .cloned()
            .collect();
        self.evidence.isbns.extend(extra);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Credit {
    pub name: String,
    pub url: String,
}

/// A release of a work as a provider describes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EditionRecord {
    pub kind: EditionKind,
    pub span: Span,
    pub title: Option<String>,
    pub isbn: Option<String>,
    /// Two-letter code where there is one.
    pub language: Option<String>,
    pub publisher: Option<String>,
    pub release_date: Option<String>,
    pub attribution_url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkDetails {
    pub work: WorkRecord,
    pub editions: Vec<EditionRecord>,
    #[serde(default)]
    pub partial: bool,
}

impl WorkDetails {
    pub fn observed_latest(&self) -> Option<f64> {
        self.editions.iter().map(|e| e.span.end()).reduce(f64::max)
    }
}

/// A series can start at zero, skip numbers and have several covers for one issue.
fn numbered_editions(
    editions: &mut Vec<EditionRecord>,
    complete: bool,
    summary: Option<usize>,
) -> Option<usize> {
    if editions.is_empty() {
        return summary;
    }
    editions.sort_by(|a, b| a.span.start().total_cmp(&b.span.start()));
    editions.dedup_by_key(|edition| edition.span);
    complete.then_some(editions.len())
}

pub trait MetadataProvider: Send + Sync {
    fn provider(&self) -> Provider;
    fn families(&self) -> &'static [FormatFamily];
    fn search<'a>(&'a self, q: &'a SearchQuery) -> BoxFuture<'a, Result<Vec<WorkRecord>>> {
        Box::pin(async move {
            Ok(self
                .observations(q)
                .await?
                .into_iter()
                .filter(|r| r.family == q.family)
                .take(q.limit as usize)
                .collect())
        })
    }
    fn observations<'a>(&'a self, q: &'a SearchQuery) -> BoxFuture<'a, Result<Vec<WorkRecord>>> {
        Box::pin(async move { Ok(self.page(q, Duration::from_secs(7)).await?.0) })
    }
    /// The flag means an interrupted search. A full result window is complete
    /// even if the catalogue advertises more pages.
    fn page<'a>(
        &'a self,
        q: &'a SearchQuery,
        budget: Duration,
    ) -> BoxFuture<'a, Result<(Vec<WorkRecord>, bool)>>;
    fn fetch<'a>(&'a self, external_id: &'a str) -> BoxFuture<'a, Result<WorkDetails>>;
}

/// Every page of a long list costs a request. After this many the list is long enough.
const MAX_PAGES: u32 = 5;

/// A raw empty page ends a search even when the catalogue advertises more.
/// A nonempty page may still yield no usable rows after filtering.
fn next_cursor<T>(results: &[T], next: Option<String>) -> Option<String> {
    next.filter(|_| !results.is_empty())
}

/// Retain earlier answers (including filtered pages) on interruption.
/// Stop before inspecting the next cursor when the requested window is full.
async fn paginate<
    T,
    C: Default + Eq + std::hash::Hash + Clone,
    F: Future<Output = Result<(Vec<T>, Option<C>)>>,
>(
    provider: Provider,
    budget: Duration,
    full: impl Fn(&[T]) -> bool,
    mut fetch: impl FnMut(C) -> F,
) -> Result<(Vec<T>, bool)> {
    let deadline = tokio::time::Instant::now() + budget;
    let mut cursor = C::default();
    let mut seen = std::collections::HashSet::new();
    let mut rows = vec![];
    for page in 1..=MAX_PAGES {
        if !seen.insert(cursor.clone()) {
            return Ok((rows, true));
        }
        let answer = tokio::time::timeout_at(deadline, fetch(cursor))
            .await
            .unwrap_or(Err(MetadataError::Unreachable(provider)));
        match answer {
            Ok((batch, next)) => {
                rows.extend(batch);
                if full(&rows) {
                    return Ok((rows, false));
                }
                let Some(next) = next else {
                    return Ok((rows, false));
                };
                cursor = next;
            }
            Err(e) if page == 1 => return Err(e),
            Err(_) => return Ok((rows, true)),
        }
    }
    Ok((rows, false))
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Hash)]
struct PageNumber {
    index: u32,
    offset: usize,
}
impl PageNumber {
    fn next(self, received: usize, more: bool) -> Option<Self> {
        (received != 0 && more).then_some(Self {
            index: self.index + 1,
            offset: self.offset + received,
        })
    }
}

/// Only reuse paging parameters. The configured API owns the host, path,
/// credentials and original query, even for absolute continuation links.
fn continuation(provider: Provider, link: &str) -> Result<Vec<(String, String)>> {
    if link.is_empty() {
        return Ok(vec![]);
    }
    let url = Url::parse("https://catalogue.invalid/")
        .unwrap()
        .join(link)
        .map_err(|_| MetadataError::Malformed(provider))?;
    let params: Vec<_> = url
        .query_pairs()
        .into_owned()
        .filter(|(k, _)| !matches!(k.as_str(), "format" | "q" | "year_began"))
        .collect();
    if params.is_empty() {
        return Err(MetadataError::Malformed(provider));
    }
    Ok(params)
}

/// Ids are numbers at every provider but Open Library. Anything else is not sent.
fn numeric_id(provider: Provider, id: &str) -> Result<u64> {
    id.parse().map_err(|_| MetadataError::NotFound(provider))
}

/// Trimmed text, or nothing when there is none.
fn text(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
}

/// The first plausible year in a date written any way at all: "30.03.2002", "June 1965", "1989".
fn year_in(date: &str) -> Option<i64> {
    date.split(|c: char| !c.is_ascii_digit())
        .filter(|run| run.len() == 4)
        .filter_map(|run| run.parse().ok())
        .find(|year| (1400..2100).contains(year))
}

/// Only web addresses are passed on. A record can hold anything.
fn web_url(value: Option<String>) -> Option<String> {
    let url = Url::parse(&text(value)?).ok()?;
    matches!(url.scheme(), "https" | "http").then(|| url.into())
}

/// Text without its HTML tags and with the common entities read.
fn plain_text(html: &str) -> Option<String> {
    let mut out = String::new();
    let mut rest = html;
    while let Some(open) = rest.find('<') {
        let (before, tag) = rest.split_at(open);
        out.push_str(before);
        let Some(close) = tag.find('>') else {
            rest = tag;
            break;
        };
        let name = tag[1..close].trim_start_matches('/').to_ascii_lowercase();
        if ["p", "br", "li", "div", "h1", "h2", "h3", "h4"]
            .iter()
            .any(|block| name.split([' ', '/']).next() == Some(block))
        {
            out.push('\n');
        }
        rest = &tag[close + 1..];
    }
    out.push_str(rest);
    let decoded = [
        ("&nbsp;", " "),
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&quot;", "\""),
        ("&#39;", "'"),
        ("&amp;", "&"),
    ]
    .iter()
    .fold(out, |text, (entity, plain)| text.replace(entity, plain));
    let lines: Vec<_> = decoded
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    text(Some(lines.join("\n")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_timeout_or_loop_after_an_answer_preserves_only_delivered_rows() {
        for timeout in [true, false] {
            let result = paginate(
                Provider::Metron,
                Duration::from_millis(20),
                |_| false,
                |page: u32| async move {
                    if page == 1 && timeout {
                        std::future::pending().await
                    }
                    Ok((vec![page], Some(1)))
                },
            )
            .await
            .unwrap();
            assert_eq!(result, (if timeout { vec![0] } else { vec![0, 1] }, true));
        }
    }

    #[test]
    fn years_are_found_in_any_date() {
        assert_eq!(year_in("30.03.2002"), Some(2002));
        assert_eq!(year_in("June 1965"), Some(1965));
        assert_eq!(year_in("1989-1993"), Some(1989));
        assert_eq!(year_in("0001-01-01"), None);
        assert_eq!(year_in("12345"), None);
        assert_eq!(year_in("soon"), None);
    }

    #[test]
    fn only_web_addresses_are_passed_on() {
        assert_eq!(
            web_url(Some("https://example.com/a.jpg".into())).as_deref(),
            Some("https://example.com/a.jpg")
        );
        assert_eq!(web_url(Some("javascript:alert(1)".into())), None);
        assert_eq!(web_url(Some("  ".into())), None);
        assert_eq!(web_url(None), None);
    }

    #[test]
    fn markup_is_taken_out_of_descriptions() {
        assert_eq!(
            plain_text("<p>Guts &amp; <a href=\"/x\">Griffith</a></p><p>Two<br/>lines</p>")
                .as_deref(),
            Some("Guts & Griffith\nTwo\nlines")
        );
        assert_eq!(plain_text("1 < 2").as_deref(), Some("1 < 2"));
        assert_eq!(plain_text("&amp;lt;").as_deref(), Some("&lt;"));
        assert_eq!(plain_text("<p></p>"), None);
    }

    #[test]
    fn a_secret_does_not_print() {
        assert_eq!(format!("{:?}", Secret::new("hunter2")), "[redacted]");
    }
}
