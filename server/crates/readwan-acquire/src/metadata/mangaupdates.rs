//! MangaUpdates: manga, manhwa and manhua. No key. It asks to be named with a link, and not to
//! be copied wholesale, so only what someone looked for is ever fetched.

use std::time::Duration;

use reqwest::header::HeaderMap;
use serde::Deserialize;
use serde_json::json;
use url::Url;

use super::{
    Connection, Limit, MetadataError, MetadataProvider, Result, SearchQuery, WorkDetails,
    WorkRecord, http::Api, numeric_id, text, web_url, year_in,
};
use crate::{
    clock::{BoxFuture, Clock},
    types::{FormatFamily, Provider, WorkStatus},
};

const PROVIDER: Provider = Provider::MangaUpdates;
const SITE: &str = "https://www.mangaupdates.com";
/// The service does not take a smaller page.
const SMALLEST_PAGE: u32 = 5;

#[derive(Debug)]
pub struct MangaUpdates(Api);

#[derive(Deserialize)]
struct SearchAnswer {
    total_hits: Option<usize>,
    results: Vec<Hit>,
}

#[derive(Deserialize)]
struct Hit {
    record: Series,
}

#[derive(Deserialize)]
struct ImageUrl {
    original: Option<String>,
}

#[derive(Deserialize)]
struct Image {
    url: Option<ImageUrl>,
}

#[derive(Deserialize)]
struct Associated {
    title: Option<String>,
}

#[derive(Deserialize)]
struct Person {
    name: Option<String>,
}

#[derive(Deserialize)]
struct Publisher {
    publisher_name: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
}

#[derive(Deserialize)]
struct Series {
    series_id: u64,
    title: Option<String>,
    url: Option<String>,
    description: Option<String>,
    image: Option<Image>,
    #[serde(rename = "type")]
    kind: Option<String>,
    year: Option<String>,
    genres: Option<Vec<serde_json::Value>>,
    // From here on only a full record has them.
    status: Option<String>,
    latest_chapter: Option<f64>,
    associated: Option<Vec<Associated>>,
    authors: Option<Vec<Person>>,
    publishers: Option<Vec<Publisher>>,
}

/// The listing category is a fallback until serialization or release evidence arrives.
fn family(kind: &str) -> Option<FormatFamily> {
    match kind {
        "Manga" | "OEL" | "Doujinshi" => Some(FormatFamily::Manga),
        "Webtoon" | "Manhwa" | "Manhua" => Some(FormatFamily::Webtoon),
        _ => None,
    }
}

/// "43 Volumes (Ongoing)": how many volumes are out in the original, and whether more come.
fn read_status(status: &str) -> (Option<f64>, WorkStatus) {
    let first = status.to_lowercase();
    let words: Vec<_> = first.split_whitespace().collect();
    let volumes = words
        .windows(2)
        .find(|pair| pair[1].starts_with("volume"))
        .and_then(|pair| pair[0].parse().ok());
    let mut states =
        first
            .split(|ch: char| !ch.is_alphanumeric())
            .filter_map(|token| match token {
                "ongoing" => Some(WorkStatus::Ongoing),
                "hiatus" => Some(WorkStatus::Hiatus),
                "complete" | "completed" | "discontinued" | "cancelled" => {
                    Some(WorkStatus::Completed)
                }
                _ => None,
            });
    let mut state = states.next().unwrap_or(WorkStatus::Unknown);
    if states.any(|s| s != state) {
        state = WorkStatus::Unknown
    }
    (volumes, state)
}

/// The number the site puts in its addresses.
fn base36(mut id: u64) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit((id % 36) as u32, 36).expect("below 36"));
        id /= 36;
        if id == 0 {
            return digits.into_iter().rev().collect();
        }
    }
}

