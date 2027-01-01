//! A closed input contract keeps account and transport details off the wire.
use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    #[serde(skip)]
    pub scope: (String, String),
    target: Target,
    candidates: Vec<Listing>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Target {
    title: Vec<String>,
    aliases: Vec<Vec<String>>,
    creators: Vec<Vec<String>>,
    medium: String,
    language: Option<String>,
    span: Span,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Span {
    kind: String,
    start: f64,
    end: f64,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Listing {
    id: String,
    title: Vec<String>,
    attribution: Vec<String>,
    qualifiers: Vec<String>,
    formats: Vec<String>,
    bytes: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    pick: String,
}

impl Input {
    pub(crate) fn request(&self) -> Result<(String, Value)> {
        let t = &self.target;
        let text = serde_json::to_string(self).map_err(|_| Error::Invalid)?;
        let mut words = t
            .title
            .iter()
            .chain(t.aliases.iter().flatten())
            .chain(t.creators.iter().flatten())
            .chain(t.language.iter())
            .chain(self.candidates.iter().flat_map(|c| {
                c.title
                    .iter()
                    .chain(&c.attribution)
                    .chain(&c.qualifiers)
                    .chain(&c.formats)
            }));
        if !(1..=8).contains(&self.candidates.len())
            || text.len() > 8192
            || t.title.is_empty()
            || !matches!(t.medium.as_str(), "book" | "manga" | "comic" | "webtoon")
            || !matches!(
                t.span.kind.as_str(),
                "book" | "chapter" | "volume" | "issue"
            )
            || !words.all(|s| {
                !s.is_empty()
                    && s.len() <= 32
                    && s.chars().all(char::is_alphanumeric)
                    && !(s.len() >= 8 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            })
            || self
                .candidates
                .iter()
                .enumerate()
                .any(|(i, c)| c.id != format!("c{:02}", i + 1))
        {
            return Err(Error::Invalid);
        }
        let ids: Vec<_> = self
            .candidates
            .iter()
            .map(|c| c.id.as_str())
            .chain(["none"])
            .collect();
        Ok((
            text,
            json!({"type":"object","additionalProperties":false,"required":["pick"],"properties":{"pick":{"type":"string","enum":ids}}}),
        ))
    }

    pub(crate) fn validate(&self, raw: &str) -> Result<()> {
        let choice: Choice = serde_json::from_str(raw).map_err(|_| Error::Provider)?;
        if choice.pick != "none" && !self.candidates.iter().any(|c| choice.pick == c.id) {
            return Err(Error::Provider);
        }
        Ok(())
    }
}
