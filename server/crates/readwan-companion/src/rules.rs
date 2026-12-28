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

const NEGATIONS: &[&str] = &[
    "no", "not", "dont", "never", "without", "avoid", "havent", "didnt", "wont", "cant", "isnt",
    "arent", "stop", "shouldnt", "wouldnt", "couldnt",
];
const LIMIT_TOPICS: &[&str] = &[
    "spoil",
    "spoiler",
    "spoilers",
    "ending",
    "later",
    "ahead",
    "next",
    "future",
    "ruin",
    "reveal",
    "beyond",
    "read",
    "rereading",
    "reading",
    "happen",
    "happens",
    "plot",
    "twist",
    "outcome",
    "fate",
    "dies",
    "die",
    "secret",
    "secrets",
    "spoilerfree",
];
const LIMIT_PHRASES: &[&str] = &[
    "spoiler free",
    "spoilers off",
    "a surprise",
    "only this chapter",
    "only this page",
    "this chapter only",
    "this page only",
    "only up to",
    "skip the ending",
    "leave the ending",
    "save the ending",
    "hold the spoilers",
    "keep it secret",
    "keep the plot",
    "keep the twist",
    "keep the ending",
    "turn off spoilers",
    "give anything away",
    "happens next",
    "happens later",
    "past here",
    "further ahead",
];
const LOCAL_OBJECTS: &[&str] = &[
    "sentence", "line", "paragraph", "passage", "quote", "word", "chapter", "page", "section",
];
const LOCAL_LIMITS: &[&str] = &["only for", "up to here", "up to this", "so far"];
const PERMISSIONS: &[&str] = &[
    "spoilers are fine",
    "spoilers fine",
    "spoilers ok",
    "spoilers okay",
    "spoilers allowed",
    "allow spoilers",
    "turn on spoilers",
    "give me spoilers",
    "show me spoilers",
    "spoil it",
    "spoil me",
    "spoil the ending",
    "tell me the ending",
];
const READ_BEFORE: &[&str] = &[
    "i read this before",
    "ive read this before",
    "i have read this before",
    "i already read this",
];
const REREADING: &[&str] = &[
    "im rereading",
    "i am rereading",
    "im re reading",
    "i am re reading",
];
const DONT_MIND: &[&str] = &[
    "i dont mind spoilers",
    "i do not mind spoilers",
    "dont mind spoilers",
    "dont mind spoiler",
    "do not mind spoilers",
];

pub fn detect_spoiler_directive(message: &str) -> SpoilerDirective {
    let mut directive = SpoilerDirective::None;
    let lower = message
        .to_lowercase()
        .replace(['\'', '\u{2018}', '\u{2019}'], "");
    for sentence in lower.split_inclusive(['.', '!', '?']) {
        let words = sentence
            .split(|ch: char| !ch.is_ascii_alphanumeric())
            .filter(|word| !word.is_empty())
            .collect::<Vec<_>>();
        let text = words.join(" ") + " ";
        let statement = text
            .strip_prefix("no problem at all ")
            .or_else(|| text.strip_prefix("please "))
            .unwrap_or(&text);
        let permission = DONT_MIND
            .iter()
            .find(|phrase| statement.starts_with(&format!("{phrase} ")));
        let rest = &statement[permission.map_or(0, |phrase| phrase.len())..];
        let padded = format!(" {text}");
        let contains = |phrase: &str| padded.contains(&format!(" {phrase} "));
        let consent = permission.is_some()
            || PERMISSIONS.iter().any(|phrase| statement.starts_with(&format!("{phrase} ")));
        if LIMIT_PHRASES.iter().any(|phrase| contains(phrase))
            || (words.contains(&"keep") && words.contains(&"surprise"))
            || (consent && (LOCAL_LIMITS.iter().any(|phrase| contains(phrase))
                || LOCAL_OBJECTS.iter().any(|object| {
                    ["of this", "of the", "for this", "for the"]
                        .iter()
                        .any(|prefix| contains(&format!("{prefix} {object}")))
                })))
            || (rest
                .split_ascii_whitespace()
                .any(|word| NEGATIONS.contains(&word))
                && words.iter().any(|word| LIMIT_TOPICS.contains(word)))
        {
            return SpoilerDirective::KeepSafe;
        }
        if !sentence.ends_with('?')
            && (consent
                || READ_BEFORE.contains(&statement.trim())
                || REREADING.iter().any(|phrase| {
                    statement
                        .strip_prefix(&format!("{phrase} "))
                        .is_some_and(|object| {
                            let object = object.trim();
                            matches!(
                                object,
                                "" | "it" | "this book" | "the book" | "this novel" | "the novel"
                            ) || READ_BEFORE.contains(&object)
                        })
                }))
        {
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
