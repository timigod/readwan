//! Newznab and Torznab share RSS, capability discovery and category numbers.
//! Each configured indexer owns its bucket, including across concurrent calls.
use quick_xml::{Reader, XmlVersion, events::Event};
use std::{sync::Arc, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use url::Url;

use crate::{
    Clock, Error, Result, SystemClock,
    metadata::{Limit, Pacer, Secret, http::retry_after},
    rules::scoring::Candidate,
    transport,
};

pub const MAX_BYTES: u64 = 4 << 20;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
#[repr(u16)]
pub enum Category {
    Books = 7000,
    Ebook = 7020,
    Comics = 7030,
    Manga = 7060,
}

pub const CATEGORIES: &[Category] = &[
    Category::Books,
    Category::Ebook,
    Category::Comics,
    Category::Manga,
];

/// Newznab category families 2, 3 and 5 are movies, audio and TV.
/// Some feeds ignore the requested category or return mixed search results.
/// Missing and site-specific categories still go through title verification.
pub fn permits_reading(categories: &[u32]) -> bool {
    !categories.iter().any(|id| id / 1000 == 3)
        && (categories.iter().any(|id| id / 1000 == 7)
            || !categories.iter().any(|id| matches!(id / 1000, 2 | 5)))
}

pub struct Query<'a> {
    pub text: &'a str,
    pub categories: &'a [Category],
    pub limit: u16,
}

#[derive(Default, Debug)]
pub struct Caps {
    pub search: bool,
    pub book_search: bool,
    pub categories: Vec<u32>,
}

/// Download links may carry credentials. Access the URL explicitly at the
/// transfer boundary, never through formatted diagnostics.
#[derive(Clone)]
pub struct Link(Url);

impl Link {
    pub fn url(&self) -> &Url {
        &self.0
    }
    pub fn into_url(self) -> Url {
        self.0
    }
}

impl std::fmt::Debug for Link {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[redacted]")
    }
}

#[derive(Clone)]
pub struct Hit {
    pub indexer_id: String,
    pub candidate: Candidate,
    pub download: Option<Link>,
    pub magnet: Option<Link>,
    pub infohash: Option<String>,
    pub categories: Vec<u32>,
}

// Even GUIDs, magnets and titles can contain signed links.
impl std::fmt::Debug for Hit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Hit")
            .field("categories", &self.categories)
            .finish_non_exhaustive()
    }
}

pub struct Indexer {
    id: String,
    url: Url,
    key: Secret,
    http: reqwest::Client,
    clock: Arc<dyn Clock>,
    pacer: Pacer,
    advertised: tokio::sync::OnceCell<Caps>,
}

impl Indexer {
    pub fn new(id: String, url: Url, key: Secret) -> Result<Self> {
        Self::paced(
            id,
            url,
            key,
            Arc::new(SystemClock::default()),
            Limit::spaced(1, Duration::from_secs(1)),
        )
    }
    pub fn paced(
        id: String,
        url: Url,
        key: Secret,
        clock: Arc<dyn Clock>,
        limit: Limit,
    ) -> Result<Self> {
        transport::endpoint(&url, &[])?;
        let pacer = Pacer::new(clock.clone(), Duration::from_secs(60), &[limit]);
        Ok(Self {
            id,
            url,
            key,
            clock,
            pacer,
            advertised: Default::default(),
            http: transport::client()?,
        })
    }
    pub async fn caps(&self) -> Result<Caps> {
        Ok(self.request(None).await?.0)
    }
    pub(crate) async fn categories(&self, family: crate::types::FormatFamily) -> Vec<Category> {
        use Category::*;
        let caps = self
            .advertised
            .get_or_try_init(|| async {
                tokio::time::timeout(Duration::from_secs(5), self.caps())
                    .await
                    .map_err(|_| Error::Transport)?
            })
            .await;
        let Ok(caps) = caps else {
            return CATEGORIES.to_vec();
        };
        let desired: &[_] = if family == crate::types::FormatFamily::Book {
            &[Ebook, Books]
        } else {
            &[Comics, Manga, Books]
        };
        desired
            .iter()
            .copied()
            .filter(|&c| caps.categories.contains(&(c as u32)))
            .collect()
    }
    pub async fn search(&self, query: &Query<'_>) -> Result<Vec<Hit>> {
        let mut hits = self.request(Some(query)).await?.1;
        hits.retain(|hit| hit.candidate.reading_category());
        hits.truncate(query.limit.into());
        Ok(hits)
    }

