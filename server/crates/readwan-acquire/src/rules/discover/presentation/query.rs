//! Search identity is stricter than shelf sorting. Keep every word, including
//! articles. A hyphen inside a compound is not a boundary for a partial hit.
use super::{Card, WorkRecord, depth, words};
use crate::rules::title::{is_article, is_silent, same_person};

pub(super) fn tokens(text: &str) -> Vec<String> {
    let mut folded = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if matches!(c, '-' | '‐' | '‑' | '\u{2013}' | '‒' | '−' | '－')
            && folded.ends_with(char::is_alphanumeric)
            && chars.peek().is_some_and(|c| c.is_alphanumeric())
        {
            continue;
        }
        if !is_silent(c) {
            folded.push(c);
        }
    }
    words(&folded)
}

pub fn short_query(query: &str) -> bool {
    (2..=6).contains(&query.len()) && query.bytes().all(|c| c.is_ascii_alphabetic())
}

// Use every word of one catalogue title. Internal capitals and syllables
// are not word boundaries, so other contractions need an explicit alias.
fn initials(query: &str, parts: &[String]) -> bool {
    parts.len() == query.len()
        && parts
            .iter()
            .zip(query.bytes())
            .all(|(word, letter)| word.as_bytes()[0] == letter.to_ascii_lowercase())
}

fn starts(parts: &[String]) -> impl Iterator<Item = usize> {
    0..=usize::from(parts.first().is_some_and(|s| is_article(s)))
}

// A catalogue may wrap a complete series name in "The ... Series".
// Keep the interior spelling, including any article belonging to the work.
pub fn series_title(title: &str, query: &str) -> Option<String> {
    let (first, rest) = title.split_once(' ')?;
    let (inside, last) = rest.rsplit_once(' ')?;
    (first.eq_ignore_ascii_case("the")
        && last.eq_ignore_ascii_case("series")
        && initials(query, &words(inside)))
    .then(|| inside.to_owned())
}

pub fn abbreviates(query: &str, row: &WorkRecord) -> bool {
    short_query(query)
        && (super::titles(row).any(|title| {
            let parts = words(title);
            starts(&parts).any(|start| initials(query, &parts[start..]))
        }) || row.aliases.iter().any(|a| a.eq_ignore_ascii_case(query)))
}

// Different listings can repeat the same full series name followed by
// different subtitles. Use that prefix only as a lookup, never as a hit.
pub fn abbreviation_hint(rows: &[WorkRecord], query: &str, lang: Option<&str>) -> Option<String> {
    if !short_query(query) || query.len() < 3 {
        return None;
    }
    let mut prefixes = std::collections::BTreeMap::<String, std::collections::BTreeSet<_>>::new();
    if rows
        .iter()
        .any(|r| title_witness(r, query, lang) && depth(r) > 1)
    {
        return None;
    }
    for row in rows {
        for title in super::titles(row) {
            if let Some(series) = series_title(title, query) {
                return Some(series);
            }
            let parts = words(title);
            for start in starts(&parts) {
                let end = start + query.len();
                if end < parts.len() && initials(query, &parts[start..end]) {
                    prefixes
                        .entry(parts[start..end].join(" "))
                        .or_default()
                        .insert(words(&row.title));
                }
            }
        }
    }
    prefixes
        .into_iter()
        .filter(|(_, names)| names.len() >= 2)
        .max_by_key(|(_, names)| names.len())
        .map(|(prefix, _)| prefix)
}

pub(super) fn one_edit(a: &str, b: &str) -> bool {
    let (n, m) = (a.chars().count(), b.chars().count());
    if n.min(m) < 4 || n.abs_diff(m) > 1 {
        return false;
    }
    let (mut a, mut b) = (a.chars(), b.chars());
    while let (Some(x), Some(y)) = (a.next(), b.next()) {
        if x != y {
            return match n.cmp(&m) {
                std::cmp::Ordering::Equal => {
                    a.clone().eq(b.clone()) || a.next() == Some(y) && b.next() == Some(x) && a.eq(b)
                }
                std::cmp::Ordering::Less => std::iter::once(x).chain(a).eq(b),
                std::cmp::Ordering::Greater => a.eq(std::iter::once(y).chain(b)),
            };
        }
    }
    true
}

