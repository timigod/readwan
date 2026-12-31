//! Provider URLs never pass through to a reader. No credentials, ambient proxy or automatic redirects.
use crate::{
    App,
    error::{ApiError, Result},
};
use axum::{
    extract::{Path, State},
    response::{IntoResponse, Response},
};
use readwan_acquire::{
    metadata::{Limit, Pacer, WorkRecord},
    rules::{
        discover::{isbn, publisher},
        title::{key, same_person, words},
    },
    types::{FormatFamily, Provider, UnitKind},
};
use readwan_auth::Person;
use std::{io::Cursor, net::IpAddr, time::Duration};
use url::Url;

pub(super) fn allowed(raw: &str) -> Option<Url> {
    let mut u = Url::parse(raw).ok()?;
    if u.scheme() != "https"
        || u.port().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || u.query().is_some()
    {
        return None;
    }
    match u.host_str()? {
        "covers.openlibrary.org" if u.path().starts_with("/b/id/") || u.path().starts_with("/b/isbn/") => {
            u.set_query(Some("default=false"))
        }
        "s4.anilist.co" if u.path().starts_with("/file/anilistcdn/media/manga/cover/") => {}
        "files1.comics.org" | "files2.comics.org" | "files3.comics.org" | "files4.comics.org" | "www.comics.org"
            if u.path().starts_with("/img/gcd/covers/") || u.path().starts_with("/img/gcd/covers_by_id/") => {}
        "uploads.mangadex.org" if u.path().starts_with("/covers/") && u.path().ends_with(".512.jpg") => {}
        "cdn.mangaupdates.com" if u.path().starts_with("/image/") => {}
        "assets.hardcover.app" | "static.metron.cloud" | "comicvine.gamespot.com" => {}
        _ if apple_cdn(&u) => {}
        _ => return None,
    }
    Some(u)
}
fn public(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => {
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_documentation()
                && matches!(v.octets(), [1..=223, _, _, _])
                && !matches!(v.octets(), [100, 64..=127, _, _] | [198, 18..=19, _, _] | [192, 0, 0, _])
        }
        IpAddr::V6(v) => {
            v.segments()[0] & 0xe000 == 0x2000 && !matches!(v.segments(), [0x2001, 0xdb8, ..] | [0x2002, ..])
        }
    }
}
fn archive_target(from: &Url, target: &Url) -> bool {
    if target.scheme() != "https"
        || target.port().is_some()
        || target.password().is_some()
        || !target.username().is_empty()
        || target.fragment().is_some()
    {
        return false;
    }
    let Some(host) = target.host_str() else {
        return false;
    };
    if from.host_str() == Some("covers.openlibrary.org") {
        let parts: Vec<_> = target.path().split('/').collect();
        let ["", "download", dir, zip, file] = parts.as_slice() else { return false };
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
        let Some(id) = file.strip_suffix("-L.jpg").filter(|id| digits(id)) else { return false };
        // The older collection uses olcovers74/olcovers74-L.zip/749064-L.jpg.
        let legacy = id.parse::<u64>().is_ok_and(|id| id > 0 && *dir == format!("olcovers{}", id / 10_000))
            && *zip == format!("{dir}-L.zip");
        let current = dir.strip_prefix("l_covers_").is_some_and(digits)
            && zip
                .strip_prefix(*dir)
                .and_then(|s| s.strip_prefix('_'))
                .and_then(|s| s.strip_suffix(".zip"))
                .is_some_and(digits);
        return host == "archive.org" && target.query().is_none() && (legacy || current);
    }
    let Some(prefix) = host
        .strip_suffix(".us.archive.org")
        .or_else(|| host.strip_suffix(".ca.archive.org"))
        .and_then(|h| h.strip_prefix("ia").or_else(|| h.strip_prefix("dn")))
    else {
        return false;
    };
    let Some((zip, file)) = from.path().trim_start_matches("/download/").rsplit_once('/') else {
        return false;
    };
    let pairs: Vec<_> = target.query_pairs().collect();
    from.host_str() == Some("archive.org")
        && !prefix.is_empty()
        && prefix.bytes().all(|c| c.is_ascii_digit())
        && target.path() == "/view_archive.php"
        && pairs.len() == 2
        && pairs.iter().any(|(k, v)| k == "file" && v == file)
        && pairs.iter().any(|(k, v)| k == "archive" && v.ends_with(&format!("/items/{zip}")) && !v.contains(".."))
}
async fn image(mut url: Url, mirror: Option<&Books>) -> Option<Vec<u8>> {
    // A loopback test service receives only a validated artwork path, never
    // an arbitrary destination supplied in a catalogue response.
    if let Some(base) = mirror {
        let mut local = base.endpoint.clone();
        local.set_path(url.path());
        url = local;
    }
    let ol = url.host_str() == Some("covers.openlibrary.org");
    for _ in 0..3 {
        let host = url.host_str()?;
        let ips: Vec<_> = tokio::net::lookup_host((host, url.port_or_known_default()?)).await.ok()?.collect();
        if ips.is_empty() || ips.iter().any(|s| if mirror.is_some() { !s.ip().is_loopback() } else { !public(s.ip()) })
        {
            return None;
        }
        let client = if let Some(local) = mirror.filter(|_| host.parse::<IpAddr>().is_ok()) {
            // The fixed numeric loopback endpoint needs no per-request DNS pin.
            local.client.clone()
        } else {
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .resolve_to_addrs(host, &ips)
                .timeout(Duration::from_secs(5))
                .user_agent("Readwan (+https://readwan.org)")
                .build()
                .ok()?
        };
        let mut r = client.get(url.clone()).send().await.ok()?;
        if r.status().is_redirection() && ol {
            let target = Url::parse(r.headers().get("location")?.to_str().ok()?).ok()?;
            if !archive_target(&url, &target) {
                return None;
            }
            url = target;
            continue;
        }
        let mime = r.headers().get("content-type")?.to_str().ok()?.split(';').next()?.to_owned();
        const MAX: usize = 5 * 1024 * 1024;
        if !r.status().is_success() || r.content_length().is_some_and(|l| l > MAX as u64) {
            return None;
        }
        let mut data = vec![];
        while let Some(chunk) = r.chunk().await.ok()? {
            if chunk.len() + data.len() > MAX {
                return None;
            }
            data.extend_from_slice(&chunk)
        }
        return tokio::task::spawn_blocking(move || decode(&data, &mime)).await.ok()?;
    }
    None
}
fn decode(data: &[u8], mime: &str) -> Option<Vec<u8>> {
    let format = image::guess_format(data).ok()?;
    if format.to_mime_type() != mime {
        return None;
    }
    let (w, h) = image::ImageReader::with_format(Cursor::new(data), format).into_dimensions().ok()?;
    if w <= 16 || h <= 16 || w.max(h) > 8192 || w * h > 16_000_000 {
        return None;
    }
    let mut img = image::load_from_memory_with_format(data, format).ok()?;
    if w > 600 {
        img = img.thumbnail(600, 1200)
    }
    let mut bytes = vec![];
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 88).encode_image(&img.to_rgb8()).ok()?;
    Some(bytes)
}

