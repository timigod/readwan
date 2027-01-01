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
use readwan_acquire::types::{FormatFamily, UnitKind};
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
    pub format_family: Option<FormatFamily>,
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
    Author,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Search {
    #[serde(default)]
    pub q: String,
    #[serde(skip)]
    pub series_ids: Option<Vec<String>>,
    pub group: Option<String>,
    pub status: Option<String>,
    pub include_hidden: Option<String>,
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
    if search.q.len() > 4096 {
        return Err(ApiError::bad("Search text must be at most 4096 bytes."));
    }
    let status = search.status.as_deref().unwrap_or("all");
    if !matches!(status, "all" | "hidden" | "reading" | "finished" | "unread") {
        return Err(ApiError::bad("Unknown reading status."));
    }
    let visibility = match (status, search.include_hidden.as_deref()) {
        ("hidden", _) => 1,
        (_, Some("1" | "true")) => 2,
        _ => 0,
    };
    let allowed_progress = formats_json(principal, Scope::Progress);
    let series = search.series_ids.as_ref().map(|ids| json!(ids).to_string());
    let words: Vec<String> = search.q.split_whitespace().map(str::to_lowercase).collect();
    macro_rules! matching {
        ($columns:literal, $rest:expr) => {
            concat!(
                "SELECT ",
                $columns,
                " FROM server_editions e
                 LEFT JOIN server_progress p ON p.edition_id = e.id AND p.account_id = ?1
                    AND e.format IN (SELECT value FROM json_each(?5))
                 LEFT JOIN server_hidden h ON h.edition_id=e.id AND h.account_id=?1
                 LEFT JOIN server_tracks t ON t.edition_id=e.id
                 WHERE e.format IN (SELECT value FROM json_each(?2)) AND (?3 IS NULL OR e.format = ?3)
                   AND (?6=2 OR (h.edition_id IS NOT NULL)=?6)
                   AND CASE ?7 WHEN 'reading' THEN p.completed=0 AND p.furthest_fraction>0
                         WHEN 'finished' THEN p.completed=1
                         WHEN 'unread' THEN coalesce(p.completed,0)=0 AND coalesce(p.furthest_fraction,0)=0 ELSE 1 END
                   AND (?8 IS NULL OR (e.series IS NOT NULL AND coalesce(t.series_id,e.work_id) IN (SELECT value FROM json_each(?8))))
                   AND NOT EXISTS (SELECT 1 FROM json_each(?4) WHERE instr(e.search_text, value) = 0)
                   AND EXISTS (SELECT 1 FROM server_files f WHERE f.edition_id = e.id AND f.missing = 0)",
                $rest
            )
        };
    }
    macro_rules! page {
        ($order:literal) => {
            matching!("e.*", concat!(" ORDER BY ", $order, "e.sort_key, e.id LIMIT ?9 OFFSET ?10"))
        };
    }
    let list = match search.sort {
        Sort::Title => page!(""),
        Sort::Author => page!("e.creator COLLATE NOCASE, "),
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
        .bind(&allowed_progress)
        .bind(visibility)
        .bind(status)
        .bind(&series)
        .fetch_one(&mut *db)
        .await?;
    let editions = sqlx::query_as(list)
        .bind(principal.account_id())
        .bind(&formats)
        .bind(search.format)
        .bind(&words)
        .bind(&allowed_progress)
        .bind(visibility)
        .bind(status)
        .bind(&series)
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

pub(crate) fn marked_unit(title: &str) -> Option<(UnitKind, f64)> {
    let mut parts = title.split_whitespace().rev();
    let last = parts.next()?;
    let (kind, number) = if let Some(n) = last.strip_prefix('#') {
        (UnitKind::Issue, n)
    } else {
        let kind = match parts.next()?.trim_end_matches('.').to_ascii_lowercase().as_str() {
            "vol" | "volume" => UnitKind::Volume,
            "issue" => UnitKind::Issue,
            "chapter" | "ch" => UnitKind::Chapter,
            _ => return None,
        };
        (kind, last)
    };
    let n = number.parse::<f64>().ok()?;
    (n.is_finite() && n >= 0.).then_some((kind, n))
}

pub(crate) fn unit_label(kind: &str, number: f64) -> String {
    let prefix = match kind {
        "issue" => "Issue",
        "chapter" => "Chapter",
        "volume" => "Vol.",
        "book" => "Book",
        _ => return number.to_string(),
    };
    format!("{prefix} {number}")
}

fn series_order(a: &Value, b: &Value) -> std::cmp::Ordering {
    let ordinal = |r: &Value| r["seriesOrdinal"].as_f64().unwrap_or(f64::INFINITY);
    a["unitKind"]
        .as_str()
        .cmp(&b["unitKind"].as_str())
        .then_with(|| ordinal(a).total_cmp(&ordinal(b)))
        .then_with(|| a["editionId"].as_str().cmp(&b["editionId"].as_str()))
}

pub async fn list(State(app): State<App>, principal: Principal, Query(query): Query<Search>) -> Result<Json<Value>> {
    let Found { mut editions, total } = search(&app, &principal, &query).await?;
    let page_ids: Vec<_> = editions.iter().map(|e| e.id.clone()).collect();
    let page = json!(page_ids).to_string();
    let grouped = query.group.as_deref() == Some("series");
    if grouped
        && !editions.is_empty()
        && (query.limit.is_some()
            || query.offset != 0
            || matches!(query.status.as_deref(), Some("reading" | "finished" | "unread")))
    {
        let series_ids:Vec<String>=sqlx::query_scalar("SELECT DISTINCT coalesce(t.series_id,e.work_id) FROM server_editions e LEFT JOIN server_tracks t ON t.edition_id=e.id WHERE e.series IS NOT NULL AND e.id IN (SELECT value FROM json_each(?))")
           .bind(&page).fetch_all(&app.library.db.read).await?;
        if !series_ids.is_empty() {
            let siblings = Search {
                series_ids: Some(series_ids),
                limit: None,
                offset: 0,
                status: query.status.clone().filter(|s| s == "hidden"),
                ..query.clone()
            };
            let page_set: std::collections::HashSet<_> = page_ids.iter().collect();
            editions.extend(
                search(&app, &principal, &siblings).await?.editions.into_iter().filter(|e| !page_set.contains(&e.id)),
            );
        }
    }
    let ids = json!(editions.iter().map(|e| &e.id).collect::<Vec<_>>()).to_string();
    #[derive(sqlx::FromRow)]
    struct Track {
        edition_id: String,
        series_id: Option<String>,
        ordinal: Option<f64>,
        unit_kind: Option<String>,
        quality_tier: Option<String>,
        work_key: Option<String>,
    }
    let tracks: Vec<Track> =
        sqlx::query_as("SELECT * FROM server_tracks WHERE edition_id IN (SELECT value FROM json_each(?))")
            .bind(&ids)
            .fetch_all(&app.library.db.read)
            .await?;
    let tracks: HashMap<_, _> = tracks.iter().map(|t| (t.edition_id.as_str(), t)).collect();
    let hidden_count:i64=sqlx::query_scalar("SELECT count(*) FROM server_hidden h JOIN server_editions e ON e.id=h.edition_id WHERE h.account_id=?
        AND e.format IN (SELECT value FROM json_each(?)) AND EXISTS(SELECT 1 FROM server_files f WHERE f.edition_id=e.id AND missing=0)")
        .bind(principal.account_id()).bind(formats_json(&principal,Scope::Browse)).fetch_one(&app.library.db.read).await?;
    let hidden: std::collections::HashSet<String> = sqlx::query_scalar(
        "SELECT edition_id FROM server_hidden WHERE account_id=? AND edition_id IN (SELECT value FROM json_each(?))",
    )
    .bind(principal.account_id())
    .bind(&ids)
    .fetch_all(&app.library.db.read)
    .await?
    .into_iter()
    .collect();
    let progress: Vec<Progress> = sqlx::query_as(
        "SELECT * FROM server_progress WHERE account_id = ? AND edition_id IN (SELECT value FROM json_each(?))",
    )
    .bind(principal.account_id())
    .bind(&ids)
    .fetch_all(&app.library.db.read)
    .await?;
    let progress: HashMap<&str, &Progress> = progress.iter().map(|p| (p.edition_id.as_str(), p)).collect();
    for edition in &mut editions {
        if edition.has_cover {
            edition.has_cover = app.library.cover(&edition.id).await.is_some();
        }
    }
    let mut items: Vec<Value> = editions
        .iter()
        .map(|e| {
            let may_see = principal.may(Scope::Progress, e.format.name());
            let t = tracks.get(e.id.as_str());
            let series = e.series.as_ref().map(|_| t.and_then(|t| t.series_id.as_ref()).unwrap_or(&e.work_id));
            let marked=series.and_then(|_|marked_unit(&e.title));
            let ordinal=series.and_then(|_|t.and_then(|t|t.ordinal)).or_else(||marked.map(|(_,n)|n));
            let kind=t.and_then(|t|t.unit_kind.as_deref()).or_else(||marked.map(|(k,_)|k.as_str()));
            let family = e.format_family.unwrap_or_else(|| e.format.family());
            let label=ordinal.zip(kind).map(|(n,k)|unit_label(k,n));
            json!({
                "seriesId":series,"seriesTitle":e.series,"seriesOrdinal":ordinal,"unitLabel":label,"unitKind":kind,
                "formatFamily":family,
                "qualityTier":t.and_then(|t|t.quality_tier.as_ref()),"workKey":t.and_then(|t|t.work_key.as_ref()),
                "nextEditionId":null,"nextTitle":null,"manifestRevision":e.manifest_revision,"coverRevision":e.manifest_revision,"hidden":hidden.contains(&e.id),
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
    if !grouped {
        let next:Vec<(String,String,String)>=sqlx::query_as("SELECT source.edition_id,e.id,e.title FROM server_tracks source
          JOIN server_tracks target ON target.series_id=source.series_id AND target.unit_kind=source.unit_kind
            AND target.ordinal>source.ordinal AND target.ordinal<=source.ordinal+1
          JOIN server_editions e ON e.id=target.edition_id
          LEFT JOIN server_hidden h ON h.account_id=? AND h.edition_id=e.id
          WHERE source.edition_id IN (SELECT value FROM json_each(?)) AND source.unit_kind IN ('volume','issue','chapter','book')
            AND e.format IN (SELECT value FROM json_each(?)) AND (? OR (h.edition_id IS NOT NULL)=?)
            AND EXISTS(SELECT 1 FROM server_files f WHERE f.edition_id=e.id AND missing=0)
          ORDER BY target.ordinal DESC,e.id DESC")
          .bind(principal.account_id()).bind(&page).bind(formats_json(&principal,Scope::Browse))
          .bind(query.status.as_deref()!=Some("hidden") && matches!(query.include_hidden.as_deref(),Some("1"|"true")))
          .bind(query.status.as_deref()==Some("hidden")).fetch_all(&app.library.db.read).await?;
        let next: HashMap<_, _> = next.into_iter().map(|(source, id, title)| (source, (id, title))).collect();
        for item in &mut items {
            if let Some((id, title)) = item["editionId"].as_str().and_then(|id| next.get(id)) {
                item["nextEditionId"] = json!(id);
                item["nextTitle"] = json!(title);
            }
        }
    }
    let mut groups: Vec<Vec<usize>> = vec![];
    let mut indices = HashMap::new();
    for (i, r) in items.iter().enumerate().filter(|_| grouped) {
        if let Some(key) = r["seriesId"].as_str() {
            let ix = *indices.entry(key.to_owned()).or_insert_with(|| {
                groups.push(vec![]);
                groups.len() - 1
            });
            groups[ix].push(i);
        }
    }
    let mut stacks = vec![];
    for mut group in groups {
        group.sort_by(|&a, &b| series_order(&items[a], &items[b]));
        for pair in group.windows(2) {
            let (a, b) = (pair[0], pair[1]);
            if let Some((n, m)) = items[a]["seriesOrdinal"].as_f64().zip(items[b]["seriesOrdinal"].as_f64())
                && matches!(items[a]["unitKind"].as_str(), Some("volume" | "chapter" | "issue" | "book"))
                && items[a]["unitKind"] == items[b]["unitKind"]
                && m > n
                && m <= n + 1.
            {
                items[a]["nextEditionId"] = items[b]["editionId"].clone();
                items[a]["nextTitle"] = items[b]["title"].clone();
            }
        }
        let first = &items[group[0]];
        let last = group
            .iter()
            .map(|&i| &items[i])
            .filter(|r| !r["progress"].is_null())
            .max_by_key(|r| r["progress"]["updatedAt"].as_i64());
        let unread = group.iter().filter(|&&i| items[i]["progress"]["completed"] != true).count();
        let active = last.unwrap_or(first);
        stacks.push(json!({"seriesId":first["seriesId"],"title":first["seriesTitle"],"creator":first["creator"],"format":first["format"],
            "totalOwned":group.len(),"unreadCount":unread,"coverEditionId":first["editionId"],"coverRevision":first["coverRevision"],
            "activeEditionId":active["editionId"],"nextEditionId":active["nextEditionId"],"updatedAt":active["progress"].get("updatedAt").unwrap_or(&active["addedAt"]),
            "addedAt":group.iter().filter_map(|&i|items[i]["addedAt"].as_i64()).max(),"editionIds":group.iter().map(|&i|&items[i]["editionId"]).collect::<Vec<_>>() }));
    }
    items.truncate(page_ids.len());
    if let (Principal::Person(_), Some(service)) = (&principal, &app.acquisition) {
        service.next_unowned(&mut items).await?;
    }
    // A display default must not constrain series matching. A manually linked
    // edition can have a catalogue unit even when its track has none.
    for (item, edition) in items.iter_mut().zip(&editions) {
        if item["unitKind"].is_null() {
            let family = edition.format_family.unwrap_or_else(|| edition.format.family());
            item["unitKind"] = json!(item["nextUnowned"]["unitKind"].as_str().unwrap_or(family.default_unit().as_str()));
        }
    }
    let mut result = json!({"total":total,"offset":query.offset,"items":items,"hiddenCount":hidden_count});
    if query.group.as_deref() == Some("series") {
        result["stacks"] = json!(stacks);
    }
    Ok(Json(result))
}
pub async fn series(State(app): State<App>, principal: Principal, Path(id): Path<String>) -> Result<Json<Value>> {
    let Json(data) = list(
        State(app.clone()),
        principal.clone(),
        Query(Search { series_ids: Some(vec![id.clone()]), group: Some("series".into()), ..Default::default() }),
    )
    .await?;
    let mut stack =
        data["stacks"].as_array().unwrap().iter().find(|s| s["seriesId"] == id).cloned().ok_or(ApiError::NOT_FOUND)?;
    let mut items: Vec<_> = data["items"].as_array().unwrap().iter().filter(|r| r["seriesId"] == id).cloned().collect();
    items.sort_by(series_order);
    let key = items.iter().find_map(|item| item["workKey"].as_str());
    stack["workKey"] = json!(key);
    if let (Principal::Person(person), Some(service), Some(key)) = (principal, &app.acquisition, key) {
        stack["follow"] = service.series_follow(&person.account_id, key).await?;
    }
    stack["items"] = json!(items);
    Ok(Json(stack))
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
    let bytes = app.library.cover(&edition.id).await.ok_or(ApiError::NOT_FOUND)?;
    use sha2::{Digest, Sha256};
    let etag = edition.etag(&format!("cover-{}", crate::library::hex(&Sha256::digest(&bytes))));
    if files::has_current(&headers, &etag) {
        return Ok(files::not_modified(&etag, COVER_CACHE));
    }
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
    w: Option<u32>,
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

/// The original page, an exact bound (`max_width`), or a display bucket (`w`).
pub async fn page(
    State(app): State<App>,
    principal: Principal,
    Path((id, index)): Path<(String, u32)>,
    Query(query): Query<PageQuery>,
    headers: HeaderMap,
) -> Result<Response> {
    // One row for each place the file was seen, so a page turn costs a single query.
    let rows: Vec<PageRow> = sqlx::query_as(
        "SELECT e.format, coalesce(a.path,f.path) AS path, coalesce(a.len,f.len) AS len,
                coalesce(a.mtime_ns,f.mtime_ns) AS mtime_ns, p.media_type, p.data_offset, p.compressed_length,
                p.decoded_length, p.deflated, p.crc32, p.width
         FROM server_editions e
         JOIN pages p ON p.edition_id = e.archive_edition AND p.page_index = ?2
         JOIN server_files f ON f.edition_id = e.id AND f.missing = 0
         LEFT JOIN files a ON a.edition_id=e.archive_edition AND e.id<>substr(e.content_hash,1,32)
         WHERE e.id = ?1 AND (a.path IS NOT NULL OR e.id=substr(e.content_hash,1,32))",
    )
    .bind(&id)
    .bind(index)
    .fetch_all(&app.library.db.read)
    .await?;
    let page = rows.first().ok_or(ApiError::NOT_FOUND)?;
    if !principal.may(Scope::Download, page.format.name()) {
        return Err(ApiError::FORBIDDEN);
    }
    // Round up to preserve device pixels. Legacy max_width is an exact bound.
    let smaller = query.max_width.map(|w| w.clamp(64, 8192))
        .or_else(|| [600, 1200, 1800, 2400].into_iter().find(|&w| query.w.is_some_and(|requested| requested <= w)))
        .filter(|&w| w < page.width);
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
        // Check the source stamp even on a hit, but never queue a hit behind a resize.
        let mut reader = tokio::task::spawn_blocking(open).await?.map_err(files::gone)?;
        let cache = &app.library.display_pages;
        let hit = || cache.get(&etag).map(|bytes| (bytes, "image/jpeg".to_owned()));
        let (bytes, media_type) = if let Some(hit) = hit() {
            hit
        } else {
            let _turn = app.resizing.acquire().await.map_err(ApiError::internal)?;
            if let Some(hit) = hit() {
                hit
            } else {
                let cache = cache.clone();
                let key = etag.clone();
                tokio::task::spawn_blocking(move || {
                    let mut bytes = Vec::with_capacity(location.decoded_length as usize);
                    std::io::Read::read_to_end(&mut reader, &mut bytes)?;
                    if let Some(small) = images::jpeg_at_most(&bytes, width)
                        .and_then(|jpeg| crate::library::tagged_resize(&bytes, jpeg))
                    {
                        let small = bytes::Bytes::from(small);
                        cache.put(key, small.clone());
                        Ok((small, "image/jpeg".to_owned()))
                    } else {
                        Ok((bytes.into(), media_type))
                    }
                }).await?.map_err(files::gone)?
            }
        };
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
