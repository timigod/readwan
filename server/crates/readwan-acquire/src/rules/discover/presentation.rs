//! A card joins tracks for browsing only. A request still identifies one track.
use super::{
    FormatFamily::{self, *},
    Provider, UnitKind, WorkRecord, anchor, conflicting_links, direct, group, isbn, publisher,
    publisher_key,
};
use crate::rules::title::{key, same_person, words};
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
};

pub type Track = Vec<WorkRecord>;
pub type Card = Vec<Track>;

// Only explicit catalogue subjects can identify the medium of a print edition.
fn illustrated(r: &WorkRecord) -> bool {
    r.evidence.subjects.iter().any(|subject| {
        matches!(
            subject.to_ascii_lowercase().as_str(),
            "comics" | "comic books, strips" | "graphic novels" | "manga" | "manhwa" | "webtoon"
        )
    })
}

fn prose_fiction(r: &WorkRecord) -> bool {
    r.evidence
        .subjects
        .iter()
        .any(|subject| subject.eq_ignore_ascii_case("fiction"))
}

fn strip(r: &WorkRecord) -> bool {
    matches!(r.family, Manga | Webtoon)
}

/// Only a middle name can be abbreviated. Require both full outer names
/// and the same number and order of middle names.
pub fn book_credit(left: &str, right: &str) -> bool {
    let (a, b) = (words(left), words(right));
    if same_person(&a, &b) {
        return true;
    }
    let ([given, middle @ .., last], [first, other @ .., surname]) = (a.as_slice(), b.as_slice())
    else {
        return false;
    };
    given == first
        && last == surname
        && given.chars().count() > 1
        && last.chars().count() > 1
        && middle.len() == other.len()
        && middle.iter().zip(other).all(|(x, y)| {
            x == y
                || x.chars().count() == 1 && y.starts_with(x)
                || y.chars().count() == 1 && x.starts_with(y)
        })
}

fn same_credit(a: &WorkRecord, b: &WorkRecord, x: &str, y: &str) -> bool {
    if a.family == Book && b.family == Book {
        book_credit(x, y)
    } else {
        same_person(&words(x), &words(y))
    }
}

fn same_author(a: &WorkRecord, b: &WorkRecord) -> bool {
    a.creators
        .first()
        .zip(b.creators.first())
        .is_some_and(|(x, y)| same_credit(a, b, x, y))
}

// Credits can be reordered across catalogues. A shared secondary credit alone
// is insufficient to join two books with the same name.
fn shares_lead(a: &WorkRecord, b: &WorkRecord) -> bool {
    a.creators
        .first()
        .is_some_and(|lead| b.creators.iter().any(|name| same_credit(a, b, lead, name)))
}

// An authority record may expand given names in parentheses before the
// surname. Accept only a complete match of the short form and the surname.
fn expanded_credit(a: &WorkRecord, b: &WorkRecord) -> bool {
    let Some((lead, other)) = a.creators.first().zip(b.creators.first()) else {
        return false;
    };
    let Some((short, full)) = other.split_once('(') else {
        return false;
    };
    let Some((given, surname)) = lead.rsplit_once(' ') else {
        return false;
    };
    let full = words(full);
    words(given) == words(short)
        && full.first() == words(given).first()
        && full.last() == Some(&key(surname))
}

/// Only strip an edition number in a separate suffix, never a subtitle
/// or a bare number that could identify a different volume.
pub fn book_base(title: &str) -> &str {
    let Some((base, suffix)) = title
        .trim()
        .strip_suffix(')')
        .and_then(|s| s.rsplit_once('('))
        .or_else(|| title.rsplit_once(','))
    else {
        return title;
    };
    let parts = words(suffix);
    if let [ordinal, label] = parts.as_slice()
        && label == "edition"
        && let Some(n) = ["st", "nd", "rd", "th"]
            .iter()
            .find_map(|end| ordinal.strip_suffix(end))
        && n.parse::<u16>().is_ok_and(|n| n > 0)
        && !base.trim().is_empty()
    {
        return base.trim_end();
    }
    title
}

// Edition labels change the display spelling, never the acquisition identity.
fn edition_base(title: &str) -> &str {
    let title = book_base(title);
    if let Some((base, label)) = title.strip_suffix(')').and_then(|t| t.rsplit_once('('))
        && words(label).last().is_some_and(|w| w == "edition")
        && !base.trim().is_empty()
    {
        return base.trim_end();
    }
    title
}

fn print_key(title: &str) -> String {
    let mut parts = words(edition_base(title));
    // A dated single issue can put the year before or after its label.
    if title.ends_with("#1") && parts.len() >= 4 {
        let n = parts.len();
        if parts[n - 2].len() == 4 && parts[n - 2].parse::<u16>().is_ok() {
            parts.pop();
            parts.swap(n - 3, n - 2);
        }
    }
    parts.concat()
}

// A collected print may omit an interior word or append an issue
// qualifier. Only accept that difference with independent date evidence.
fn print_title(run: &WorkRecord, print: &WorkRecord) -> bool {
    if print_key(&run.title) == print_key(&print.title) {
        return true;
    }
    let Some((a, b)) = run.first_year.zip(print.first_year) else {
        return false;
    };
    let (left, right) = (words(&run.title), words(&print.title));
    if left.len().min(right.len()) < 4 || a.abs_diff(b) > 1 {
        return false;
    }
    if a == b && run.unit_count == Some(1) && right.len() == left.len() + 1 {
        return right.starts_with(&left);
    }
    left.len() == right.len() + 1
        && (1..left.len() - 1).any(|i| left[..i] == right[..i] && left[i + 1..] == right[i..])
}

fn reprint(a: &WorkRecord, b: &WorkRecord) -> bool {
    a.family == Comic
        && b.family == Comic
        && a.unit_kind == Some(UnitKind::Volume)
        && b.unit_kind == a.unit_kind
        && (edition_base(&a.title) != a.title || edition_base(&b.title) != b.title)
        && key(edition_base(&a.title)) == key(edition_base(&b.title))
        && a.evidence.language == b.evidence.language
        && a.evidence.country == b.evidence.country
        && a.series_volume == b.series_volume
        && publisher(a)
            .zip(publisher(b))
            .is_some_and(|(x, y)| publisher_key(x) == publisher_key(y))
        && (a.creators.is_empty() || b.creators.is_empty() || same_author(a, b))
}

