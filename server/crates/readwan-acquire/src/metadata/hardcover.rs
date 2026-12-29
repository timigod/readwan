//! Hardcover: books, with the owner's own token. The free plan allows 60 requests a minute, ten
//! of them at once, and 5,000 a day.

use std::time::Duration;

use reqwest::header::{AUTHORIZATION, HeaderMap};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use url::Url;

use super::{
    Connection, EditionRecord, Limit, MetadataError, MetadataProvider, Result, SearchQuery, Secret,
    WorkDetails, WorkRecord,
    http::{Api, bearer},
    numeric_id, text, web_url,
};
use crate::{
    clock::{BoxFuture, Clock},
    rules::containment::Span,
    types::{EditionKind, FormatFamily, Provider, WorkStatus},
};

const PROVIDER: Provider = Provider::Hardcover;
const SITE: &str = "https://hardcover.app";
/// How Hardcover marks audiobooks.
const AUDIO: i64 = 2;

const SEARCH: &str = r#"query Search($text: String!, $limit: Int!, $page: Int!) {
  search(query: $text, query_type: "Book", per_page: $limit, page: $page) { results }
}"#;

const BOOK: &str = r#"query Book($id: Int!) {
  books(where: {id: {_eq: $id}}, limit: 1) {
    id slug title subtitle description release_year users_count
    image { url }
    contributions(where: {contributor_role: {slug: {_eq: "author"}}}) { author { name } }
    editions(order_by: {users_count: desc}, limit: 51) {
      title isbn_13 isbn_10 release_date reading_format_id
      publisher { name }
      language { code2 }
    }
  }
}"#;

#[derive(Debug)]
pub struct Hardcover(Api);

#[derive(Deserialize)]
struct Answer<T> {
    data: Option<T>,
    #[serde(default)]
    errors: Vec<Value>,
}

#[derive(Deserialize)]
struct SearchData {
    search: Option<SearchField>,
}

#[derive(Deserialize)]
struct SearchField {
    results: Results,
}

#[derive(Deserialize)]
struct Results {
    found: Option<usize>,
    #[serde(default)]
    hits: Vec<Hit>,
}

#[derive(Deserialize)]
struct Hit {
    document: Document,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Id {
    Number(u64),
    Text(String),
}

#[derive(Deserialize)]
struct Image {
    url: Option<String>,
}

#[derive(Deserialize)]
struct Document {
    id: Id,
    slug: Option<String>,
    title: Option<String>,
    subtitle: Option<String>,
    description: Option<String>,
    release_year: Option<i64>,
    #[serde(default)]
    author_names: Vec<String>,
    isbns: Option<Vec<String>>,
    users_count: Option<usize>,
    image: Option<Image>,
}

#[derive(Deserialize)]
struct BookData {
    books: Vec<Book>,
}

#[derive(Deserialize)]
struct Named {
    name: Option<String>,
}

#[derive(Deserialize)]
struct Contribution {
    author: Option<Named>,
}

#[derive(Deserialize)]
struct Language {
    code2: Option<String>,
}

#[derive(Deserialize)]
struct Book {
    #[serde(flatten)]
    document: Document,
    #[serde(default)]
    contributions: Vec<Contribution>,
    #[serde(default)]
    editions: Vec<Edition>,
}

#[derive(Deserialize)]
struct Edition {
    title: Option<String>,
    isbn_13: Option<String>,
    isbn_10: Option<String>,
    release_date: Option<String>,
    reading_format_id: Option<i64>,
    publisher: Option<Named>,
    language: Option<Language>,
}

impl Document {
    fn record(self) -> Option<WorkRecord> {
        let title = text(self.title)?;
        let slug = text(self.slug).filter(|slug| {
            slug.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        })?;
        let full = text(self.subtitle).map(|subtitle| format!("{title}: {subtitle}"));
        Some(WorkRecord {
            evidence: crate::rules::discover::Evidence {
                isbns: self.isbns.unwrap_or_default(),
                popularity: self.users_count.unwrap_or_default(),
                ..Default::default()
            },
            provider: PROVIDER,
            external_id: match self.id {
                Id::Number(id) => id.to_string(),
                Id::Text(id) => numeric_id(PROVIDER, &id).ok()?.to_string(),
            },
            family: FormatFamily::Book,
            aliases: full.into_iter().collect(),
            title,
            creators: self.author_names,
            status: WorkStatus::Completed,
            first_year: self.release_year,
            series_volume: None,
            unit_kind: None,
            binding: None,
            unit_count: None,
            latest_unit: None,
            publisher: None,
            cover_url: web_url(self.image.and_then(|image| image.url)),
            description: text(self.description),
            attribution_url: format!("{SITE}/books/{slug}"),
            credits: vec![],
        })
    }
}

impl Hardcover {
    pub fn new(token: &Secret, clock: std::sync::Arc<dyn Clock>) -> Result<Self> {
        let base = Url::parse("https://api.hardcover.app/v1").expect("a constant address");
        Self::at(Connection { base, clock }, token)
    }

