//! The Axum server under test: page, geometry and progress routes, plus loopback-only `/bench`
//! routes that let the harness start scans and read counters.

use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex, atomic::{AtomicBool, AtomicUsize, Ordering}},
    task::{Context, Poll},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::Body,
    extract::{self, State},
    http::{HeaderMap, Response, StatusCode, header},
    response::IntoResponse,
    routing::{get, post, put},
};
use bytes::Bytes;
use hyper::body::{Frame, SizeHint};
use readwan_archive::{
    ImportOptions, ImportOutcome, PageReader, Store, import_file,
    store::{DeviceToken, Progress, StoreError},
    zip_index::CompressionMethod,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, mpsc};

use crate::monotonic_ns;

const CHUNK: usize = 64 << 10;

#[derive(Clone)]
struct App {
    store: Store,
    root: PathBuf,
    scan: Arc<Scan>,
    stop: Arc<Notify>,
    wake: Arc<WakeProbe>,
}

#[derive(Default)]
struct WakeProbe(Mutex<Vec<f64>>);

impl WakeProbe {
    fn start() -> Arc<Self> {
        let probe = Arc::new(Self::default());
        let shared = Arc::downgrade(&probe);
        std::thread::spawn(move || {
            const NAP: Duration = Duration::from_millis(10);
            while let Some(probe) = shared.upgrade() {
                let started = Instant::now();
                std::thread::sleep(NAP);
                let late = started.elapsed().saturating_sub(NAP).as_secs_f64() * 1000.0;
                probe.0.lock().unwrap_or_else(|e| e.into_inner()).push(late);
            }
        });
        probe
    }

    fn p95(&self) -> f64 {
        let mut late = self.0.lock().unwrap_or_else(|e| e.into_inner()).clone();
        late.sort_by(f64::total_cmp);
        late.get(late.len() * 95 / 100).copied().unwrap_or(0.0)
    }
}

#[derive(Default)]
struct Scan {
    active: AtomicBool,
    cancelled: AtomicBool,
    totals: Mutex<ScanTotals>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScanTotals {
    pub added: usize,
    pub already_known: usize,
    pub unchanged: usize,
    /// Refusals by file kind, with the reason given for the first one.
    pub refused: BTreeMap<String, (usize, String)>,
    pub seconds: f64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub scanning: bool,
    pub totals: ScanTotals,
    pub editions: usize,
    pub peak_rss_kib: u64,
    pub sqlite_version: String,
    pub cpus: usize,
    /// 95th percentile delay in waking an idle thread on the server's CPUs, in milliseconds.
    /// This is the machine's own noise: no request can be answered faster than its wake-ups.
    pub wake_delay_p95_ms: f64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct EditionRow {
    pub id: i64,
    pub pages: u32,
    pub deflated: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ScanRequest {
    /// Folder under the corpus root.
    pub folder: String,
    /// Only the first files, for warming up.
    pub limit: Option<usize>,
}

pub fn run(root: &Path, database: &Path, port_file: &Path) {
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("start runtime");
    runtime.block_on(async {
        let store = Store::open(database).await.expect("open store");
        let stop = Arc::new(Notify::new());
        let app = App { store, root: root.to_owned(), scan: Arc::default(), stop: stop.clone(), wake: WakeProbe::start() };
        let router = Router::new()
            .route("/editions/{edition}/pages/{page}", get(page))
            .route("/editions/{edition}/pages/{page}/geometry", get(geometry))
            .route("/editions/{edition}/progress", put(progress))
            .route("/bench/editions", get(editions))
            .route("/bench/status", get(status))
            .route("/bench/scan", post(start_scan))
            .route("/bench/accounts/{limit}", post(create_account))
            .route("/bench/devices/{account}", post(add_device))
            .route("/bench/revoke/{account}", post(revoke))
            .route("/bench/stop", post(stop_server))
            .with_state(app);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind loopback");
        let port = listener.local_addr().expect("local address").port();
        // Written whole, then renamed, so the client never reads half a number.
        let partial = port_file.with_extension("partial");
        std::fs::write(&partial, port.to_string()).expect("write port");
        std::fs::rename(partial, port_file).expect("publish port");
        axum::serve(listener, router)
            .with_graceful_shutdown(async move { stop.notified().await })
            .await
            .expect("serve");
    });
}

struct Failure(StatusCode);

impl IntoResponse for Failure {
    fn into_response(self) -> axum::response::Response {
        self.0.into_response()
    }
}

impl From<StoreError> for Failure {
    fn from(e: StoreError) -> Self {
        Self(match e {
            StoreError::Unauthorized => StatusCode::UNAUTHORIZED,
            StoreError::DeviceLimit { .. } => StatusCode::CONFLICT,
            StoreError::NotFound => StatusCode::NOT_FOUND,
            other => {
                eprintln!("store: {other}");
                StatusCode::INTERNAL_SERVER_ERROR
            }
        })
    }
}

type Reply<T> = Result<T, Failure>;

fn token(headers: &HeaderMap) -> Reply<DeviceToken> {
    let hex = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok()?.strip_prefix("Bearer "))
        .filter(|t| t.len() == 64 && t.is_ascii())
        .ok_or(Failure(StatusCode::UNAUTHORIZED))?;
    let mut bytes = [0u8; 32];
    for (i, b) in bytes.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).map_err(|_| Failure(StatusCode::UNAUTHORIZED))?;
    }
    Ok(DeviceToken(bytes))
}

