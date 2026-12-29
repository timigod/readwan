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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub thinking_levels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_thinking_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier_note: Option<String>,
}

const WITHDRAW: &[&str] = &[
    "no",
    "not",
    "dont",
    "never",
    "without",
    "avoid",
    "havent",
    "didnt",
    "wont",
    "cant",
    "isnt",
    "arent",
    "stop",
    "shouldnt",
    "wouldnt",
    "couldnt",
    "disable",
    "deactivate",
    "off",
    "hide",
    "block",
    "mask",
    "mute",
    "pause",
    "reset",
    "revert",
    "restore",
    "cancel",
    "withdraw",
    "revoke",
    "retract",
    "skip",
    "leave",
    "save",
    "hold",
    "keep",
    "withhold",
    "nothing",
    "nevermind",
    "forget",
    "scratch",
];
const TOPICS: &[&str] = &[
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
    "surprise",
    "limit",
    "spoilerfree",
];
const LIMITS: &[&str] = &[
    "no spoilers",
    "spoiler free",
    "give anything away",
    "happens next",
    "past here",
    "further ahead",
    "a surprise",
    "only up to",
    "up to page",
    "up to chapter",
    "for chapter",
    "for this chapter",
    "for this page",
    "chapter only",
    "page only",
    "scene only",
    "only this chapter",
    "only this page",
    "only this scene",
    "stick to this",
    "just in this",
    "only in this",
    "just on this",
    "only on this",
    "for volume",
    "for part",
    "for act",
    "for scene",
    "for section",
    "about chapter",
    "for page",
    "minor spoilers",
    "mild spoilers",
    "rereading chapter",
    "re reading chapter",
    "for chapters",
    "for pages",
    "about chapters",
    "just chapter",
    "just page",
    "through chapter",
    "through page",
];
const SCOPED: &[&str] = &[
    "only",
    "until",
    "up to",
    "up through",
    "so far",
    "except",
    "just the",
    "of chapter",
    "of this",
    "of the",
    "for this",
    "for the",
    "but",
    "however",
    "though",
    "although",
    "unless",
    "on second thought",
    "changed my mind",
    "after chapter",
    "after page",
    "after volume",
    "after part",
    "past chapter",
    "past page",
    "past volume",
    "past part",
    "before chapter",
    "before page",
    "before the ending",
];
const REPORTED: &[&str] = &["said", "says", "say", "asked", "asks", "wrote", "writes", "if"];
const LEADING: &[&str] = &[
    "no problem at all",
    "oh",
    "no",
    "yes",
    "yeah",
    "yep",
    "sure",
    "ok",
    "okay",
    "actually",
    "well",
    "hey",
    "please",
    "honestly",
];
const WHOLE_BOOK: &[&str] = &[
    "for the whole book",
    "for the entire book",
    "for the full book",
    "for the whole story",
    "for the whole series",
    "about the whole book",
    "of the whole book",
    "from the whole book",
    "throughout the book",
];
const TRAILING: &[&str] = &[
    "please",
    "thanks",
    "thank you",
    "just tell me",
    "go ahead",
    "thats fine",
    "its fine",
    "for me",
    "anyway",
    "now",
    "already",
];
const CONSENT: &[&str] = &[
    "spoilers are fine",
    "spoilers fine",
    "spoilers ok",
    "spoilers okay",
    "spoilers allowed",
    "allow spoilers",
    "turn on spoilers",
    "enable spoilers",
    "i want spoilers",
    "give me spoilers",
    "show me spoilers",
    "spoil it",
    "spoil me",
    "spoil the book",
    "spoil the ending",
    "tell me the ending",
    "i dont mind spoilers",
    "i do not mind spoilers",
    "dont mind spoilers",
    "dont mind spoiler",
    "do not mind spoilers",
    "im rereading",
    "i am rereading",
    "im re reading",
    "i am re reading",
    "im rereading this book",
    "i am rereading this book",
    "im rereading it",
    "i am rereading it",
    "i read this before",
    "ive read this before",
    "i have read this before",
    "i already read this",
    "ive read this book before",
    "i have read this book before",
];