// A second authority ID sometimes differs by one romanised letter.
// Require an attested translation, matching given names, title and debut.
fn same_year_spelling(a: &WorkRecord, b: &WorkRecord) -> bool {
    if a.provider != Provider::OpenLibrary
        || b.provider != a.provider
        || a.first_year.is_none()
        || a.first_year != b.first_year
        || ![a, b].iter().any(|r| {
            r.aliases.iter().any(|alias| {
                words(alias).concat().is_ascii() != words(&r.title).concat().is_ascii()
            })
        })
    {
        return false;
    }
    let Some((a, b)) = a.creators.first().zip(b.creators.first()) else {
        return false;
    };
    let (a, b) = (words(a), words(b));
    matches!((a.as_slice(), b.as_slice()), ([given @ .., x], [other @ .., y])
        if given == other && given.iter().any(|part| part.len() > 1)
            && query::one_edit(x, y))
}

// Parse the complete label so that a subtitle consisting solely of a
// unit number has a nonempty stem. Keep named stories on the same series.
fn subtitle_key(s: &str) -> String {
    let full = format!("series: {s}");
    // A named story after the number still distinguishes two volumes.
    for (i, _) in full.match_indices([':', '-']) {
        if let Some((stem, _)) = numbered_series_stem(&full[..i]) {
            return stem + &key(&full[i + 1..]);
        }
    }
    numbered_series_stem(&full).map_or_else(|| key(&full), |(stem, _)| stem)
}

fn distinct_subtitles(a: &WorkRecord, b: &WorkRecord) -> bool {
    a.subtitle()
        .zip(b.subtitle())
        .is_some_and(|(x, y)| subtitle_key(x) != subtitle_key(y))
}

fn titles(r: &WorkRecord) -> impl Iterator<Item = &str> {
    std::iter::once(&r.title)
        .chain(&r.aliases)
        .map(String::as_str)
}

fn strip_credit(series: &WorkRecord, book: &WorkRecord) -> bool {
    series
        .creators
        .iter()
        .chain(&series.evidence.native_creators)
        .any(|name| {
            book.creators
                .iter()
                .chain(&book.evidence.native_creators)
                .any(|other| {
                    let short = name.strip_suffix(')').and_then(|s| s.rsplit_once(" ("));
                    same_person(&words(name), &words(other))
                        || short.is_some_and(|(roman, native)| {
                            same_person(&words(roman), &words(other))
                                || same_person(&words(native), &words(other))
                        })
                })
        })
}

// A translated print can carry the run's native title as its only alias.
// Resolve the author independently, without guessing a transliteration.
fn strip_print(series: &WorkRecord, book: &WorkRecord) -> bool {
    if !strip(series)
        || book.provider != Provider::OpenLibrary
        || (prose_fiction(book) && !illustrated(book))
        || series
            .first_year
            .zip(book.first_year)
            .is_some_and(|(a, b)| b < a)
        || !strip_credit(series, book)
    {
        return false;
    }
    let subtitle = book.subtitle();
    let numbered_subtitle =
        subtitle.is_some_and(|s| numbered_series_stem(&format!("series: {s}")).is_some());
    let named = subtitle.is_some_and(|s| subtitle_key(s) != "series");
    titles(book).any(|title| {
        let numbered = numbered_series_stem(title);
        if numbered.is_none()
            && (named && title == book.title
                || !numbered_subtitle && !illustrated(book) && book.evidence.popularity > 1)
        {
            return false;
        }
        let stem = numbered.map_or_else(|| key(title), |(stem, _)| stem);
        !stem.is_empty() && card_has_title(series, &stem)
    })
}

// Compare complete work names across catalogues that store the subtitle
// separately. An illustrator credited on two adaptations is not a shared lead.
fn full_key(row: &WorkRecord) -> String {
    let mut name = words(edition_base(&row.title)).concat();
    if let Some(subtitle) = row.subtitle() {
        name.push_str(&words(subtitle).concat());
    }
    name
}

/// A matching full title and shared author can identify a second jacket.
/// Do not carry ISBNs or art across a distinct adaptation or a different volume.
pub fn same_book_printing(a: &WorkRecord, b: &WorkRecord) -> bool {
    // Display grouping can use a secondary credit, but the jacket must
    // identify the same principal author. A later adaptation often lists
    // the original writer after its own artist.
    a.family == Book
        && b.family == Book
        && !conflicting_links(a, b)
        && same_author(a, b)
        && same_printing(a, b)
}

fn same_printing(a: &WorkRecord, b: &WorkRecord) -> bool {
    if a.evidence.doujinshi != b.evidence.doujinshi
        || a.series_volume
            .zip(b.series_volume)
            .is_some_and(|(x, y)| x != y)
        || !(shares_lead(a, b) || shares_lead(b, a))
        || full_key(a).is_empty()
        || full_key(a) != full_key(b)
    {
        return false;
    }
    match (a.family, b.family) {
        (Book, Book) => {
            illustrated(a) == illustrated(b)
                || !(prose_fiction(a) || prose_fiction(b))
                    && a.first_year.is_some()
                    && b.first_year.is_some()
        }
        (Comic, Comic) => {
            (a.provider == Provider::AppleBooks || b.provider == Provider::AppleBooks)
                && !(anchor(a) && anchor(b) && a.first_year != b.first_year)
        }
        (Manga | Webtoon, Manga | Webtoon) => a.provider != b.provider,
        (Comic, Book) => {
            same_author(a, b)
                && (illustrated(b)
                    || b.provider == Provider::OpenLibrary
                        && !prose_fiction(b)
                        && b.first_year
                            .zip(a.first_year)
                            .is_none_or(|(print, serial)| print >= serial))
        }
        (Manga | Webtoon, Book) => illustrated(b) && !prose_fiction(b) && same_author(a, b),
        _ => false,
    }
}