// A final fragment can complete a phrase already anchored by a whole
// word. It cannot make a single short query match a plural or compound.
fn can_complete(terms: &[String], i: usize) -> bool {
    i + 1 == terms.len() && terms[..i].iter().any(|t| t.chars().count() >= 4)
}

fn near(term: &str, token: &str, last: bool) -> bool {
    one_edit(term, token)
        || last
            && term.chars().count() >= 4
            && token
                .strip_prefix(term)
                .is_some_and(|rest| (2..=3).contains(&rest.chars().count()))
}

fn contains(terms: &[String], mut fields: Vec<Vec<String>>, fuzzy: bool) -> bool {
    let mut i = 0;
    let mut edited = false;
    while i < terms.len() {
        let mut found = false;
        for width in 1..=2.min(terms.len() - i) {
            let term = terms[i..i + width].concat();
            for field in &mut fields {
                for size in 1..=2 {
                    if let Some(at) = field.windows(size).position(|pair| pair.concat() == term) {
                        field.drain(at..at + size);
                        i += width;
                        found = true;
                        break;
                    }
                }
                if found {
                    break;
                }
            }
            if found {
                break;
            }
        }
        if found {
            continue;
        }
        if !fuzzy || edited {
            return false;
        }
        let last = can_complete(terms, i);
        let pair = terms.get(i..i + 2).map(|pair| pair.concat());
        let Some((field, at, width)) = fields.iter_mut().find_map(|field| {
            let (at, width) = field.iter().enumerate().find_map(|(at, w)| {
                if near(&terms[i], w, last) {
                    Some((at, 1))
                } else if pair.as_ref().is_some_and(|pair| one_edit(pair, w)) {
                    Some((at, 2))
                } else {
                    None
                }
            })?;
            Some((field, at, width))
        }) else {
            return false;
        };
        field.remove(at);
        i += width;
        edited = true;
    }
    true
}

// Compare a whole title, or its complete lead before a subtitle. Keep
// articles and never join words across the boundary with the creator.
fn title_matches(terms: &[String], title: &str) -> bool {
    let requested = terms.concat();
    !requested.is_empty()
        && (words(title).concat() == requested || WorkRecord::is_base_title(title, &requested))
}

pub(super) fn byline(query: &[String], title: &str, creators: &[String]) -> bool {
    let Some(lead) = creators.first() else {
        return false;
    };
    query.iter().enumerate().any(|(i, term)| {
        term == "by"
            && title_matches(&query[..i], title)
            && same_person(&query[i + 1..], &words(lead))
    })
}

pub(super) fn creator_prefix<'a>(title: &'a str, creators: &[String]) -> Option<&'a str> {
    title.match_indices(['\'', '’']).find_map(|(i, mark)| {
        let rest = title[i + mark.len()..].strip_prefix(['s', 'S'])?;
        (rest.starts_with(char::is_whitespace)
            && creators
                .iter()
                .any(|name| same_person(&tokens(&title[..i]), &words(name))))
        .then(|| rest.trim_start())
    })
}

// A possessive is removable only at an attested creator/title boundary.
// Do not change ordinary title tokens, shelf keys or creator names.
fn creator_first(query: &str, terms: &[String], title: &str, creators: &[String]) -> bool {
    let credited = |prefix: &[String]| {
        creators
            .iter()
            .any(|name| same_person(prefix, &words(name)))
    };
    if (1..terms.len()).any(|i| credited(&terms[..i]) && title_matches(&terms[i..], title)) {
        return true;
    }
    creator_prefix(query, creators).is_some_and(|rest| title_matches(&tokens(rest), title))
}

impl WorkRecord {
    pub(crate) fn is_base_title(full: &str, key: &str) -> bool {
        Self::title_suffix(full, key).is_some()
    }

    // Edition titles need the same credit check before a record is assembled.
    pub(crate) fn matches_credited_title(query: &str, title: &str, creators: &[String]) -> bool {
        let terms = tokens(query);
        byline(&terms, title, creators) || creator_first(query, &terms, title, creators)
    }
}