impl Series {
    fn record(self) -> Option<WorkRecord> {
        let family = family(self.kind.as_deref()?)?;
        let (volumes, status) = self
            .status
            .as_deref()
            .map_or((None, WorkStatus::Unknown), read_status);
        let status_text = self.status.as_deref().unwrap_or_default().to_lowercase();
        let chapters = status_text
            .split_whitespace()
            .collect::<Vec<_>>()
            .windows(2)
            .find(|p| p[1].starts_with("chapter"))
            .and_then(|p| p[0].replace(',', "").parse::<f64>().ok())
            .or(self.latest_chapter.filter(|n| *n > 0.));
        let family = match (self.kind.as_deref(), volumes, chapters) {
            (Some("Webtoon"), _, _) => FormatFamily::Webtoon,
            (_, Some(_), None) => FormatFamily::Manga,
            (Some("Manhwa" | "Manhua"), _, Some(_)) => FormatFamily::Webtoon,
            _ => family,
        };
        let chapter = (family == FormatFamily::Webtoon
            && (chapters.is_some() || volumes.is_none()))
            || (volumes.is_none() && chapters.is_some());
        let status = if chapter {
            status_text
                .lines()
                .find(|l| l.contains("chapter"))
                .map(|l| read_status(l).1)
                .filter(|s| *s != WorkStatus::Unknown)
                .unwrap_or(status)
        } else {
            status
        };
        let latest = if chapter { chapters } else { volumes };
        let page = format!("{SITE}/series/{}", base36(self.series_id));
        let mut creators: Vec<_> = self
            .authors
            .into_iter()
            .flatten()
            .filter_map(|person| text(person.name))
            .collect();
        // The one who writes and draws is listed twice.
        let mut seen = std::collections::HashSet::new();
        creators.retain(|name| seen.insert(name.clone()));
        let publishers = self.publishers.into_iter().flatten();
        Some(WorkRecord {
            evidence: crate::rules::discover::Evidence {
                labels: self.kind.clone().into_iter().collect(),
                layout_unknown: self.kind.as_deref() != Some("Webtoon"),
                doujinshi: self.kind.as_deref() == Some("Doujinshi"),
                volumes: volumes.map(|n| n as usize),
                chapters: chapters.map(|n| n as usize),
                ..Default::default()
            },
            provider: PROVIDER,
            external_id: self.series_id.to_string(),
            family,
            title: text(self.title)?,
            aliases: self
                .associated
                .into_iter()
                .flatten()
                .filter_map(|other| text(other.title))
                .collect(),
            creators,
            status,
            first_year: self.year.as_deref().and_then(year_in),
            series_volume: None,
            unit_kind: Some(if chapter {
                crate::types::UnitKind::Chapter
            } else {
                crate::types::UnitKind::Volume
            }),
            binding: None,
            unit_count: latest.map(|n| n as usize),
            latest_unit: latest,
            publisher: publishers
                .filter(|publisher| publisher.kind.as_deref() == Some("English"))
                .find_map(|publisher| text(publisher.publisher_name)),
            cover_url: web_url(self.image.and_then(|image| image.url?.original)),
            description: text(self.description),
            attribution_url: web_url(self.url)
                .filter(|url| url.starts_with(&page))
                .unwrap_or(page),
            credits: vec![],
        })
    }
}

impl MangaUpdates {
    pub fn new(clock: std::sync::Arc<dyn Clock>) -> Result<Self> {
        let base = Url::parse("https://api.mangaupdates.com/v1").expect("a constant address");
        Self::at(Connection { base, clock })
    }

    pub fn at(connection: Connection) -> Result<Self> {
        let limits = [Limit::spaced(2, Duration::from_secs(1))];
        Api::new(PROVIDER, connection, HeaderMap::new(), &limits, &[]).map(Self)
    }

    async fn find(&self, q: &SearchQuery, budget: Duration) -> Result<(Vec<WorkRecord>, bool)> {
        let size = q.limit.saturating_mul(2).clamp(SMALLEST_PAGE, 50);
        let explicit = |genre: &str| {
            genre.eq_ignore_ascii_case("Adult") || genre.eq_ignore_ascii_case("Hentai")
        };
        let include_explicit = crate::rules::title::words(&q.text)
            .iter()
            .any(|word| explicit(word));
        let mut seen = 0;
        let mut rows = Vec::new();
        let deadline = tokio::time::Instant::now() + budget;
        let mut partial = true;
        for page in 1..=super::MAX_PAGES {
            let mut payload = json!({"search":q.text,"perpage":size});
            if page > 1 {
                payload["page"] = json!(page);
            }
            let request = self.0.post(&["series", "search"])?.json(&payload);
            let result =
                tokio::time::timeout_at(deadline, self.0.json::<SearchAnswer>("series", request))
                    .await
                    .unwrap_or(Err(MetadataError::Unreachable(PROVIDER)));
            let answer = match result {
                Ok(v) => v,
                Err(_) if page > 1 => break,
                Err(e) => return Err(e),
            };
            let n = answer.results.len();
            seen += n;
            rows.extend(
                answer
                    .results
                    .into_iter()
                    .filter(|hit| {
                        include_explicit
                            || !hit.record.genres.iter().flatten().any(|g| {
                                g.as_str()
                                    .or_else(|| g["genre"].as_str())
                                    .is_some_and(explicit)
                            })
                    })
                    .filter_map(|hit| hit.record.record()),
            );
            partial = answer
                .total_hits
                .map_or(n >= size as usize, |count| count > seen);
            if !partial || n == 0 {
                break;
            }
        }
        rows.sort_by_key(|r| r.evidence.doujinshi);
        Ok((rows, partial))
    }