pub(super) fn comic_run(r: &WorkRecord) -> bool {
    r.family == FormatFamily::Comic
        && r.first_year.is_some()
        && publisher(r).is_some()
        && !key(&r.title).is_empty()
        && r.unit_count.is_some_and(|n| n > 0)
}

fn eligible(r: &WorkRecord) -> bool {
    if key(&r.title).is_empty() || r.evidence.doujinshi {
        return false;
    }
    if r.family == FormatFamily::Comic {
        return comic_run(r) && r.evidence.language.as_deref().is_none_or(|l| l == "en");
    }
    r.creators.iter().any(|c| !key(c).is_empty())
}

// Use the issue series' year, not the date of a later paperback or digital reissue.
pub(super) fn subject(rows: &[WorkRecord]) -> Option<&WorkRecord> {
    let family = rows.first()?.family;
    rows.iter()
        .filter(|r| r.family == family && eligible(r))
        .min_by_key(|r| (r.unit_kind != Some(UnitKind::Issue), r.first_year))
}

fn term(r: &WorkRecord) -> String {
    match r.family {
        FormatFamily::Book | FormatFamily::Comic => r.title.clone(),
        _ => format!("{} Vol. 1", r.title),
    }
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Listing {
    kind: String,
    track_name: String,
    collection_name: String,
    artist_name: String,
    genres: Vec<String>,
    genre_ids: Vec<String>,
    release_date: String,
    artwork_url100: String,
}

impl Listing {
    fn matches(&self, r: &WorkRecord) -> bool {
        use FormatFamily::*;
        let title = key(&r.title);
        if self.kind != "ebook" || title.is_empty() {
            return false;
        }
        let comic = self.genre_ids.iter().any(|id| matches!(id.as_str(), "9026" | "10015"))
            || self.genres.iter().any(|g| matches!(g.as_str(), "Comics & Graphic Novels" | "Graphic Novels" | "Manga"));
        let manga = self.genre_ids.iter().any(|id| id == "10016") || self.genres.iter().any(|g| g == "Manga");
        if (r.family == Book) == comic || (r.family == Comic && manga) {
            return false;
        }
        if !r.creators.is_empty() {
            let name = |s: &str| {
                let mut parts = words(s);
                if r.family == Manga {
                    for part in &mut parts {
                        if part.ends_with("ou") {
                            part.pop();
                        }
                    }
                }
                parts
            };
            if !self
                .artist_name
                .split([',', '&'])
                .chain([self.artist_name.as_str()])
                .any(|a| r.creators.iter().any(|c| same_person(&name(a), &name(c))))
            {
                return false;
            }
        }
        let name = if self.track_name.trim().is_empty() { &self.collection_name } else { &self.track_name };
        if r.family == Book {
            return key(name) == title;
        }
        let main = name.split(':').next().unwrap_or_default();
        let track = key(main);
        let first = track == format!("{title}vol1") || track == format!("{title}volume1");
        if r.family != Comic {
            return first || key(name) == title;
        }
        let Some(year) = r.first_year else { return false };
        let year = year.to_string();
        let issue =
            name.rsplit_once('#').is_some_and(|(name, n)| n.trim() == "1" && key(name) == format!("{title}{year}"));
        if issue {
            return true;
        }
        if !(first || key(name) == title) {
            return false;
        }
        let released = self.release_date.get(..4).and_then(|s| s.parse::<i64>().ok());
        released == r.first_year || first && released == r.first_year.map(|y| y.saturating_add(1))
    }

    fn artwork(&self) -> Option<Url> {
        let prefix = self.artwork_url100.strip_suffix("/100x100bb.jpg")?;
        let url = allowed(&format!("{prefix}/600x600bb.jpg"))?;
        apple_cdn(&url).then_some(url)
    }
}

fn apple_cdn(url: &Url) -> bool {
    url.host_str()
        .and_then(|h| h.strip_prefix("is")?.strip_suffix("-ssl.mzstatic.com"))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        && url.path().starts_with("/image/thumb/Publication")
}

pub(super) fn loopback(u: &Url) -> bool {
    match u.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => u.host_str() == Some("localhost"),
    }
}

