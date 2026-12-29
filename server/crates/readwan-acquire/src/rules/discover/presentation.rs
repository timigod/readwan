//! A card joins tracks for browsing only. A request still identifies one track.
use super::{
    FormatFamily::{self, *},
    Provider, UnitKind, WorkRecord, anchor, direct, group, isbn, publisher, publisher_key,
};
use crate::rules::title::{key, same_person, words};
use std::{cmp::Reverse, collections::HashSet};

pub type Track = Vec<WorkRecord>;
pub type Card = Vec<Track>;

pub fn guide(title: &str, creators: &[String], aliases: &[String]) -> bool {
    std::iter::once(title)
        .chain(creators.iter().chain(aliases).map(String::as_str))
        .any(|name| {
            let text = key(name);
            [
                "bookcaps",
                "studyguide",
                "summaryandanalysis",
                "summaryof",
                "summaryandreview",
                "supersummary",
                "sparknotes",
                "cliffsnotes",
                "quickread",
                "instaread",
                "brightsummaries",
                "companionworkbook",
            ]
            .iter()
            .any(|tag| text.contains(tag))
        })
}
fn derivative(r: &WorkRecord) -> bool {
    r.evidence.doujinshi || guide(&r.title, &r.creators, &r.aliases)
}

fn illustrated(r: &WorkRecord) -> bool {
    r.evidence.subjects.iter().chain(&r.aliases).any(|s| {
        let text = key(s);
        ["comic", "graphicnovel", "manga", "manhwa", "webtoon"]
            .iter()
            .any(|t| text.contains(t))
    })
}

fn prose_fiction(r: &WorkRecord) -> bool {
    r.evidence.subjects.iter().any(|s| {
        let lower = s.to_ascii_lowercase();
        !lower.contains("fictitious")
            && !lower.contains("comic")
            && !lower.contains("superhero")
            && (lower == "fiction" || lower == "novels" || lower.ends_with(" fiction"))
    })
}

fn strip(r: &WorkRecord) -> bool {
    matches!(r.family, Manga | Webtoon)
}

fn same_author(a: &WorkRecord, b: &WorkRecord) -> bool {
    a.creators
        .first()
        .zip(b.creators.first())
        .is_some_and(|(x, y)| same_person(&words(x), &words(y)))
}

// Credits can be reordered across catalogues. A shared secondary credit alone
// is insufficient to join two books with the same name.
fn shares_lead(a: &WorkRecord, b: &WorkRecord) -> bool {
    a.creators.first().is_some_and(|lead| {
        b.creators
            .iter()
            .any(|name| same_person(&words(lead), &words(name)))
    })
}

fn matches(a: &WorkRecord, b: &WorkRecord) -> bool {
    let title = key(&b.title);
    if title.is_empty() || derivative(a) != derivative(b) {
        return false;
    }
    let exact_title = key(&a.title) == title;
    if !exact_title && !(strip(a) && a.aliases.iter().any(|s| key(s) == title)) {
        return false;
    }
    match (a.family, b.family) {
        (Book, Book) => {
            (shares_lead(a, b) || shares_lead(b, a))
                && (illustrated(a) == illustrated(b)
                    || a.first_year.is_some() && a.first_year == b.first_year)
        }
        (Manga | Webtoon, Comic) => {
            // A separate ongoing run with an earlier debut or a different credited
            // creator is not evidence of a print edition. An alias match never absorbs
            // an unrelated later comic series from another year that carries no creator credit.
            !a.first_year.zip(b.first_year).is_some_and(|(x, y)| y < x)
                && (same_author(a, b)
                    || b.creators.is_empty()
                        && (exact_title || a.first_year.is_some() && a.first_year == b.first_year))
        }
        (Manga | Webtoon, Book) => {
            illustrated(b)
                && !prose_fiction(b)
                && !a.first_year.zip(b.first_year).is_some_and(|(x, y)| y < x)
                && (same_author(a, b) || shares_lead(a, b) || exact_title && b.creators.is_empty())
        }
        (Manga | Webtoon, Manga | Webtoon) => {
            a.provider != b.provider
                && (same_author(a, b) || a.first_year.is_some() && a.first_year == b.first_year)
        }
        (Comic, Comic) => {
            a.provider != b.provider
                && anchor(a)
                && anchor(b)
                && a.first_year.is_some()
                && a.first_year == b.first_year
                && publisher(a)
                    .zip(publisher(b))
                    .is_some_and(|(x, y)| publisher_key(x) == publisher_key(y))
                && !a
                    .series_volume
                    .zip(b.series_volume)
                    .is_some_and(|(x, y)| x != y)
                && ![(a, b), (b, a)].iter().any(|(x, y)| {
                    x.evidence
                        .links
                        .iter()
                        .any(|(p, id)| *p == y.provider && id != &y.external_id)
                })
        }
        _ => false,
    }
}

