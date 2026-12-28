//! Server-side reading conversations. The caller supplies an authenticated account, never one
//! from a request body. Provider errors and credentials stay inside this crate.
mod client_host;
mod connections;
pub mod device_auth;
pub mod prompt;
pub mod providers;
pub mod rules;
mod store;
pub mod sync;
mod wire;

pub use connections::{Companion, Connect, ModelChoice, Presets};
use serde::{Deserialize, Serialize};
pub use store::Reader;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Check the details and try again.")]
    Invalid,
    #[error("This account cannot do that.")]
    Forbidden,
    #[error("Connect a service in Account to ask a question.")]
    Disconnected,
    #[error("That service could not answer. Check your connection in Account.")]
    Provider,
    #[error("This model cannot read pictures. You can still keep a note.")]
    Vision,
    #[error("Your note changed on another device. Open the latest copy first.")]
    Conflict,
    #[error("That sign-in has ended. Start again or use a secret key.")]
    SignIn,
    #[error("Could not open private reading data.")]
    Storage,
}

impl From<sqlx::Error> for Error {
    fn from(_: sqlx::Error) -> Self {
        Self::Storage
    }
}
impl From<reqwest::Error> for Error {
    fn from(_: reqwest::Error) -> Self {
        Self::Provider
    }
}

macro_rules! choice {
    ($name:ident { $($variant:ident),+ }) => {
        #[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
        #[serde(rename_all="snake_case")]
        #[sqlx(rename_all="snake_case")]
        pub enum $name { $($variant),+ }
    }
}
choice!(ProviderKind {
    DeviceOpenai,
    DeviceAnthropic,
    DeviceGoogle,
    ResponsesApi,
    MessagesApi,
    GeminiApi,
    Local
});
choice!(Audience { Personal, Friends });

/// Validate a provider-native thinking/reasoning level string.
/// Accepts legacy "short"/"long" only for smooth migration of older saved rows/env vars.
pub fn normalize_thinking_level(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > 40
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(Error::Invalid);
    }
    Ok(match trimmed {
        "short" | "Short" => "low".into(),
        "long" | "Long" => "high".into(),
        other => other.into(),
    })
}

/// Normalize a stored thinking level from SQLite without failing on legacy values.
pub(crate) fn stored_thinking_level(raw: &str) -> String {
    normalize_thinking_level(raw).unwrap_or_default()
}

pub(crate) fn default_thinking_level(model: &rules::ModelInfo, friends: bool) -> String {
    if model.thinking_levels.is_empty() {
        return if model.supports_thinking_depth {
            if friends { "low" } else { "medium" }.into()
        } else {
            String::new()
        };
    }
    if friends {
        if let Some(found) = model
            .thinking_levels
            .iter()
            .find(|v| v.eq_ignore_ascii_case("low") || v.eq_ignore_ascii_case("minimal"))
        {
            return found.clone();
        }
        return model.thinking_levels[0].clone();
    }
    if let Some(def) = &model.default_thinking_level
        && model.thinking_levels.iter().any(|v| v == def)
    {
        return def.clone();
    }
    if let Some(found) = model
        .thinking_levels
        .iter()
        .find(|v| v.eq_ignore_ascii_case("medium"))
    {
        return found.clone();
    }
    model.thinking_levels[0].clone()
}

impl ProviderKind {
    pub fn device(self) -> bool {
        matches!(
            self,
            Self::DeviceOpenai | Self::DeviceAnthropic | Self::DeviceGoogle
        )
    }
    fn messages(self) -> bool {
        matches!(self, Self::MessagesApi | Self::DeviceAnthropic)
    }
}