pub(super) struct Books {
    endpoint: Url,
    pacer: Pacer,
    client: reqwest::Client,
}

impl Books {
    pub(super) fn new(endpoint: Url) -> std::result::Result<Self, crate::StartError> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(4))
            .user_agent("Readwan (+https://readwan.org)")
            .build()?;
        let pacer = Pacer::new(
            std::sync::Arc::new(readwan_acquire::SystemClock::default()),
            Duration::from_secs(5),
            &[Limit { requests: 20, window: Duration::from_secs(60), burst: 4 }],
        );
        Ok(Self { endpoint, pacer, client })
    }

    async fn search(&self, row: &WorkRecord) -> Option<Vec<Url>> {
        self.pacer.turn().await.ok()?;
        let mut url = self.endpoint.clone();
        url.query_pairs_mut()
            .append_pair("term", &term(row))
            .append_pair("media", "ebook")
            .append_pair("country", "us")
            .append_pair("limit", "15");
        let mut response = self.client.get(url).send().await.ok()?;
        if response.status().as_u16() == 429 {
            let delay = response.headers().get("retry-after").and_then(|v| v.to_str().ok()?.parse().ok()).unwrap_or(60);
            self.pacer.close_for(Duration::from_secs(delay.min(86400)));
            return None;
        }
        if !response.status().is_success() {
            return Some(vec![]);
        }
        let mut body = vec![];
        while let Some(chunk) = response.chunk().await.ok()? {
            if body.len() + chunk.len() > 512 * 1024 {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        let data: serde_json::Value = serde_json::from_slice(&body).ok()?;
        Some(
            data["results"]
                .as_array()?
                .iter()
                .take(15)
                .filter_map(|item| serde_json::from_value::<Listing>(item.clone()).ok())
                .filter(|item| item.matches(row))
                .filter_map(|item| item.artwork())
                .collect(),
        )
    }
}

pub(super) async fn cached(path: &std::path::Path) -> Option<Vec<u8>> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let meta = path.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > 5 * 1024 * 1024 {
            return None;
        }
        let bytes = std::fs::read(path).ok()?;
        let (w, h) =
            image::ImageReader::with_format(Cursor::new(&bytes), image::ImageFormat::Jpeg).into_dimensions().ok()?;
        if w <= 16 || h <= 16 || w.max(h) > 8192 || w * h > 16_000_000 {
            return None;
        }
        image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg).ok()?;
        Some(bytes)
    })
    .await
    .ok()?
}

