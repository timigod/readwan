//! These decisions have a second implementation in packages/core/companion-contract.ts.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpoilerScope {
    #[default]
    ThroughHere,
    SpoilersAllowed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SpoilerDirective {
    KeepSafe,
    Allow,
    None,
}

#[derive(Serialize)]
pub struct Resolution {
    pub scope: SpoilerScope,
    pub changed: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPair {
    pub question: String,
    pub answer: String,
    pub past_limit: bool,
    pub evidence_fraction: f64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
    pub supports_vision: bool,
    pub supports_thinking_depth: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier_note: Option<String>,
}

const SAFE: &[&str] = &[
    " no spoiler ",
    " no spoilers ",
    " without spoiler ",
    " without spoilers ",
    " dont spoil ",
    " do not spoil ",
    " never spoil ",
    " spoiler free ",
    " stop spoilers ",
    " keep spoilers off ",
    " avoid spoilers ",
    " dont reveal the ending ",
    " do not reveal the ending ",
    " never reveal the ending ",
];
const NEGATIONS: &[&str] = &[
    "no", "not", "dont", "never", "without", "avoid", "havent", "didnt", "wont", "cant", "isnt",
    "arent", "stop",
];
const ALLOW: &[&str] = &[
    " dont mind spoilers ",
    " do not mind spoilers ",
    " dont mind spoiler ",
    " spoilers are fine ",
    " spoilers fine ",
    " spoilers ok ",
    " spoilers okay ",
    " spoilers allowed ",
    " allow spoilers ",
    " turn on spoilers ",
    " give me spoilers ",
    " show me spoilers ",
    " spoil it ",
    " spoil me ",
    " spoil the ending ",
    " tell me the ending ",
    " read this before ",
    " rereading ",
    " re reading ",
];

pub fn detect_spoiler_directive(message: &str) -> SpoilerDirective {
    let lower = message
        .to_lowercase()
        .replace(['\'', '\u{2018}', '\u{2019}'], "");
    let words = lower
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let padded = format!(" {words} ");
    if SAFE.iter().any(|phrase| padded.contains(phrase)) {
        return SpoilerDirective::KeepSafe;
    }
    // Check every occurrence before allowing a turn. A later refusal overrides earlier consent.
    let mut directive = SpoilerDirective::None;
    for phrase in ALLOW {
        for (index, _) in padded.match_indices(phrase) {
            let mut before = padded[..index].split_ascii_whitespace().rev().take(3);
            if before.any(|word| NEGATIONS.contains(&word)) {
                return SpoilerDirective::KeepSafe;
            }
            directive = SpoilerDirective::Allow;
        }
    }
    directive
}

pub fn resolve_turn_scope(requested: SpoilerScope, message: &str) -> Resolution {
    let scope = match detect_spoiler_directive(message) {
        SpoilerDirective::KeepSafe => SpoilerScope::ThroughHere,
        SpoilerDirective::Allow => SpoilerScope::SpoilersAllowed,
        SpoilerDirective::None => requested,
    };
    Resolution {
        scope,
        changed: scope != requested,
    }
}

pub fn filter_safe_history(
    history: &[HistoryPair],
    scope: SpoilerScope,
    horizon: f64,
) -> Vec<&HistoryPair> {
    history
        .iter()
        .filter(|pair| {
            scope == SpoilerScope::SpoilersAllowed
                || (!pair.past_limit && pair.evidence_fraction <= horizon + 1e-6)
        })
        .collect()
}

pub fn validate_safe_page_citations(pages: &[f64], current: u32, scope: SpoilerScope) -> Vec<u64> {
    pages
        .iter()
        .copied()
        .filter(|p| {
            p.fract() == 0.0
                && *p >= 1.0
                && (scope == SpoilerScope::SpoilersAllowed || *p <= f64::from(current))
        })
        .map(|p| p as u64)
        .collect()
}

pub fn default_friends_model<'a>(models: &'a [ModelInfo], personal: &str) -> Option<&'a str> {
    let index = models.iter().position(|model| model.id == personal);
    let Some(index) = index else {
        return models.first().map(|model| model.id.as_str());
    };
    let after = &models[index + 1..];
    let choice = after
        .iter()
        .find(|model| model.supports_vision)
        .or_else(|| after.first())
        .unwrap_or(&models[index]);
    Some(&choice.id)
}
