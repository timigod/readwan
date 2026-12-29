//! These decisions have a second implementation in packages/core/companion-contract.ts.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpoilerScope {
    #[default]
    ThroughHere,
    SpoilersAllowed,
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
    // Persist whether the catalog supplied strings or we supplied UI choices
    // for a boolean switch or numeric budget.
    #[serde(default)]
    pub advertised_thinking_levels: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_thinking_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tier_note: Option<String>,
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
