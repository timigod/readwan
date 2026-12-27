//! The library as readers see it: the list, manifests, covers, pages and files.

use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, Query, State},
    http::{
        HeaderMap, Method,
        header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG},
    },
    response::{IntoResponse, Response},
};
use readwan_archive::{CompressionMethod, PageLocation, PageReader, zip_index::FileStamp};
use readwan_auth::{Principal, Scope};
use readwan_core::{DetectedPanel, NormRect, PageGeometryManifest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    App,
    error::{ApiError, Result},
    files, images,
    library::{Format, Section},
    sync::{self, Progress, formats_json},
};

const COVER_CACHE: &str = "private, max-age=3600";
/// The bytes behind a page address never change: the address contains the file's own hash.
const PAGE_CACHE: &str = "private, max-age=31536000, immutable";

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Edition {
    pub id: String,
    pub work_id: String,
    pub content_hash: String,
    pub format: Format,
    pub direction: String,
    pub title: String,
    pub creator: Option<String>,
    pub series: Option<String>,
    pub language: Option<String>,
    pub byte_length: i64,
    pub page_count: Option<i64>,
    pub sections: String,
    pub has_cover: bool,
    pub archive_edition: Option<i64>,
    pub manifest_revision: i64,
    pub added_at: i64,
}

impl Edition {
    pub fn file_name(&self) -> String {
        let extension = match self.format {
            Format::Epub => "epub",
            Format::Pdf => "pdf",
            _ => "cbz",
        };
        let title: String = self.title.chars().map(|c| if "/\\:*?\"<>|".contains(c) { ' ' } else { c }).collect();
        format!("{title}.{extension}")
    }

