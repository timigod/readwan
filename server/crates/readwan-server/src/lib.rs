//! The Readwan server: one binary that keeps a library, serves it to signed-in readers, and keeps
//! their place across devices and e-readers.
//!
//! Every route is behind [`readwan_auth::Auth::guard`]. A handler that an app password can reach
//! also checks [`readwan_auth::Principal::may`], with the book's format as the library id.

mod acquire;
mod alerts;
pub mod catalog;
mod companion;
pub mod config;
mod db;
mod epub;
mod error;
mod files;
mod images;
pub mod incoming;
mod koreader;
pub mod library;
mod manage;
mod opds;
mod requests;
pub mod sync;
pub mod web;

use std::{
    collections::HashMap,
    ops::Deref,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Request, State},
    http::header::CACHE_CONTROL,
    middleware::{Next, from_fn},
    response::{IntoResponse, Response},
    routing::{get, patch, post, put},
};
use readwan_archive::{Store, zip_index::FileStamp};
use readwan_auth::{Auth, AuthConfig, AuthMode, HttpPushTransport, Principal, PushTransport};
use serde::Serialize;
use tokio::{
    sync::{Notify, Semaphore},
    task::JoinHandle,
};

use alerts::Alerts;
use config::Settings;
use db::Db;
use error::ApiError;
use incoming::{ImportReport, Incoming};
use library::{Library, Place};
use requests::Webhook;
use web::WebRoot;

pub type StartError = Box<dyn std::error::Error + Send + Sync>;

/// What every handler can reach.
#[derive(Clone)]
pub struct App(Arc<Inner>);

pub struct Inner {
    library: Library,
    acquisition: Option<Arc<acquire::Acquisition>>,
    acquire_path: PathBuf,
    companion: Option<Arc<readwan_companion::Companion>>,
    library_dir: PathBuf,
    incoming: Incoming,
    capabilities: Capabilities,
    webhook: Option<Webhook>,
    /// Present only while push notifications are offered.
    alerts: Option<Alerts>,
    web: Option<WebRoot>,
    resizing: Semaphore,
    importing: tokio::sync::Mutex<()>,
    rescan: Notify,
    shutdown: tokio::sync::watch::Sender<bool>,
    /// Files in the library folder that cannot be read, so each is reported once and not retried.
    refused: Mutex<HashMap<PathBuf, FileStamp>>,
}

impl App {
    pub fn begin_shutdown(&self) {
        let _ = self.shutdown.send(true);
    }

    pub(crate) fn shutdown_signal(&self) -> tokio::sync::watch::Receiver<bool> {
        self.shutdown.subscribe()
    }
}

impl Deref for App {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.0
    }
}

/// `ServerCapabilities` in `packages/core/source-adapter.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    instance_name: String,
    auth_mode: AuthMode,
    companion_enabled: bool,
    discover_enabled: bool,
    acquire_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    acquire_message: Option<&'static str>,
    requests_enabled: bool,
    external_search_enabled: bool,
    send_to_kindle_enabled: bool,
    kobo_sync_enabled: bool,
    opds_enabled: bool,
    web_push_public_key: Option<String>,
}

pub struct Server {
    pub auth: Auth,
    pub app: App,
}

/// Open the accounts database. `web` supplies the signed-out page and the files it needs.
pub async fn open_auth(settings: &Settings, public_url: &str, web: Option<&WebRoot>) -> Result<Auth, StartError> {
    let mut config = AuthConfig::new(settings.auth_mode(), public_url, &settings.instance_name)?;
    if let Some(web) = web {
        config = config.with_public_paths(web.public_paths()?);
        if let Some(page) = web.signed_out_page() {
            config = config.with_signed_out_page(page);
        }
    }
    if let Some(header) = &settings.client_ip_header {
        config = config.with_client_ip_header(header);
    }
    create_private(&settings.data_dir)?;
    Ok(Auth::open(settings.data_dir.join("auth.db"), config).await?)
}

/// Only the server's own user may read a data folder it creates: it holds everyone's sign-ins.
fn create_private(folder: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.recursive(true).create(folder)
}

pub async fn open_library(settings: &Settings) -> Result<Library, StartError> {
    create_private(&settings.data_dir)?;
    let covers = settings.data_dir.join("covers");
    std::fs::create_dir_all(&covers)?;
    let path = settings.data_dir.join("library.db");
    let archive = Store::open(&path).await?;
    Ok(Library::new(Db::open(&path).await?, archive, covers))
}

