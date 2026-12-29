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
pub fn validate_thinking_level(raw: &str) -> Result<String> {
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
    Ok(trimmed.into())
}

// The server validates environment variables before discovery. Defer migration until
// the selected model is known.
pub use validate_thinking_level as normalize_thinking_level;

fn stored_thinking_level(raw: &str, model: &rules::ModelInfo) -> String {
    let level = validate_thinking_level(raw).unwrap_or_default();
    if model.thinking_levels.contains(&level) {
        return level;
    }
    match level.as_str() {
        "short" | "Short" => "low".into(),
        "long" | "Long" => "high".into(),
        _ => level,
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_migrate_unadvertised_legacy_levels_when_reading_settings() {
        let levels = [
            "none",
            "short",
            "long",
            "deliberate",
            "Short",
            "Long",
            "Live.v1-2_3",
        ];
        let model = providers::model_info(
            "reader",
            ProviderKind::ResponsesApi,
            "",
            &serde_json::json!({
                "reasoning_efforts":levels, "default_reasoning_effort":"short"
            }),
        );
        assert_eq!(model.thinking_levels, levels);
        for level in levels {
            let raw = format!(" {level} ");
            assert_eq!(validate_thinking_level(&raw).unwrap(), level);
            assert_eq!(stored_thinking_level(&raw, &model), level);
        }
        let legacy = providers::model_info(
            "reader",
            ProviderKind::ResponsesApi,
            "",
            &serde_json::json!({
                "reasoning_efforts":["low","high"]
            }),
        );
        assert_eq!(stored_thinking_level("short", &legacy), "low");
        assert_eq!(stored_thinking_level("long", &legacy), "high");
        assert_eq!(stored_thinking_level("deliberate", &legacy), "deliberate");
        assert!(validate_thinking_level(&"x".repeat(40)).is_ok());
        for invalid in ["a/b", "a b", "é", &"x".repeat(41)] {
            assert!(validate_thinking_level(invalid).is_err());
            assert_eq!(stored_thinking_level(invalid, &model), "");
        }
    }
}