fn language(r: &WorkRecord, lang: &str) -> bool {
    r.evidence.language.as_deref() == Some(lang) || r.evidence.languages.iter().any(|s| s == lang)
}

/// Language explicitly named inside a parenthetical qualifier such as `(Portuguese Split)`
/// or `(French Edition)`, using the existing ISO language parser on full language names.
fn title_language(title: &str) -> Option<&'static str> {
    let lower = title.to_ascii_lowercase();
    for part in lower.split('(').skip(1) {
        if let Some((inside, _)) = part.split_once(')') {
            for token in inside.split(|c: char| !c.is_ascii_alphabetic()) {
                if token.len() >= 4
                    && let Some(code) = crate::rules::release::language(token)
                {
                    return Some(code);
                }
            }
        }
    }
    None
}

fn foreign_edition(r: &WorkRecord, lang: &str) -> bool {
    if let Some(stated) = title_language(&r.title)
        && stated != lang
    {
        return true;
    }
    if r.provider == Provider::Gcd {
        return r.evidence.language.is_some() && !language(r, lang);
    }
    matches!(r.provider, Provider::OpenLibrary | Provider::Hardcover)
        && (r.evidence.language.is_some() || !r.evidence.languages.is_empty())
        && !language(r, lang)
}

fn explicit_unit_marker(title: &str) -> bool {
    if title.contains('#') {
        return true;
    }
    let lower = title.to_ascii_lowercase();
    lower.ends_with("(comic)")
        || [
            " volume ", " vol. ", " vol.", " vol ", " issue ", " tome ", " tomo ", " bd. ", " bd ",
            " band ",
        ]
        .iter()
        .any(|marker| lower.contains(marker))
}

fn art(r: &WorkRecord) -> bool {
    r.cover_url.is_some() || r.evidence.isbns.iter().any(|n| isbn(n).is_some())
}

fn depth(r: &WorkRecord) -> usize {
    [
        r.evidence.popularity,
        r.unit_count.unwrap_or_default(),
        r.evidence.chapters.unwrap_or_default(),
        r.evidence.volumes.unwrap_or_default(),
    ]
    .into_iter()
    .max()
    .unwrap()
}

/// True when a title explicitly labels itself as a prose novel or light novel
/// rather than a comic, manga, webtoon, or graphic novel edition.
fn explicit_prose_novel(title: &str) -> bool {
    let lower = title.to_ascii_lowercase();
    for part in lower.split('(').skip(1) {
        if let Some((inside, _)) = part.split_once(')') {
            let inside = inside.trim();
            if matches!(inside, "novel" | "light novel" | "web novel")
                || inside.starts_with("light novel ")
                || inside.starts_with("web novel ")
                || inside.starts_with("novel ")
            {
                return true;
            }
        }
    }
    false
}

