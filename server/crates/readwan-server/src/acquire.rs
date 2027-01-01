//! The acquisition catalogue lives in acquire.db. Only display data and verified
//! files cross into the library, and only public fields cross the HTTP boundary.
mod batch;
mod canonical;
pub(crate) mod covers;
mod discover;
mod follows;
mod next;
mod requests;
mod settings;
mod selector;
mod worker;

use std::{path::PathBuf, sync::Arc, time::Duration};

use axum::{
    Router,
    http::StatusCode,
    routing::{delete, get, patch, post},
};
use readwan_acquire::{
    Error, Store, SystemClock,
    db::Work,
    metadata::{MetadataError, MetadataRouter},
    types::Provider,
    worker::Worker,
};
use readwan_auth::{Auth, Role};
use serde::Deserialize;
use sqlx::{
    SqlitePool,
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
};
use tokio::sync::{Mutex, Notify};

use crate::{
    App, StartError,
    config::Settings,
    error::{ApiError, Result},
};

pub(super) struct Acquisition {
    store: Store,
    auth: Auth,
    // Reverse lookups and server-only bookkeeping absent from the engine's public API.
    pub(crate) db: SqlitePool,
    metadata: MetadataRouter,
    books: Option<covers::Books>,
    pub(crate) can_download: bool,
    progress_lock: Mutex<()>,
    local_catalogue: bool,
    worker: Worker,
    published: PathBuf,
    cover_dir: PathBuf,
    wake: Notify,
    cap: u32,
    auto_approve: bool,
    catalogue: Mutex<()>,
    cover_misses: Mutex<std::collections::HashMap<String, (String, std::time::Instant)>>,
    pub(crate) handoff: Arc<Mutex<()>>,
    running: Mutex<()>,
}