async fn push_key(auth: &Auth, wanted: Option<&str>) -> Result<Option<String>, StartError> {
    let Some(wanted) = wanted else {
        return Ok(None);
    };
    let key = auth.push_public_key().await?;
    // Browsers tie a subscription to one key. Messages are signed with this instance's own, so
    // offering any other would accept subscriptions that can never be delivered to.
    if wanted != "auto" && wanted.trim_end_matches('=') != key {
        return Err(format!("--vapid-public-key must be `auto` or this instance's own key, {key}").into());
    }
    Ok(Some(key))
}

// Ordinary content routes interpret an app password as an API grant and can answer
// 401 before Person runs. Refuse any protocol credentials, even beside a browser cookie.
async fn reject_app_passwords(req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let person_only = [
        "/api/discover/",
        "/api/acquire/",
        "/api/companion/",
        "/api/account/companion/",
        "/api/owner/companion/",
        "/api/owner/editions/",
        "/api/owner/series/",
    ]
    .iter()
    .any(|p| path.starts_with(p))
        || path.starts_with("/api/editions/") && (path.ends_with("/completion") || path.ends_with("/hide"));
    if path == "/api/discover" || person_only {
        let headers = req.headers();
        if ["authorization", "x-auth-user", "x-auth-key"].iter().any(|h| headers.contains_key(*h))
            || headers
                .get_all("cookie")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(';'))
                .any(|s| s.trim().starts_with("readwan=rwg_") || s.trim().starts_with("__Host-readwan=rwg_"))
        {
            return ([(CACHE_CONTROL, "no-store")], ApiError::FORBIDDEN).into_response();
        }
    }
    next.run(req).await
}

impl Server {
    pub async fn open(settings: &Settings, public_url: &str) -> Result<Self, StartError> {
        Self::open_with_push(settings, public_url, HttpPushTransport::new()?).await
    }

    /// Like [`Server::open`], sending push notifications through `transport`.
    pub async fn open_with_push(
        settings: &Settings,
        public_url: &str,
        transport: impl PushTransport + Send + 'static,
    ) -> Result<Self, StartError> {
        settings.check()?;
        let web = settings.web_dir.as_deref().map(|root| WebRoot::open(root, public_url)).transpose()?;
        let auth = open_auth(settings, public_url, web.as_ref()).await?;
        let library = open_library(settings).await?;
        std::fs::create_dir_all(settings.library_dir())?;
        if settings.kobo_enabled {
            tracing::warn!("--kobo-enabled does nothing yet: this version has no Kobo routes, so Kobo sync stays off");
        }
        let webhook = match &settings.request_webhook_url {
            Some(url) => Some(Webhook::new(url.clone(), settings.request_webhook_secret.clone())?),
            None => None,
        };
        let companion = if settings.companion.enabled {
            Some(readwan_companion::Companion::open(&settings.data_dir, settings.companion.presets()?).await?)
        } else {
            None
        };
        let acquisition = acquire::Acquisition::open(settings, auth.clone()).await?;
        let capabilities = Capabilities {
            discover_enabled: acquisition.is_some(),
            acquire_enabled: acquisition.as_ref().is_some_and(|a| a.can_download),
            acquire_message: acquisition
                .as_ref()
                .filter(|a| !a.can_download)
                .map(|_| readwan_acquire::rules::stages::CONFIGURATION),
            companion_enabled: companion.is_some(),
            instance_name: settings.instance_name.trim().to_owned(),
            auth_mode: settings.auth_mode(),
            requests_enabled: webhook.is_some(),
            external_search_enabled: false,
            send_to_kindle_enabled: false,
            // Offered once the routes exist, whatever the setting says.
            kobo_sync_enabled: false,
            opds_enabled: settings.opds_enabled,
            web_push_public_key: push_key(&auth, settings.vapid_public_key.as_deref()).await?,
        };
        let alerts = capabilities.web_push_public_key.is_some().then(|| Alerts::new(auth.clone(), transport));
        let app = App(Arc::new(Inner {
            acquire_path: settings.data_dir.join("acquire.db"),
            library,
            acquisition,
            companion,
            // One spelling, so a scan recognises a file however the folder was named.
            library_dir: settings.library_dir().canonicalize()?,
            incoming: Incoming::open(settings.incoming_dir())?,
            capabilities,
            webhook,
            alerts,
            web,
            resizing: Semaphore::new(std::thread::available_parallelism().map_or(2, |n| n.get()).clamp(2, 4)),
            importing: Default::default(),
            rescan: Notify::new(),
            shutdown: tokio::sync::watch::channel(false).0,
            refused: Default::default(),
        }));
        manage::recover(&app).await?;
        Ok(Self { auth, app })
    }

    /// Everything, behind sign-in. Serve it with `into_make_service_with_connect_info`.
    pub fn router(&self) -> Router {
        self.auth.guard(self.app.routes()).layer(from_fn(reject_app_passwords))
    }