/// If a book title names a single issue or volume of a series (e.g. "Absolute Batman #4",
/// "Absolute Batman Vol. 1", "Solo Leveling, Vol. 4 (comic)", "ONE PIECE 1",
/// "Omniscient Reader's Viewpoint, Vol. 1"), returns the normalized base series key.
fn numbered_series_stem(title: &str) -> Option<String> {
    if explicit_prose_novel(title) {
        return None;
    }
    let mut s = title.trim();
    let mut stripped = false;

    loop {
        let before = s;
        // Strip trailing parenthetical format or volume qualifiers such as "(comic)" or "(Vol 1)".
        if let Some(open) = s.rfind('(')
            && s.ends_with(')')
        {
            let inside = s[open + 1..s.len() - 1].trim().to_ascii_lowercase();
            let qualifier = matches!(
                inside.as_str(),
                "comic" | "comics" | "manga" | "manhwa" | "webtoon" | "graphic novel"
            ) || ["vol", "volume", "book", "part", "issue"]
                .iter()
                .any(|prefix| {
                    inside.strip_prefix(prefix).is_some_and(|tail| {
                        tail.trim_start_matches([' ', '.']).parse::<u16>().is_ok()
                    })
                })
                || inside.trim_start_matches('#').parse::<u16>().is_ok();
            if qualifier {
                stripped = true;
                s = s[..open].trim_end_matches(|c: char| {
                    c.is_whitespace() || matches!(c, ',' | ':' | '-' | '/')
                });
            }
        }
        // Strip trailing `#N` single-issue markers.
        if let Some((head, num)) = s.rsplit_once('#') {
            let num = num.trim();
            if !num.is_empty() && num.len() <= 4 && num.bytes().all(|b| b.is_ascii_digit()) {
                s = head.trim_end_matches(|c: char| {
                    c.is_whitespace() || matches!(c, ',' | ':' | '-' | '/')
                });
                stripped = true;
            }
        }
        // Strip trailing `Vol. N` / `Volume N` / `Book N` / `Part N` / `Issue N` / `vN` markers.
        let lower = s.to_ascii_lowercase();
        let mut trimmed_vol = false;
        for marker in [
            " volume ", " vol. ", " vol.", " vol ", " book ", " part ", " issue ", " no. ", " no.",
            " tome ", " tomo ", " bd. ", " bd ", " band ", " v",
        ] {
            if let Some(idx) = lower.rfind(marker) {
                let tail = s[idx + marker.len()..].trim();
                let digits = tail
                    .split(|c: char| !c.is_ascii_digit())
                    .next()
                    .unwrap_or("");
                let rest = tail[digits.len()..].trim();
                let clean_tail = !digits.is_empty()
                    && digits.len() <= 3
                    && (rest.is_empty()
                        || rest.starts_with(':')
                        || rest.starts_with('-')
                        || rest.starts_with('('));
                if clean_tail {
                    s = s[..idx].trim_end_matches(|c: char| {
                        c.is_whitespace() || matches!(c, ',' | ':' | '-' | '/')
                    });
                    stripped = true;
                    trimmed_vol = true;
                    break;
                }
            }
        }
        if !trimmed_vol {
            // Strip trailing bare volume number `1..=999` (never 4-digit years like 1984).
            if let Some((head, last)) = s.rsplit_once(|c: char| c.is_whitespace())
                && !last.is_empty()
                && last.len() <= 3
                && last.bytes().all(|b| b.is_ascii_digit())
            {
                let head = head.trim_end_matches(|c: char| {
                    c.is_whitespace() || matches!(c, ',' | ':' | '-' | '/')
                });
                if !head.is_empty() {
                    s = head;
                    stripped = true;
                }
            }
        }
        if s == before {
            break;
        }
    }

    if !stripped {
        return None;
    }
    let k = key(s);
    (!k.is_empty()).then_some(k)
}

fn card_has_title(a: &WorkRecord, target: &str) -> bool {
    key(&a.title) == target || a.aliases.iter().any(|al| key(al) == target)
}

/// An issue listing alone cannot identify an older book as a printing of that run.
/// A catalogue link or a run with its own collected editions supplies independent
/// print evidence. Issue and edition counts measure depth, never identity.
fn comic_print(card: &Card, book: &WorkRecord) -> bool {
    let run = &card[0][0];
    let credited = !book.creators.is_empty();
    let shared = same_author(run, book) || shares_lead(run, book);
    if credited && !run.creators.is_empty() && !shared {
        return false;
    }
    let mut rows = card.iter().flatten();
    if rows.clone().any(|r| direct(r, book) || direct(book, r)) {
        return true;
    }
    let years = book.first_year.zip(run.first_year);
    if prose_fiction(book) && !illustrated(book)
        || credited && !shared && years.is_some_and(|(by, cy)| by > cy + 2)
    {
        return false;
    }
    let collected_run = anchor(run) && rows.any(|r| r.unit_kind == Some(UnitKind::Volume));
    if credited
        && run.creators.is_empty()
        && !collected_run
        && (years.is_some_and(|(by, cy)| by < cy) || art(book) && !art(run))
    {
        return false;
    }
    illustrated(book)
        || book.provider == Provider::OpenLibrary
        || (book.provider == Provider::Hardcover
            && run.creators.is_empty()
            && art(run)
            && years.is_some_and(|(by, cy)| by == cy))
}

/// Artwork can reorder peers without moving a derivative or a looser
/// title/year match above the work the reader searched for.
pub fn match_tier(
    r: &WorkRecord,
    normalized_query: &str,
    year: Option<i64>,
) -> (bool, bool, bool, bool) {
    let title = key(&r.title);
    let exact = title == normalized_query || r.aliases.iter().any(|s| key(s) == normalized_query);
    (
        derivative(r),
        !exact,
        !exact && !title.starts_with(normalized_query),
        year.is_some_and(|y| r.first_year != Some(y)),
    )
}