    pub fn at(connection: Connection, token: &Secret) -> Result<Self> {
        // Hardcover's own page shows the token with the word in front.
        let token = Secret::new(token.expose().trim().trim_start_matches("Bearer ").trim());
        let headers = HeaderMap::from_iter([(AUTHORIZATION, bearer(PROVIDER, &token)?)]);
        let limits = [
            Limit {
                requests: 60,
                window: Duration::from_secs(60),
                burst: 10,
            },
            Limit {
                requests: 5_000,
                window: Duration::from_secs(24 * 60 * 60),
                burst: 1_000,
            },
        ];
        Api::new(PROVIDER, connection, headers, &limits, &[]).map(Self)
    }

    async fn ask<T: DeserializeOwned>(&self, query: &str, variables: Value) -> Result<T> {
        let request = self
            .0
            .post(&["graphql"])?
            .json(&json!({ "query": query, "variables": variables }));
        let answer: Answer<T> = self
            .0
            .search_json(
                "graphql",
                request,
                variables["page"].as_u64().is_some_and(|n| n > 1),
            )
            .await?;
        // What GraphQL errors say can repeat the question, so only that there were any is kept.
        answer
            .data
            .filter(|_| answer.errors.is_empty())
            .ok_or(MetadataError::Malformed(PROVIDER))
    }

    async fn find(&self, q: &SearchQuery, budget: Duration) -> Result<(Vec<WorkRecord>, bool)> {
        super::paginate(
            PROVIDER,
            budget,
            |rows| rows.len() >= q.limit as usize,
            |page: super::PageNumber| async move {
                let data: SearchData = self
                    .ask(
                        SEARCH,
                        json!({ "text": q.text, "limit": q.limit, "page":page.index+1 }),
                    )
                    .await?;
                let Some(search) = data.search else {
                    return Ok((vec![], None));
                };
                let results = search.results;
                let n = results.hits.len();
                let more = results.found.is_some_and(|count| count > page.offset + n);
                Ok((
                    results
                        .hits
                        .into_iter()
                        .filter_map(|hit| hit.document.record())
                        .collect(),
                    page.next(n, more),
                ))
            },
        )
        .await
    }

    async fn details(&self, id: &str) -> Result<WorkDetails> {
        let id = numeric_id(PROVIDER, id)?;
        let data: BookData = self.ask(BOOK, json!({ "id": id })).await?;
        let book = data
            .books
            .into_iter()
            .next()
            .ok_or(MetadataError::NotFound(PROVIDER))?;
        let mut work = book
            .document
            .record()
            .ok_or(MetadataError::Malformed(PROVIDER))?;
        work.creators = book
            .contributions
            .into_iter()
            .filter_map(|c| text(c.author?.name))
            .collect();
        let mut print = book.editions;
        print.truncate(50);
        print.retain(|edition| edition.reading_format_id != Some(AUDIO));
        work.include_isbns(
            print
                .iter()
                .flat_map(|e| e.isbn_13.iter().chain(&e.isbn_10)),
        );
        let editions = print
            .into_iter()
            .map(|edition| EditionRecord {
                kind: EditionKind::SingleBook,
                span: Span::BOOK,
                title: text(edition.title),
                isbn: text(edition.isbn_13).or(text(edition.isbn_10)),
                language: edition.language.and_then(|language| text(language.code2)),
                publisher: edition.publisher.and_then(|publisher| text(publisher.name)),
                release_date: text(edition.release_date),
                attribution_url: work.attribution_url.clone(),
            })
            .collect();
        Ok(WorkDetails {
            work,
            editions,
            partial: false,
        })
    }
}

impl MetadataProvider for Hardcover {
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