    fn etag(&self, part: &str) -> String {
        format!("\"{}-{part}\"", self.id)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sort {
    #[default]
    Title,
    /// Newest in the library first.
    Added,
    /// Last read first, then unread books by title.
    Recent,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Search {
    #[serde(default)]
    pub q: String,
    pub format: Option<Format>,
    #[serde(default)]
    pub sort: Sort,
    #[serde(default)]
    pub offset: u32,
    /// Everything when left out.
    pub limit: Option<u32>,
}

pub struct Found {
    pub total: i64,
    pub editions: Vec<Edition>,
}

/// Books that are on disk now, among the formats this request may browse.
pub async fn search(app: &App, principal: &Principal, search: &Search) -> Result<Found> {
    let formats = formats_json(principal, Scope::Browse);
    if formats == "[]" {
        return Err(ApiError::FORBIDDEN);
    }
    // Every word must appear, in any order.
    let words: Vec<String> = search.q.split_whitespace().take(16).map(str::to_lowercase).collect();
    macro_rules! matching {
        ($columns:literal, $rest:expr) => {
            concat!(
                "SELECT ", $columns, " FROM server_editions e
                 LEFT JOIN server_progress p ON p.edition_id = e.id AND p.account_id = ?1
                 WHERE e.format IN (SELECT value FROM json_each(?2)) AND (?3 IS NULL OR e.format = ?3)
                   AND NOT EXISTS (SELECT 1 FROM json_each(?4) WHERE instr(e.search_text, value) = 0)
                   AND EXISTS (SELECT 1 FROM server_files f WHERE f.edition_id = e.id AND f.missing = 0)",
                $rest
            )
        };
    }
    macro_rules! page {
        ($order:literal) => {
            matching!("e.*", concat!(" ORDER BY ", $order, "e.sort_key, e.id LIMIT ?5 OFFSET ?6"))
        };
    }
    let list = match search.sort {
        Sort::Title => page!(""),
        Sort::Added => page!("e.added_at DESC, "),
        Sort::Recent => page!("p.updated_at IS NULL, p.updated_at DESC, "),
    };
    let words = json!(words).to_string();
    let mut db = app.library.db.read.begin().await?;
    let total = sqlx::query_scalar(matching!("count(*)", ""))
        .bind(principal.account_id())
        .bind(&formats)
        .bind(search.format)
        .bind(&words)
        .fetch_one(&mut *db)
        .await?;
    let editions = sqlx::query_as(list)
        .bind(principal.account_id())
        .bind(&formats)
        .bind(search.format)
        .bind(&words)
        .bind(search.limit.map_or(-1, i64::from))
        .bind(search.offset)
        .fetch_all(&mut *db)
        .await?;
    Ok(Found { total, editions })
}

/// One book, if it is on disk and this request may do `scope` with it.
pub async fn edition(app: &App, principal: &Principal, scope: Scope, id: &str) -> Result<Edition> {
    let edition: Edition = sqlx::query_as(
        "SELECT * FROM server_editions e WHERE id = ?
         AND EXISTS (SELECT 1 FROM server_files f WHERE f.edition_id = e.id AND f.missing = 0)",
    )
    .bind(id)
    .fetch_optional(&app.library.db.read)
    .await?
    .ok_or(ApiError::NOT_FOUND)?;
    if !principal.may(scope, edition.format.name()) {
        return Err(ApiError::FORBIDDEN);
    }
    Ok(edition)
}

pub async fn list(State(app): State<App>, principal: Principal, Query(query): Query<Search>) -> Result<Json<Value>> {
    let Found { total, editions } = search(&app, &principal, &query).await?;
    let progress: Vec<Progress> = sqlx::query_as("SELECT * FROM server_progress WHERE account_id = ?")
        .bind(principal.account_id())
        .fetch_all(&app.library.db.read)
        .await?;
    let progress: HashMap<&str, &Progress> = progress.iter().map(|p| (p.edition_id.as_str(), p)).collect();
    let items: Vec<Value> = editions
        .iter()
        .map(|e| {
            let may_see = principal.may(Scope::Progress, e.format.name());
            json!({
                "editionId": e.id,
                "workId": e.work_id,
                "libraryId": e.format,
                "contentHash": e.content_hash,
                "title": e.title,
                "creator": e.creator,
                "series": e.series,
                "language": e.language,
                "format": e.format,
                "defaultDirection": e.direction,
                "pageCount": e.page_count,
                "byteLength": e.byte_length,
                "hasCover": e.has_cover,
                "addedAt": e.added_at,
                "progress": progress.get(e.id.as_str()).filter(|_| may_see).map(|p| json!({
                    "epoch": p.state.epoch,
                    "resumeLocator": p.state.resume_locator,
                    "furthestLocator": p.state.furthest_locator,
                    "completed": p.state.completed,
                    "updatedAt": p.updated_at,
                })),
            })
        })
        .collect();
    Ok(Json(json!({ "total": total, "offset": query.offset, "items": items })))
}

// --- manifest ---------------------------------------------------------------------------------

/// `PublicationManifest` in `packages/core/source-adapter.ts`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicationManifest {
    edition_id: String,
    work_id: String,
    content_hash: String,
    manifest_revision: i64,
    title: String,
    format: Format,
    default_direction: String,
    chapters: Vec<ChapterManifest>,
}

#[derive(Debug, Serialize)]
struct ChapterManifest {
    id: String,
    title: String,
    ordinal: usize,
    pages: Vec<PageManifest>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PageManifest {
    index: u32,
    width: u32,
    height: u32,
    is_greyscale: bool,
    is_spread: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    paired_with_next: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    crop_rect: Option<NormRect>,
    #[serde(flatten)]
    guide: Option<Guide>,
}

/// Left out altogether when no panels were found.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Guide {
    panels: Vec<DetectedPanel>,
    reading_order: Vec<String>,
    order_confidence: f32,
}

impl PageManifest {
    fn of(page: PageGeometryManifest, spread_with: Option<u32>) -> Self {
        Self {
            index: page.page_index,
            width: page.width,
            height: page.height,
            is_greyscale: page.is_greyscale,
            is_spread: page.is_spread,
            paired_with_next: (spread_with == Some(page.page_index + 1)).then_some(true),
            crop_rect: page.crop_rect,
            guide: (!page.panels.is_empty()).then_some(Guide {
                panels: page.panels,
                reading_order: page.reading_order,
                order_confidence: page.order_confidence.clamp(0.0, 1.0),
            }),
        }
    }
}

/// Comics have one chapter, so a page's index in it is also its index in `/pages/{index}`. Books
/// have one chapter per spine entry and no pages: the browser lays them out.
pub async fn manifest(
    State(app): State<App>,
    principal: Principal,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response> {
    const CACHE: &str = "private, no-cache";
    let edition = edition(&app, &principal, Scope::Browse, &id).await?;
    let etag = edition.etag(&format!("m{}", edition.manifest_revision));
    if files::has_current(&headers, &etag) {
        return Ok(files::not_modified(&etag, CACHE));
    }
    let sections: Vec<Section> = serde_json::from_str(&edition.sections)?;
    let chapter = |ordinal: usize, title: String, pages| ChapterManifest {
        id: format!("section-{ordinal}"),
        title,
        ordinal,
        pages,
    };
    let chapters = if sections.is_empty() {
        let rows: Vec<(String, Option<u32>)> =
            sqlx::query_as("SELECT geometry, spread_with FROM pages WHERE edition_id = ? ORDER BY page_index")
                .bind(edition.archive_edition)
                .fetch_all(&app.library.db.read)
                .await?;
        let pages = rows
            .into_iter()
            .map(|(geometry, spread_with)| Ok(PageManifest::of(serde_json::from_str(&geometry)?, spread_with)))
            .collect::<Result<_>>()?;
        vec![chapter(0, edition.title.clone(), pages)]
    } else {
        sections.into_iter().enumerate().map(|(i, s)| chapter(i, s.title, Vec::new())).collect()
    };
    let manifest = PublicationManifest {
        edition_id: edition.id,
        work_id: edition.work_id,
        content_hash: edition.content_hash,
        manifest_revision: edition.manifest_revision,
        title: edition.title,
        format: edition.format,
        default_direction: edition.direction,
        chapters,
    };
    Ok(([(ETAG, etag.as_str()), (CACHE_CONTROL, CACHE)], Json(manifest)).into_response())
}

// --- bytes ------------------------------------------------------------------------------------

pub async fn cover(
    State(app): State<App>,
    principal: Principal,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response> {
    let edition = edition(&app, &principal, Scope::Browse, &id).await?;
    if !edition.has_cover {
        return Err(ApiError::NOT_FOUND);
    }
    let etag = edition.etag(&format!("cover-{}", edition.manifest_revision));
    if files::has_current(&headers, &etag) {
        return Ok(files::not_modified(&etag, COVER_CACHE));
    }
    let bytes = tokio::fs::read(app.library.cover_path(&edition.id)).await.map_err(|_| ApiError::NOT_FOUND)?;
    Ok(([(CONTENT_TYPE, "image/jpeg"), (ETAG, &etag), (CACHE_CONTROL, COVER_CACHE)], bytes).into_response())
}

pub async fn file(
    State(app): State<App>,
    principal: Principal,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response> {
    let edition = edition(&app, &principal, Scope::Download, &id).await?;
    let download = files::Download {
        files: app.library.files(&edition.id).await?,
        media_type: edition.format.media_type(),
        name: edition.file_name(),
        etag: format!("\"{}\"", edition.content_hash),
    };
    files::send(&method, &headers, download).await
}

#[derive(Deserialize)]
pub struct PageQuery {
    max_width: Option<u32>,
}

#[derive(sqlx::FromRow)]
struct PageRow {
    format: Format,
    path: String,
    len: i64,
    mtime_ns: i64,
    media_type: String,
    data_offset: i64,
    compressed_length: i64,
    decoded_length: i64,
    deflated: bool,
    crc32: u32,
    width: u32,
}

/// A page's own bytes, or a smaller JPEG when `max_width` is below its real width.
pub async fn page(
    State(app): State<App>,
    principal: Principal,
    Path((id, index)): Path<(String, u32)>,
    Query(query): Query<PageQuery>,
    headers: HeaderMap,
) -> Result<Response> {
    // One row for each place the file was seen, so a page turn costs a single query.
    let rows: Vec<PageRow> = sqlx::query_as(
        "SELECT e.format, f.path, f.len, f.mtime_ns, p.media_type, p.data_offset, p.compressed_length,
                p.decoded_length, p.deflated, p.crc32, p.width
         FROM server_editions e
         JOIN pages p ON p.edition_id = e.archive_edition AND p.page_index = ?2
         JOIN server_files f ON f.edition_id = e.id AND f.missing = 0
         WHERE e.id = ?1",
    )
    .bind(&id)
    .bind(index)
    .fetch_all(&app.library.db.read)
    .await?;
    let page = rows.first().ok_or(ApiError::NOT_FOUND)?;
    if !principal.may(Scope::Download, page.format.name()) {
        return Err(ApiError::FORBIDDEN);
    }
    let smaller = query.max_width.map(|w| w.clamp(64, 8192)).filter(|&w| w < page.width);
    let etag = match smaller {
        Some(width) => format!("\"{id}-{index}-w{width}\""),
        None => format!("\"{id}-{index}\""),
    };
    if files::has_current(&headers, &etag) {
        return Ok(files::not_modified(&etag, PAGE_CACHE));
    }
    let location = PageLocation {
        data_offset: page.data_offset as u64,
        compressed_length: page.compressed_length as u64,
        decoded_length: page.decoded_length as u64,
        method: if page.deflated { CompressionMethod::Deflated } else { CompressionMethod::Stored },
        crc32: page.crc32,
    };
    let media_type = page.media_type.clone();
    let open = move || {
        let mut last = readwan_archive::ArchiveError::FileChanged;
        for row in &rows {
            let stamp = FileStamp { len: row.len as u64, mtime_ns: row.mtime_ns };
            match PageReader::open(row.path.as_ref(), stamp, &location) {
                Ok(reader) => return Ok(reader),
                Err(error) => last = error,
            }
        }
        Err(last)
    };

    if let Some(width) = smaller {
        // Decoding is the one expensive thing a page request can do, so only a few run at once.
        let _turn = app.resizing.acquire().await.map_err(ApiError::internal)?;
        let small = tokio::task::spawn_blocking(move || {
            let mut bytes = Vec::with_capacity(location.decoded_length as usize);
            std::io::Read::read_to_end(&mut open()?, &mut bytes)?;
            let small = images::jpeg_at_most(&bytes, width);
            Ok(small.map(|b| (b, "image/jpeg".to_owned())).unwrap_or((bytes, media_type)))
        })
        .await?;
        let (bytes, media_type) = small.map_err(files::gone)?;
        let headers = [(CONTENT_TYPE, media_type), (ETAG, etag), (CACHE_CONTROL, PAGE_CACHE.to_owned())];
        return Ok((headers, bytes).into_response());
    }
    // The first read happens before the headers go out, so a damaged page is still an error status.
    let (reader, first) = tokio::task::spawn_blocking(move || {
        let mut reader = open()?;
        let first = files::read_chunk(&mut reader)?;
        Ok((reader, first))
    })
    .await?
    .map_err(files::gone)?;
    Ok(Response::builder()
        .header(CONTENT_TYPE, media_type)
        .header(CONTENT_LENGTH, location.decoded_length)
        .header(ETAG, etag)
        .header(CACHE_CONTROL, PAGE_CACHE)
        .body(files::stream(first, reader))?)
}

pub async fn progress_for(app: &App, account: &str, edition: &str) -> Result<Option<Progress>> {
    let mut db = app.library.db.read.acquire().await?;
    Ok(sync::progress(&mut db, account, edition).await?)
}
