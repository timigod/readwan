//! The watched `incoming` folder, and finding books already in the library folder.
//!
//! Whatever delivers books writes to `temporary`, which is never read, and renames finished files
//! into `ready`. A good file moves into the library. A bad one moves to `quarantine`, next to a
//! note that says why.

use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, atomic::{AtomicBool, Ordering}},
    time::{Duration, Instant},
};

use axum::{Json, extract::State};
use futures_util::StreamExt;
use readwan_archive::zip_index::FileStamp;
use readwan_auth::{Person, Role};
use serde::Serialize;

use crate::{
    App,
    error::{ApiError, Result},
    library::{AddError, Outcome, Place, move_into},
};

const LOOK_EVERY: Duration = Duration::from_secs(5);
const SCAN_EVERY: Duration = Duration::from_secs(600);
const MAX_DEPTH: usize = 16;

#[derive(Default)]
pub(crate) struct ScanHealth(Mutex<ScanState>);

#[derive(Default)]
struct ScanState {
    consecutive_errors: u32,
    first_failure: Option<Instant>,
    last_healthy: Option<Instant>,
}

impl ScanHealth {
    pub(crate) fn tick(&self, healthy: bool) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if healthy {
            *state = ScanState { last_healthy: Some(Instant::now()), ..Default::default() };
        } else {
            state.first_failure.get_or_insert_with(Instant::now);
            state.consecutive_errors = state.consecutive_errors.saturating_add(1);
        }
    }

    // A persisted retry can outlive the worker. Observing it starts the grace
    // period on restart, but polling during backoff is not another attempt.
    pub(crate) fn waiting_for_retry(&self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.first_failure.get_or_insert_with(Instant::now);
    }

    pub(crate) fn failing(&self) -> bool {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.consecutive_errors >= 3
            || state.first_failure.is_some_and(|at| at.elapsed() >= Duration::from_secs(15))
            // Leave room for a full library scan and a long import under the shared lock.
            || state.last_healthy.is_some_and(|at| at.elapsed() > SCAN_EVERY * 3)
    }
}

#[derive(Debug, Clone)]
pub struct Incoming(PathBuf);

impl Incoming {
    pub fn open(root: PathBuf) -> io::Result<Self> {
        for folder in ["temporary", "ready", "quarantine"] {
            fs::create_dir_all(root.join(folder))?;
        }
        Ok(Self(root))
    }

    pub fn ready(&self) -> PathBuf {
        self.0.join("ready")
    }

    pub fn quarantine(&self) -> PathBuf {
        self.0.join("quarantine")
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported: Vec<Imported>,
    /// The library already had these exact bytes.
    pub already_known: Vec<Imported>,
    pub quarantined: Vec<Problem>,
    /// Left in place, to be tried again.
    pub postponed: Vec<Problem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    pub file: String,
    pub edition_id: String,
}

#[derive(Debug, Serialize)]
pub struct Problem {
    pub file: String,
    pub reason: String,
}

/// Files below `root`, sorted. Hidden ones are skipped and folder links are not followed.
#[derive(Default)]
struct Walk {
    files: Vec<PathBuf>,
    incomplete: bool,
}

fn walk(root: &Path) -> io::Result<Walk> {
    fn visit(folder: &Path, depth: usize, found: &mut Walk) -> io::Result<()> {
        for entry in fs::read_dir(folder)? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let path = entry.path();
            if !entry.file_type()?.is_dir() {
                found.files.push(path);
            } else if depth < MAX_DEPTH
                && let Err(error) = visit(&path, depth + 1, found)
            {
                found.incomplete = true;
                tracing::warn!(%error, "could not read a subfolder");
            }
        }
        Ok(())
    }
    let mut found = Walk::default();
    visit(root, 0, &mut found)?;
    found.files.sort();
    Ok(found)
}

async fn files_in(root: PathBuf) -> io::Result<Walk> {
    tokio::task::spawn_blocking(move || walk(&root)).await.map_err(io::Error::other)?
}

fn stamp(path: &Path) -> Option<FileStamp> {
    FileStamp::of(&fs::File::open(path).ok()?).ok()
}

impl App {
    /// Import everything in `ready` now.
    pub async fn import_incoming_once(&self) -> io::Result<ImportReport> {
        let files = files_in(self.incoming.ready()).await?;
        self.import_ready(files.files).await
    }

