//! Open Library: books. Its catalogue is open data and needs no key. Without a contact address
//! in the user agent it allows one request a second.

use std::time::Duration;

use reqwest::header::HeaderMap;
use serde::Deserialize;
use url::Url;

use super::{
    Connection, EditionRecord, Limit, MetadataError, MetadataProvider, Result, SearchQuery,
    WorkDetails, WorkRecord, http::Api, text, year_in,
};
use crate::{
    clock::{BoxFuture, Clock},
    rules::{containment::Span, release::language},
    types::{EditionKind, FormatFamily, Provider, WorkStatus},
};

const PROVIDER: Provider = Provider::OpenLibrary;
const SITE: &str = "https://openlibrary.org";
const FIELDS: &str = "key,title,subtitle,author_name,first_publish_year,cover_i,isbn,edition_count,language,subject,\
     editions,editions.title,editions.author_name,editions.cover_i,editions.language";
/// Merged works point to the one they became. Two in a row is already rare.
const MAX_MERGES: u32 = 3;

#[derive(Debug)]
pub struct OpenLibrary(Api);

#[derive(Deserialize)]
struct SearchAnswer {
    docs: Vec<Doc>,
    #[serde(rename = "numFound")]
    num_found: Option<usize>,
    #[serde(rename = "num_found")]
    num_found_legacy: Option<usize>,
}

#[derive(Deserialize)]
struct Doc {
    key: String,
    title: Option<String>,
    subtitle: Option<String>,
    #[serde(default)]
    author_name: Vec<String>,
    first_publish_year: Option<i64>,
    cover_i: Option<i64>,
    editions: Option<MatchingEditions>,
    #[serde(default)]
    isbn: Vec<String>,
    edition_count: Option<usize>,
    #[serde(default)]
    language: Vec<String>,
    #[serde(default)]
    subject: Vec<String>,
}

#[derive(Deserialize)]
struct MatchingEditions {
    docs: Vec<MatchingEdition>,
}

#[derive(Deserialize)]
struct MatchingEdition {
    title: Option<String>,
    cover_i: Option<i64>,
    #[serde(default)]
    language: Vec<String>,
    #[serde(default)]
    author_name: Vec<String>,
}

#[derive(Deserialize)]
struct Key {
    key: String,
}

/// Open Library writes long text as a string or as `{"type": ..., "value": ...}`.
#[derive(Deserialize)]
#[serde(untagged)]
enum Text {
    Plain(String),
    Typed { value: String },
}

#[derive(Deserialize)]
struct WorkAnswer {
    #[serde(rename = "type")]
    kind: Key,
    /// Where a merged work went.
    location: Option<String>,
    title: Option<String>,
    description: Option<Text>,
}

#[derive(Deserialize)]
struct EditionsAnswer {
    entries: Vec<EditionAnswer>,
}

#[derive(Deserialize)]
struct EditionAnswer {
    key: String,
    title: Option<String>,
    #[serde(default)]
    isbn_13: Vec<String>,
    #[serde(default)]
    isbn_10: Vec<String>,
    #[serde(default)]
    publishers: Vec<String>,
    publish_date: Option<String>,
    #[serde(default)]
    languages: Vec<Key>,
}

/// `OL893414W` from `/works/OL893414W`, and nothing that could mean another address.
fn work_id(key: &str) -> Option<&str> {
    let id = key.strip_prefix("/works/").unwrap_or(key);
    let digits = id.strip_prefix("OL")?.strip_suffix('W')?;
    (!digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit())).then_some(id)
}

impl Doc {
    fn record(self, lang: &str) -> Option<WorkRecord> {
        let id = work_id(&self.key)?;
        let title = text(self.title)?;
        let full = text(self.subtitle).map(|subtitle| format!("{title}: {subtitle}"));
        // A work-level image can belong to a translation or adaptation. The
        // search index also supplies the best edition in the requested language.
        use crate::rules::title::{same_person, words};
        let cover = self
            .editions
            .as_ref()
            .and_then(|editions| {
                editions.docs.iter().find_map(|edition| {
                    let same_title =
                        words(edition.title.as_deref()?).concat() == words(&title).concat();
                    let local = edition
                        .language
                        .iter()
                        .any(|code| language(code).unwrap_or(code) == lang);
                    let same_lead = edition
                        .author_name
                        .first()
                        .zip(self.author_name.first())
                        .is_some_and(|(a, b)| same_person(&words(a), &words(b)));
                    (same_title && local && same_lead)
                        .then_some(edition.cover_i?)
                        .filter(|id| *id > 0)
                })
            })
            .or_else(|| {
                // Only use a work image when there is no competing edition
                // evidence. A conflicting lead is unsafe even in one language.
                self.editions.is_none().then_some(self.cover_i?)
            });
        Some(WorkRecord {
            evidence: crate::rules::discover::Evidence {
                isbns: self.isbn,
                popularity: self.edition_count.unwrap_or_default(),
                subjects: self.subject,
                languages: self
                    .language
                    .iter()
                    .map(|l| language(l).unwrap_or(l).to_owned())
                    .collect(),
                ..Default::default()
            },
            provider: PROVIDER,
            external_id: id.to_owned(),
            family: FormatFamily::Book,
            aliases: full.into_iter().collect(),
            title,
            creators: self.author_name,
            status: WorkStatus::Completed,
            first_year: self.first_publish_year,
            series_volume: None,
            unit_kind: None,
            binding: None,
            unit_count: None,
            latest_unit: None,
            publisher: None,
            cover_url: cover
                .filter(|id| *id > 0)
                .map(|id| format!("https://covers.openlibrary.org/b/id/{id}-L.jpg")),
            description: None,
            attribution_url: format!("{SITE}/works/{id}"),
            credits: vec![],
        })
    }
}