impl Acquisition {
    pub(super) async fn open(
        settings: &Settings,
        auth: Auth,
        companion: Option<Arc<readwan_companion::Companion>>,
    ) -> std::result::Result<Option<Arc<Self>>, StartError> {
        let args = &settings.acquire;
        if !args.enabled() {
            return Ok(None);
        }
        // Signed providers have a ready folder too. Keep it away from the ordinary
        // incoming watcher, which otherwise could take a file before verification.
        let root = settings.data_dir.join("acquisition");
        crate::create_private(&root)?;
        let root = root.canonicalize()?;
        for folder in [settings.library_dir(), settings.incoming_dir()] {
            let folder = crate::config::absolute(&folder)?;
            if folder.starts_with(&root) || root.starts_with(&folder) {
                return Err("Keep the acquisition folder separate from library and incoming folders.".into());
            }
        }
        let connections =
            settings::load(args, &root).map_err(|_| "Check the acquisition settings and credential files.")?;
        if let Some((_, spool)) = &connections.sources.sab {
            for folder in [settings.library_dir(), settings.incoming_dir()] {
                let folder = crate::config::absolute(&folder)?;
                if folder.starts_with(spool) || spool.starts_with(folder) {
                    return Err("Keep completed downloads separate from library and incoming folders.".into());
                }
            }
        }
        let path = settings.data_dir.join("acquire.db");
        let store = Store::open(&path, Arc::new(SystemClock::default())).await?;
        let db = SqlitePoolOptions::new()
            .max_connections(3)
            .connect_with(
                SqliteConnectOptions::new().filename(&path).foreign_keys(true).busy_timeout(Duration::from_secs(10)),
            )
            .await?;
        sqlx::raw_sql(
            "CREATE TABLE IF NOT EXISTS server_imports (
                intent_id TEXT PRIMARY KEY REFERENCES acquisition_intents(id) ON DELETE CASCADE,
                shelf_id TEXT NOT NULL
             ) STRICT;
             CREATE TABLE IF NOT EXISTS server_missing (
                edition_id TEXT PRIMARY KEY REFERENCES editions(id) ON DELETE CASCADE,
                shelf_id TEXT NOT NULL
             ) STRICT;
             CREATE TABLE IF NOT EXISTS server_retries (
                intent_id TEXT PRIMARY KEY REFERENCES acquisition_intents(id) ON DELETE CASCADE,
                generation INTEGER NOT NULL
             ) STRICT;",
        )
        .execute(&db)
        .await?;
        let metadata = MetadataRouter::new(store.clone(), connections.providers);
        // Cached images can contain artwork supplied by a removed provider.
        for &provider in Provider::ALL {
            if metadata.enabled(provider) {
                continue;
            }
            let keys: Vec<String> = sqlx::query_scalar("SELECT work_key FROM canonical_members WHERE provider=?")
                .bind(provider)
                .fetch_all(&db)
                .await?;
            for key in keys {
                let path = settings.data_dir.join("covers/discover").join(format!("{key}.jpg"));
                if path.try_exists()? {
                    std::fs::remove_file(path)?
                }
            }
            store.purge_provider_cache(provider).await?;
        }
        // Worker::start calls recover_inflight_jobs once, before any background polls.
        let can_download = connections.sources.can_download();
        let (mut worker, _) = Worker::start(store.clone(), &root, connections.sources).await?;
        if let Some(c) = companion {
            worker.set_selector(Box::new(selector::Connected(c)));
        }
        Ok(Some(Arc::new(Self {
            store,
            can_download,
            progress_lock: Mutex::new(()),
            auth,
            db,
            metadata,
            books: connections.books,
            local_catalogue: connections.local_catalogue,
            worker,
            published: root.join("library"),
            cover_dir: settings.data_dir.join("covers/discover"),
            cap: args.friend_active_cap,
            auto_approve: args.auto_approve_friends,
            wake: Notify::new(),
            catalogue: Mutex::new(()),
            cover_misses: Default::default(),
            handoff: Arc::new(Mutex::new(())),
            running: Mutex::new(()),
        })))
    }

    fn cap(&self, role: Role) -> Option<u32> {
        (!manager(role)).then_some(self.cap)
    }

    async fn work(&self, id: &str) -> Result<Work> {
        self.store.work(id).await?.ok_or(ApiError::NOT_FOUND)
    }

    async fn linked_work(&self, app: &App, id: &str) -> Result<Work> {
        let _guard = self.catalogue.lock().await;
        let work = self.work(id).await?;
        self.link_shelf(app, &work).await?;
        Ok(work)
    }

    async fn resolve(&self, app: &App, target: Target) -> Result<Work> {
        if let Some(key) = target.work_key {
            let rows = self.display_members(&key).await?;
            if let Some(id) = target.work_id {
                let valid: bool = sqlx::query_scalar(
                    "WITH card(k) AS (SELECT coalesce((SELECT work_key FROM canonical_redirects WHERE old_key=?2),?2))
                     SELECT EXISTS(SELECT 1 FROM canonical_members m WHERE work_id=?1 AND work_key IN
                     (SELECT k FROM card UNION SELECT track_key FROM display_tracks JOIN card ON work_key=k)
                     AND NOT EXISTS(SELECT 1 FROM canonical_conflicts WHERE work_key=m.work_key))",
                )
                .bind(&id)
                .bind(&key)
                .fetch_one(&self.db)
                .await?;
                if !valid {
                    return Err(conflict());
                }
                return self.linked_work(app, &id).await;
            }
            let chosen = rows
                .iter()
                .find(|r| {
                    target.unit_kind.is_none()
                        || target.unit_kind == r.unit_kind
                        || matches!(r.provider, Provider::MangaUpdates | Provider::AniList)
                            && matches!(
                                target.unit_kind,
                                Some(
                                    readwan_acquire::types::UnitKind::Volume
                                        | readwan_acquire::types::UnitKind::Chapter
                                )
                            )
                })
                .ok_or(ApiError::NOT_FOUND)?;
            return Ok(self.adopt(app, chosen.provider, &chosen.external_id).await?.0);
        }
        match (target.work_id, target.provider, target.external_id) {
            (Some(id), None, None) => self.linked_work(app, &id).await,
            (None, Some(provider), Some(id)) => Ok(self.adopt(app, provider, &id).await?.0),
            _ => Err(ApiError::bad("Choose a work.")),
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    work_id: Option<String>,
    work_key: Option<String>,
    unit_kind: Option<readwan_acquire::types::UnitKind>,
    provider: Option<Provider>,
    external_id: Option<String>,
}

pub(crate) fn manager(role: Role) -> bool {
    matches!(role, Role::Owner | Role::Admin)
}

pub(crate) fn conflict() -> ApiError {
    ApiError::Refused(StatusCode::CONFLICT, "This request has changed. Check its status and try again.")
}

impl From<Error> for ApiError {
    fn from(value: Error) -> Self {
        match value {
            Error::NotFound(_) => Self::NOT_FOUND,
            Error::Stale { .. } | Error::Illegal { .. } | Error::Busy => conflict(),
            _ => Self::Refused(StatusCode::SERVICE_UNAVAILABLE, "Please try again later."),
        }
    }
}

impl From<MetadataError> for ApiError {
    fn from(value: MetadataError) -> Self {
        match value {
            MetadataError::NotFound(_) | MetadataError::BadSettings(_) => Self::NOT_FOUND,
            MetadataError::NotConfigured(_) => Self::bad("That format is unavailable."),
            _ => Self::Refused(StatusCode::BAD_GATEWAY, "Could not look up books right now. Try again later."),
        }
    }
}

impl App {
    fn acquire(&self) -> &Acquisition {
        self.acquisition.as_deref().expect("routes are mounted only when enabled")
    }
}

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/api/acquire/search", get(discover::search))
        .route("/api/acquire/canonical/{work_key}", get(canonical::details))
        .route("/api/acquire/covers/{work_key}", get(covers::get))
        .route("/api/library/editions/{id}/replace", post(requests::replace))
        .route("/api/discover", get(discover::search))
        .route("/api/discover/work/{work_key}", get(canonical::details))
        .route("/api/discover/cover/{work_key}", get(covers::get))
        .route("/api/discover/{provider}/{external_id}", get(discover::details))
        .route("/api/discover/work/{provider}/{external_id}", get(discover::details))
        .route("/api/acquire/intents/batch", post(batch::create))
        .route("/api/acquire/intents/batch-cancel", post(batch::cancel))
        .route("/api/acquire/intents/batch-retry", post(batch::retry))
        .route("/api/acquire/requests/events", get(requests::events))
        .route("/api/acquire/requests/{id}/candidates", get(requests::candidates))
        .route("/api/acquire/requests/{id}/grab", post(requests::grab))
        .route("/api/owner/editions/{id}/replace", post(requests::replace))
        .route("/api/acquire/requests", get(requests::list).post(requests::create))
        .route("/api/acquire/requests/{id}", delete(requests::cancel))
        .route("/api/acquire/requests/{id}/approve", post(requests::approve))
        .route("/api/acquire/requests/{id}/decline", post(requests::decline))
        .route("/api/acquire/requests/{id}/retry", post(requests::retry))
        .route("/api/acquire/follows", get(follows::list).post(follows::create))
        .route("/api/acquire/follows/{id}", patch(follows::update).delete(follows::remove))
}

fn requested_language(value: Option<&str>) -> Result<Option<&'static str>> {
    value
        .map(|s| {
            let primary = s.split(['-', '_']).next().unwrap_or_default().trim().to_lowercase();
            readwan_acquire::rules::release::language(&primary).ok_or(ApiError::bad("Unknown language."))
        })
        .transpose()
}