    async fn request(&self, query: Option<&Query<'_>>) -> Result<(Caps, Vec<Hit>)> {
        let mut url = self.url.clone();
        url.query_pairs_mut()
            .append_pair("apikey", self.key.expose())
            .append_pair("t", if query.is_some() { "search" } else { "caps" });
        if let Some(q) = query {
            let categories = q
                .categories
                .iter()
                .map(|&c| (c as u16).to_string())
                .collect::<Vec<_>>()
                .join(",");
            url.query_pairs_mut()
                .append_pair("q", q.text)
                .append_pair("limit", &q.limit.to_string())
                .append_pair("extended", "1");
            if !categories.is_empty() {
                url.query_pairs_mut().append_pair("cat", &categories);
            }
        }
        if self.pacer.closed() {
            return Err(Error::Busy);
        }
        {
            self.pacer.turn().await.map_err(|_| Error::Busy)?;
            let mut response = self
                .http
                .get(url.clone())
                .timeout(Duration::from_secs(10))
                .send()
                .await
                .map_err(|_| Error::Transport)?;
            let status = response.status();
            if status.as_u16() == 429 || status.is_server_error() {
                let delay = retry_after(response.headers(), self.clock.now())
                    .unwrap_or_default()
                    .max(Duration::from_secs(1))
                    .min(Duration::from_secs(86400));
                self.pacer.close_for(delay);
                return Err(Error::Busy);
            }
            if !status.is_success() {
                return Err(Error::Status(status.as_u16()));
            }
            // Keep only a small pipe between the HTTP chunks and the XML event reader.
            let (reader, mut writer) = tokio::io::duplex(16384);
            let pump = async move {
                while let Some(chunk) = response.chunk().await.map_err(|_| Error::Transport)? {
                    writer.write_all(&chunk).await?;
                }
                writer.shutdown().await?;
                Ok::<_, Error>(())
            };
            let (_, feed) = tokio::try_join!(pump, parse(reader, &self.id, query.is_none()))?;
            Ok(feed)
        }
    }
}

#[derive(Default)]
struct Item {
    id: String,
    title: String,
    link: String,
    enclosure: Option<String>,
    magnet: Option<String>,
    hash: Option<String>,
    bytes: Option<u64>,
    categories: Vec<u32>,
}

impl Item {
    fn finish(self, indexer: &str) -> Option<Hit> {
        let url = |raw: &str| Url::parse(raw.trim()).ok();
        let link = url(&self.link);
        let download = self
            .enclosure
            .as_deref()
            .and_then(url)
            .or_else(|| link.clone())
            .filter(|u| matches!(u.scheme(), "http" | "https"));
        let magnet = self
            .magnet
            .as_deref()
            .and_then(url)
            .or(link)
            .filter(|u| u.scheme() == "magnet");
        let id = if self.id.trim().is_empty() {
            self.hash.clone().or_else(|| {
                magnet
                    .as_ref()
                    .or(download.as_ref())
                    .map(ToString::to_string)
            })?
        } else {
            self.id.trim().to_owned()
        };
        let name = self.title.trim().to_owned();
        if name.is_empty() {
            return None;
        }
        // GUIDs can themselves be download URLs with credentials.
        use sha2::{Digest, Sha256};
        let id = hex::encode(Sha256::digest(format!("{indexer}\0{id}")));
        Some(Hit {
            indexer_id: indexer.into(),
            candidate: Candidate {
                categories: self.categories.clone(),
                id,
                name,
                bytes: self.bytes,
            },
            download: download.map(Link),
            magnet: magnet.map(Link),
            infohash: self.hash,
            categories: self.categories,
        })
    }
}

