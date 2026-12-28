//! A card joins tracks for browsing only. A request still identifies one track.
use super::{
    FormatFamily::{self, *},
    Provider, UnitKind, WorkRecord, anchor, group, isbn, publisher, publisher_key,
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
    if key(&a.title) != title && !(strip(a) && a.aliases.iter().any(|s| key(s) == title)) {
        return false;
    }
    match (a.family, b.family) {
        (Book, Book) => {
            (shares_lead(a, b) || shares_lead(b, a)) && illustrated(a) == illustrated(b)
        }
        (Manga | Webtoon, Comic) => {
            // A separate ongoing run with an earlier debut or a different credited
            // creator is not evidence of a print edition.
            !a.first_year.zip(b.first_year).is_some_and(|(x, y)| y < x)
                && (b.creators.is_empty() || same_author(a, b))
        }
        (Manga | Webtoon, Book) => illustrated(b),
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
        rows.retain(|r| {
            r.provider != Provider::Gcd
                || r.evidence.language.is_none()
                || language(r, lang)
                || key(&r.title) == q && !local.contains(&q)
        });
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
    for track in tracks {
        let r = &track[0];
        let mut leaders = cards.iter_mut().filter(|c| matches(&c[0][0], r));
        if let (Some(c), None) = (leaders.next(), leaders.next()) {
            c.push(track);
            continue;
        }
        if r.family == Book
            && !derivative(r)
            && cards.iter().any(|c| {
                let a = &c[0][0];
                if key(&a.title) != key(&r.title) || derivative(a) {
                    return false;
                }
                match a.family {
                    Comic => {
                        illustrated(r)
                            || r.provider == Provider::OpenLibrary
                                && !r
                                    .evidence
                                    .subjects
                                    .iter()
                                    .any(|s| s.eq_ignore_ascii_case("fiction"))
                    }
                    Book => r.creators.is_empty() && !art(r) && !a.creators.is_empty(),
                    _ => r.creators.is_empty() || !art(r) || r.evidence.popularity == 0,
                }
            })
        {
            continue;
        }
        cards.push(vec![track]);
    }
    let adaptations: HashSet<_> = cards
        .iter()
        .filter(|c| strip(&c[0][0]))
        .map(|c| key(&c[0][0].title))
        .collect();
    cards.sort_by_cached_key(|c| {
        let r = &c[0][0];
        let title = key(&r.title);
        let exact = title == q || r.aliases.iter().any(|s| key(s) == q);
        let rows = || c.iter().flatten();
        (
            derivative(r),
            !exact,
            !exact && !title.starts_with(&q),
            year.is_some_and(|y| r.first_year != Some(y)),
            r.family == Book && adaptations.contains(&title),
            unit.is_some_and(|u| !rows().any(|row| row.unit_kind == Some(u))),
            lang.is_some_and(|l| !rows().any(|row| language(row, l))),
            !rows().any(art),
            !rows().any(|row| !row.creators.is_empty()),
            Reverse(rows().map(depth).max()),
            family.is_some_and(|f| r.family != f),
            title,
        )
    });
    cards
}

#[cfg(test)]
mod tests;