impl EditionAnswer {
    fn record(self) -> EditionRecord {
        let code = self
            .languages
            .first()
            .and_then(|language| language.key.rsplit('/').next());
        EditionRecord {
            kind: EditionKind::SingleBook,
            span: Span::BOOK,
            title: text(self.title),
            isbn: self.isbn_13.into_iter().chain(self.isbn_10).next(),
            language: code.map(|code| language(code).unwrap_or(code).to_owned()),
            publisher: self.publishers.into_iter().next(),
            release_date: self
                .publish_date
                .as_deref()
                .and_then(year_in)
                .map(|year| year.to_string()),
            attribution_url: format!("{SITE}{}", self.key),
        }
    }
}

impl OpenLibrary {
    pub fn new(clock: std::sync::Arc<dyn Clock>) -> Result<Self> {
        let base = Url::parse(SITE).expect("a constant address");
        Self::at(Connection { base, clock })
    }

    pub fn at(connection: Connection) -> Result<Self> {
        let limits = [Limit::spaced(1, Duration::from_secs(1))];
        Api::new(PROVIDER, connection, HeaderMap::new(), &limits, &[]).map(Self)
    }

    async fn find(&self, q: &SearchQuery, budget: Duration) -> Result<(Vec<WorkRecord>, bool)> {
        let start = tokio::time::Instant::now();
        let (mut rows, partial) = super::paginate(
            PROVIDER,
            budget,
            |rows| rows.len() >= q.limit as usize,
            |page: super::PageNumber| async move {
                let lang = q.language.as_deref().unwrap_or("en");
                let mut request = self.0.get(&["search.json"])?.query(&[
                    ("lang", lang),
                    ("q", q.text.as_str()),
                    ("fields", FIELDS),
                    ("limit", &q.limit.to_string()),
                ]);
                if page.index > 0 {
                    request = request.query(&[("page", page.index + 1)]);
                }
                let answer: SearchAnswer = self
                    .0
                    .search_json("search", request, page.index > 0)
                    .await?;
                let n = answer.docs.len();
                let more = answer
                    .num_found
                    .or(answer.num_found_legacy)
                    .is_some_and(|count| count > page.offset + n);
                Ok((
                    answer
                        .docs
                        .into_iter()
                        .filter_map(|doc| doc.record(lang))
                        .collect(),
                    page.next(n, more),
                ))
            },
        )
        .await?;
        // The edition returned for a work varies with the search text.
        // An author suffix can select an adaptation even with the original
        // author credited first. Recheck the leading work by ID, as in details.
        if let Some(row) = rows.first_mut()
            && row.cover_url.is_some()
            && crate::rules::discover::presentation::matches_byline(&q.text, row)
        {
            let lang = q.language.as_deref().unwrap_or("en");
            let request = self.0.get(&["search.json"])?.query(&[
                ("lang", lang),
                ("q", &format!("key:\"/works/{}\"", row.external_id)),
                ("fields", FIELDS),
                ("limit", "1"),
            ]);
            let answer = tokio::time::timeout(
                budget.saturating_sub(start.elapsed()),
                self.0.json_once::<SearchAnswer>("search", request),
            )
            .await;
            row.cover_url = answer
                .ok()
                .and_then(Result::ok)
                .and_then(|page| page.docs.into_iter().find_map(|doc| doc.record(lang)))
                .filter(|work| work.external_id == row.external_id)
                .and_then(|work| work.cover_url);
        }
        Ok((rows, partial))
    }

    async fn details(&self, id: &str) -> Result<WorkDetails> {
        let mut id = work_id(id)
            .ok_or(MetadataError::NotFound(PROVIDER))?
            .to_owned();
        let mut merges = 0;
        let work = loop {
            let answer: WorkAnswer = self
                .0
                .json("works", self.0.get(&["works", &format!("{id}.json")])?)
                .await?;
            match answer.kind.key.as_str() {
                "/type/work" => break answer,
                "/type/redirect" if merges < MAX_MERGES => {
                    merges += 1;
                    let moved = answer.location.as_deref().and_then(work_id);
                    id = moved.ok_or(MetadataError::Malformed(PROVIDER))?.to_owned();
                }
                _ => return Err(MetadataError::NotFound(PROVIDER)),
            }
        };
        // A work names its authors by id. The search index has their names.
        let mut record = self
            .find(
                &SearchQuery {
                    family: FormatFamily::Book,
                    language: None,
                    year: None,
                    text: format!("key:\"/works/{id}\""),
                    limit: 1,
                },
                Duration::from_secs(7),
            )
            .await?
            .0
            .into_iter()
            .find(|record| record.external_id == id)
            .ok_or(MetadataError::NotFound(PROVIDER))?;
        if let Some(title) = text(work.title) {
            record.title = title;
        }
        record.description = text(work.description.map(|description| match description {
            Text::Plain(value) | Text::Typed { value } => value,
        }));
        let request = self
            .0
            .get(&["works", &id, "editions.json"])?
            .query(&[("limit", "100")]);
        let editions: EditionsAnswer = self.0.json("works", request).await?;
        record.include_isbns(
            editions
                .entries
                .iter()
                .flat_map(|e| e.isbn_13.iter().chain(&e.isbn_10)),
        );
        Ok(WorkDetails {
            work: record,
            editions: editions
                .entries
                .into_iter()
                .map(EditionAnswer::record)
                .collect(),
            partial: false,
        })
    }
}

impl MetadataProvider for OpenLibrary {
    fn provider(&self) -> Provider {
        PROVIDER
    }

    fn families(&self) -> &'static [FormatFamily] {
        &[FormatFamily::Book]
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
