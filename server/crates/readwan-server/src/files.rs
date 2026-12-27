//! Conditional and range requests (RFC 9110) for whole files, and page streaming.

use std::{io::SeekFrom, path::PathBuf};

use axum::{
    body::Body,
    http::{
        HeaderMap, Method, StatusCode,
        header::{
            ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, ETAG,
            IF_NONE_MATCH, IF_RANGE, RANGE,
        },
    },
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use readwan_archive::{ArchiveError, zip_index::FileStamp};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

use crate::{
    error::{ApiError, Result},
    library::open_unchanged,
};

const CHUNK: usize = 128 << 10;

#[derive(Debug, PartialEq, Eq)]
enum Span {
    Whole,
    /// First and last byte, both included.
    Part(u64, u64),
    Outside,
}

/// One range is honoured. Several at once, or anything malformed, gets the whole file, which the
/// standard allows.
fn span(value: Option<&str>, length: u64) -> Span {
    let parsed = value.and_then(|value| {
        let (unit, spec) = value.split_once('=')?;
        let (start, end) = spec.trim().split_once('-')?;
        let digits = |text: &str| text.bytes().all(|b| b.is_ascii_digit());
        if !unit.trim().eq_ignore_ascii_case("bytes") || !digits(start) || !digits(end) {
            return None;
        }
        // All digits, so the only way to fail is to be larger than any file.
        let number = |text: &str| (!text.is_empty()).then(|| text.parse::<u64>().unwrap_or(u64::MAX));
        match (number(start), number(end)) {
            (None, None) => None,
            (Some(start), Some(end)) if end < start => None,
            range => Some(range),
        }
    });
    match parsed {
        None => Span::Whole,
        Some((None, Some(0))) => Span::Outside,
        Some((Some(start), _)) if start >= length => Span::Outside,
        Some(_) if length == 0 => Span::Outside,
        Some((Some(start), end)) => Span::Part(start, end.unwrap_or(u64::MAX).min(length - 1)),
        Some((None, last)) => Span::Part(length.saturating_sub(last.unwrap_or(0)), length - 1),
    }
}

/// Whether the client already holds this version.
pub fn has_current(headers: &HeaderMap, etag: &str) -> bool {
    headers.get_all(IF_NONE_MATCH).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(|tag| {
        let tag = tag.trim();
        tag == "*" || tag.trim_start_matches("W/") == etag.trim_start_matches("W/")
    })
}

pub fn not_modified(etag: &str, cache: &'static str) -> Response {
    (StatusCode::NOT_MODIFIED, [(ETAG, etag), (CACHE_CONTROL, cache)]).into_response()
}

pub struct Download {
    /// Places to look, in order. The first one still holding the imported bytes is sent.
    pub files: Vec<(PathBuf, FileStamp)>,
    pub media_type: &'static str,
    pub name: String,
    pub etag: String,
}

pub async fn send(method: &Method, headers: &HeaderMap, download: Download) -> Result<Response> {
    const CACHE: &str = "private, max-age=0, must-revalidate";
    let Download { files, media_type, name, etag } = download;
    if has_current(headers, &etag) {
        return Ok(not_modified(&etag, CACHE));
    }
    let (file, length) = tokio::task::spawn_blocking(move || {
        files.iter().find_map(|(path, stamp)| Some((open_unchanged(path, *stamp).ok()?, stamp.len)))
    })
    .await?
    .ok_or(ApiError::FILE_GONE)?;

    let text = |name| headers.get(name).and_then(|v: &axum::http::HeaderValue| v.to_str().ok());
    // A range of an older version would be spliced into the wrong file.
    let same_version = text(IF_RANGE).is_none_or(|tag| tag == etag);
    let range = text(RANGE).filter(|_| *method == Method::GET && same_version);
    let response = Response::builder()
        .header(CONTENT_TYPE, media_type)
        .header(ACCEPT_RANGES, "bytes")
        .header(ETAG, etag)
        .header(CACHE_CONTROL, CACHE);
    let (status, start, size) = match span(range, length) {
        Span::Whole => (StatusCode::OK, 0, length),
        Span::Part(start, end) => (StatusCode::PARTIAL_CONTENT, start, end - start + 1),
        Span::Outside => {
            return Ok(response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CONTENT_RANGE, format!("bytes */{length}"))
                .body(Body::empty())?);
        }
    };
    let mut response = response
        .status(status)
        .header(CONTENT_LENGTH, size)
        .header(CONTENT_DISPOSITION, attachment(&name));
    if status == StatusCode::PARTIAL_CONTENT {
        response = response.header(CONTENT_RANGE, format!("bytes {start}-{}/{length}", start + size - 1));
    }
    if *method == Method::HEAD {
        return Ok(response.body(Body::empty())?);
    }
    let mut file = tokio::fs::File::from_std(file);
    file.seek(SeekFrom::Start(start)).await?;
    Ok(response.body(Body::from_stream(ReaderStream::with_capacity(file.take(size), CHUNK)))?)
}

fn attachment(name: &str) -> String {
    const PLAIN: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_');
    format!("attachment; filename*=UTF-8''{}", utf8_percent_encode(name, PLAIN))
}

/// Send a page as it is decoded. The next chunk is read only when the client wants it, on a
/// blocking thread that is handed back in between.
pub fn stream(first: Bytes, reader: readwan_archive::PageReader) -> Body {
    let start = (Some(first), reader);
    Body::from_stream(futures_util::stream::try_unfold(start, |(ready, mut reader)| async move {
        if let Some(chunk) = ready {
            return Ok(Some((chunk, (None, reader))));
        }
        if reader.remaining() == 0 {
            return Ok(None);
        }
        let (chunk, reader) =
            tokio::task::spawn_blocking(move || read_chunk(&mut reader).map(|chunk| (chunk, reader)))
                .await
                .map_err(std::io::Error::other)??;
        Ok::<_, std::io::Error>(Some((chunk, (None, reader))))
    }))
}

pub fn read_chunk(reader: &mut readwan_archive::PageReader) -> std::io::Result<Bytes> {
    let mut chunk = vec![0u8; (CHUNK as u64).min(reader.remaining()) as usize];
    std::io::Read::read_exact(reader, &mut chunk)?;
    Ok(chunk.into())
}

/// A page that will not open is a missing file, not a server fault, but say so in the log.
pub fn gone(error: ArchiveError) -> ApiError {
    tracing::warn!(%error, "could not read a page");
    ApiError::FILE_GONE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_follow_the_standard() {
        use Span::*;
        for (value, expected) in [
            ("bytes=0-99", Part(0, 99)),
            ("Bytes=0-0", Part(0, 0)),
            ("bytes=900-", Part(900, 999)),
            ("bytes=-100", Part(900, 999)),
            ("bytes=-5000", Part(0, 999)),
            ("bytes=10-5000", Part(10, 999)),
            ("bytes=10-99999999999999999999999", Part(10, 999)),
            ("bytes=1000-", Outside),
            ("bytes=99999999999999999999999-", Outside),
            ("bytes=-0", Outside),
            ("bytes=9-3", Whole),
            ("bytes=-", Whole),
            ("bytes=a-b", Whole),
            ("bytes=+1-5", Whole),
            ("items=0-1", Whole),
            ("bytes=0-1,5-6", Whole),
        ] {
            assert_eq!(span(Some(value), 1000), expected, "{value}");
        }
        assert_eq!(span(None, 1000), Whole);
        assert_eq!(span(Some("bytes=0-"), 0), Outside);
        assert_eq!(span(Some("bytes=-5"), 0), Outside);
    }
}