// A new cover URL, ISBN or fallback subject must invalidate a prior miss.
// Search and detail can present the same members in different orders.
fn signature(rows: &[WorkRecord]) -> String {
    let mut inputs: Vec<_> = rows
        .iter()
        .map(|r| {
            format!(
                "{:?}:{}:{:?}:{:?}:{}:{:?}:{:?}",
                r.provider, r.external_id, r.cover_url, r.evidence.isbns, r.title, r.first_year, r.creators
            )
        })
        .collect();
    inputs.sort_unstable();
    inputs.dedup();
    inputs.join("\n")
}

async fn missed(service: &super::Acquisition, key: &str, signature: &str) -> bool {
    service
        .cover_misses
        .lock()
        .await
        .get(key)
        .is_some_and(|(old, when)| old == signature && when.elapsed() < Duration::from_secs(900))
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Artwork {
    Verified,
    Listed,
    Missing,
}

pub(super) async fn artwork(
    app: &App,
    key: &str,
    rows: &[WorkRecord],
    probe_until: Option<tokio::time::Instant>,
) -> Artwork {
    let service = app.acquire();
    let path = app.library.cover_path(&format!("discover/{key}"));
    if cached(&path).await.is_some() {
        return Artwork::Verified;
    }
    if missed(service, key, &signature(rows)).await {
        return Artwork::Missing;
    }
    let listed = rows.iter().any(|r| r.cover_url.as_deref().and_then(allowed).is_some());
    // Bound first-screen probes by a single deadline. Never claim a fallback
    // from a credit, ISBN, issue count or configured service alone.
    if let Some(deadline) = probe_until
        && (!service.local_catalogue || service.books.as_ref().is_some_and(|b| loopback(&b.endpoint)))
        && (listed
            || subject(rows).is_some()
            || rows.iter().any(|r| !r.evidence.isbns.is_empty() || r.provider == Provider::Metron))
        && let Ok(result) = tokio::time::timeout_at(deadline, lookup_cover(app, key, false, Some(rows))).await
    {
        return if result.is_some() { Artwork::Verified } else { Artwork::Missing };
    }
    if listed { Artwork::Listed } else { Artwork::Missing }
}

static LOCKS: [tokio::sync::Mutex<()>; 64] = [const { tokio::sync::Mutex::const_new(()) }; 64];
static FETCH: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
pub(crate) async fn load(app: &App, key: &str) -> Option<Vec<u8>> {
    fetch(app, key, false).await
}
pub(crate) async fn fetch(app: &App, key: &str, refresh: bool) -> Option<Vec<u8>> {
    tokio::time::timeout(Duration::from_secs(10), lookup_cover(app, key, refresh, None)).await.ok().flatten()
}
async fn lookup_cover(app: &App, key: &str, refresh: bool, known: Option<&[WorkRecord]>) -> Option<Vec<u8>> {
    use futures_util::{StreamExt, stream};
    let service = app.acquire();
    let stripe = key.bytes().fold(0usize, |n, c| (n * 31 + c as usize) % LOCKS.len());
    let _lock = LOCKS[stripe].lock().await;
    let mut rows = match known {
        Some(rows) => rows.to_vec(),
        None => service.display_members(key).await.ok()?,
    };
    let path = app.library.cover_path(&format!("discover/{key}"));
    if !refresh && let Some(bytes) = cached(&path).await {
        return Some(bytes);
    }
    let signature = signature(&rows);
    // Display tracks may include abridgements and adaptations credited to
    // the original author. They must not supply a novel's image or ISBN.
    if rows.first().is_some_and(|r| r.family == FormatFamily::Book && r.provider == Provider::OpenLibrary) {
        let lead = rows[0].clone();
        rows.retain(|row| {
            (row.provider == lead.provider && row.external_id == lead.external_id)
                || readwan_acquire::rules::discover::presentation::same_book_printing(&lead, row)
        });
    }
    let lookup = service.books.as_ref().zip(subject(&rows).cloned());
    if !refresh && missed(service, key, &signature).await {
        return None;
    }
    rows.sort_by_key(|r| match r.provider {
        Provider::AniList | Provider::Hardcover | Provider::ComicVine | Provider::Metron => 0,
        Provider::MangaUpdates => 1,
        _ => 2,
    });
    let mut urls: Vec<_> = rows.iter().filter_map(|r| r.cover_url.as_deref().and_then(allowed)).collect();
    // A work's unsorted ISBNs span every translation, including adaptations.
    let mut unique = std::collections::HashSet::new();
    let mut numbers: Vec<_> = rows
        .iter()
        .filter(|r| r.provider != Provider::OpenLibrary || r.evidence.languages.len() <= 1)
        .flat_map(|r| r.evidence.isbns.iter().filter_map(|n| isbn(n)))
        .filter(|n| unique.insert(n.clone()))
        .take(10)
        .collect();
    let mut tried = std::collections::HashSet::new();
    let mirror = service.books.as_ref().filter(|b| service.local_catalogue && loopback(&b.endpoint));
    for round in 0..3 {
        if round == 2
            && (known.is_none() || service.local_catalogue)
            && let Some((books, row)) = &lookup
        {
            urls.extend(books.search(row).await.unwrap_or_default());
        }
        if round == 1 && (!service.local_catalogue || mirror.is_some()) {
            for row in &rows {
                if (row.provider == Provider::Metron
                    || (row.provider == Provider::Gcd && comic_run(row) && lookup.is_none()))
                    && row.cover_url.is_none()
                    && let Ok(Ok(d)) = tokio::time::timeout(
                        Duration::from_secs(4),
                        service.metadata.fetch(row.provider, &row.external_id),
                    )
                    .await
                {
                    urls.extend(d.work.cover_url.as_deref().and_then(allowed));
                    numbers.extend(d.editions.iter().filter_map(|e| isbn(e.isbn.as_deref()?)));
                }
            }
            for number in &numbers {
                urls.extend(allowed(&format!("https://covers.openlibrary.org/b/isbn/{number}-L.jpg")));
            }
        }
        let attempts = urls
            .drain(..)
            .filter(|url| (!service.local_catalogue || mirror.is_some()) && tried.insert(url.clone()))
            .take(10)
            .collect::<Vec<_>>();
        let mut attempts = stream::iter(attempts)
            .map(|url| async move {
                let _slot = FETCH.acquire().await.ok()?;
                // Archived editions require two redirects before the image bytes.
                // The shared first-screen deadline still bounds inline probes.
                let seconds = if url.host_str() == Some("covers.openlibrary.org") { 9 } else { 4 };
                tokio::time::timeout(Duration::from_secs(seconds), image(url, mirror)).await.ok().flatten()
            })
            .buffered(3);
        while let Some(result) = attempts.next().await {
            if let Some(bytes) = result {
                let temp = path.with_extension(uuid::Uuid::new_v4().to_string());
                tokio::fs::create_dir_all(path.parent()?).await.ok()?;
                tokio::fs::write(&temp, &bytes).await.ok()?;
                tokio::fs::rename(temp, &path).await.ok()?;
                service.cover_misses.lock().await.remove(key);
                return Some(bytes);
            }
        }
    }
    let mut misses = service.cover_misses.lock().await;
    misses.retain(|_, (_, when)| when.elapsed() < Duration::from_secs(900));
    misses.insert(key.to_owned(), (signature, std::time::Instant::now()));
    None
}
pub(super) async fn get(State(app): State<App>, _: Person, Path(key): Path<String>) -> Result<Response> {
    let bytes = load(&app, &key).await.ok_or(ApiError::NOT_FOUND)?;
    Ok((
        [
            ("content-type", "image/jpeg"),
            ("cache-control", "private, max-age=86400"),
            ("x-content-type-options", "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_arbitrary_destinations() {
        for url in [
            "http://covers.openlibrary.org/b/id/1-L.jpg",
            "https://covers.openlibrary.org:81/b/id/1-L.jpg",
            "https://cdn.mangaupdates.com.evil.invalid/image/i.jpg",
            "https://a@cdn.mangaupdates.com/image/i.jpg",
            "https://127.0.0.1/image/i.jpg",
            "https://cdn.mangaupdates.com/image/i.jpg?key=x",
        ] {
            assert!(allowed(url).is_none())
        }
        for ip in
            ["127.0.0.1", "169.254.169.254", "10.0.0.1", "::1", "::ffff:127.0.0.1", "192.168.1.1", "100.100.100.100"]
        {
            assert!(!public(ip.parse().unwrap()))
        }
        let ol = allowed("https://covers.openlibrary.org/b/id/15113626-L.jpg").unwrap();
        let archive =
            Url::parse("https://archive.org/download/l_covers_0015/l_covers_0015_11.zip/0015113626-L.jpg").unwrap();
        let last=Url::parse("https://ia800603.us.archive.org/view_archive.php?archive=/25/items/l_covers_0015/l_covers_0015_11.zip&file=0015113626-L.jpg").unwrap();
        assert!(archive_target(&ol, &archive));
        assert!(archive_target(&archive, &last));
        assert!(!archive_target(&ol, &last));
        let old = allowed("https://covers.openlibrary.org/b/id/749064-L.jpg").unwrap();
        let archive = Url::parse("https://archive.org/download/olcovers74/olcovers74-L.zip/749064-L.jpg").unwrap();
        let last = Url::parse("https://ia800106.us.archive.org/view_archive.php?archive=/35/items/olcovers74/olcovers74-L.zip&file=749064-L.jpg").unwrap();
        assert!(archive_target(&old, &archive));
        assert!(archive_target(&archive, &last));
        assert!(!archive_target(
            &old,
            &Url::parse("https://archive.org/download/olcovers74/wrong.zip/749064-L.jpg").unwrap()
        ));
        assert!(allowed("https://files1.comics.org/img/gcd/covers_by_id/1437/w400/1437867.jpg").is_some());
    }
    #[test]
    fn legacy_cover_buckets_and_archive_mirrors_are_exact() {
        let ol = allowed("https://covers.openlibrary.org/b/id/1-L.jpg").unwrap();
        let target = |bucket, id| {
            Url::parse(&format!("https://archive.org/download/olcovers{bucket}/olcovers{bucket}-L.zip/{id}-L.jpg"))
                .unwrap()
        };
        for id in [1, 42, 987, 9999] {
            assert!(archive_target(&ol, &target(0, id)));
        }
        assert!(archive_target(&ol, &target(1, 10000)));
        assert!(!archive_target(&ol, &target(0, 10000)));
        assert!(!archive_target(&ol, &target(7, 749064)));
        assert!(!archive_target(&ol, &target(0, 0)));
        let archive = target(0, 1);
        let mirror = |host| {
            Url::parse(&format!(
                "https://{host}/view_archive.php?archive=/35/items/olcovers0/olcovers0-L.zip&file=1-L.jpg"
            ))
            .unwrap()
        };
        for host in ["ia1.us.archive.org", "ia42.ca.archive.org", "dn7.us.archive.org", "dn88.ca.archive.org"] {
            assert!(archive_target(&archive, &mirror(host)), "{host}");
        }
        for host in [
            "dn.ca.archive.org",
            "iax.us.archive.org",
            "ia1.xx.archive.org",
            "dn4.ca.archive.org.test",
            "other.us.archive.org",
            "dn12.extra.us.archive.org",
            "127.0.0.1",
        ] {
            assert!(!archive_target(&archive, &mirror(host)), "{host}");
        }
    }

    #[tokio::test]
    #[ignore = "uses public catalogue artwork"]
    async fn live_collection() {
        let bytes =
            image(allowed("https://covers.openlibrary.org/b/isbn/9781799505259-L.jpg").unwrap(), None).await.unwrap();
        assert!(image::load_from_memory(&bytes).unwrap().width() > 200);
    }

    fn reference(family: FormatFamily, title: &str, year: i64, author: &str) -> WorkRecord {
        serde_json::from_value(serde_json::json!({
            "family":family, "provider":"gcd","external_id":"1","title":title,"status":"unknown",
            "first_year":year,"unit_count":4,"publisher":"Press","aliases":[],"credits":[],
            "creators":if author.is_empty(){vec![]}else{vec![author]},"attribution_url":""
        }))
        .unwrap()
    }

    #[test]
    fn artwork_requires_a_matching_title_and_known_creator() {
        let novel = reference(FormatFamily::Book, "Gulliver's Travels", 1726, "Jonathan Swift");
        let mut listing = Listing {
            kind: "ebook".into(),
            track_name: "Good Housekeeping Cookbook".into(),
            collection_name: novel.title.clone(),
            artist_name: "Jonathan Swift".into(),
            ..Default::default()
        };
        assert!(!listing.matches(&novel));
        listing.track_name.clear();
        assert!(listing.matches(&novel));
        listing.artist_name = "Someone Else".into();
        assert!(!listing.matches(&novel));
        let comic = reference(FormatFamily::Comic, "The Sandman", 1989, "Neil Gaiman");
        listing.track_name = "The Sandman (1989-) #1".into();
        listing.genres.push("Graphic Novels".into());
        assert!(!listing.matches(&comic));
        listing.artist_name = "Neil Gaiman".into();
        assert!(listing.matches(&comic));
    }

    #[test]
    fn a_description_cannot_identify_a_run() {
        let run = reference(FormatFamily::Comic, "Wave", 2024, "A Writer");
        for description in [
            "Collects Wave (2024) #1-6.",
            "Unlike a volume that collects Wave (2024) #1-6.",
            "The review said \"collecting Wave (2024) #1-6\".",
            "This never collects Wave (2024) #1-6.",
        ] {
            let mut listing: Listing = serde_json::from_value(serde_json::json!({
                "kind":"ebook", "trackName":"Wave By A Writer", "artistName":"A Writer",
                "genreIds":["9026"], "releaseDate":"2026-01-01", "description":description
            }))
            .unwrap();
            assert!(!listing.matches(&run));
            listing.track_name = "Wave Vol. 1".into();
            assert!(!listing.matches(&run));
            listing.track_name = "Wave (2024-) #1".into();
            assert!(listing.matches(&run));
        }
    }

    #[test]
    fn apple_books_requires_the_right_author_format_and_run() {
        use FormatFamily::*;
        let mut hit = Listing {
            kind: "ebook".into(),
            track_name: "Xenocide".into(),
            artist_name: "Larry Kollar".into(),
            genres: vec!["Books".into()],
            release_date: "2011-01-01".into(),
            ..Default::default()
        };
        let mut novel = reference(Book, "Xenocide", 1991, "Orson Scott Card");
        assert!(eligible(&novel));
        assert!(!hit.matches(&novel));
        hit.artist_name = "Card, Orson Scott".into();
        assert!(hit.matches(&novel));
        hit.track_name = "Xenocide Study Guide".into();
        assert!(!hit.matches(&novel));
        novel.creators.clear();
        assert!(!eligible(&novel));
        let old = reference(Comic, "Ultimate Spider-Man", 2000, "");
        let new = reference(Comic, "Ultimate Spider-Man", 2024, "");
        hit.track_name = "Ultimate Spider-Man, Vol. 1: Power and Responsibility".into();
        assert!(!hit.matches(&old));
        hit.genres.push("Comics & Graphic Novels".into());
        assert!(!hit.matches(&old));
        assert!(!hit.matches(&new));
        let mut bat = reference(Comic, "Absolute Batman", 2024, "");
        hit.track_name = "Absolute Batman (2024-) #1".into();
        assert!(hit.matches(&bat));
        hit.release_date = "2025-05-01".into();
        for title in [
            "Absolute Batman (2024-) #12",
            "Absolute Batman (2025-) #1",
            "Absolute Batman Vol 10",
            "Absolute Batman Annual Vol. 1",
        ] {
            hit.track_name = title.into();
            assert!(!hit.matches(&bat));
        }
        hit.track_name = "Absolute Batman Vol. 1: The Zoo".into();
        assert!(hit.matches(&bat));
        bat.publisher = None;
        assert!(!eligible(&bat));
        hit.genres.push("Manga".into());
        for (title, artist) in [("One Piece", "Eiichiro Oda"), ("Berserk", "Kentaro Miura")] {
            let manga = reference(Manga, title, 1990, &artist.replace("o ", "ou "));
            hit.artist_name = artist.into();
            hit.track_name = format!("{title}, Vol. 1");
            assert!(hit.matches(&manga));
            hit.track_name = format!("{title} of Gluttony Vol. 1");
            assert!(!hit.matches(&manga));
        }
        for raw in [
            "https://is1-ssl.mzstatic.com.evil.invalid/image/thumb/Publication/100x100bb.jpg",
            "https://is1-ssl.mzstatic.com/image/thumb/Music/100x100bb.jpg",
            "http://127.0.0.1/100x100bb.jpg",
        ] {
            hit.artwork_url100 = raw.into();
            assert!(hit.artwork().is_none());
        }
    }

    #[tokio::test]
    #[ignore = "uses public catalogue artwork"]
    async fn live_apple_books() {
        use FormatFamily::*;
        let books = Books::new(Url::parse("https://itunes.apple.com/search").unwrap()).unwrap();
        for row in [
            reference(Comic, "Absolute Batman", 2024, ""),
            reference(Comic, "Ultimate Spider-Man", 2024, ""),
            reference(Comic, "Ultimate Spider-Man", 2000, ""),
            reference(Book, "Xenocide", 1991, "Orson Scott Card"),
            reference(Book, "Project Hail Mary", 2021, "Andy Weir"),
            reference(Manga, "Berserk", 1989, "Kentarou Miura"),
            reference(Manga, "One Piece", 1997, "Eiichirou Oda"),
        ] {
            let urls = books.search(&row).await.unwrap();
            let art = urls.first().unwrap_or_else(|| panic!("missing {}", term(&row)));
            assert!(art.path().ends_with("/600x600bb.jpg"));
            let bytes = image(art.clone(), None).await.unwrap();
            let cover = image::load_from_memory(&bytes).unwrap();
            assert!(cover.width() > 200);
            eprintln!("{} {} x {}", term(&row), cover.width(), cover.height());
        }
    }
}
