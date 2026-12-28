//! Command line and `READWAN_*` settings.

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
};

use clap::{ArgAction, Args, Parser, Subcommand, ValueEnum, builder::BoolishValueParser};
use readwan_auth::AuthMode;
use url::Url;

use crate::StartError;

#[derive(Parser)]
#[command(name = "readwan", version, about = "Your own library, on your own server.")]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    /// Run the server.
    Serve(Settings),
    /// Print the link that gives the owner a first passkey, or lets a locked-out owner back in.
    OwnerLink(Settings),
    /// Set the password of a local instance. Reads READWAN_PASSWORD, or one line of input.
    SetPassword(Settings),
    /// Add one file, or every book in a folder, to the library. Files stay where they are.
    Import {
        path: PathBuf,
        #[command(flatten)]
        settings: Settings,
    },
    /// Exit 0 when the server on --bind answers. Used by the container health check.
    Healthcheck {
        #[arg(long, env = "READWAN_BIND", default_value = DEFAULT_BIND)]
        bind: SocketAddr,
    },
}

const DEFAULT_BIND: &str = "127.0.0.1:8080";

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum Mode {
    /// One owner, on their own machine or network.
    Local,
    /// Invited people with passkeys. Needs an HTTPS address.
    Friends,
}

#[derive(Clone, Args)]
pub struct Settings {
    #[command(flatten)]
    pub companion: CompanionSettings,
    #[command(flatten)]
    pub acquire: AcquireSettings,
    /// Address to listen on.
    #[arg(long, env = "READWAN_BIND", default_value = DEFAULT_BIND)]
    pub bind: SocketAddr,
    /// Databases and covers.
    #[arg(long, env = "READWAN_DATA_DIR", default_value = "readwan-data")]
    pub data_dir: PathBuf,
    /// Books. Defaults to `library` inside the data folder.
    #[arg(long, env = "READWAN_LIBRARY_DIR")]
    pub library_dir: Option<PathBuf>,
    /// Holds `temporary`, `ready` and `quarantine`. Defaults to `incoming` inside the data folder.
    #[arg(long, env = "READWAN_INCOMING_DIR")]
    pub incoming_dir: Option<PathBuf>,
    /// Built web app to serve.
    #[arg(long, env = "READWAN_WEB_DIR")]
    pub web_dir: Option<PathBuf>,
    /// Address people open, such as https://books.example.com. Required in friends mode.
    #[arg(long, env = "READWAN_PUBLIC_URL")]
    pub public_url: Option<String>,
    #[arg(long, env = "READWAN_MODE", value_enum, default_value = "local")]
    pub mode: Mode,
    #[arg(long, env = "READWAN_INSTANCE_NAME", default_value = "Readwan")]
    pub instance_name: String,
    /// Send book requests to this address. Requests are off without it.
    #[arg(long, env = "READWAN_REQUEST_WEBHOOK_URL")]
    pub request_webhook_url: Option<Url>,
    /// Sign book requests with this secret. Prefer the environment variable: other users of the
    /// machine can read command lines.
    #[arg(long, env = "READWAN_REQUEST_WEBHOOK_SECRET", hide_env_values = true)]
    pub request_webhook_secret: Option<String>,
    /// Reserved for Kobo sync. It does nothing yet: this version has no Kobo routes.
    #[arg(long, env = "READWAN_KOBO_ENABLED", num_args = 0..=1, require_equals = true, action = ArgAction::Set,
          default_value = "false", default_missing_value = "true", value_parser = BoolishValueParser::new())]
    pub kobo_enabled: bool,
    /// Serve the OPDS catalogue at /opds.
    #[arg(long, env = "READWAN_OPDS_ENABLED", num_args = 0..=1, require_equals = true, action = ArgAction::Set,
          default_value = "false", default_missing_value = "true", value_parser = BoolishValueParser::new())]
    pub opds_enabled: bool,
    /// Offer push notifications about new books and book requests. `auto` uses the key this instance made for itself; a key given
    /// here must be that same key.
    #[arg(long, env = "READWAN_VAPID_PUBLIC_KEY")]
    pub vapid_public_key: Option<String>,
    /// Header in which a trusted reverse proxy puts the visitor's address. Only set this when
    /// every request passes through that proxy.
    #[arg(long, env = "READWAN_CLIENT_IP_HEADER")]
    pub client_ip_header: Option<String>,
}

impl Settings {
    pub fn library_dir(&self) -> PathBuf {
        self.library_dir.clone().unwrap_or_else(|| self.data_dir.join("library"))
    }

    pub fn incoming_dir(&self) -> PathBuf {
        self.incoming_dir.clone().unwrap_or_else(|| self.data_dir.join("incoming"))
    }

    pub fn auth_mode(&self) -> AuthMode {
        match self.mode {
            Mode::Local => AuthMode::Local,
            Mode::Friends => AuthMode::Friends,
        }
    }