// Only peel a trailing name after a catalogue record attests both fields.
pub fn credited_title<'a>(query: &str, row: &'a WorkRecord) -> Option<&'a str> {
    if row.creators.is_empty() || query.split_whitespace().nth(1).is_none() {
        return None;
    }
    let terms = tokens(query);
    let creators: Vec<_> = row.creators.iter().map(|name| words(name)).collect();
    (1..terms.len()).find_map(|i| {
        if !creators.iter().any(|creator| {
            same_person(&terms[i..], creator)
                || matches!(creator.as_slice(), [first, middle @ .., last]
                    if !middle.is_empty() && middle.iter().all(|m| m.len() == 1)
                    && terms[i..] == [first.as_str(), last.as_str()])
        }) {
            return None;
        }
        let requested = terms[..i].concat();
        super::titles(row).find_map(|title| {
            let parts = words(title);
            if parts.concat() == requested || crate::rules::title::key_of(&parts) == requested {
                return Some(title);
            }
            let base = creator_prefix(title, &row.creators)
                .unwrap_or(title)
                .split([':', ';'])
                .next()?
                .trim();
            (words(base).concat() == requested).then_some(base)
        })
    })
}

pub fn matches_byline(query: &str, row: &WorkRecord) -> bool {
    if row.creators.is_empty() || query.split_whitespace().nth(1).is_none() {
        return false;
    }
    if credited_title(query, row).is_some() {
        return true;
    }
    std::iter::once(&row.title)
        .chain(&row.aliases)
        .any(|title| WorkRecord::matches_credited_title(query, title, &row.creators))
}

fn covers(row: &WorkRecord, terms: &[String], fuzzy: bool, strong: bool) -> bool {
    let creators: Vec<_> = row.creators.iter().map(|c| tokens(c)).collect();
    std::iter::once(&row.title)
        .chain(&row.aliases)
        .any(|title| {
            let parts = tokens(title);
            if strong && title != &row.title && parts != terms {
                return false;
            }
            if let [a, b] = terms
                && parts.contains(a)
                && parts.contains(b)
                && !parts.windows(2).any(|pair| pair == terms)
            {
                // Two isolated words in a long title are not a phrase.
                // Permit one omitted interior token in a complete short title.
                return !strong && parts.len() == 3 && &parts[0] == a && &parts[2] == b;
            }
            if strong && terms.len() == 2 {
                let phrase = terms.concat();
                // A passing mention at the end of an unrelated book title
                // cannot displace the work. Allow an imprint or a subtitle.
                let start = row.family == super::Book && !title.contains(':');
                let limit = if start { 2 } else { parts.len() };
                return parts
                    .iter()
                    .take(limit)
                    .any(|part| part == &phrase || fuzzy && one_edit(&phrase, part))
                    || parts.windows(2).take(limit).any(|pair| {
                        pair.concat() == phrase
                            || fuzzy
                                && (pair[0] == terms[0]
                                    && near(&terms[1], &pair[1], can_complete(terms, 1))
                                    || one_edit(&terms[0], &pair[0]) && pair[1] == terms[1])
                    });
            }
            let mut fields = vec![parts];
            fields.extend_from_slice(&creators);
            contains(terms, fields, fuzzy)
        })
}

/// One deletion at a time. These are lookup keys, never display titles.
/// Bound the fan-out even for a long query with many repeated letters.
pub fn doubled_letters(query: &str) -> Vec<String> {
    let mut alternatives = Vec::new();
    if query.chars().filter(|c| c.is_alphabetic()).count() < 5 {
        return alternatives;
    }
    let mut previous = None;
    for (i, c) in query.char_indices() {
        if c.is_alphabetic() && previous == Some(c) {
            let mut candidate = query.to_owned();
            candidate.remove(i);
            if alternatives.last() != Some(&candidate) {
                alternatives.push(candidate);
                if alternatives.len() == 3 {
                    break;
                }
            }
        }
        previous = Some(c);
    }
    alternatives
}

