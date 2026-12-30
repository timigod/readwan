//! Open Library: books. Its catalogue is open data and needs no key. Without a contact address
//! in the user agent it allows one request a second.

use std::{collections::HashMap, time::Duration};

use reqwest::header::HeaderMap;
use serde::Deserialize;
use url::Url;

use super::{
    Connection, EditionRecord, Limit, MetadataError, MetadataProvider, Result, SearchQuery,
    WorkDetails, WorkRecord, http::Api, text, year_in,
};
use crate::{
    clock::{BoxFuture, Clock},
    rules::{
        containment::Span,
        release::language,
        title::{same_person, words},
    },
    types::{EditionKind, FormatFamily, Provider, WorkStatus},
};

const PROVIDER: Provider = Provider::OpenLibrary;
const SITE: &str = "https://openlibrary.org";
const FIELDS: &str = "key,title,subtitle,author_key,author_name,first_publish_year,cover_i,isbn,edition_count,language,subject,publisher,\
     editions,editions.title,editions.author_key,editions.author_name,editions.cover_i,editions.language";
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
    #[serde(default)]
    author_key: Vec<String>,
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
    #[serde(default)]
    publisher: Vec<String>,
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
    #[serde(default)]
    author_key: Vec<String>,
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

// Open Library can return different scripts and spellings for the very
// same author ID, even within one page. Use the most widely published
// spelling in the reader's script, never a guessed transliteration.
impl SearchAnswer {
    fn records(self, lang: &str, query: &str) -> Vec<WorkRecord> {
        let mut names = HashMap::new();
        let mut titles = HashMap::new();
        let terms = words(query);
        for doc in &self.docs {
            let Some((id, name)) = doc.author_key.first().zip(doc.author_name.first()) else {
                continue;
            };
            if id.is_empty() || name.trim().is_empty() {
                continue;
            }
            let latin = words(name).concat().is_ascii();
            let score = (lang == "en" && latin, doc.edition_count.unwrap_or_default());
            let best = names.entry(id.clone()).or_insert((score, name.clone()));
            if score > best.0 {
                *best = (score, name.clone());
            }
            if let Some(title) = &doc.title
                && words(title) == terms
            {
                titles.entry(id.clone()).or_insert_with(|| title.clone());
            }
        }
        self.docs
            .into_iter()
            .filter_map(|doc| {
                let id = doc.author_key.first();
                let local_title = id.and_then(|key| titles.get(key));
                let name = id.and_then(|key| names.get(key));
                let mut record = doc.record(lang, &terms, local_title)?;
                if let Some((_, name)) = name
                    && let Some(lead) = record.creators.first_mut()
                {
                    lead.clone_from(name);
                }
                Some(record)
            })
            .collect()
    }
}

impl Doc {
    fn record(
        self,
        lang: &str,
        query: &[String],
        local_title: Option<&String>,
    ) -> Option<WorkRecord> {
        let id = work_id(&self.key)?;
        let mut title = text(self.title)?;
        let mut aliases: Vec<_> = text(self.subtitle)
            .map(|subtitle| format!("{title}: {subtitle}"))
            .into_iter()
            .collect();
        let mut cover = self.editions.is_none().then_some(self.cover_i).flatten();
        // A matching local edition may supply the translated or short title.
        // Word order may differ only when the same author ID also has the
        // exact title on this page. Never use another work's image.
        for edition in self.editions.into_iter().flat_map(|page| page.docs) {
            let Some(local) = text(edition.title) else {
                continue;
            };
            let same_lead = match self.author_key.first().zip(edition.author_key.first()) {
                Some((a, b)) => !a.is_empty() && a == b,
                None => self
                    .author_name
                    .first()
                    .zip(edition.author_name.first())
                    .is_some_and(|(a, b)| same_person(&words(a), &words(b))),
            };
            if !same_lead
                || !edition
                    .language
                    .iter()
                    .any(|code| language(code).unwrap_or(code) == lang)
            {
                continue;
            }
            let mut parts = words(&local);
            let work = words(&title);
            // A volume's edition can omit its number or subtitle. The same
            // positive image ID on both records confirms the art, even then.
            // Preserve the full work title and its volume identity.
            if parts.len() >= 2
                && work.starts_with(&parts)
                && edition.cover_i == self.cover_i
                && edition.cover_i.is_some_and(|id| id > 0)
            {
                cover = edition.cover_i;
                break;
            }
            if parts.concat() != work.concat() {
                // Edition names also include box sets, adaptations and new
                // volumes. Only a script change or a dropped subtitle can
                // replace the work title, never a mere query match.
                let different_script = work.concat().is_ascii() != parts.concat().is_ascii();
                let short_title = title
                    .split_once([';', ':'])
                    .is_some_and(|(base, _)| words(base) == parts);
                if !different_script && !short_title {
                    continue;
                }
                let translated = if parts == query {
                    local
                } else if let Some(attested) = local_title {
                    parts.sort();
                    let mut wanted = query.to_vec();
                    wanted.sort();
                    if parts != wanted {
                        continue;
                    }
                    aliases.push(local);
                    attested.clone()
                } else {
                    continue;
                };
                aliases.push(std::mem::replace(&mut title, translated));
            }
            cover = edition.cover_i.filter(|id| *id > 0);
            if cover.is_some() {
                break;
            }
        }
        // Only discard a parenthetical imprint when the catalogue names
        // the publisher and the same author's unqualified title is present.
        if let Some((base, label)) = title.strip_suffix(')').and_then(|s| s.rsplit_once('('))
            && local_title.is_some_and(|t| words(t) == words(base))
            && self.publisher.iter().any(|name| {
                let name = words(name);
                !name.is_empty() && words(label).windows(name.len()).any(|part| part == name)
            })
        {
            let base = base.trim_end().to_owned();
            aliases.push(std::mem::replace(&mut title, base));
        }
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
            aliases,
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
                Ok((answer.records(lang, &q.text), page.next(n, more)))
            },
        )
        .await?;
        // The edition returned for a work varies with the search text.
        // An author suffix can select an adaptation even with the original
        // author credited first. Recheck the leading work by ID, as in details.
        if let Some(row) = rows.first_mut()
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
                .and_then(|page| page.records(lang, &row.title).into_iter().next())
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
