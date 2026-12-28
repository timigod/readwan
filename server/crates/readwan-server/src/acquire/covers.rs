//! Provider URLs never pass through to a reader. No credentials, ambient proxy or automatic redirects.
use crate::{
    App,
    error::{ApiError, Result},
};
use axum::{
    extract::{Path, State},
    response::{IntoResponse, Response},
};
use readwan_acquire::{rules::discover::isbn, types::Provider};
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
            if u.path().starts_with("/img/gcd/covers/") => {}
        "cdn.mangaupdates.com" if u.path().starts_with("/image/") => {}
        "assets.hardcover.app" | "static.metron.cloud" | "comicvine.gamespot.com" => {}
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
        return host == "archive.org"
            && target.query().is_none()
            && matches!(parts.as_slice(),["","download",dir,zip,file] if dir.starts_with("l_covers_") && zip.starts_with(dir) && zip.ends_with(".zip") && file.ends_with("-L.jpg") && file.trim_end_matches("-L.jpg").bytes().all(|c|c.is_ascii_digit()));
    }
    let Some(prefix) = host.strip_suffix(".us.archive.org").and_then(|h| h.strip_prefix("ia")) else {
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
async fn image(mut url: Url) -> Option<Vec<u8>> {
    let ol = url.host_str() == Some("covers.openlibrary.org");
    for _ in 0..3 {
        let host = url.host_str()?;
        let ips: Vec<_> = tokio::net::lookup_host((host, 443)).await.ok()?.collect();
        if ips.is_empty() || ips.iter().any(|s| !public(s.ip())) {
            return None;
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(host, &ips)
            .timeout(Duration::from_secs(5))
            .user_agent("Readwan (+https://readwan.org)")
            .build()
            .ok()?;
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

static LOCKS: [tokio::sync::Mutex<()>; 64] = [const { tokio::sync::Mutex::const_new(()) }; 64];
static FETCH: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
pub(crate) async fn load(app: &App, key: &str) -> Option<Vec<u8>> {
    fetch(app, key, false).await
}
pub(crate) async fn fetch(app: &App, key: &str, refresh: bool) -> Option<Vec<u8>> {
    let service = app.acquire();
    let stripe = key.bytes().fold(0usize, |n, c| (n * 31 + c as usize) % LOCKS.len());
    let _lock = LOCKS[stripe].lock().await;
    let mut rows = service.display_members(key).await.ok()?;
    let path = app.library.cover_path(&format!("discover/{key}"));
    if !refresh && let Some(bytes) = cached(&path).await {
        return Some(bytes);
    }
    rows.sort_by_key(|r| match r.provider {
        Provider::AniList | Provider::Hardcover | Provider::ComicVine | Provider::Metron => 0,
        Provider::MangaUpdates => 1,
        _ => 2,
    });
    let mut urls = vec![];
    let mut numbers = vec![];
    for row in &rows {
        urls.extend(row.cover_url.as_deref().and_then(allowed));
        numbers.extend(row.evidence.isbns.iter().filter_map(|n| isbn(n)));
    }
    let signature = format!("{urls:?}{numbers:?}");
    {
        let mut misses = service.cover_misses.lock().await;
        misses.retain(|_, (_, when)| when.elapsed() < Duration::from_secs(900));
        if !refresh && misses.get(key).is_some_and(|(old, _)| old == &signature) {
            return None;
        }
    }
    let mut tried = std::collections::HashSet::new();
    for round in 0..2 {
        if round == 1 {
            for row in &rows {
                if row.provider == Provider::Metron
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
        for url in urls.drain(..) {
            if !tried.insert(url.clone()) {
                continue;
            }
            let _slot = FETCH.acquire().await.ok()?;
            if let Ok(Some(bytes)) = tokio::time::timeout(Duration::from_secs(7), image(url)).await {
                let temp = path.with_extension(uuid::Uuid::new_v4().to_string());
                tokio::fs::create_dir_all(path.parent()?).await.ok()?;
                tokio::fs::write(&temp, &bytes).await.ok()?;
                tokio::fs::rename(temp, &path).await.ok()?;
                service.cover_misses.lock().await.remove(key);
                return Some(bytes);
            }
        }
    }
    service.cover_misses.lock().await.insert(key.to_owned(), (signature, std::time::Instant::now()));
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
    }
    #[tokio::test]
    #[ignore = "uses public catalogue artwork"]
    async fn live_collection() {
        let bytes = image(allowed("https://covers.openlibrary.org/b/isbn/9781799505259-L.jpg").unwrap()).await.unwrap();
        assert!(image::load_from_memory(&bytes).unwrap().width() > 200);
    }
}