/// A single store listing can carry the bare series title as its display
/// name. It does not answer a search for a run in a different catalogue.
pub fn title_witness(row: &WorkRecord, query: &str, lang: Option<&str>) -> bool {
    let title = words(query);
    !row.creators.is_empty()
        && !lang.is_some_and(|l| super::foreign_edition(row, l))
        && words(&row.title) == title
        && !row
            .aliases
            .iter()
            .any(|alias| super::numbered_title(alias).is_some_and(|(base, _)| words(base) == title))
}

/// A spelling for one more catalogue lookup, witnessed by a complete title
/// or the leading words of a print listing. Never invent a title from a typo.
pub fn spelling(rows: &[WorkRecord], query: &str, lang: Option<&str>) -> Option<String> {
    let terms = tokens(query);
    let local = |r: &&WorkRecord| !lang.is_some_and(|l| super::foreign_edition(r, l));
    let original = words(query);
    if let [term] = terms.as_slice() {
        // Prefer an entire title with the same letters (one transposition)
        // over a shorter neighbour, even when that neighbour has more issues.
        // Do not fan out if the literal spelling is already well established.
        let length = term.chars().count();
        if original.len() != 1
            || length < 4
            || rows
                .iter()
                .filter(local)
                .any(|r| tokens(&r.title) == terms && (r.family != super::Book || depth(r) > 2))
        {
            return None;
        }
        return rows
            .iter()
            .filter(local)
            .filter_map(|r| {
                let part = r
                    .title
                    .split_whitespace()
                    .next()?
                    .trim_matches(|c: char| !c.is_alphanumeric());
                let candidate = tokens(part).concat();
                let whole = tokens(&r.title) == [candidate.as_str()];
                if candidate == *term || !one_edit(term, &candidate) || (!whole && length < 7) {
                    return None;
                }
                let swap = candidate.chars().count() == length
                    && term
                        .chars()
                        .zip(candidate.chars())
                        .filter(|(a, b)| a != b)
                        .count()
                        == 2;
                (length >= 6 || swap && whole && depth(r) > 2 && !r.creators.is_empty())
                    .then_some((whole, swap, depth(r), part))
            })
            .max()
            .map(|(_, _, _, title)| title.to_owned());
    }
    if terms.is_empty()
        || rows
            .iter()
            .filter(local)
            .any(|r| words(&r.title) == original && r.family != super::Book)
    {
        return None;
    }
    let mut choices = Vec::new();
    for row in rows.iter().filter(local) {
        let mut parts = row.title.split_whitespace();
        let mut edits = 0;
        let mut title = Vec::new();
        for term in &terms {
            let Some(part) = parts.next() else { break };
            let part = part.trim_matches(|c: char| !c.is_alphanumeric());
            let candidate = tokens(part).concat();
            if &candidate != term {
                if edits > 0 || !one_edit(term, &candidate) {
                    break;
                }
                edits += 1;
            }
            title.push(part);
        }
        if title.len() == terms.len() {
            let title = title.join(" ");
            choices.push((
                super::numbered_title(&row.title).is_some(),
                edits,
                parts.next().is_some(),
                std::cmp::Reverse(depth(row)),
                title,
            ));
        }
    }
    let (_, _, _, _, title) = choices.into_iter().min()?;
    (words(&title) != original).then_some(title)
}