fn statement(text: &str) -> &str {
    let mut clause = text;
    while let Some(rest) = LEADING
        .iter()
        .find_map(|word| clause.strip_prefix(&format!("{word} ")))
    {
        clause = rest;
    }
    clause = clause.trim_end();
    while let Some(rest) = TRAILING
        .iter()
        .chain(WHOLE_BOOK)
        .find_map(|word| clause.strip_suffix(&format!(" {word}")))
    {
        clause = rest;
    }
    if TRAILING
        .iter()
        .chain(WHOLE_BOOK)
        .any(|word| *word == clause)
    {
        ""
    } else {
        clause
    }
}

fn strip_double_quotes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(ch) = rest.chars().next() {
        let close = match ch {
            '"' => Some('"'),
            '\u{201c}' => Some('\u{201d}'),
            _ => None,
        };
        if let Some(end) = close {
            let after_open = &rest[ch.len_utf8()..];
            if let Some(pos) = after_open.find(end)
                && pos > 0
            {
                out.push(' ');
                rest = &after_open[pos + end.len_utf8()..];
                continue;
            }
        }
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    out
}

pub fn detect_spoiler_directive(message: &str) -> SpoilerDirective {
    let mut directive = SpoilerDirective::None;
    let lower = strip_double_quotes(message)
        .to_lowercase()
        .replace(['\'', '\u{2018}', '\u{2019}'], "");
    // Every consent phrase includes a topic. A later refusal need not repeat it.
    let has_topic = lower
        .split(|ch: char| !ch.is_alphanumeric())
        .any(|word| TOPICS.contains(&word));
    for sentence in lower.split_inclusive(['.', '!', '?']) {
        let clauses = sentence
            .split([',', ';'])
            .map(|part| {
                part.split(|ch: char| !ch.is_alphanumeric())
                    .filter(|word| !word.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>();
        let clauses = clauses
            .iter()
            .flat_map(|part| {
                if let Some((first, rest)) = part.split_once(" and ")
                    && CONSENT.contains(&statement(first))
                {
                    return vec![first, rest];
                }
                vec![part.as_str()]
            })
            .collect::<Vec<_>>();
        let text = format!(" {} ", clauses.join(" "));
        let scoped = WHOLE_BOOK.iter().fold(text.clone(), |value, phrase| {
            value.replace(&format!(" {phrase} "), " ")
        });
        let matches = |phrase: &&str| scoped.contains(&format!(" {phrase} "));
        if LIMITS.iter().any(matches) || (has_topic && SCOPED.iter().any(matches)) {
            return SpoilerDirective::KeepSafe;
        }
        let has_consent = clauses
            .iter()
            .any(|part| CONSENT.contains(&statement(part)));
        let mut allowed = false;
        let mut followed = false;
        let mut qualified = false;
        for part in &clauses {
            let padded = format!("{part} ");
            let clause = statement(&padded);
            if CONSENT.contains(&clause) {
                allowed = true;
            } else {
                // Ignore conversational lead-ins only before a complete opt-in in this sentence.
                if clause.is_empty() && !allowed && has_consent {
                    continue;
                }
                if allowed {
                    followed = true;
                }
                let words = part.split_ascii_whitespace().collect::<Vec<_>>();
                if let Some(rest) = part.strip_prefix("if ") {
                    qualified = true;
                    if CONSENT.contains(&statement(rest)) {
                        continue;
                    }
                }
                if !allowed && words.iter().any(|word| REPORTED.contains(word)) {
                    qualified = true;
                }
                // An aside about what the reader knows is not a request to stop.
                let request = match words.as_slice() {
                    ["i", "dont", "know", rest @ ..] | ["no", "problem", rest @ ..] => rest,
                    _ => words.as_slice(),
                };
                if has_topic && request.iter().any(|word| WITHDRAW.contains(word)) {
                    return SpoilerDirective::KeepSafe;
                }
            }
        }
        // Asking about later events alone does not grant permission.
        if !allowed && text.contains(" happens later ") {
            return SpoilerDirective::KeepSafe;
        }
        if allowed && qualified {
            return SpoilerDirective::KeepSafe;
        }
        if allowed && (followed || !sentence.ends_with('?')) {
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