    /// `port` is the one actually listened on, which differs from `bind` when that says 0.
    pub fn public_url(&self, port: u16) -> Result<String, StartError> {
        match (&self.public_url, self.mode) {
            (Some(url), _) => Ok(url.clone()),
            (None, Mode::Local) => Ok(format!("http://localhost:{port}")),
            (None, Mode::Friends) => Err("friends mode needs --public-url, such as https://books.example.com".into()),
        }
    }

    pub(crate) fn check(&self) -> Result<(), StartError> {
        if let Some(url) = &self.request_webhook_url
            && !matches!(url.scheme(), "http" | "https")
        {
            return Err("--request-webhook-url must start with http:// or https://".into());
        }
        if self.request_webhook_secret.as_deref() == Some("") {
            return Err("--request-webhook-secret is empty".into());
        }
        let (library, incoming) = (absolute(&self.library_dir())?, absolute(&self.incoming_dir())?);
        if library.starts_with(&incoming) || incoming.starts_with(&library) {
            return Err("--library-dir and --incoming-dir must not contain each other".into());
        }
        Ok(())
    }
}

pub(crate) fn absolute(path: &Path) -> std::io::Result<PathBuf> {
    path.canonicalize().or_else(|_| std::path::absolute(path))
}

// PathBuf's default parser refuses empty environment variables before presets can
// treat them as an omitted key file. Preserve non-UTF-8 paths as well.
fn companion_key_path() -> impl clap::builder::TypedValueParser<Value = PathBuf> {
    use clap::builder::{OsStringValueParser, TypedValueParser};
    OsStringValueParser::new().map(PathBuf::from)
}

#[derive(Clone, Args)]
pub struct CompanionSettings {
    #[arg(long = "companion-enabled", env = "READWAN_COMPANION_ENABLED", num_args = 0..=1, require_equals = true, action = ArgAction::Set,
          default_value = "true", default_missing_value = "true", value_parser = BoolishValueParser::new())]
    pub enabled: bool,
    #[arg(long, env = "READWAN_ASK_URL")]
    pub ask_url: Option<String>,
    #[arg(long, env = "READWAN_ASK_KEY_FILE", value_parser = companion_key_path())]
    pub ask_key_file: Option<PathBuf>,
    #[arg(long, env = "READWAN_ASK_PROVIDER")]
    pub ask_provider: Option<String>,
    #[arg(long, env = "READWAN_ASK_MODEL")]
    pub ask_model: Option<String>,
    #[arg(long = "ask-effort", alias = "ask-depth", env = "READWAN_ASK_EFFORT")]
    pub ask_effort: Option<String>,
    #[arg(long = "ask-depth-legacy", env = "READWAN_ASK_DEPTH", hide = true)]
    pub ask_depth: Option<String>,
    #[arg(long, env = "READWAN_ASK_FRIENDS_URL")]
    pub ask_friends_url: Option<String>,
    #[arg(long, env = "READWAN_ASK_FRIENDS_KEY_FILE", value_parser = companion_key_path())]
    pub ask_friends_key_file: Option<PathBuf>,
    #[arg(long, env = "READWAN_ASK_FRIENDS_PROVIDER")]
    pub ask_friends_provider: Option<String>,
    #[arg(long, env = "READWAN_ASK_FRIENDS_MODEL")]
    pub ask_friends_model: Option<String>,
    #[arg(long = "ask-friends-effort", alias = "ask-friends-depth", env = "READWAN_ASK_FRIENDS_EFFORT")]
    pub ask_friends_effort: Option<String>,
    #[arg(long = "ask-friends-depth-legacy", env = "READWAN_ASK_FRIENDS_DEPTH", hide = true)]
    pub ask_friends_depth: Option<String>,
    /// Public client registration for a browser-code sign-in.
    #[arg(long, env = "READWAN_ASK_PKCE_CLIENT_ID")]
    pub ask_pkce_client_id: Option<String>,
    /// Optional loopback runtime exposing /oauth/authorize, /oauth/token and /v1/messages.
    #[arg(long, env = "READWAN_ASK_PKCE_RUNTIME_URL")]
    pub ask_pkce_runtime_url: Option<Url>,
}