    async fn import_ready(&self, files: Vec<PathBuf>) -> io::Result<ImportReport> {
        // The watcher and an owner's "import now" must not take the same file twice.
        let _one_at_a_time = self.importing.lock().await;
        let ready = self.incoming.ready();
        let mut report = ImportReport::default();
        for path in files {
            let relative = path.strip_prefix(&ready).unwrap_or(&path).to_owned();
            let file = relative.to_string_lossy().into_owned();
            let is_link = match fs::symlink_metadata(&path) {
                Ok(meta) => !meta.is_file(),
                // Taken by an earlier pass.
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => {
                    report.postponed.push(Problem { file, reason: error.to_string() });
                    continue;
                }
            };
            let outcome = if is_link {
                Err(AddError::Unusable("links are not accepted, only files".to_owned()))
            } else {
                self.library.add(&path, &relative, Place::Into(self.library_dir.clone())).await
            };
            match outcome {
                Ok(outcome) => {
                    let imported = Imported { file, edition_id: outcome.edition().to_owned() };
                    tracing::info!(file = imported.file, edition = imported.edition_id, "imported");
                    match outcome {
                        Outcome::Added(_) => report.imported.push(imported),
                        _ => report.already_known.push(imported),
                    }
                }
                Err(AddError::Later(reason)) => {
                    tracing::warn!("incoming import postponed");
                    report.postponed.push(Problem { file, reason });
                }
                Err(AddError::Unusable(reason)) => {
                    match quarantine(&path, &self.incoming.quarantine(), &relative, &reason) {
                        Ok(()) => {
                            tracing::warn!(file, reason, "quarantined");
                            report.quarantined.push(Problem { file, reason });
                        }
                        Err(error) => {
                            tracing::error!(kind = ?error.kind(), "could not quarantine a bad file");
                            report.postponed.push(Problem { file, reason });
                        }
                    }
                }
            }
        }
        self.tell_about_books(report.imported.iter().map(|book| book.edition_id.clone()).collect());
        Ok(report)
    }

    /// Add books that were put straight into the library folder, and hide ones taken out of it.
    pub async fn scan_library(&self) -> io::Result<Vec<Imported>> {
        let _scan = self.importing.lock().await;
        let Walk { mut files, incomplete } = files_in(self.library_dir.clone()).await?;
        let failed = AtomicBool::new(incomplete);
        // A crash can leave retired files in place or a verified handoff awaiting indexing.
        let mut reserved: Vec<String> =
            sqlx::query_scalar("SELECT j.value FROM server_operations o,json_each(o.paths) j")
                .fetch_all(&self.library.db.read)
                .await
                .map_err(io::Error::other)?;
        if let Some(service) = &self.acquisition {
            let pending: Vec<String> = sqlx::query_scalar("SELECT path FROM pending_publications")
                .fetch_all(&service.db)
                .await
                .map_err(io::Error::other)?;
            reserved.extend(
                pending
                    .iter()
                    .filter_map(|s| Path::new(s).file_name())
                    .map(|f| self.library_dir.join(f).to_string_lossy().into_owned()),
            );
        }
        files.retain(|p| !reserved.iter().any(|s| Path::new(s) == p));

        let removed = self.library.removed_sources().await.map_err(io::Error::other)?;
        let workers = std::thread::available_parallelism().map_or(1, |n| n.get() / 2).clamp(1, 4);
        let added = Mutex::new(Vec::new());
        futures_util::stream::iter(files)
            .for_each_concurrent(workers, async |path| {
                let relative = path.strip_prefix(&self.library_dir).unwrap_or(&path).to_owned();
                let Some(stamp) = stamp(&path) else {
                    if path.try_exists().unwrap_or(true) {
                        failed.store(true, Ordering::Relaxed);
                    }
                    return;
                };
                let known_bad = |bad: &HashMap<PathBuf, FileStamp>| bad.get(&path) == Some(&stamp);
                if known_bad(&self.refused.lock().unwrap_or_else(|e| e.into_inner())) {
                    return;
                }
                if let Some(hash) = removed.get(&path) {
                    match crate::library::Library::matches_source(&path, hash).await {
                        Ok(true) => return,
                        Ok(false) => {}
                        Err(_) => {
                            failed.store(true, Ordering::Relaxed);
                            return;
                        }
                    }
                }
                match self.library.add(&path, &relative, Place::Here).await {
                    Ok(Outcome::Unchanged(_)) => {}
                    Ok(outcome) => {
                        tracing::info!(file = %relative.display(), "added to the library");
                        if let Outcome::Added(edition_id) = outcome {
                            added.lock().unwrap_or_else(|e| e.into_inner()).push(Imported {
                                file: relative.to_string_lossy().into_owned(),
                                edition_id,
                            });
                        }
                    }
                    Err(AddError::Later(_)) => {
                        failed.store(true, Ordering::Relaxed);
                        tracing::warn!("library import postponed");
                    }
                    Err(AddError::Unusable(reason)) => {
                        tracing::warn!(file = %relative.display(), reason, "skipped a file in the library folder");
                        self.refused.lock().unwrap_or_else(|e| e.into_inner()).insert(path, stamp);
                    }
                }
            })
            .await;
        let added = added.into_inner().unwrap_or_else(|e| e.into_inner());
        self.tell_about_books(added.iter().map(|book| book.edition_id.clone()).collect());
        self.library.mark_missing(&self.library_dir).await.map_err(io::Error::other)?;
        if let Some(service) = &self.acquisition {
            let _handoff = service.handoff.lock().await;
            service.sync_missing(self).await.map_err(io::Error::other)?;
        }
        if failed.into_inner() {
            return Err(io::Error::other("library scan incomplete"));
        }
        Ok(added)
    }

