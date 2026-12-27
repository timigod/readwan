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