pub fn present(
    mut rows: Vec<WorkRecord>,
    query: &str,
    lang: Option<&str>,
    year: Option<i64>,
    family: Option<FormatFamily>,
    unit: Option<UnitKind>,
) -> Vec<Card> {
    let q = key(query);
    if let Some(lang) = lang {
        let local: HashSet<_> = rows
            .iter()
            .filter(|r| language(r, lang))
            .map(|r| key(&r.title))
            .collect();
        rows.retain(|r| !foreign_edition(r, lang) || key(&r.title) == q && !local.contains(&q));
    }
    let mut tracks = group(rows);
    // Attach only to a single unambiguous leader. Never bridge two runs through a reprint.
    tracks.sort_by_cached_key(|g| {
        let r = &g[0];
        (
            !strip(r),
            r.family == Book,
            derivative(r),
            r.creators.is_empty(),
            Reverse(depth(r)),
            r.first_year,
        )
    });
    let mut cards: Vec<Card> = vec![];
    let mut borrowed_creators: Vec<Option<Vec<String>>> = vec![];
    for track in tracks {
        let r = &track[0];
        let mut leaders = cards.iter_mut().filter(|c| matches(&c[0][0], r));
        if let (Some(c), None) = (leaders.next(), leaders.next()) {
            c.push(track);
            continue;
        }
        let numbered = (r.family == Book)
            .then(|| numbered_series_stem(&r.title))
            .flatten();
        if r.family == Book
            && !derivative(r)
            && let Some(host_idx) = cards.iter().position(|c| {
                let a = &c[0][0];
                if derivative(a) {
                    return false;
                }
                if a.family != Book && explicit_prose_novel(&r.title) {
                    return false;
                }
                if let Some(stem) = &numbered
                    && a.family != Book
                    && card_has_title(a, stem)
                    && !prose_fiction(r)
                    && (same_author(a, r)
                        || shares_lead(a, r)
                        || r.evidence
                            .links
                            .contains(&(a.provider, a.external_id.clone()))
                        || ((a.creators.is_empty() || r.creators.is_empty())
                            && explicit_unit_marker(&r.title))
                        || r.title.to_ascii_lowercase().ends_with("(comic)"))
                {
                    return true;
                }
                if !card_has_title(a, &key(&r.title)) {
                    return false;
                }
                match a.family {
                    Comic => comic_print(c, r),
                    Book => r.creators.is_empty() && !art(r) && !a.creators.is_empty(),
                    _ => {
                        let different_maker = !a.creators.is_empty()
                            && !r.creators.is_empty()
                            && !same_author(a, r)
                            && !shares_lead(a, r);
                        let alias_only = key(&a.title) != key(&r.title);
                        !different_maker
                            && !(alias_only && !r.creators.is_empty())
                            && (r.creators.is_empty() || !art(r) || r.evidence.popularity == 0)
                    }
                }
            })
        {
            let host = &cards[host_idx][0][0];
            if host.family == Comic
                && host.creators.is_empty()
                && borrowed_creators[host_idx].is_none()
                && !r.creators.is_empty()
                && host
                    .first_year
                    .zip(r.first_year)
                    .is_none_or(|(cy, by)| (by - cy).abs() <= 2)
            {
                borrowed_creators[host_idx] = Some(r.creators.clone());
            }
            continue;
        }
        cards.push(vec![track]);
        borrowed_creators.push(None);
    }
    for (card, creators) in cards.iter_mut().zip(borrowed_creators) {
        if let Some(creators) = creators
            && card[0][0].creators.is_empty()
        {
            card[0][0].creators = creators;
        }
    }
    cards.sort_by_cached_key(|c| {
        let r = &c[0][0];
        let title = key(&r.title);
        let rows = || c.iter().flatten();
        (
            match_tier(r, &q, year),
            !rows().any(|row| row.cover_url.is_some()),
            // Among otherwise bare peers, keep the existing print evidence tie-break.
            !rows().any(art),
            // A bare listing must not outrank a credited work just because it is a serial.
            !rows().any(|row| !row.creators.is_empty()),
            r.family == Book && (r.cover_url.is_none() || r.creators.is_empty()),
            unit.is_some_and(|u| !rows().any(|row| row.unit_kind == Some(u))),
            lang.is_some_and(|l| !rows().any(|row| language(row, l))),
            Reverse(rows().map(depth).max()),
            family.is_some_and(|f| r.family != f),
            title,
        )
    });
    // Keep identity and edition grouping intact. Collapse only empty display cards,
    // after ranking, so the best matching run represents the stub.
    let mut covered = HashSet::new();
    let mut seen = HashSet::new();
    cards.retain(|card| {
        let lead = &card[0][0];
        let title = key(&lead.title);
        let rows = || card.iter().flatten();
        let credited = rows().any(|r| !r.creators.is_empty());
        let artwork = rows().any(art);
        if credited || artwork {
            if credited {
                seen.insert((title.clone(), lead.family));
                // A credit without a cover cannot stand in for another format.
                if artwork {
                    covered.insert(title);
                }
            }
            return true;
        }
        // A dated run with its own sequence of issues is a separate choice.
        rows().any(|r| r.first_year.is_some() && r.unit_count.is_some_and(|n| n > 1))
            || !covered.contains(&title) && seen.insert((title, lead.family))
    });
    cards
}

#[cfg(test)]
mod tests;