/// Keep hits from a single title or alias plus its own credits. A failed
/// lookup never licenses showing partial catalogue noise.
pub fn focus(cards: &mut Vec<Card>, query: &str) {
    let terms = tokens(query);
    if terms.is_empty() {
        cards.clear();
        return;
    }
    let credited = |card: &Card| card.iter().flatten().any(|r| matches_byline(query, r));
    if cards.iter().any(credited) {
        cards.retain(credited);
        return;
    }
    // A whole, credited work with artwork and independent evidence can
    // answer a short query even when dozens of titles mention it verbatim.
    // Preserve ordinary short titles when they have their own evidence.
    if short_query(query) {
        let literal = |c: &Card| c[0][0].title.eq_ignore_ascii_case(query) && supported(c);
        let confirmed =
            |c: &Card| supported(c) && c.iter().flatten().any(|r| abbreviates(query, r));
        if !cards.iter().any(literal) && cards.iter().any(confirmed) {
            cards.retain(confirmed);
            cards.sort_by_key(|c| std::cmp::Reverse(c.iter().flatten().map(depth).max()));
            return;
        }
    }
    let matches = |card: &Card, fuzzy, strong| {
        card.iter().flatten().any(|r| {
            covers(r, &terms, fuzzy, strong)
                || !strong
                    && r.cover_url.is_some()
                    && !r.creators.is_empty()
                    && abbreviates(query, r)
        })
    };
    // A numbered printing is not a literal whole-work match.
    let corrected = |card: &Card| {
        let row = &card[0][0];
        !row.creators.is_empty()
            && tokens(&row.title).len() == terms.len()
            && one_edit(&terms.concat(), &tokens(&row.title).concat())
    };
    let prefer_series = terms.len() > 1
        && cards.iter().any(corrected)
        && cards
            .iter()
            .filter(|c| matches(c, false, false))
            .all(|c| super::numbered_title(&c[0][0].title).is_some());
    let fuzzy = prefer_series || !cards.iter().any(|card| matches(card, false, false));
    if prefer_series {
        cards.sort_by_key(|c| !corrected(c));
    }
    let strong = cards.iter().any(|card| {
        let title = tokens(&card[0][0].title);
        title == terms
            || fuzzy
                && title.len() == terms.len()
                && terms
                    .iter()
                    .zip(&title)
                    .enumerate()
                    .all(|(i, (a, b))| a == b || near(a, b, can_complete(&terms, i)))
    });
    cards.retain(|card| matches(card, fuzzy, strong));

    // For a fragment shared by many unrelated titles, prefer a repeated
    // completion corroborated by independent records and a deep catalogue.
    if terms.len() >= 2 && !cards.iter().any(|c| tokens(&c[0][0].title) == terms) {
        let mut completions = std::collections::HashMap::<_, (usize, usize)>::new();
        for card in cards.iter() {
            let row = &card[0][0];
            let parts = tokens(&row.title);
            if let Some(at) = parts.windows(terms.len()).position(|w| w == terms)
                && parts.len() >= at + terms.len() + 2
            {
                let completion = parts[at..].concat();
                let entry = completions.entry(completion).or_default();
                entry.0 += 1;
                entry.1 = entry.1.max(row.evidence.popularity);
            }
        }
        if let Some((completion, _)) = completions
            .into_iter()
            .filter(|(_, (count, popularity))| *count >= 3 && *popularity > 1)
            .max_by_key(|(name, score)| (*score, name.clone()))
        {
            cards.retain(|c| tokens(&c[0][0].title).concat().contains(&completion));
        }
    }
}

/// Keep exact creator matches and other literal results. A speculative
/// spelling must be confirmed by an entire, substantially better attested title.
pub fn recovered_book(
    rows: &[WorkRecord],
    original: &[WorkRecord],
    query: &str,
    hint: &str,
) -> Option<WorkRecord> {
    let terms = tokens(query);
    let literal = original
        .iter()
        .filter(|r| tokens(&r.title) == terms)
        .map(depth)
        .max();
    let wanted = tokens(hint);
    rows.iter()
        .filter(|r| {
            r.family == super::Book
                && !r.creators.is_empty()
                && tokens(&r.title) == wanted
                && literal.is_none_or(|n| depth(r) >= n.max(1).saturating_mul(10))
        })
        .max_by_key(|r| depth(r))
        .cloned()
}

// A bounded, title-only catalogue lookup for short swaps. Only alphanumeric
// tokens enter the provider query, and only an attested full title can win.
pub fn transpositions(query: &str) -> Option<String> {
    let mut letters: Vec<_> = query.chars().collect();
    if !(4..=16).contains(&letters.len()) || !letters.iter().all(|c| c.is_alphabetic()) {
        return None;
    }
    let mut options = vec![];
    for i in 1..letters.len() {
        if letters[i - 1] == letters[i] {
            continue;
        }
        letters.swap(i - 1, i);
        options.push(letters.iter().collect::<String>());
        letters.swap(i - 1, i);
    }
    (!options.is_empty()).then(|| format!("title:({})", options.join(" OR ")))
}

