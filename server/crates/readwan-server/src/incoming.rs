//! The watched `incoming` folder, and finding books already in the library folder.
//!
//! Whatever delivers books writes to `temporary`, which is never read, and renames finished files
//! into `ready`. A good file moves into the library. A bad one moves to `quarantine`, next to a
//! note that says why.

use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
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
const RETRY_AFTER: Duration = Duration::from_secs(60);
const SCAN_EVERY: Duration = Duration::from_secs(600);
const MAX_DEPTH: usize = 16;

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
fn walk(root: &Path) -> io::Result<Vec<PathBuf>> {
    fn visit(folder: &Path, depth: usize, found: &mut Vec<PathBuf>) -> io::Result<()> {
        for entry in fs::read_dir(folder)? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let path = entry.path();
            if !entry.file_type()?.is_dir() {
                found.push(path);
            } else if depth < MAX_DEPTH
                && let Err(error) = visit(&path, depth + 1, found)
            {
                tracing::warn!(folder = %path.display(), %error, "could not read a folder");
            }
        }
        Ok(())
    }
    let mut found = Vec::new();
    visit(root, 0, &mut found)?;
    found.sort();
    Ok(found)
}

async fn files_in(root: PathBuf) -> io::Result<Vec<PathBuf>> {
    tokio::task::spawn_blocking(move || walk(&root)).await.map_err(io::Error::other)?
}

fn stamp(path: &Path) -> Option<FileStamp> {
    FileStamp::of(&fs::File::open(path).ok()?).ok()
}

impl App {
    /// Import everything in `ready` now.
    pub async fn import_incoming_once(&self) -> io::Result<ImportReport> {
        let files = files_in(self.incoming.ready()).await?;
        self.import_ready(files).await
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
                Err(_) => continue,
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
                    tracing::warn!(file, reason, "import postponed");
                    report.postponed.push(Problem { file, reason });
                }
                Err(AddError::Unusable(reason)) => {
                    match quarantine(&path, &self.incoming.quarantine(), &relative, &reason) {
                        Ok(()) => {
                            tracing::warn!(file, reason, "quarantined");
                            report.quarantined.push(Problem { file, reason });
                        }
                        Err(error) => {
                            tracing::error!(file, reason, %error, "could not quarantine a bad file");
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
        let _handoff = match &self.acquisition {
            Some(service) => Some(service.handoff.lock().await),
            None => None,
        };
        // A crash can leave retired files in place or a verified handoff awaiting indexing.
        let mut reserved: Vec<String> =
            sqlx::query_scalar("SELECT j.value FROM server_operations o,json_each(o.paths) j")
                .fetch_all(&self.library.db.read)
                .await
                .map_err(io::Error::other)?;
        if let Some(service) = &self.acquisition {
            let pending: Vec<String> = sqlx::query_scalar(
                "SELECT owned_library_edition_id FROM editions WHERE instr(owned_library_edition_id,'/')>0",
            )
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
        let mut files = files_in(self.library_dir.clone()).await?;
        files.retain(|p| !reserved.iter().any(|s| Path::new(s) == p));

        let workers = std::thread::available_parallelism().map_or(1, |n| n.get() / 2).clamp(1, 4);
        let added = Mutex::new(Vec::new());
        futures_util::stream::iter(files)
            .for_each_concurrent(workers, async |path| {
                let relative = path.strip_prefix(&self.library_dir).unwrap_or(&path).to_owned();
                let Some(stamp) = stamp(&path).filter(|s| s.len > 0) else { return };
                let known_bad = |bad: &HashMap<PathBuf, FileStamp>| bad.get(&path) == Some(&stamp);
                if known_bad(&self.refused.lock().unwrap_or_else(|e| e.into_inner())) {
                    return;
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
                    Err(AddError::Later(reason)) => {
                        tracing::warn!(file = %relative.display(), reason, "could not add a file, will try again");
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
            service.sync_missing(self).await.map_err(io::Error::other)?;
        }
        Ok(added)
    }

    pub(crate) async fn watch_incoming(self) {
        // A file must look the same twice in a row, in case something writes straight to `ready`.
        let mut seen: HashMap<PathBuf, FileStamp> = HashMap::new();
        let mut postponed: HashMap<PathBuf, Instant> = HashMap::new();
        loop {
            match files_in(self.incoming.ready()).await {
                Ok(files) => {
                    let mut now = HashMap::new();
                    let mut settled = Vec::new();
                    for path in files {
                        let stamp = stamp(&path);
                        let waiting = postponed.get(&path).is_some_and(|at| at.elapsed() < RETRY_AFTER);
                        // A dangling link has no stamp and is quarantined right away.
                        if !waiting && (stamp.is_none() || seen.get(&path) == stamp.as_ref()) {
                            settled.push(path.clone());
                        }
                        now.extend(stamp.map(|stamp| (path, stamp)));
                    }
                    seen = now;
                    postponed.retain(|path, _| seen.contains_key(path));
                    if !settled.is_empty() {
                        match self.import_ready(settled).await {
                            Ok(report) => {
                                let ready = self.incoming.ready();
                                let again = report.postponed.iter().map(|p| (ready.join(&p.file), Instant::now()));
                                postponed.extend(again);
                            }
                            Err(error) => tracing::error!(%error, "import failed"),
                        }
                    }
                }
                Err(error) => tracing::error!(%error, "could not read the incoming folder"),
            }
            tokio::time::sleep(LOOK_EVERY).await;
        }
    }

    pub(crate) async fn watch_library(self) {
        loop {
            if let Err(error) = self.scan_library().await {
                tracing::error!(%error, "could not read the library folder");
            }
            let _ = tokio::time::timeout(SCAN_EVERY, self.rescan.notified()).await;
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
    if path.is_dir() { walk(path) } else { Ok(vec![path.to_owned()]) }
}
