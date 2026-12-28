//! Accounts, passkeys, device limits, revocation and Web Push for Readwan.
//!
//! [`Auth`] owns the storage and every rule. [`Auth::guard`] wraps a whole server router so that
//! anything not explicitly public needs a signed-in person, an app password, or an owner.
//!
//! Every check that decides something runs inside the `BEGIN IMMEDIATE` transaction that acts on
//! it. A caller holding a stale [`Identity`] can never act on it.

mod accounts;
mod config;
mod devices;
mod error;
mod grants;
mod guard;
mod http;
mod invites;
mod passkeys;
mod password;
mod policy;
mod push;
mod store;
mod throttle;
mod token;
mod types;

use std::{path::Path, sync::Arc};

use sqlx::SqlitePool;
use webauthn_rs_core::WebauthnCore;

pub use config::{AuthConfig, AuthMode};
pub use error::{AuthError, Result};
pub use grants::GrantRequest;
pub use guard::{Person, Principal};
pub use invites::InviteRequest;
pub use passkeys::{LinkFinish, PasskeyChallenge};
pub use push::{
    HttpPushTransport, PushAudience, PushMessage, PushReport, PushTransport, SubscribeRequest,
    push_endpoint_allowed,
};
pub use types::*;
/// Browser payload types, re-exported so callers do not need the WebAuthn crates themselves.
pub use webauthn_rs_core::proto::{
    CreationChallengeResponse, PublicKeyCredential, RegisterPublicKeyCredential,
    RequestChallengeResponse,
};

pub(crate) const MINUTE: i64 = 60_000;
pub(crate) const DAY: i64 = 24 * 60 * MINUTE;

/// Milliseconds since the Unix epoch. Replaceable so tests can move time.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Clone)]
pub struct Auth(Arc<Inner>);

pub(crate) struct Inner {
    pub config: AuthConfig,
    pub changes: tokio::sync::watch::Sender<()>,
    pub write_pool: SqlitePool,
    pub read_pool: SqlitePool,
    pub clock: Clock,
    /// Present only in friends mode, which guarantees HTTPS.
    pub webauthn: Option<WebauthnCore>,
    pub attempts: throttle::Throttle,
    pub password_attempts: throttle::Throttle,
    pub password_hashing: tokio::sync::Semaphore,
}

impl Auth {
    /// Open (or create) the database at `path` in WAL mode.
    pub async fn open(path: impl AsRef<Path>, config: AuthConfig) -> Result<Self> {
        Self::open_with_clock(path, config, Arc::new(system_now)).await
    }

    pub async fn open_with_clock(
        path: impl AsRef<Path>,
        config: AuthConfig,
        clock: Clock,
    ) -> Result<Self> {
        let (write_pool, read_pool) = store::open(path.as_ref()).await?;
        let webauthn = (config.mode == AuthMode::Friends).then(|| passkeys::relying_party(&config));
        let auth = Self(Arc::new(Inner {
            changes: tokio::sync::watch::channel(()).0,
            webauthn,
            write_pool,
            read_pool,
            clock,
            attempts: throttle::Throttle::new(30),
            password_attempts: throttle::Throttle::new(10),
            password_hashing: tokio::sync::Semaphore::new(2),
            config,
        }));
        if auth.0.config.mode == AuthMode::Local {
            auth.ensure_local_owner().await?;
        }
        Ok(auth)
    }

    pub fn config(&self) -> &AuthConfig {
        &self.0.config
    }

    pub async fn close(&self) {
        self.0.read_pool.close().await;
        self.0.write_pool.close().await;
    }
}

fn system_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// Trimmed text a person typed, refused when empty, too long or carrying control characters.
pub(crate) fn clean(text: &str, max: usize, message: &'static str) -> Result<String> {
    let text = text.trim();
    if text.is_empty() || text.chars().count() > max || text.chars().any(char::is_control) {
        return Err(AuthError::BadRequest(message));
    }
    Ok(text.to_owned())
}