    pub(crate) async fn watch_incoming(self) {
        // A file must look the same twice in a row, in case something writes straight to `ready`.
        let mut seen: HashMap<PathBuf, FileStamp> = HashMap::new();
        loop {
            let healthy = match files_in(self.incoming.ready()).await {
                Ok(Walk { files, incomplete }) => {
                    let mut now = HashMap::new();
                    let mut settled = Vec::new();
                    for path in files {
                        let stamp = stamp(&path);
                        // A dangling link has no stamp and is quarantined right away.
                        if stamp.is_none() || seen.get(&path) == stamp.as_ref() {
                            settled.push(path.clone());
                        }
                        now.extend(stamp.map(|stamp| (path, stamp)));
                    }
                    seen = now;
                    if settled.is_empty() {
                        // After an outage the first sight of a queued file only
                        // establishes its stamp. Wait for the actual import.
                        !incomplete && (seen.is_empty() || !self.health.incoming.failing())
                    } else {
                        match self.import_ready(settled).await {
                            Ok(report) => !incomplete && report.postponed.is_empty(),
                            Err(error) => {
                                tracing::error!(%error, "import failed");
                                false
                            }
                        }
                    }
                }
                Err(error) => {
                    tracing::error!(%error, "could not read the incoming folder");
                    false
                }
            };
            self.health.incoming.tick(healthy);
            tokio::time::sleep(LOOK_EVERY).await;
        }
    }

    pub(crate) async fn watch_library(self) {
        loop {
            let result = self.scan_library().await;
            self.health.library.tick(result.is_ok());
            let interval = if let Err(error) = result {
                tracing::error!(%error, "could not read the library folder");
                LOOK_EVERY
            } else {
                SCAN_EVERY
            };
            let _ = tokio::time::timeout(interval, self.rescan.notified()).await;
        }
    }
}

fn quarantine(path: &Path, folder: &Path, relative: &Path, reason: &str) -> io::Result<()> {
    let placed = move_into(path, folder, relative)?;
    let mut note = placed.into_os_string();
    note.push(".error.txt");
    fs::write(note, format!("{reason}\n"))
}

/// Import what is waiting and look through the library folder again.
pub async fn import_now(State(app): State<App>, person: Person) -> Result<Json<ImportReport>> {
    if person.0.role != Role::Owner {
        return Err(ApiError::FORBIDDEN);
    }
    // Its own task, so closing the browser does not stop an import or scan half way.
    let report = tokio::spawn(async move {
        let mut report = app.import_incoming_once().await?;
        let scanned = app.scan_library().await?;
        report.imported.extend(scanned);
        Ok::<_, io::Error>(report)
    })
    .await??;
    Ok(Json(report))
}

/// One file, or every file in a folder.
pub(crate) fn books_at(path: &Path) -> io::Result<Vec<PathBuf>> {
    if path.is_dir() { Ok(walk(path)?.files) } else { Ok(vec![path.to_owned()]) }
}
