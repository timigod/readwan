//! Display identity is separate from a provider's acquisition track.
pub mod presentation;
use crate::{
    metadata::WorkRecord,
    types::{EditionKind, FormatFamily, Provider, UnitKind},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Evidence {
    pub layout_unknown: bool,
    pub popularity: usize,
    pub subjects: Vec<String>,
    pub languages: Vec<String>,
    pub language: Option<String>,
    pub country: Option<String>,
    pub publisher_id: Option<u64>,
    pub isbns: Vec<String>,
    pub links: Vec<(Provider, String)>,
    pub source_year: Option<i64>,
    pub doujinshi: bool,
    pub native_creators: Vec<String>,
    pub volumes: Option<usize>,
    pub chapters: Option<usize>,
    pub first_contents: Vec<super::containment::Span>,
    pub labels: Vec<String>,
    pub specials: Vec<String>,
}

pub fn isbn(raw: &str) -> Option<String> {
    let s: String = raw.chars().filter(|c| !matches!(c, ' ' | '-')).collect();
    let mut digits = Vec::new();
    for (i, c) in s.chars().enumerate() {
        digits.push(if i == 9 && s.len() == 10 && c.eq_ignore_ascii_case(&'X') {
            10
        } else {
            c.to_digit(10)?
        });
    }
    if digits.len() == 10 {
        if !digits
            .iter()
            .enumerate()
            .map(|(i, n)| (10 - i as u32) * n)
            .sum::<u32>()
            .is_multiple_of(11)
        {
            return None;
        }
        digits.splice(0..0, [9, 7, 8]);
        digits.pop();
    } else if digits.len() != 13 || !(s.starts_with("978") || s.starts_with("979")) {
        return None;
    }
    let sum: u32 = digits[..12]
        .iter()
        .enumerate()
        .map(|(i, n)| n * (1 + 2 * (i as u32 % 2)))
        .sum();
    let check = (10 - sum % 10) % 10;
    if digits.get(12).is_some_and(|n| *n != check) {
        return None;
    }
    Some(
        digits[..12]
            .iter()
            .chain([check].iter())
            .map(u32::to_string)
            .collect(),
    )
}

pub fn publisher(r: &WorkRecord) -> Option<&str> {
    publisher_name(r.publisher.as_deref()?)
}

pub(crate) fn publisher_name(credit: &str) -> Option<&str> {
    let name = credit.split(" · ").next()?.trim();
    (!matches!(name, "Trade Paperback" | "Hardcover" | "Omnibus" | "")).then_some(name)
}
fn norm(s: &str) -> String {
    super::title::words(s).join(" ")
}
// A release may omit the final "Comics" from a credited publisher name.
pub(super) fn publisher_stem(parts: &[String]) -> &[String] {
    match parts {
        [name @ .., suffix] if !name.is_empty() && suffix == "comics" => name,
        _ => parts,
    }
}

fn publisher_key(s: &str) -> String {
    publisher_stem(&super::title::words(s)).join(" ")
}
/// Only use a single named run, never an anthology or a vague title match.
pub fn collection_note(
    notes: &str,
    title: &str,
    publisher: Option<&str>,
) -> Option<(i64, super::containment::Span)> {
    let text = notes.trim().strip_prefix("Collects ")?;
    let (name, tail) = text.split_once(" (")?;
    let (imprint, tail) = tail.split_once(", ")?;
    let (year, numbers) = tail.split_once(" series) #")?;
    if norm(name) != norm(title) || publisher_key(imprint) != publisher_key(publisher?) {
        return None;
    }
    let numbers = numbers.trim_end_matches('.');
    let (lo, hi) = numbers.split_once('-').unwrap_or((numbers, numbers));
    Some((
        year.parse().ok()?,
        super::containment::Span::new(UnitKind::Issue, lo.parse().ok()?, hi.parse().ok()?)?,
    ))
}
fn anchor(r: &WorkRecord) -> bool {
    r.family == FormatFamily::Comic && r.unit_kind == Some(UnitKind::Issue)
}
fn direct(a: &WorkRecord, b: &WorkRecord) -> bool {
    a.evidence
        .links
        .iter()
        .any(|(p, id)| *p == b.provider && *id == b.external_id)
}
fn compatible(a: &WorkRecord, b: &WorkRecord) -> bool {
    if a.family != b.family
        || a.evidence.doujinshi != b.evidence.doujinshi
        || a.series_volume
            .zip(b.series_volume)
            .is_some_and(|(x, y)| x != y)
        || (!a.creators.is_empty()
            && !b.creators.is_empty()
            && a.creators
                .iter()
                .zip(&b.creators)
                .any(|(x, y)| norm(x) != norm(y)))
    {
        return false;
    }
    let x = &a.evidence;
    let y = &b.evidence;
    if x.links
        .iter()
        .any(|(p, id)| *p == b.provider && *id != b.external_id)
        || y.links
            .iter()
            .any(|(p, id)| *p == a.provider && *id != a.external_id)
    {
        return false;
    }
    if direct(a, b) || direct(b, a) {
        return !(anchor(a) && anchor(b) && a.first_year != b.first_year);
    }
    if norm(&a.title) != norm(&b.title) {
        return false;
    }
    if a.family == FormatFamily::Book {
        if a.creators.is_empty()
            || b.creators.is_empty()
            || x.isbns.is_empty()
            || y.isbns.is_empty()
        {
            return false;
        }
        // Classics can have thousands of editions on each side.
        let (short, long) = if x.isbns.len() <= y.isbns.len() {
            (x, y)
        } else {
            (y, x)
        };
        let numbers: std::collections::HashSet<_> =
            short.isbns.iter().filter_map(|s| isbn(s)).collect();
        return long
            .isbns
            .iter()
            .filter_map(|s| isbn(s))
            .any(|s| numbers.contains(&s));
    }
    if a.family != FormatFamily::Comic
        || (anchor(a) && anchor(b))
        || x.language.is_none()
        || x.language != y.language
        || x.country != y.country
    {
        return false;
    }
    if !(publisher(a)
        .zip(publisher(b))
        .is_some_and(|(p, q)| publisher_key(p) == publisher_key(q))
        || a.provider == b.provider && x.publisher_id.is_some() && x.publisher_id == y.publisher_id)
    {
        return false;
    }
    let Some((ay, by)) = a.first_year.zip(b.first_year) else {
        return false;
    };
    if anchor(a) {
        return y
            .source_year
            .map_or_else(|| (0..=3).contains(&(by - ay)), |year| year == ay);
    }
    // Anchors always precede collections in group().
    ay == by && !x.labels.is_empty() && x.labels == y.labels
}
pub fn preference(r: &WorkRecord) -> u8 {
    match r.binding {
        Some(EditionKind::Tpb) => 0,
        Some(EditionKind::Hardcover) => 1,
        Some(EditionKind::Omnibus) => 2,
        _ => 3,
    }
}
pub fn work_key(r: &WorkRecord) -> String {
    let key = format!("{}:{}", r.provider.as_str(), r.external_id);
    format!("cw_{}", hex::encode(&Sha256::digest(key)[..16]))
}
/// Never union two plausible runs through a collection.
pub fn group(mut rows: Vec<WorkRecord>) -> Vec<Vec<WorkRecord>> {
    rows.sort_by_key(|r| (!anchor(r), preference(r), r.provider, r.external_id.clone()));
    let mut seen = std::collections::HashSet::new();
    let mut groups: Vec<Vec<WorkRecord>> = vec![];
    for row in rows {
        if !seen.insert((row.provider, row.external_id.clone())) {
            continue;
        }
        // Linked issue catalogues can carry different evidence. A collection must
        // fit the run directly, never through another collection.
        let mut matches = groups.iter_mut().filter(|g| {
            compatible(&g[0], &row)
                || row.unit_kind == Some(UnitKind::Volume)
                    && g.iter().skip(1).any(|r| anchor(r) && compatible(r, &row))
        });
        if let Some(g) = matches.next()
            && matches.next().is_none()
        {
            g.push(row)
        } else {
            groups.push(vec![row])
        }
    }
    groups
}

/// Distinguish display aliases from bindings that can satisfy the same request.
#[derive(Debug, PartialEq, Eq)]
pub enum Alternative {
    Distinct,
    Display,
    Equivalent,
}
pub fn alternative(
    a: &super::containment::Collected,
    b: &super::containment::Collected,
    bindings: (EditionKind, EditionKind),
    titles: (Option<&str>, Option<&str>),
) -> Alternative {
    use EditionKind::{Hardcover, Tpb};
    if !matches!(bindings, (Tpb, Hardcover) | (Hardcover, Tpb)) || a.span != b.span {
        return Alternative::Distinct;
    }
    if !a.contents.is_empty() && !b.contents.is_empty() {
        return if a.contents == b.contents {
            Alternative::Equivalent
        } else {
            Alternative::Distinct
        };
    }
    if titles
        .0
        .zip(titles.1)
        .is_some_and(|(a, b)| !norm(a).is_empty() && norm(a) == norm(b))
    {
        Alternative::Display
    } else {
        Alternative::Distinct
    }
}

#[cfg(test)]
mod golden;