// Avoid comparing every pair of unrelated store recommendations. Only do
// this when a credited, covered full title already anchors the result set.
pub fn relevant(rows: &mut Vec<WorkRecord>, query: &str) {
    let wanted = super::key(query);
    if !rows.iter().any(|r| {
        !r.creators.is_empty()
            && r.cover_url.is_some()
            && super::key(&r.title) == wanted
            && depth(r) > 1
    }) {
        return;
    }
    let terms = tokens(query);
    let leads: Vec<_> = rows
        .iter()
        .filter(|r| super::key(&r.title) == wanted && depth(r) > 1)
        .filter_map(|r| r.creators.first().map(|name| words(name)))
        .collect();
    rows.retain(|r| {
        if super::titles(r).any(|t| super::key(t) == wanted) || abbreviates(query, r) {
            return true;
        }
        // A single word is especially prone to matching hundreds of unrelated
        // store recommendations. Keep numbered printings, credited sequels
        // and leading series names before comparing tracks pairwise.
        if terms.len() == 1 {
            return super::numbered_series_stem(&r.title).is_some_and(|(base, _)| base == wanted)
                || super::strip(r) && tokens(&r.title).starts_with(&terms)
                || r.creators.iter().any(|name| {
                    let name = words(name);
                    leads.iter().any(|lead| same_person(lead, &name))
                }) && covers(r, &terms, false, false);
        }
        covers(r, &terms, false, false) || matches_byline(query, r)
    });
}

// Publication counts belong to the work. Ratings and chapters on later
// adaptations are independent evidence, never extra editions of the book.
fn editions(card: &Card, wanted: &str) -> usize {
    card.iter()
        .flatten()
        .filter(|r| r.provider == super::Provider::OpenLibrary && super::key(&r.title) == wanted)
        .map(|r| r.evidence.popularity)
        .max()
        .unwrap_or_default()
}

fn supported(card: &Card) -> bool {
    let rows = || card.iter().flatten();
    rows().any(|r| r.cover_url.is_some())
        && rows().any(|r| !r.creators.is_empty())
        && (rows().any(|r| depth(r) > 1) || rows().any(|r| r.provider != card[0][0].provider))
}