fn token_text(token: &DeviceToken) -> String {
    token.0.iter().map(|b| format!("{b:02x}")).collect()
}

async fn page(
    State(app): State<App>,
    extract::Path((edition, page)): extract::Path<(i64, u32)>,
    headers: HeaderMap,
) -> Reply<Response<Body>> {
    let found = app.store.page(&token(&headers)?, edition, page).await?;
    let whole = found.location.decoded_length;
    let stored = found.location.method == CompressionMethod::Stored;
    let range = headers
        .get(header::RANGE)
        .filter(|_| stored)
        .and_then(|v| parse_range(v.to_str().ok()?, whole));

    // Opening and the first read happen before the headers go out, so a missing or replaced file
    // still gets a proper error status.
    // It runs on this thread, not a pool thread, to spare a handover on every page turn; Tokio
    // moves other work off this worker meanwhile, so a slow disk holds up nobody else.
    let opened = tokio::task::block_in_place(move || {
        let path = Path::new(&found.path);
        let mut reader = match range {
            Some((start, end)) => {
                PageReader::open_range(path, found.stamp, &found.location, start, end - start + 1)?
                    .ok_or(readwan_archive::ArchiveError::NoPages)?
            }
            None => PageReader::open(path, found.stamp, &found.location)?,
        };
        let length = reader.remaining();
        let first = read_chunk(&mut reader)?;
        Ok::<_, readwan_archive::ArchiveError>((reader, first, length))
    });
    let (reader, first, length) = opened.map_err(|e| {
        eprintln!("page: {e}");
        Failure(StatusCode::GONE)
    })?;

    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, found.media_type)
        .header(header::CONTENT_LENGTH, length)
        .header(header::ACCEPT_RANGES, if stored { "bytes" } else { "none" })
        .header(header::CACHE_CONTROL, "private, no-store")
        .header("x-content-type-options", "nosniff");
    if let Some((start, end)) = range {
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{whole}"));
    }
    response
        .body(Body::new(PageBody::stream(reader, first, length)))
        .map_err(|_| Failure(StatusCode::INTERNAL_SERVER_ERROR))
}

/// One satisfiable `bytes=` range. Anything else is ignored and gets the whole page, as HTTP allows.
fn parse_range(value: &str, length: u64) -> Option<(u64, u64)> {
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    let last = length.checked_sub(1)?;
    let range = if start.is_empty() {
        (length.saturating_sub(end.parse().ok().filter(|&n: &u64| n > 0)?), last)
    } else {
        (start.parse().ok()?, if end.is_empty() { last } else { end.parse::<u64>().ok()?.min(last) })
    };
    (range.0 <= range.1).then_some(range)
}

fn read_chunk(reader: &mut PageReader) -> std::io::Result<Bytes> {
    let mut chunk = vec![0u8; CHUNK.min(reader.remaining() as usize)];
    let mut filled = 0;
    while filled < chunk.len() {
        filled += reader.read(&mut chunk[filled..])?;
    }
    Ok(chunk.into())
}

/// Streams a page two chunks ahead of the client. No thread is held while a slow client reads.
struct PageBody {
    chunks: mpsc::Receiver<std::io::Result<Bytes>>,
    remaining: u64,
}

impl PageBody {
    fn stream(mut reader: PageReader, first: Bytes, length: u64) -> Self {
        let (send, chunks) = mpsc::channel(2);
        tokio::spawn(async move {
            let mut next = Ok(first);
            while let Ok(chunk) = next {
                if send.send(Ok(chunk)).await.is_err() || reader.remaining() == 0 {
                    return;
                }
                let read = tokio::task::spawn_blocking(move || {
                    let chunk = read_chunk(&mut reader);
                    (reader, chunk)
                });
                match read.await {
                    Ok((r, chunk)) => (reader, next) = (r, chunk),
                    Err(_) => return,
                }
            }
            if let Err(e) = next {
                // Ends the connection early, so the client sees a failed page and not a short one.
                let _ = send.send(Err(e)).await;
            }
        });
        Self { chunks, remaining: length }
    }
}

impl hyper::body::Body for PageBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<std::io::Result<Frame<Bytes>>>> {
        self.chunks.poll_recv(cx).map(|chunk| {
            chunk.map(|c| {
                c.map(|bytes| {
                    self.remaining -= bytes.len() as u64;
                    Frame::data(bytes)
                })
            })
        })
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.remaining)
    }
}

async fn geometry(
    State(app): State<App>,
    extract::Path((edition, page)): extract::Path<(i64, u32)>,
    headers: HeaderMap,
) -> Reply<impl IntoResponse> {
    app.store.authorize(&token(&headers)?).await?;
    let json = app.store.geometry(edition, page).await?;
    Ok(([(header::CONTENT_TYPE, "application/json")], json))
}