impl CompanionSettings {
    pub(crate) fn presets(&self) -> Result<readwan_companion::Presets, StartError> {
        fn preset(
            url: &Option<String>,
            key_file: &Option<PathBuf>,
            provider: &Option<String>,
            model: &Option<String>,
            depth: &Option<String>,
        ) -> Result<Option<readwan_companion::Connect>, StartError> {
            let key_file = key_file.as_ref().filter(|path| !path.as_os_str().is_empty());
            if url.is_none() && key_file.is_none() && provider.is_none() && model.is_none() && depth.is_none() {
                return Ok(None);
            }
            let key = key_file.map(std::fs::read_to_string).transpose()?.unwrap_or_default();
            let kind = provider.as_deref().unwrap_or("responses_api");
            Ok(Some(readwan_companion::Connect {
                base_url: url.clone(),
                key: key.trim().to_owned(),
                model_id: model.clone(),
                provider: serde_json::from_value(kind.into()).map_err(|_| "Unknown reading service.")?,
                thinking_depth: depth
                    .as_deref()
                    .map(readwan_companion::normalize_thinking_level)
                    .transpose()
                    .map_err(|_| "Invalid thinking level.")?,
            }))
        }
        let mut endpoints = readwan_companion::device_auth::Endpoints {
            pkce_client_id: self.ask_pkce_client_id.clone(),
            ..Default::default()
        };
        if let Some(url) = &self.ask_pkce_runtime_url {
            let local = match url.host() {
                Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
                Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                Some(url::Host::Domain(host)) => host == "localhost",
                None => false,
            };
            if !local || !matches!(url.scheme(), "http" | "https") || !url.username().is_empty()
                || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
                return Err("The sign-in runtime must use a loopback address.".into());
            }
            let root = url.as_str().trim_end_matches('/');
            endpoints.authorize_url = format!("{root}/oauth/authorize");
            endpoints.token_url = format!("{root}/oauth/token");
            endpoints.redirect_uri = format!("{root}/oauth/code/callback");
            endpoints.messages_base = format!("{root}/v1");
            endpoints.pkce_client_id.get_or_insert_with(|| "readwan".into());
        }
        let personal_effort = self.ask_effort.clone().or_else(|| self.ask_depth.clone());
        let friends_effort = self.ask_friends_effort.clone().or_else(|| self.ask_friends_depth.clone());
        Ok(readwan_companion::Presets {
            personal: preset(&self.ask_url, &self.ask_key_file, &self.ask_provider, &self.ask_model, &personal_effort)?,
            friends: preset(&self.ask_friends_url, &self.ask_friends_key_file, &self.ask_friends_provider,
                &self.ask_friends_model, &friends_effort)?,
            endpoints,
        })
    }
}

#[derive(Clone, Args)]
pub struct AcquireSettings {
    /// Enable discovery and requests. By default, supplying a provider enables both.
    #[arg(id = "acquire_enabled", long = "acquire-enabled", env = "READWAN_ACQUIRE_ENABLED", num_args = 0..=1, require_equals = true,
          action = ArgAction::Set, default_missing_value = "true", value_parser = BoolishValueParser::new())]
    pub enabled: Option<bool>,
    /// JSON or TOML file with catalogue, download and source settings.
    #[arg(long = "acquire-config", env = "READWAN_ACQUIRE_CONFIG")]
    pub config: Option<PathBuf>,
    #[arg(long, env = "READWAN_HARDCOVER_KEY_FILE")]
    pub hardcover_key_file: Option<PathBuf>,
    /// Optional account label. Metron authenticates with a token.
    #[arg(long, env = "READWAN_METRON_USER", hide_env_values = true)]
    pub metron_user: Option<String>,
    /// File containing a Metron API token.
    #[arg(long, env = "READWAN_METRON_PASSWORD_FILE")]
    pub metron_password_file: Option<PathBuf>,
    #[arg(long, env = "READWAN_COMICVINE_KEY_FILE")]
    pub comicvine_key_file: Option<PathBuf>,
    #[arg(long, env = "READWAN_SABNZBD_URL", hide_env_values = true)]
    pub sabnzbd_url: Option<String>,
    #[arg(long, env = "READWAN_SABNZBD_KEY_FILE")]
    pub sabnzbd_key_file: Option<PathBuf>,
    #[arg(long, env = "READWAN_TORBOX_KEY_FILE")]
    pub torbox_key_file: Option<PathBuf>,
    #[arg(long, env = "READWAN_MIN_FREE_GIB", default_value_t = 100)]
    pub min_free_gib: u64,
    #[arg(long, env = "READWAN_FRIEND_ACTIVE_CAP", default_value_t = readwan_acquire::state::FRIEND_CAP)]
    pub friend_active_cap: u32,
    #[arg(long, env = "READWAN_AUTO_APPROVE_FRIENDS", num_args = 0..=1, require_equals = true,
          action = ArgAction::Set, default_value = "false", default_missing_value = "true",
          value_parser = BoolishValueParser::new())]
    pub auto_approve_friends: bool,
}

impl AcquireSettings {
    pub(crate) fn enabled(&self) -> bool {
        self.enabled.unwrap_or_else(|| self.config.is_some() || self.hardcover_key_file.is_some()
            || self.metron_user.is_some() || self.metron_password_file.is_some() || self.comicvine_key_file.is_some()
            || self.sabnzbd_url.is_some() || self.sabnzbd_key_file.is_some() || self.torbox_key_file.is_some())
    }
}
