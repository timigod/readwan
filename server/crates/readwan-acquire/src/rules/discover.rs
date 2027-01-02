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
// Check both the other record's ID and any third catalogue named by both.
fn conflicting_links(a: &WorkRecord, b: &WorkRecord) -> bool {
    let disagrees = |x: &WorkRecord, y: &WorkRecord| {
        x.evidence.links.iter().any(|(p, id)| {
            *p == y.provider && *id != y.external_id
                || y.evidence
                    .links
                    .iter()
                    .any(|(other, value)| p == other && id != value)
        })
    };
    // A shared target cannot make two distinct serial IDs in one catalogue identical.
    a.provider == b.provider
        && a.external_id != b.external_id
        && matches!(a.family, FormatFamily::Manga | FormatFamily::Webtoon)
        && a.family == b.family
        && !direct(a, b)
        && !direct(b, a)
        || disagrees(a, b)
        || disagrees(b, a)
}

fn contradicts_run(a: &WorkRecord, b: &WorkRecord) -> bool {
    if a.family != b.family
        || a.evidence.doujinshi != b.evidence.doujinshi
        || a.series_volume
            .zip(b.series_volume)
            .is_some_and(|(x, y)| x != y)
        || conflicting_links(a, b)
    {
        return true;
    }
    if matches!(a.family, FormatFamily::Manga | FormatFamily::Webtoon) {
        return a.first_year.zip(b.first_year).is_some_and(|(x, y)| x != y);
    }
    anchor(a) && anchor(b) && a.first_year != b.first_year
}

fn different_run(a: &WorkRecord, b: &WorkRecord) -> bool {
    if contradicts_run(a, b) {
        return true;
    }
    if !matches!(a.family, FormatFamily::Manga | FormatFamily::Webtoon)
        || a.provider != b.provider && (direct(a, b) || direct(b, a))
    {
        return false;
    }
    // Without catalogue evidence a longer title may name a sequel.
    let (left, right) = (super::title::words(&a.title), super::title::words(&b.title));
    left != right && (left.starts_with(&right) || right.starts_with(&left))
}

fn compatible(a: &WorkRecord, b: &WorkRecord) -> bool {
    if different_run(a, b) {
        return false;
    }
    let linked = direct(a, b) || direct(b, a);
    // A catalogue ID identifies a work independently of how the two catalogues
    // order, translate or abbreviate the credits.
    if linked && a.provider != b.provider {
        return true;
    }
    if a.creators
        .iter()
        .zip(&b.creators)
        .any(|(x, y)| norm(x) != norm(y))
    {
        return false;
    }
    if linked {
        return true;
    }
    if norm(&a.title) != norm(&b.title) {
        return false;
    }
    let x = &a.evidence;
    let y = &b.evidence;
    if a.family == FormatFamily::Book {
        // An anonymous duplicate can still carry the identical edition ISBN.
        if ((a.creators.is_empty() || b.creators.is_empty())
            && (a.first_year.is_none()
                || a.first_year != b.first_year
                || a.subtitle() != b.subtitle()))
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
    let order = |r: &WorkRecord| {
        (
            !anchor(r),
            preference(r),
            r.creators.is_empty(),
            r.provider,
            r.external_id.clone(),
        )
    };
    rows.sort_by_key(order);
    let mut seen = std::collections::HashSet::new();
    rows.retain(|r| seen.insert((r.provider, r.external_id.clone())));
    // Resolve explicit links first. A later record can identify two earlier
    // catalogues. The link covers the whole component, including subtitles
    // on indirect neighbours, but every pair must agree on the run.
    let mut tracks: Vec<Vec<WorkRecord>> = Vec::new();
    for row in rows {
        let mut track = vec![row];
        let mut i = 0;
        while i < tracks.len() {
            let candidate = &tracks[i];
            if anchor(&candidate[0]) == anchor(&track[0])
                && candidate.iter().any(|r| {
                    (direct(r, &track[0]) || direct(&track[0], r)) && compatible(r, &track[0])
                })
                && candidate
                    .iter()
                    .all(|r| track.iter().all(|other| !contradicts_run(r, other)))
            {
                track.extend(tracks.remove(i));
            } else {
                i += 1;
            }
        }
        tracks.push(track);
    }
    for track in &mut tracks {
        track.sort_by_key(order);
    }
    tracks.sort_by_key(|t| order(&t[0]));
    let mut groups: Vec<Vec<WorkRecord>> = vec![];
    for track in tracks {
        let row = &track[0];
        // Collections must fit the run directly, never through another collection.
        let mut matches = groups.iter_mut().filter(|g| {
            (compatible(&g[0], row)
                || row.unit_kind == Some(UnitKind::Volume)
                    && g.iter().skip(1).any(|r| anchor(r) && compatible(r, row)))
                && g.iter().all(|r| {
                    track.iter().all(|other| {
                        // A link to the issue run need not name its collected edition.
                        anchor(r) && other.unit_kind == Some(UnitKind::Volume)
                            || !contradicts_run(r, other)
                    })
                })
        });
        if let Some(g) = matches.next()
            && matches.next().is_none()
        {
            g.extend(track)
        } else {
            groups.push(track)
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