// Refine the combined page only once there is a complete, supported match.
// Author searches, explicit years and formats retain their own choices.
pub fn refine(cards: &mut Vec<Card>, query: &str) {
    let credited = cards
        .iter()
        .flatten()
        .flatten()
        .find_map(|r| credited_title(query, r));
    let title = credited.unwrap_or(query);
    let requested = tokens(title);
    let wanted = super::key(title);
    let full = words(title).concat();
    let exact = |r: &WorkRecord| {
        super::key(&r.title) == wanted
            || super::full_key(r) == full
            || r.aliases.iter().any(|a| super::key(a) == wanted)
    };
    let candidates = cards.iter().filter(|c| {
        let r = &c[0][0];
        supported(c) && (exact(r) || super::strip(r) && WorkRecord::is_base_title(&r.title, &full))
    });
    // Compare store ratings only within that store. A heavily rated
    // exact ebook can still anchor the page when the print index is down.
    let store_ratings = |c: &Card| {
        c.iter()
            .flatten()
            .filter(|r| r.provider == super::Provider::AppleBooks && super::key(&r.title) == wanted)
            .map(|r| r.evidence.popularity)
            .max()
            .unwrap_or_default()
    };
    let strongest_store = cards.iter().map(store_ratings).max().unwrap_or_default();
    let leader = candidates.max_by_key(|c| {
        let r = &c[0][0];
        let publications = editions(c, &wanted);
        let original = r.family == super::Book
            && (publications >= 32
                || strongest_store >= 100 && store_ratings(c) == strongest_store);
        (
            original,
            r.family != super::Book,
            super::key(&r.title) == wanted,
            if r.family == super::Book {
                publications
            } else {
                depth(r)
            },
        )
    });
    let Some(leader) = leader else {
        // A store may return only a subtitled edition of the requested book.
        // Compare the complete title before the separator using the same
        // article handling as the full title. Keep independent named editions.
        let edition = |c: &Card| {
            supported(c)
                && c.iter().flatten().any(|r| {
                    r.family == super::Book
                        && r.title
                            .split_once([':', ';'])
                            .is_some_and(|(base, suffix)| {
                                !suffix.trim().is_empty() && super::key(base) == wanted
                            })
                })
        };
        if !wanted.is_empty() && cards.iter().any(edition) {
            cards.retain(|c| edition(c) || exact(&c[0][0]));
        }
        return;
    };
    let lead = leader[0][0].clone();
    let dominant = editions(leader, &wanted);
    let store_lead = store_ratings(leader);
    // A store track only establishes an edition. A separate series record,
    // a second catalogue or an independently named story establishes more.
    let stories: Vec<_> = cards
        .iter()
        .map(|c| &c[0][0])
        .filter(|r| r.family == super::Comic && WorkRecord::is_base_title(&r.title, &full))
        .map(|r| (tokens(&r.title), r.clone()))
        .collect();
    let is_lead = |r: &WorkRecord| r.provider == lead.provider && r.external_id == lead.external_id;
    cards.retain(|c| {
        let r = &c[0][0];
        if is_lead(r) {
            return true;
        }
        let shared = super::shares_lead(&lead, r) || super::shares_lead(r, &lead);
        if !exact(r) {
            // Preserve independently published sequels or related series with
            // the same author. An incidental mention alone is not sufficient.
            let prefix = tokens(&r.title).starts_with(&requested);
            if prefix && lead.family == super::Comic && requested.len() > 1 {
                if c.iter()
                    .flatten()
                    .any(|m| m.family == super::Comic && m.provider != super::Provider::AppleBooks)
                {
                    return c
                        .iter()
                        .flatten()
                        .any(|m| !m.creators.is_empty() || m.cover_url.is_some());
                }
                if r.creators.is_empty() || r.cover_url.is_none() {
                    return false;
                }
                if c.iter().flatten().any(|m| m.provider != r.provider)
                    || super::illustrated(r) && !shared
                {
                    return true;
                }
                if r.provider == super::Provider::AppleBooks && r.family != super::Comic {
                    return false;
                }
                let parts = tokens(&r.title);
                return WorkRecord::is_base_title(&r.title, &full)
                    && !stories.iter().any(|(name, other)| {
                        name.len() < parts.len()
                            && parts.starts_with(name)
                            && super::shares_lead(other, r)
                    });
            }
            if prefix && super::strip(r) && supported(c) {
                return shared
                    || !super::strip(&lead) && super::WorkRecord::is_base_title(&r.title, &full);
            }
            return shared
                && supported(c)
                && r.family == lead.family
                && r.family == super::Book
                && r.subtitle().is_none()
                && c.iter().flatten().any(|m| {
                    m.provider == super::Provider::OpenLibrary && m.evidence.popularity > 1
                });
        }
        if r.family == super::Book {
            if lead.family != super::Book
                && shared
                && r.first_year
                    .zip(lead.first_year)
                    .is_none_or(|(print, run)| print >= run)
            {
                return false;
            }
            if let Some(subtitle) = r.subtitle()
                && super::full_key(r) != full
            {
                return shared
                    && lead.family == super::Book
                    && super::full_key(r) != super::full_key(&lead)
                    && supported(c)
                    && super::numbered_series_stem(subtitle).is_none();
            }
            if lead.family == super::Book && dominant >= 32 && !super::illustrated(r) {
                return !shared && editions(c, &wanted).saturating_mul(10) >= dominant;
            }
            if lead.family == super::Book && store_lead >= 100 && editions(c, &wanted) < 32 {
                return !shared && store_ratings(c).saturating_mul(10) >= store_lead;
            }
            if lead.family != super::Book && editions(c, &wanted) < 2 {
                return false;
            }
        }
        if super::strip(&lead)
            && r.provider == super::Provider::AppleBooks
            && r.unit_kind == Some(super::UnitKind::Volume)
            && r.aliases.iter().any(|a| super::numbered_title(a).is_some())
        {
            return false;
        }
        supported(c)
    });
    cards.sort_by_key(|c| !is_lead(&c[0][0]));
}