// A localized listing can use a different script for its only credit.
// Match just the display of the exact numbered edition, never author identity.
fn localized_volume(a: &WorkRecord, b: &WorkRecord) -> bool {
    let Some((left, right)) = a.creators.first().zip(b.creators.first()) else {
        return false;
    };
    a.provider != b.provider
        && a.first_year.is_some()
        && a.first_year == b.first_year
        && a.series_volume == b.series_volume
        && a.evidence.doujinshi == b.evidence.doujinshi
        && a.subtitle() == b.subtitle()
        && (a.evidence.isbns.is_empty() || b.evidence.isbns.is_empty())
        && illustrated(a) == illustrated(b)
        && words(&a.title) == words(&b.title)
        && numbered_title(&a.title).is_some()
        && [left, right].iter().any(|name| {
            let letters = words(name).concat();
            !letters.is_empty() && letters.bytes().all(|c| c.is_ascii_alphabetic())
        })
        && [left, right].iter().any(|name| {
            let letters = words(name).concat();
            !letters.is_empty() && letters.chars().all(|c| c.is_alphabetic() && !c.is_ascii())
        })
}

// Compare separate tracks only. A sparse leader must not conceal a
// contradiction between other members of the two tracks.
fn identity_conflict(a: &WorkRecord, b: &WorkRecord) -> bool {
    if strip(a) && strip(b) && (a.family == b.family || direct(a, b) || direct(b, a)) {
        super::different_run(a, b)
    } else {
        conflicting_links(a, b)
    }
}