    /// Watch the folders and send queued requests until the returned tasks are aborted.
    pub fn start_background(&self) -> Vec<JoinHandle<()>> {
        let app = &self.app;
        let mut tasks = vec![tokio::spawn(app.clone().watch_incoming()), tokio::spawn(app.clone().watch_library())];
        if let Some(service) = &app.acquisition {
            tasks.push(tokio::spawn(service.clone().run(app.clone())));
        }
        if app.webhook.is_some() {
            let app = app.clone();
            tasks.push(tokio::spawn(async move {
                if let Some(webhook) = &app.webhook {
                    webhook.run(&app.library.db).await;
                }
            }));
        }
        tasks
    }

    pub async fn import_incoming_once(&self) -> std::io::Result<ImportReport> {
        self.app.import_incoming_once().await
    }

    /// Send queued requests that are due now. Returns how many arrived.
    pub async fn deliver_requests_once(&self) -> Result<usize, StartError> {
        match &self.app.webhook {
            Some(webhook) => Ok(webhook.deliver_due(&self.app.library.db).await?),
            None => Ok(0),
        }
    }
}

impl App {
    fn routes(&self) -> Router {
        let mut routes = Router::new()
            .route("/api/capabilities", get(capabilities))
            .route("/api/library", get(catalog::list))
            .route("/api/library/series/{id}", get(catalog::series))
            .route("/api/editions/{id}/completion", post(manage::completion))
            .route("/api/editions/{id}/hide", post(manage::hide))
            .route("/api/library/editions/{id}", patch(manage::edit).delete(manage::remove))
            .route("/api/owner/editions/{id}", patch(manage::edit).delete(manage::remove))
            .route("/api/owner/series/{id}", axum::routing::delete(manage::remove_series))
            .route("/api/editions/{id}/manifest", get(catalog::manifest))
            .route("/api/editions/{id}/cover", get(catalog::cover))
            .route("/api/editions/{id}/pages/{index}", get(catalog::page))
            .route("/api/editions/{id}/file", get(catalog::file))
            .route("/api/sync/state", get(sync::state))
            .route("/api/sync/ops", post(sync::apply_ops))
            .route("/api/owner/import-now", post(incoming::import_now))
            .route("/koreader/users/auth", get(koreader::authorized))
            .route("/koreader/syncs/progress", put(koreader::write))
            .route("/koreader/syncs/progress/{hash}", get(koreader::read));
        // A feature that is off has no routes, so it answers like any unknown address.
        if self.acquisition.is_some() {
            routes = routes.merge(acquire::routes());
        }
        if self.capabilities.requests_enabled {
            routes = routes
                .route("/api/requests", get(requests::list).post(requests::create))
                .route("/api/requests/{id}", patch(requests::update));
        }
        if self.capabilities.opds_enabled {
            routes = routes
                .route("/opds", get(opds::root))
                .route("/opds/new", get(opds::newest))
                .route("/opds/shelves/{format}", get(opds::shelf))
                .route("/opds/search", get(opds::search))
                .route("/opds/search.xml", get(opds::search_description))
                .route("/opds/editions/{id}", get(opds::edition))
                .route("/opds/editions/{id}/cover", get(catalog::cover))
                .route("/opds/editions/{id}/file", get(catalog::file));
        }
        if let Some(companion) = &self.companion {
            routes = routes.merge(companion::routes(companion.clone()));
        }
        routes.fallback(web::serve).layer(DefaultBodyLimit::max(4 << 20)).with_state(self.clone())
    }
}

async fn capabilities(State(app): State<App>, _: Principal) -> Json<Capabilities> {
    Json(app.capabilities.clone())
}

/// Add a file or folder from the command line, leaving files where they are. Returns how many
/// books were added, and each file that was refused.
pub async fn import_path(library: &Library, path: &Path) -> Result<(usize, Vec<(PathBuf, String)>), StartError> {
    let path = path.canonicalize()?;
    let files = incoming::books_at(&path)?;
    let (mut added, mut refused) = (0, Vec::new());
    for file in files {
        // The folder's own name counts: `import ~/Webtoons` is a folder of webtoons.
        let base = path.parent().filter(|_| path.is_dir()).or_else(|| path.parent()?.parent());
        let relative = base.and_then(|base| file.strip_prefix(base).ok()).unwrap_or(&file).to_owned();
        match library.add(&file, &relative, Place::Here).await {
            Ok(library::Outcome::Added(_)) => added += 1,
            Ok(_) => {}
            Err(error) => refused.push((file, error.to_string())),
        }
    }
    Ok((added, refused))
}