async fn progress(
    State(app): State<App>,
    extract::Path(edition): extract::Path<i64>,
    headers: HeaderMap,
    Json(progress): Json<Progress>,
) -> Reply<StatusCode> {
    app.store.save_progress(&token(&headers)?, edition, progress).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn editions(State(app): State<App>) -> Reply<Json<Vec<EditionRow>>> {
    let rows = app.store.editions().await?;
    Ok(Json(rows.into_iter().map(|(id, pages, deflated)| EditionRow { id, pages, deflated }).collect()))
}

async fn create_account(State(app): State<App>, extract::Path(limit): extract::Path<u32>) -> Reply<String> {
    Ok(app.store.create_account("bench", Some(limit)).await?.to_string())
}

async fn add_device(State(app): State<App>, extract::Path(account): extract::Path<i64>) -> Reply<String> {
    Ok(token_text(&app.store.add_device(account, "bench").await?))
}

/// Replies with the system-wide monotonic time just after the commit.
async fn revoke(State(app): State<App>, extract::Path(account): extract::Path<i64>) -> Reply<String> {
    app.store.revoke_account(account).await?;
    Ok(monotonic_ns().to_string())
}

async fn status(State(app): State<App>) -> Reply<Json<Status>> {
    let scanning = app.scan.active.load(Ordering::SeqCst);
    let totals = app.scan.totals.lock().unwrap_or_else(|e| e.into_inner()).clone();
    Ok(Json(Status {
        scanning,
        totals,
        editions: if scanning { 0 } else { app.store.editions().await?.len() },
        peak_rss_kib: peak_rss_kib(),
        sqlite_version: app.store.sqlite_version().to_owned(),
        cpus: std::thread::available_parallelism().map_or(0, |n| n.get()),
        wake_delay_p95_ms: app.wake.p95(),
    }))
}

fn peak_rss_kib() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let line = status.lines().find_map(|l| l.strip_prefix("VmHWM:"));
    line.and_then(|l| l.trim().trim_end_matches("kB").trim().parse().ok()).expect("Linux reports VmHWM")
}

/// Files already being imported are finished; the rest wait for the next scan.
async fn stop_server(State(app): State<App>) {
    app.scan.cancelled.store(true, Ordering::SeqCst);
    app.stop.notify_one();
}

async fn start_scan(State(app): State<App>, Json(request): Json<ScanRequest>) -> StatusCode {
    if app.scan.active.swap(true, Ordering::SeqCst) {
        return StatusCode::CONFLICT;
    }
    let runtime = tokio::runtime::Handle::current();
    std::thread::spawn(move || {
        scan(&runtime, &app.store, &app.root.join(&request.folder), request.limit, &app.scan);
        app.scan.active.store(false, Ordering::SeqCst);
    });
    StatusCode::ACCEPTED
}

fn scan(runtime: &tokio::runtime::Handle, store: &Store, folder: &Path, limit: Option<usize>, scan: &Scan) {
    let started = Instant::now();
    let mut files: Vec<PathBuf> = std::fs::read_dir(folder)
        .expect("library folder is readable")
        .filter_map(|e| Some(e.ok()?.path()))
        .collect();
    files.sort();
    files.truncate(limit.unwrap_or(usize::MAX));
    let next = AtomicUsize::new(0);
    let lock = || scan.totals.lock().unwrap_or_else(|e| e.into_inner());
    *lock() = ScanTotals::default();
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(8);
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| {
                // On Linux this applies to the calling thread only. Reading always comes first.
                let _ = rustix::process::setpriority_process(None, 10);
                while let Some(path) = files.get(next.fetch_add(1, Ordering::Relaxed)) {
                    if scan.cancelled.load(Ordering::SeqCst) {
                        return;
                    }
                    let outcome = import_file(runtime, store, path, &ImportOptions::default());
                    let mut t = lock();
                    t.seconds = started.elapsed().as_secs_f64();
                    match outcome {
                        Ok(ImportOutcome::Added { .. }) => t.added += 1,
                        Ok(ImportOutcome::AlreadyKnown { .. }) => t.already_known += 1,
                        Ok(ImportOutcome::Unchanged { .. }) => t.unchanged += 1,
                        Err(e) => {
                            let stem = path.file_stem().unwrap_or_default().to_string_lossy();
                            let kind = stem.trim_end_matches(|c: char| c.is_ascii_digit()).trim_end_matches('-');
                            t.refused.entry(kind.to_owned()).or_insert((0, e.to_string())).0 += 1;
                        }
                    }
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::parse_range;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range("bytes=900-", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=-5000", 1000), Some((0, 999)));
        assert_eq!(parse_range("bytes=10-5000", 1000), Some((10, 999)));
        for ignored in ["bytes=1000-", "bytes=9-3", "bytes=-0", "bytes=a-b", "items=0-1", "bytes=0-1,5-6"] {
            assert_eq!(parse_range(ignored, 1000), None, "{ignored}");
        }
        assert_eq!(parse_range("bytes=0-", 0), None);
    }
}