fn matches(a: &WorkRecord, b: &WorkRecord) -> bool {
    if identity_conflict(a, b) || strip(a) && a.provider == b.provider {
        return false;
    }
    let title = key(&b.title);
    if title.is_empty() || a.evidence.doujinshi != b.evidence.doujinshi || distinct_subtitles(a, b)
    {
        return false;
    }
    if same_printing(a, b) || strip_print(a, b) || reprint(a, b) {
        return true;
    }
    let exact_title = key(&a.title) == title;
    if !exact_title
        && (!strip(a)
            || !(card_has_title(a, &title)
                || strip(b) && {
                    let known: HashSet<_> = titles(a).map(key).collect();
                    titles(b)
                        .map(key)
                        .any(|alias| !alias.is_empty() && known.contains(&alias))
                }))
    {
        return false;
    }
    match (a.family, b.family) {
        (Book, Book) => {
            // An anonymous single edition without an ISBN can join a unique
            // multi-edition work from the same catalogue and publication year.
            let sparse_copy = a.provider == Provider::OpenLibrary
                && b.provider == a.provider
                && !a.creators.is_empty()
                && b.creators.is_empty()
                && a.evidence.popularity > 1
                && b.evidence.popularity == 1
                && a.evidence.isbns.is_empty()
                && b.evidence.isbns.is_empty()
                && a.first_year.is_some()
                && a.first_year == b.first_year;
            (shares_lead(a, b)
                || shares_lead(b, a)
                || localized_volume(a, b)
                || same_year_spelling(a, b)
                || expanded_credit(a, b)
                || expanded_credit(b, a)
                || sparse_copy)
                && (illustrated(a) == illustrated(b)
                    || a.first_year.is_some() && a.first_year == b.first_year
                    || same_author(a, b)
                        && [a, b].iter().all(|r| {
                            r.subtitle().is_some_and(|s| {
                                numbered_series_stem(&format!("series: {s}")).is_some()
                            })
                        }))
        }
        (Manga | Webtoon, Comic) => {
            // A separate ongoing run with an earlier debut or a different credited
            // creator is not evidence of a print edition. An alias match never absorbs
            // an unrelated later comic series from another year that carries no creator credit.
            !a.first_year.zip(b.first_year).is_some_and(|(x, y)| y < x)
                && (same_author(a, b)
                    || b.unit_kind == Some(UnitKind::Volume)
                        && b.aliases.iter().any(|alias| {
                            numbered_title(alias).is_some_and(|(base, _)| key(base) == title)
                        })
                        && strip_credit(a, b)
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
                && (exact_title || a.family == b.family)
                && !a
                    .series_volume
                    .zip(b.series_volume)
                    .is_some_and(|(x, y)| x != y)
                && (same_author(a, b)
                    || a.first_year.is_some()
                        && a.first_year == b.first_year
                        && (exact_title || a.creators.is_empty() || b.creators.is_empty()))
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
        }
        _ => false,
    }
}

fn language(r: &WorkRecord, lang: &str) -> bool {
    r.evidence.language.as_deref() == Some(lang) || r.evidence.languages.iter().any(|s| s == lang)
}

pub fn foreign_edition(r: &WorkRecord, lang: &str) -> bool {
    (r.evidence.language.is_some() || !r.evidence.languages.is_empty()) && !language(r, lang)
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

/// If a book title names a single issue or volume of a series (e.g. "Absolute Batman #4",
/// "Absolute Batman Vol. 1", "Solo Leveling, Vol. 4 (comic)", "ONE PIECE 1",
/// "Omniscient Reader's Viewpoint, Vol. 1"), returns the base key and whether the unit was explicit.
pub fn numbered_series_stem(title: &str) -> Option<(String, bool)> {
    let (base, explicit) = series_base(title)?;
    Some((key(base), explicit))
}

pub(crate) fn numbered_title(title: &str) -> Option<(&str, u16)> {
    let (base, explicit) = series_base(title)?;
    if !explicit {
        return None;
    }
    let n = title[base.len()..]
        .split(|c: char| !c.is_ascii_digit())
        .find(|part| !part.is_empty())?
        .parse()
        .ok()?;
    Some((base, n))
}

fn series_base(title: &str) -> Option<(&str, bool)> {
    let mut s = title.trim();
    let mut stripped = false;
    let mut explicit = false;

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
            if !qualifier {
                break;
            }
            explicit = true;
            stripped = true;
            s = s[..open].trim_end_matches(|c: char| {
                c.is_whitespace() || matches!(c, ',' | ':' | '-' | '/')
            });
        }
        // Strip trailing `#N` single-issue markers.
        if let Some((head, num)) = s.rsplit_once('#') {
            let num = num.trim();
            if !num.is_empty() && num.len() <= 4 && num.bytes().all(|b| b.is_ascii_digit()) {
                s = head.trim_end_matches(|c: char| {
                    c.is_whitespace() || matches!(c, ',' | ':' | '-' | '/')
                });
                stripped = true;
                explicit = true;
            }
        }
        // Strip trailing `Vol. N` / `Volume N` / `Book N` / `Part N` / `Issue N` / `vN` markers.
        let lower = s.to_ascii_lowercase();
        let mut trimmed_vol = false;
        for marker in [
            " deluxe volume ",
            " deluxe vol. ",
            " volume ",
            " vol. ",
            " vol.",
            " vol ",
            " book ",
            " part ",
            " issue ",
            " no. ",
            " no.",
            " tome ",
            " tomo ",
            " bd. ",
            " bd ",
            " band ",
            " v",
            " t",
            " n.",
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
                    && (rest.is_empty() || rest.starts_with(':') || rest.starts_with('-'));
                if clean_tail {
                    s = s[..idx].trim_end_matches(|c: char| {
                        c.is_whitespace() || matches!(c, ',' | ':' | '-' | '/')
                    });
                    stripped = true;
                    explicit = true;
                    trimmed_vol = true;
                    break;
                }
            }
        }
        if !trimmed_vol {
            // Strip trailing bare volume number `1..=999` (never 4-digit years like 1984).
            if let Some((head, last)) = s.rsplit_once(|c: char| c.is_whitespace())
                && (1..=3).contains(&last.len())
                && last.bytes().all(|b| b.is_ascii_digit())
            {
                let head = head.trim_end_matches(|c: char| {
                    c.is_whitespace() || matches!(c, ',' | ':' | '-' | '/')
                });
                if !head.is_empty() {
                    s = head
                        .rsplit_once(',')
                        .filter(|(_, binding)| {
                            words(binding).last().is_some_and(|word| word == "edition")
                        })
                        .map_or(head, |(base, _)| base);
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
    (!k.is_empty()).then_some((s, explicit))
}

fn card_has_title(a: &WorkRecord, target: &str) -> bool {
    key(&a.title) == target || a.aliases.iter().any(|al| key(al) == target)
}

/// An issue listing alone cannot identify an older book as a printing of that run.
/// A catalogue link or a run with its own collected editions supplies independent
/// print evidence. Issue and edition counts measure depth, never identity.
fn comic_print(card: &Card, book: &WorkRecord, repeated_print: bool) -> bool {
    let run = &card[0][0];
    let credited = !book.creators.is_empty();
    let shared = same_author(run, book) || shares_lead(run, book);
    if prose_fiction(book) && !illustrated(book) || credited && !run.creators.is_empty() && !shared
    {
        return false;
    }
    let mut rows = card.iter().flatten();
    if rows.clone().any(|r| direct(r, book) || direct(book, r)) {
        return true;
    }
    let years = book.first_year.zip(run.first_year);
    let collected = anchor(run) && rows.any(|r| r.unit_kind == Some(UnitKind::Volume));
    if credited && !shared {
        if years.is_some_and(|(by, cy)| by.abs_diff(cy) > 2) {
            // A catalogue can file many sparse prints under a collected series.
            // They cannot supply its credits or art.
            return collected
                && repeated_print
                && !prose_fiction(book)
                && book.first_year < run.first_year;
        }
        if !collected
            && anchor(run)
            && (run.unit_count.is_none() && !art(run) && art(book)
                || !illustrated(book) && years.is_none_or(|(by, cy)| by != cy))
        {
            return false;
        }
    }
    illustrated(book)
        || book.provider == Provider::OpenLibrary
        || book.provider == Provider::Hardcover
            && run.creators.is_empty()
            && years.is_some_and(|(by, cy)| by == cy)
}

// Prefer an identified issue or volume over an ambiguous bare imprint. Within
// that group the nearest publication to the debut wins, then the first unit.
fn print_rank(run: &WorkRecord, book: &WorkRecord) -> (bool, u64, bool, bool, Reverse<usize>) {
    let distance = run
        .first_year
        .zip(book.first_year)
        .map_or(u64::MAX, |(a, b)| a.abs_diff(b));
    let numbered = numbered_series_stem(&book.title).is_some();
    let first = words(&book.title)
        .iter()
        .find_map(|w| w.parse::<u16>().ok())
        == Some(1);
    (
        !numbered,
        distance,
        !first,
        book.cover_url.is_none(),
        Reverse(depth(book)),
    )
}

mod query;
pub use query::{
    abbreviates, abbreviation_hint, credited_title, doubled_letters, focus, matches_byline,
    recovered_book, refine, series_title, short_query, spelling, title_witness, transpositions,
};

// The cheap relevance pass works on individual titles. Preserve both ends
// of catalogue links until focus can compare all titles on the grouped card.
pub fn relevant(rows: &mut Vec<WorkRecord>, query: &str) {
    let targets: HashSet<_> = rows
        .iter()
        .flat_map(|r| r.evidence.links.iter().cloned())
        .collect();
    let linked: Vec<_> = rows
        .extract_if(.., |r| {
            !r.evidence.links.is_empty()
                || !targets.is_empty() && targets.contains(&(r.provider, r.external_id.clone()))
        })
        .collect();
    query::relevant(rows, query);
    rows.extend(linked);
}

/// Artwork can reorder peers without moving a derivative or a looser
/// title/year match above the work the reader searched for.
pub fn match_tier(r: &WorkRecord, normalized_query: &str, year: Option<i64>) -> (bool, u8, bool) {
    let parts = words(&r.title);
    let title = parts.concat();
    let relevance = if title == normalized_query
        || full_key(r) == normalized_query
        || strip(r)
            && !r.creators.is_empty()
            && r.cover_url.is_some()
            && depth(r) > 1
            && WorkRecord::is_base_title(&r.title, normalized_query)
    {
        0
    } else if r
        .aliases
        .iter()
        .any(|s| words(s).concat() == normalized_query)
    {
        1
    } else if parts
        .windows(2)
        .any(|pair| pair.concat() == normalized_query)
        || (1..parts.len()).any(|end| parts[..end].concat() == normalized_query)
    {
        2
    } else {
        3
    };
    (
        r.evidence.doujinshi,
        relevance,
        year.is_some_and(|y| r.first_year != Some(y)),
    )
}

fn series_credits(rows: &[WorkRecord]) -> HashMap<String, HashSet<String>> {
    // A print can credit both a full name and the pseudonym used by the
    // series catalogue. Keep those links local to that series.
    let mut series_credits = HashMap::<String, HashSet<String>>::new();
    for series in rows.iter().filter(|r| strip(r) && !r.evidence.doujinshi) {
        series_credits
            .entry(key(&series.title))
            .or_default()
            .extend(series.creators.iter().map(|name| key(name)));
    }
    for r in rows
        .iter()
        .filter(|r| r.family == Book && !r.evidence.doujinshi)
    {
        let Some((stem, _)) = numbered_series_stem(&r.title) else {
            continue;
        };
        let Some(names) = series_credits.get_mut(&stem) else {
            continue;
        };
        if r.title.to_ascii_lowercase().ends_with("(comic)")
            || r.evidence.subjects.iter().any(|s| {
                s.strip_prefix("series:")
                    .is_some_and(|series| key(series) == stem)
            })
        {
            names.extend(r.creators.iter().map(|c| key(c)));
        }
        for credit in &r.creators {
            if let Some((name, alias)) = credit.strip_suffix(')').and_then(|c| c.rsplit_once('('))
                && names.contains(&key(alias))
            {
                names.insert(key(name));
                names.insert(key(credit));
            }
        }
    }
    series_credits
}

// Explicit split-print syntax, unlike a bare sequel number or a volume.
fn split_print(title: &str) -> Option<(&str, u16)> {
    let title = title.trim();
    let (base, number) =
        if let Some((base, ratio)) = title.strip_suffix(']').and_then(|s| s.rsplit_once('[')) {
            let (part, total) = ratio.split_once('/')?;
            let part = part.trim().parse::<u16>().ok()?;
            let total = total.trim().parse::<u16>().ok()?;
            if part > total || total < 2 {
                return None;
            }
            (base, part)
        } else {
            let (head, part) = title.rsplit_once(char::is_whitespace)?;
            let (base, label) = head.trim_end().rsplit_once(char::is_whitespace)?;
            if !label.eq_ignore_ascii_case("ebook") {
                return None;
            }
            (base, part.parse().ok()?)
        };
    let base = base.trim_end_matches([' ', ',', ':', '-']);
    (!base.is_empty() && number > 0).then_some((base, number))
}

// A volume may name a binding, a sequence number, or both. Consume
// the whole suffix so a named story cannot be mistaken for a binding.
fn collection_suffix(parts: &[String]) -> bool {
    let mut label = false;
    let mut numbered = false;
    for part in parts {
        match part.as_str() {
            "deluxe" | "hardcover" | "hc" | "omnibus" | "compendium" | "tpb" => label = true,
            "edition" if label => {}
            "book" | "volume" | "vol" if !numbered => {
                label = true;
                numbered = true;
            }
            n if label
                && (n.parse::<u16>().is_ok_and(|n| n > 0)
                    || matches!(
                        n,
                        "one"
                            | "two"
                            | "three"
                            | "four"
                            | "five"
                            | "six"
                            | "seven"
                            | "eight"
                            | "nine"
                            | "ten"
                            | "eleven"
                            | "twelve"
                    )
                    || n.bytes()
                        .all(|c| matches!(c, b'i' | b'v' | b'x' | b'l' | b'c'))) =>
            {
                numbered = false
            }
            _ => return false,
        }
    }
    label && !numbered
}

fn collected_comic(lead: &WorkRecord, other: &WorkRecord) -> bool {
    if lead.family != Comic
        || other.unit_kind != Some(UnitKind::Volume)
        || super::different_run(lead, other)
        || !(shares_lead(lead, other) || shares_lead(other, lead))
    {
        return false;
    }
    let base = key(&lead.title);
    if key(&other.title) == base {
        return anchor(lead);
    }
    if numbered_series_stem(&other.title).is_some_and(|(stem, _)| stem == base) {
        return true;
    }
    let parts = words(&other.title);
    (1..parts.len())
        .any(|i| crate::rules::title::key_of(&parts[..i]) == base && collection_suffix(&parts[i..]))
}

// Some catalogues split the full listing between the title and an alias.
// A repeated full author credit is weaker evidence than the bare title.
fn repeats_credit(row: &WorkRecord) -> bool {
    row.subtitle().is_some_and(|subtitle| {
        let parts = words(&subtitle.replace("'s", " ").replace("’s", " "));
        row.creators.iter().any(|name| {
            let credit = words(name);
            credit.len() > 1 && parts.windows(credit.len()).any(|slice| slice == credit)
        })
    })
}

fn book_reissue(lead: &WorkRecord, other: &WorkRecord) -> bool {
    if lead.family != Book
        || other.family != Book
        || lead.subtitle().is_some()
        || illustrated(lead) != illustrated(other)
        || !same_author(lead, other)
    {
        return false;
    }
    let base = words(&lead.title);
    let full = base.concat();
    if let Some(suffix) = WorkRecord::title_suffix(&other.title, &full) {
        // "Part 2: Another Story" identifies an independent installment.
        return !suffix
            .match_indices([':', '-'])
            .any(|(i, _)| numbered_series_stem(&format!("series {}", &suffix[..i])).is_some());
    }
    if let Some((name, _)) = other.title.split_once(" - ")
        && words(name) == base
    {
        return true;
    }
    // An author may be printed twice, in the credit and as a possessive prefix.
    query::creator_prefix(&other.title, &lead.creators)
        .is_some_and(|rest| words(rest.split(" - ").next().unwrap()) == base)
}

// Display-only suppression. Never merge acquisition IDs, counts or art
// through a byline, a collected edition or a regional printing.
fn duplicate(lead: &WorkRecord, other: &WorkRecord, query: &str) -> bool {
    if conflicting_links(lead, other)
        || !matches!(other.family, Book | Comic)
        || lead.creators.is_empty()
        || other.creators.is_empty()
        || distinct_subtitles(lead, other)
        || lead.evidence.doujinshi != other.evidence.doujinshi
    {
        return false;
    }
    if other.family == Book && lead.family == Comic && other.provider != Provider::OpenLibrary {
        return false;
    }
    let title = words(&lead.title);
    let full = title.concat();
    if full.is_empty() {
        return false;
    }
    if words(&other.title).concat() != query
        && (other.family == Comic && collected_comic(lead, other) || book_reissue(lead, other))
    {
        return true;
    }
    if !same_author(lead, other) {
        return false;
    }
    if other.family == Comic {
        return lead.family == Comic
            && full == words(&other.title).concat()
            && lead
                .evidence
                .country
                .as_ref()
                .zip(other.evidence.country.as_ref())
                .is_some_and(|(a, b)| a != b)
            && lead.first_year <= other.first_year
            && depth(lead) > depth(other);
    }
    let other_title = words(&other.title);
    if query::byline(&query::tokens(&other.title), &lead.title, &other.creators) {
        return true;
    }
    if let Some((base, label)) = other
        .title
        .strip_suffix(')')
        .and_then(|t| t.rsplit_once('('))
        && words(base).concat() == full
        && full.ends_with(&words(label).concat())
    {
        return true;
    }
    if lead.family == Comic {
        let issue_title = other_title.concat();
        if issue_title.contains(query)
            && issue_title.len() > query.len()
            && full.ends_with(&issue_title)
            && other_title.len() >= 3
            && lead
                .first_year
                .zip(other.first_year)
                .is_some_and(|(a, b)| a.abs_diff(b) <= 1)
        {
            return true;
        }
        if prose_fiction(other) && !illustrated(other) {
            return false;
        }
        return (full == other_title.concat()
            || other.subtitle().is_none() && key(&lead.title) == key(&other.title)
            || numbered_series_stem(&other.title)
                .is_some_and(|(stem, _)| stem == key(&lead.title)))
            && !other
                .first_year
                .zip(lead.first_year)
                .is_some_and(|(b, a)| b < a);
    }
    if lead.family != Book {
        return false;
    }
    if let Some((base, part)) = split_print(&other.title) {
        if query == other_title.concat() {
            return false;
        }
        return words(base).concat() == full
            || split_print(&lead.title)
                .is_some_and(|(prior, n)| n < part && words(prior) == words(base));
    }
    if title.len() < 3 {
        return false;
    }
    // The book catalogue can answer when the serial catalogue is down.
    // Keep the unnumbered listing over its same-author collected volumes.
    if other.provider == Provider::OpenLibrary
        && numbered_series_stem(&other.title)
            .is_some_and(|(stem, explicit)| explicit && stem == key(&lead.title) && stem == query)
    {
        return true;
    }
    // Repeated full title in a compilation, or one extra imprint before
    // an otherwise identical title. Preserve independently named sequels.
    let compact = other_title.concat();
    let stem = key(&lead.title);
    if full == compact {
        return lead.first_year < other.first_year
            && (illustrated(lead) == illustrated(other)
                || lead.provider == Provider::OpenLibrary
                    && other.provider == lead.provider
                    && !prose_fiction(lead)
                    && illustrated(other)
                    && lead.creators == other.creators);
    }
    (other.title.contains('/') && compact.contains(&stem))
        || (title.len() >= 4
            && compact.contains(&stem)
            && other_title.len() > title.len()
            && depth(lead) > depth(other)
            && !compact.starts_with(&full))
        || (compact.ends_with(&stem)
            && full.contains(query)
            && other_title.len() > title.len()
            && other_title.len() <= title.len() + 2)
}

fn conflicts(card: &Card, other: &[Track]) -> bool {
    card.iter()
        .flatten()
        .any(|a| other.iter().flatten().any(|b| identity_conflict(a, b)))
}

fn collapse_editions(cards: &mut Vec<Card>, query: &str, year: Option<i64>) {
    let redundant: Vec<_> = cards
        .iter()
        .enumerate()
        .map(|(i, card)| {
            let row = &card[0][0];
            year.is_none_or(|y| row.first_year != Some(y))
                && cards.iter().enumerate().any(|(j, prior)| {
                    i != j && duplicate(&prior[0][0], row, query) && !conflicts(prior, card)
                })
        })
        .collect();
    let mut redundant = redundant.into_iter();
    cards.retain(|_| !redundant.next().unwrap());
}

// Hide repeated catalogue labels from the combined page only. Do not
// join their IDs, borrow their covers, or discard author-qualified hits.
fn focus_editions(cards: &mut Vec<Card>, query: &str) {
    let mut kept: Vec<Card> = Vec::new();
    for card in cards.drain(..) {
        let row = &card[0][0];
        let title = key(&row.title);
        let redundant = kept.iter().any(|prior| {
            let lead = &prior[0][0];
            if conflicts(prior, &card)
                || lead.evidence.doujinshi
                || lead.creators.is_empty()
                || !art(lead)
            {
                return false;
            }
            if row.provider == Provider::MangaUpdates && strip(lead) && row.creators.is_empty() {
                // A format-qualified localized alias and a matching original
                // title stem corroborate a second catalogue listing.
                return row.aliases.iter().any(|name| {
                    numbered_series_stem(name).is_some_and(|(base, _)| base == key(&lead.title))
                }) && row
                    .title
                    .split_once(':')
                    .is_some_and(|(name, _)| card_has_title(lead, &key(name)));
            }
            if row.provider != Provider::OpenLibrary {
                return false;
            }
            if lead.family == Book
                && same_author(lead, row)
                && !distinct_subtitles(lead, row)
                && let Some((stem, _)) = numbered_series_stem(&row.title)
                && stem != title
                && (stem == key(&lead.title)
                    || numbered_series_stem(&lead.title).is_some_and(|(base, _)| base == stem))
                && words(&row.title).concat() != query
            {
                return true;
            }
            if match_tier(lead, query, None).1 > 1 || depth(lead) < 2 {
                return false;
            }
            if let Some((base, _)) = row.title.strip_suffix(']').and_then(|t| t.rsplit_once('['))
                && key(base) == key(&lead.title)
            {
                return true;
            }
            if row.evidence.popularity <= 1
                && query::byline(&query::tokens(&row.title), &lead.title, &lead.creators)
            {
                return true;
            }
            if strip(lead)
                && words(&row.title).concat() == query
                && !row
                    .first_year
                    .zip(lead.first_year)
                    .is_some_and(|(b, a)| b < a)
                && (row.cover_url.is_none() || row.subtitle().is_some_and(|s| s.starts_with('[')))
            {
                return true;
            }
            title == key(&lead.title)
                && row.subtitle().is_none()
                && (row.creators.is_empty()
                    || row.evidence.popularity == 1 && !art(row)
                    || words(&lead.title).concat() == query
                        && words(&row.title).concat() != query
                        && depth(row) < depth(lead))
        });
        if !redundant {
            kept.push(card);
        }
    }
    *cards = kept;
}

// A malformed credit may repeat its opening fragment before the complete
// name. Only remove an exact duplicate when it repairs unbalanced parentheses.
pub(crate) fn clean_credit(name: &str) -> &str {
    for (i, _) in name.match_indices(' ') {
        let (prefix, rest) = (&name[..i], &name[i + 1..]);
        if prefix.contains('(')
            && !prefix.contains(')')
            && rest.starts_with(prefix)
            && rest.ends_with(')')
            && rest.matches('(').count() == rest.matches(')').count()
        {
            return rest;
        }
    }
    name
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
    let full_query = words(query).concat();
    for row in &mut rows {
        let mut seen = HashSet::new();
        row.creators.retain_mut(|credit| {
            let clean = clean_credit(credit);
            if clean.len() != credit.len() {
                *credit = clean.to_owned();
            }
            seen.insert(credit.to_lowercase())
        });
    }
    if let Some(lang) = lang {
        rows.retain(|r| !foreign_edition(r, lang));
    }
    // Exclude the redundant listing before it can bridge the plain title
    // and a second record carrying the whole byline in its title.
    let mut keep = rows
        .iter()
        .map(|row| {
            !repeats_credit(row)
                || full_key(row) == full_query
                || year.is_some_and(|y| row.first_year == Some(y))
                || !rows.iter().any(|base| {
                    base.family == Book
                        && base.subtitle().is_none()
                        && words(&base.title) == words(&row.title)
                        && same_author(base, row)
                        && !super::different_run(base, row)
                        && illustrated(base) == illustrated(row)
                })
        })
        .collect::<Vec<_>>()
        .into_iter();
    rows.retain(|_| keep.next().unwrap());
    // Open Library stores the full title in an alias. Use it when another
    // catalogue confirms the subtitle names a separate comic.
    let comics: HashSet<_> = rows
        .iter()
        .filter(|r| r.family == Comic || strip(r))
        .map(|r| print_key(&r.title))
        .collect();
    for book in rows
        .iter_mut()
        .filter(|r| r.provider == Provider::OpenLibrary)
    {
        if let Some(full) = book
            .aliases
            .iter_mut()
            .find(|s| comics.contains(&print_key(s)))
        {
            std::mem::swap(&mut book.title, full);
        }
    }
    let sparse = |r: &WorkRecord| {
        r.provider == Provider::OpenLibrary && (1..=2).contains(&r.evidence.popularity)
    };
    let mut imprints = HashMap::<_, HashSet<_>>::new();
    for book in rows.iter().filter(|r| sparse(r) && r.first_year.is_some()) {
        imprints
            .entry(key(&book.title))
            .or_default()
            .insert(book.first_year);
    }
    let series_credits = series_credits(&rows);
    let mut tracks = group(rows);
    // Attach only to a single unambiguous leader. Never bridge two runs through a reprint.
    tracks.sort_by_cached_key(|g| {
        let r = &g[0];
        (
            !strip(r),
            r.family == Book,
            r.evidence.doujinshi,
            r.creators.is_empty(),
            // Give an official alias the same chance to lead as the primary spelling.
            strip(r) && !card_has_title(r, &q),
            r.family == Comic && edition_base(&r.title) != r.title,
            year.is_some_and(|y| r.first_year != Some(y)),
            unit.is_some_and(|u| r.unit_kind != Some(u)),
            r.family == Book && r.cover_url.is_none(),
            r.family == Book && r.provider == Provider::AppleBooks,
            Reverse(depth(r)),
            r.first_year,
        )
    });
    let mut cards: Vec<Card> = vec![];
    let mut prints: Vec<Option<Track>> = vec![];
    for track in tracks {
        let r = &track[0];
        let mut leaders = cards
            .iter_mut()
            .filter(|c| matches(&c[0][0], r) && !conflicts(c, std::slice::from_ref(&track)));
        if let (Some(c), None) = (leaders.next(), leaders.next()) {
            c.push(track);
            continue;
        }
        let numbered = (r.family == Book)
            .then(|| numbered_series_stem(&r.title))
            .flatten();
        let repeated_print = sparse(r)
            && imprints
                .get(&key(&r.title))
                .is_some_and(|years| years.len() >= 3);
        if r.family == Book
            && !r.evidence.doujinshi
            && let Some(host_idx) = cards.iter().position(|c| {
                let a = &c[0][0];
                if a.evidence.doujinshi || conflicts(c, std::slice::from_ref(&track)) {
                    return false;
                }
                // Some catalogues spell out a volume label. Require the same
                // creator and an exact series stem for a nonnumeric label.
                if strip(a)
                    && same_author(a, r)
                    && !prose_fiction(r)
                    && let [stem @ .., marker, _] = words(&r.title).as_slice()
                    && !stem.is_empty()
                    && marker == "volume"
                    && card_has_title(a, &crate::rules::title::key_of(stem))
                {
                    return true;
                }
                if strip(a)
                    && let [base @ .., _, n] = words(&r.title).as_slice()
                    && n.len() <= 3
                    && n.parse::<u16>().is_ok()
                    && !prose_fiction(r)
                    && card_has_title(a, &base.concat())
                    && series_credits
                        .get(&base.concat())
                        .is_some_and(|names| r.creators.iter().any(|c| names.contains(&key(c))))
                {
                    return true;
                }
                if let Some((stem, explicit)) = &numbered
                    && a.family != Book
                    && card_has_title(a, stem)
                    && (!prose_fiction(r) || illustrated(r))
                    && (same_author(a, r)
                        || shares_lead(a, r)
                        || r.evidence
                            .links
                            .contains(&(a.provider, a.external_id.clone()))
                        || strip(a)
                            && series_credits.get(stem).is_some_and(|names| {
                                r.creators.iter().any(|c| names.contains(&key(c)))
                            })
                        || ((a.creators.is_empty() || r.creators.is_empty()) && *explicit)
                        || r.title.to_ascii_lowercase().ends_with("(comic)"))
                {
                    return true;
                }
                if !card_has_title(a, &key(&r.title)) && !(a.family == Comic && print_title(a, r)) {
                    return false;
                }
                match a.family {
                    Comic => {
                        comic_print(c, r, repeated_print)
                            || (anchor(a)
                                && a.creators.is_empty()
                                && depth(a) > 1
                                && credited_title(query, r).is_some()
                                && a.first_year
                                    .zip(r.first_year)
                                    .is_some_and(|(a, b)| (0..=2).contains(&(b - a))))
                    }
                    Book => {
                        r.creators.is_empty()
                            && !art(r)
                            && !a.creators.is_empty()
                            && !distinct_subtitles(a, r)
                    }
                    _ => {
                        // An uncredited adaptation cannot identify a credited
                        // novel as its print edition, even without cover art.
                        let different_maker =
                            !r.creators.is_empty() && !same_author(a, r) && !shares_lead(a, r);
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
                && !repeated_print
                && host
                    .first_year
                    .zip(r.first_year)
                    .is_none_or(|(cy, by)| cy.abs_diff(by) <= 2)
                && prints[host_idx].as_ref().is_none_or(|old| {
                    (r.creators.is_empty(), print_rank(host, r))
                        < (old[0].creators.is_empty(), print_rank(host, &old[0]))
                })
            {
                prints[host_idx] = Some(track);
            }
            continue;
        }
        cards.push(vec![track]);
        prints.push(None);
    }
    for (card, print) in cards.iter_mut().zip(prints) {
        if let Some(print) = print {
            let run = &mut card[0][0];
            if run.creators.is_empty() {
                run.creators.clone_from(&print[0].creators);
            }
            // Keep the source of the art on its own display track.
            card.push(print);
        }
    }
    cards.sort_by_cached_key(|c| {
        let r = &c[0][0];
        let title = key(&r.title);
        let rows = || c.iter().flatten();
        let mut tier = match_tier(r, &full_query, year);
        if rows().any(|r| matches_byline(query, r)) {
            tier.1 = 0;
        }
        // A covered title with one extra leading word can stand ahead of
        // an uncredited, bare listing during presentation. Final server
        // ranking still awards exact status only to full titles and aliases.
        if art(r)
            && !r.creators.is_empty()
            && words(&r.title)
                .get(1..)
                .is_some_and(|rest| rest.len() >= 2 && rest.concat() == full_query)
        {
            tier.1 = 0;
        }
        (
            tier,
            !rows().any(|row| row.cover_url.is_some()),
            // Among otherwise bare peers, keep the existing print evidence tie-break.
            !rows().any(art),
            // A bare listing must not outrank a credited work just because it is a serial.
            !rows().any(|row| !row.creators.is_empty()),
            r.family == Book && (r.cover_url.is_none() || r.creators.is_empty()),
            // A covered, credited run is stronger evidence than a single
            // print with the same base title in the requested language.
            !(strip(r)
                && r.cover_url.is_some()
                && !r.creators.is_empty()
                && depth(r) > 1
                && tier.1 == 0),
            unit.is_some_and(|u| !rows().any(|row| row.unit_kind == Some(u))),
            lang.is_some_and(|l| !rows().any(|row| language(row, l))),
            Reverse(rows().map(depth).max()),
            family.is_some_and(|f| r.family != f),
            title,
        )
    });
    if unit != Some(UnitKind::Volume) {
        collapse_editions(&mut cards, &full_query, year);
    }
    if year.is_none() && family.is_none() && unit.is_none() {
        focus_editions(&mut cards, &full_query);
    }
    // Keep identity and edition grouping intact. Collapse only empty display cards,
    // after ranking, so the best matching run represents the stub.
    let mut representatives: HashMap<String, Vec<(Option<FormatFamily>, usize)>> = HashMap::new();
    let mut kept = Vec::new();
    for card in cards {
        let lead = &card[0][0];
        let rows = || card.iter().flatten();
        let credited = rows().any(|r| !r.creators.is_empty());
        let artwork = rows().any(art);
        let prior = representatives.entry(key(&lead.title)).or_default();
        if !credited && !artwork {
            // A dated run with its own sequence of issues is a separate choice.
            let dated_run =
                rows().any(|r| r.first_year.is_some() && r.unit_count.is_some_and(|n| n > 1));
            if !dated_run
                && prior.iter().any(|(family, idx)| {
                    family.is_none_or(|f| f == lead.family) && !conflicts(&kept[*idx], &card)
                })
            {
                continue;
            }
        }
        // Only a credited work with art can stand in for another format.
        if credited || !artwork {
            prior.push(((!artwork).then_some(lead.family), kept.len()));
        }
        kept.push(card);
    }
    kept
}

#[cfg(test)]
mod tests;