/// Pull events directly from an asynchronous byte stream. No DTD, resolver or
/// custom entities. Only predefined XML escapes and character references.
pub async fn parse(
    input: impl AsyncRead + Unpin,
    indexer: &str,
    caps: bool,
) -> Result<(Caps, Vec<Hit>)> {
    let mut reader = Reader::from_reader(BufReader::new(input.take(MAX_BYTES + 1)));
    reader.config_mut().expand_empty_elements = true;
    let mut depth = 0usize;
    let mut seen = false;
    let mut result = Caps::default();
    let mut hits = vec![];
    let mut item: Option<Item> = None;
    let mut field = String::new();
    let mut value = String::new();
    let mut buf = vec![];
    loop {
        buf.clear();
        let event = reader.read_event_into_async(&mut buf).await;
        if reader.get_ref().get_ref().limit() == 0 {
            return Err(Error::Oversize);
        }
        match event.map_err(|_| Error::Response)? {
            Event::DocType(_) => return Err(Error::Response),
            Event::Start(tag) => {
                let local = tag.local_name();
                let name = local.as_ref();
                if depth == 0 {
                    if seen || name != if caps { "caps" } else { "rss" } {
                        return Err(Error::Response);
                    }
                    seen = true;
                }
                depth += 1;
                if depth > 48 || name == "error" {
                    return Err(Error::Response);
                }
                let mut attrs = std::collections::HashMap::new();
                for attr in tag.attributes() {
                    let attr = attr.map_err(|_| Error::Response)?;
                    attrs.insert(
                        attr.key.0,
                        attr.normalized_value(XmlVersion::Implicit1_0)
                            .map_err(|_| Error::Response)?
                            .into_owned(),
                    );
                    if attrs.len() > 64 {
                        return Err(Error::Response);
                    }
                }
                let get = |k| attrs.get(k).map_or("", String::as_str);
                if caps {
                    let available = get("available") == "yes";
                    match name {
                        "search" => result.search = available,
                        "book-search" => result.book_search = available,
                        "category" | "subcat" => result.categories.extend(get("id").parse::<u32>()),
                        _ => (),
                    }
                } else if name == "item" {
                    if item.is_some() || hits.len() >= 5000 {
                        return Err(Error::Response);
                    }
                    item = Some(Item::default());
                } else if let Some(i) = item.as_mut() {
                    field = name.into();
                    value.clear();
                    match name {
                        "enclosure" => {
                            let url = get("url");
                            if url.starts_with("magnet:") {
                                i.magnet = Some(url.into());
                            } else {
                                i.enclosure = Some(url.into());
                            }
                            i.bytes = get("length").parse().ok().or(i.bytes);
                        }
                        "attr" => {
                            let v = get("value");
                            match get("name") {
                                "size" => i.bytes = v.parse().ok().or(i.bytes),
                                "category" => i.categories.extend(v.parse::<u32>()),
                                "magneturl" => i.magnet = Some(v.into()),
                                "infohash" => i.hash = Some(v.into()),
                                "guid" => i.id = v.into(),
                                _ => (),
                            }
                        }
                        _ => (),
                    }
                }
            }
            Event::Text(text) => {
                if depth == 0 && !text.trim().is_empty() {
                    return Err(Error::Response);
                }
                if item.is_some() {
                    value.push_str(&text);
                }
            }
            Event::CData(text) if depth > 0 => value.push_str(&text),
            Event::GeneralRef(r) if depth > 0 => {
                let escaped = format!("&{};", r.as_ref());
                value
                    .push_str(&quick_xml::escape::unescape(&escaped).map_err(|_| Error::Response)?);
            }
            Event::End(tag) => {
                depth = depth.checked_sub(1).ok_or(Error::Response)?;
                let local = tag.local_name();
                let name = local.as_ref();
                if name == "item" {
                    hits.extend(item.take().and_then(|i| i.finish(indexer)));
                } else if name == field
                    && let Some(i) = item.as_mut()
                {
                    match name {
                        "title" => i.title = std::mem::take(&mut value),
                        "guid" => i.id = std::mem::take(&mut value),
                        "link" => i.link = std::mem::take(&mut value),
                        "category" => i.categories.extend(value.trim().parse::<u32>()),
                        "size" => i.bytes = value.trim().parse().ok().or(i.bytes),
                        _ => (),
                    }
                    field.clear();
                }
            }
            Event::Eof if seen && depth == 0 => return Ok((result, hits)),
            Event::Comment(_) | Event::PI(_) | Event::Decl(_) => (),
            _ => return Err(Error::Response),
        }
    }
}