    async fn details(&self, id: &str) -> Result<WorkDetails> {
        let id = numeric_id(PROVIDER, id)?;
        let series: Series = self
            .0
            .json("series", self.0.get(&["series", &id.to_string()])?)
            .await?;
        let work = series.record().ok_or(MetadataError::NotFound(PROVIDER))?;
        Ok(WorkDetails {
            work,
            editions: vec![],
            partial: false,
        })
    }
}

impl MetadataProvider for MangaUpdates {
    fn observations<'a>(&'a self, q: &'a SearchQuery) -> BoxFuture<'a, Result<Vec<WorkRecord>>> {
        Box::pin(async move { Ok(self.find(q, Duration::from_secs(7)).await?.0) })
    }
    fn page<'a>(
        &'a self,
        q: &'a SearchQuery,
        budget: Duration,
    ) -> BoxFuture<'a, Result<(Vec<WorkRecord>, bool)>> {
        Box::pin(self.find(q, budget))
    }
    fn provider(&self) -> Provider {
        PROVIDER
    }

    fn families(&self) -> &'static [FormatFamily] {
        &[FormatFamily::Manga, FormatFamily::Webtoon]
    }

    fn search<'a>(&'a self, query: &'a SearchQuery) -> BoxFuture<'a, Result<Vec<WorkRecord>>> {
        Box::pin(async move {
            Ok(self
                .find(query, Duration::from_secs(7))
                .await?
                .0
                .into_iter()
                .filter(|r| r.family == query.family)
                .take(query.limit as usize)
                .collect())
        })
    }

    fn fetch<'a>(&'a self, external_id: &'a str) -> BoxFuture<'a, Result<WorkDetails>> {
        Box::pin(self.details(external_id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_status_line_gives_volumes_and_state() {
        assert_eq!(
            read_status("43 Volumes (Ongoing)\n\n*Someone took over*"),
            (Some(43.0), WorkStatus::Ongoing)
        );
        assert_eq!(
            read_status("1 Volume (Complete)"),
            (Some(1.0), WorkStatus::Completed)
        );
        assert_eq!(
            read_status("12 Volumes (Hiatus)"),
            (Some(12.0), WorkStatus::Hiatus)
        );
        assert_eq!(
            read_status("179 Chapters (Complete)"),
            (None, WorkStatus::Completed)
        );
        assert_eq!(
            read_status("12 Volumes (Incomplete)"),
            (Some(12.), WorkStatus::Unknown)
        );
        assert_eq!(read_status("Complete / Ongoing").1, WorkStatus::Unknown);
        assert_eq!(read_status(""), (None, WorkStatus::Unknown));
    }

    #[test]
    fn site_addresses_count_in_base_36() {
        assert_eq!(base36(51_239_621_230), "njeqwry");
        assert_eq!(base36(0), "0");
    }
}

#[cfg(test)]
mod counts {
    use super::*;
    #[test]
    fn completed_serials_keep_both_counts() {
        for (kind, status, n, unit) in [
            (
                "Manhwa",
                "200 Chapters (Complete)\n13 Volumes (Ongoing)",
                200,
                "chapter",
            ),
            ("Manga", "110 Chapters (Complete)", 110, "chapter"),
            ("Manga", "8 Volumes (Complete)", 8, "volume"),
        ] {
            let r = serde_json::from_value::<Series>(
                serde_json::json!({"type":kind,"status":status,"series_id":1,"title":"Series"}),
            )
            .unwrap()
            .record()
            .unwrap();
            assert_eq!(r.unit_kind.unwrap().as_str(), unit);
            assert_eq!(r.latest_unit, Some(n as f64));
            assert_eq!(r.status, WorkStatus::Completed);
            if kind == "Manhwa" {
                assert_eq!(r.evidence.volumes, Some(13))
            }
        }
    }
}
