//! Choosing a release: which ones are what was asked for, and which of those is best.

use serde::{Deserialize, Serialize};

use crate::{
    rules::{
        containment::{Collected, Span, satisfied},
        release::{FileFormat, Hint, Names, Numbers, Release, read_as},
    },
    types::{EditionKind, FormatFamily, UnitKind},
};

/// A tankobon, omnibus or trade paperback the catalogue knows, by its own number: the first
/// deluxe edition is number 1 and holds volumes 1 to 3.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Collection {
    pub kind: EditionKind,
    pub number: f64,
    pub holds: Vec<Span>,
}

/// What a request is for, with everything the catalogue knows that can tell it from its
/// namesakes.
#[derive(Debug, Clone, PartialEq)]
pub struct Wanted {
    pub family: FormatFamily,
    pub binding: Option<EditionKind>,
    /// The title and its other names.
    pub titles: Vec<String>,
    /// Publisher credits linked to this catalogue work.
    pub publishers: Vec<String>,
    /// The subtitle of the requested edition, when known.
    pub edition_title: Option<String>,
    pub creators: Vec<String>,
    /// When the series began, or the book first came out.
    pub first_year: Option<u16>,
    /// Catalogue date of the requested issue, distinct from the launch year.
    pub issue_year: Option<u16>,
    /// `3` for the third series of this name.
    pub series_volume: Option<u32>,
    /// Another work in the catalogue has this title, so a name alone proves nothing.
    pub has_namesake: bool,
    /// True when the work is a single self-contained edition (standalone graphic novel,
    /// one-shot manga, or single book) so unnumbered releases match unit 1.
    pub standalone: bool,
    pub unit: Collected,
    pub collections: Vec<Collection>,
    /// Two-letter code.
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub categories: Vec<u32>,
    /// How whoever offers it refers to it.
    pub id: String,
    pub name: String,
    pub bytes: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, thiserror::Error)]
#[serde(rename_all = "snake_case")]
pub enum Rejection {
    #[error("it is a program or disk image")]
    Executable,
    #[error("Readwan cannot open this kind of file")]
    Unreadable,
    #[error("it is locked, encrypted or behind a password")]
    Protected,
    #[error("it is only a sample")]
    Sample,
    #[error("it is empty")]
    Empty,
    #[error("it is far too large for what it says it is")]
    TooLarge,
    #[error("it has another title")]
    WrongTitle,
    #[error("it is from another year")]
    WrongYear,
    #[error("it is from another series of the same name")]
    WrongSeries,
    #[error("it does not say which of several works with this title it is")]
    Ambiguous,
    #[error("it holds other volumes, chapters or issues")]
    WrongUnit,
    #[error("it is in another language")]
    WrongLanguage,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Ranked {
    pub candidate: Candidate,
    pub release: Release,
    pub score: i32,
}

impl Candidate {
    pub(crate) fn reading_category(&self) -> bool {
        crate::feeds::permits_reading(&self.categories)
            || (!self.categories.iter().any(|n| n / 1000 == 3)
                && self.name.rsplit_once('.').is_some_and(|(_, extension)| {
                    matches!(
                        extension.to_ascii_lowercase().as_str(),
                        "cbz" | "cbr" | "epub" | "pdf"
                    )
                }))
    }

    pub fn check_media(&self) -> Result<(), Rejection> {
        self.check_media_for(&[])
    }

    pub(super) fn check_media_for(&self, titles: &[String]) -> Result<(), Rejection> {
        match super::release::media(&self.name, titles) {
            Some(FileFormat::Executable) => Err(Rejection::Executable),
            Some(_) => Err(Rejection::Unreadable),
            None if !self.reading_category() => Err(Rejection::Unreadable),
            None if self.bytes == Some(0) => Err(Rejection::Empty),
            None => Ok(()),
        }
    }
}

/// Only the title boundary may be reconsidered. Retain the original
/// numbers, formats, language, size and collection constraints.
pub(crate) fn unresolved(wanted: &Wanted, candidate: &Candidate) -> Option<Ranked> {
    let release = match judge(wanted, candidate) {
        Err(Rejection::Ambiguous) => read_as(
            &candidate.name,
            &Names {
                titles: wanted.titles.clone(),
                creators: wanted.creators.clone(),
                publishers: wanted.publishers.clone(),
                is_book: wanted.family == FormatFamily::Book,
            },
        )?,
        Err(Rejection::WrongTitle) => super::release::unresolved_title(
            &candidate.name,
            &wanted.titles,
            wanted.family == FormatFamily::Book,
        )?,
        _ => return None,
    };
    if release.bundle || release.collection == Some(EditionKind::Omnibus) || release.is_collection()
    {
        return None;
    }
    if wanted.family != FormatFamily::Book
        && release
            .volume
            .or(release.chapter)
            .or(release.issue)
            .is_none()
    {
        return None;
    }
    let (release, score) = evaluate(wanted, candidate, release, true).ok()?;
    Some(Ranked {
        candidate: candidate.clone(),
        release,
        score,
    })
}

/// Every candidate that is what was asked for, best first. Equal scores are ordered by name and
/// id, so the order candidates arrive in never matters.
pub fn rank(wanted: &Wanted, candidates: impl IntoIterator<Item = Candidate>) -> Vec<Ranked> {
    let mut ranked: Vec<Ranked> = candidates
        .into_iter()
        .filter_map(|candidate| {
            let (release, score) = judge(wanted, &candidate).ok()?;
            Some(Ranked {
                candidate,
                release,
                score,
            })
        })
        .collect();
    ranked.sort_by(|a, b| {
        let tie = |r: &Ranked| (r.candidate.name.clone(), r.candidate.id.clone());
        let tier = |r: &Ranked| {
            super::quality::Quality::predicted(&r.release)
                .tier(wanted.family, wanted.unit.span.kind())
        };
        tier(b)
            .cmp(tier(a))
            .then_with(|| b.score.cmp(&a.score))
            .then_with(|| tie(a).cmp(&tie(b)))
    });
    ranked
}

/// How well a candidate fits, or why it does not. Scores only compare candidates for the same
/// request.
pub fn judge(wanted: &Wanted, candidate: &Candidate) -> Result<(Release, i32), Rejection> {
    candidate.check_media_for(&wanted.titles)?;
    match super::release::unsafe_hint(&candidate.name, &wanted.titles) {
        Some(Hint::Protected) => return Err(Rejection::Protected),
        Some(Hint::Sample) => return Err(Rejection::Sample),
        _ => {}
    }
    let is_book = wanted.family == FormatFamily::Book;
    let names = Names {
        titles: wanted.titles.clone(),
        creators: wanted.creators.clone(),
        publishers: wanted.publishers.clone(),
        is_book,
    };
    let release = read_as(&candidate.name, &names).ok_or(Rejection::WrongTitle)?;
    evaluate(wanted, candidate, release, false)
}

fn evaluate(
    wanted: &Wanted,
    candidate: &Candidate,
    release: Release,
    resolved: bool,
) -> Result<(Release, i32), Rejection> {
    if release.formats.contains(&FileFormat::Executable) {
        return Err(Rejection::Executable);
    }
    if release.formats.contains(&FileFormat::Other) {
        return Err(Rejection::Unreadable);
    }
    let format = readable_format(wanted.family, &release)?;
    if release.hints.contains(&Hint::Protected) {
        return Err(Rejection::Protected);
    }
    if release.hints.contains(&Hint::Sample) {
        return Err(Rejection::Sample);
    }
    check_language(wanted, &release)?;
    let unit = match_unit(wanted, &release)?;
    let proven = match match_series(wanted, &release) {
        Err(Rejection::Ambiguous) if resolved => false,
        other => other?,
    };
    check_size(candidate.bytes, &unit)?;

    let incompatible = if wanted.family == FormatFamily::Book {
        Hint::IllustratedEdition
    } else {
        Hint::ProseEdition
    };
    if !resolved && release.hints.contains(&incompatible) {
        return Err(Rejection::Ambiguous);
    }
    let mut score = quality(wanted.family, format, &release);
    score -= (unit.breadth - 1.0).min(10.0) as i32 * 5;
    score -= if unit.certain { 0 } else { 40 };
    score += if proven { 10 } else { 0 };
    Ok((release, score))
}

/// The best of the formats a release names that Readwan can open. `Ok(None)` when it names none:
/// comics are often posted without saying, and the file is checked before it is added.
fn readable_format(
    family: FormatFamily,
    release: &Release,
) -> Result<Option<FileFormat>, Rejection> {
    let named = || {
        release
            .formats
            .iter()
            .copied()
            .filter(|format| *format != FileFormat::Archive)
    };
    let best = named()
        .filter(|format| {
            use crate::verifier::Format;
            let container = match format {
                FileFormat::Cbz | FileFormat::Cbr => Format::Cbz,
                FileFormat::Epub => Format::Epub,
                FileFormat::Pdf => Format::Pdf,
                _ => return false,
            };
            container.check(family, None).is_ok()
        })
        .max_by_key(|format| format_score(family, Some(*format)));
    if best.is_none() && named().next().is_some() {
        return Err(Rejection::Unreadable);
    }
    Ok(best)
}

fn check_language(wanted: &Wanted, release: &Release) -> Result<(), Rejection> {
    let Some(language) = wanted.language.as_deref() else {
        return Ok(());
    };
    let translated = !matches!(language, "ja" | "ko" | "zh");
    let other = !release.languages.is_empty() && !release.languages.contains(&language);
    if other || (translated && release.hints.contains(&Hint::Raw)) {
        return Err(Rejection::WrongLanguage);
    }
    Ok(())
}

struct UnitMatch {
    held: Vec<Span>,
    kind: UnitKind,
    /// How many whole units the file holds.
    units: f64,
    /// How many units it brings where one was asked for.
    breadth: f64,
    /// The name says what its number counts.
    certain: bool,
}

/// Whether the release holds everything asked for.
fn match_unit(wanted: &Wanted, release: &Release) -> Result<UnitMatch, Rejection> {
    use FormatFamily::*;
    if wanted.standalone && release.is_collection() {
        return Err(Rejection::WrongUnit);
    }
    // Compare bindings before expanding a collection into the issues it contains.
    let offered = release
        .collection
        .or(release.issue.map(|_| EditionKind::Issue));
    if let (Some(requested), Some(offered)) = (wanted.binding, offered)
        && requested != offered
    {
        return Err(Rejection::WrongUnit);
    }
    if wanted.family == Comic
        && wanted.binding.is_none()
        && wanted.unit.span.kind() == UnitKind::Volume
        && wanted
            .collections
            .iter()
            .any(|c| c.kind == EditionKind::Tpb)
        && wanted
            .collections
            .iter()
            .any(|c| c.kind == EditionKind::Hardcover)
        && !matches!(
            offered,
            None | Some(EditionKind::Tpb | EditionKind::Hardcover)
        )
    {
        return Err(Rejection::WrongUnit);
    }
    let span =
        |kind, numbers: Option<Numbers>| numbers.and_then(|n| Span::new(kind, n.start, n.end));
    let mut certain = true;
    let single_unit =
        wanted.standalone && wanted.unit.span.start() == 1.0 && wanted.unit.span.end() == 1.0;
    let held = match wanted.family {
        // A single book has no number. One that does is another part of a series, or all of it.
        Book if release.specifies_units() => return Err(Rejection::WrongUnit),
        Book => vec![Span::BOOK],
        Manga | Webtoon => {
            // A release that lists chapters holds those, whatever volume they belong to.
            if let Some(chapters) = span(UnitKind::Chapter, release.chapter) {
                vec![chapters]
            } else if let Some(volumes) = release.volume {
                numbered_volume(wanted, release, volumes)
            } else if let Some(number) = release.issue.or(release.bare) {
                if release.collection.is_some() {
                    numbered_volume(wanted, release, number)
                } else {
                    // `One Piece 1044` is a chapter and `Berserk 01` could be either.
                    certain = wanted.family == Webtoon || number.digits >= 3;
                    let kind = if certain {
                        UnitKind::Chapter
                    } else {
                        wanted.unit.span.kind()
                    };
                    span(kind, Some(number)).into_iter().collect()
                }
            } else if single_unit {
                vec![wanted.unit.span]
            } else {
                return Err(Rejection::WrongUnit);
            }
        }
        Comic => match release.issue.or(release.bare) {
            // `TPB 1` is the first collection. `TPB #1-6` and `001` are issues.
            Some(number)
                if release.issue.is_none() && release.collection.is_some() && !number.is_run() =>
            {
                numbered_volume(wanted, release, number)
            }
            Some(number) => span(UnitKind::Issue, Some(number)).into_iter().collect(),
            None => match release.volume {
                Some(volume) => numbered_volume(wanted, release, volume),
                None if single_unit => vec![wanted.unit.span],
                None => return Err(Rejection::WrongUnit),
            },
        },
    };
    let whole = satisfied(&wanted.unit.span, &held);
    let by_contents = !wanted.unit.contents.is_empty()
        && wanted
            .unit
            .contents
            .iter()
            .all(|part| satisfied(part, &held));
    if !whole && !by_contents {
        return Err(Rejection::WrongUnit);
    }
    let first = held.first().ok_or(Rejection::WrongUnit)?;
    let units = first.whole_units().max(1.0);
    let asked = if whole {
        wanted.unit.span.whole_units().max(1.0)
    } else {
        units
    };
    Ok(UnitMatch {
        kind: first.kind(),
        units,
        breadth: (units - asked + 1.0).max(1.0),
        certain,
        held,
    })
}

/// Preserve the same coverage that admitted the release. A request for one
/// issue can bring the whole trade, including the next several issues.
pub(crate) fn coverage(wanted: &Wanted, release: &Release) -> Result<Collected, Rejection> {
    let mut held = match_unit(wanted, release)?.held;
    // A file of chapters can satisfy a volume by its complete table of contents.
    let span = if satisfied(&wanted.unit.span, &held) {
        held.remove(0)
    } else {
        wanted.unit.span
    };
    held.retain(|part| *part != span);
    Ok(Collected {
        span,
        contents: held,
    })
}

/// What a release with this volume number holds. The second deluxe edition is not volume 2, so
/// a numbered collection holds what the catalogue says it does. A run is spelled out in full.
fn numbered_volume(wanted: &Wanted, release: &Release, numbers: Numbers) -> Vec<Span> {
    let own = Span::new(UnitKind::Volume, numbers.start, numbers.end);
    if numbers.is_run()
        && release.collection == Some(EditionKind::Omnibus)
        && wanted.binding != Some(EditionKind::Omnibus)
    {
        return own
            .filter(|span| {
                release.grouped_numbers.contains(&numbers)
                    || wanted.collections.iter().any(|edition| {
                        edition.kind == EditionKind::Omnibus && edition.holds.contains(span)
                    })
            })
            .into_iter()
            .collect();
    }
    if numbers.is_run() || wanted.binding == Some(EditionKind::Omnibus) {
        return own.into_iter().collect();
    }
    let known = wanted.collections.iter().find(|known| {
        // A volume that does not say what it is, is the ordinary kind.
        let same_kind = match release.collection {
            Some(kind) => known.kind == kind,
            None => matches!(
                known.kind,
                EditionKind::Volume | EditionKind::Tankobon | EditionKind::Tpb
            ),
        };
        same_kind && known.number == numbers.start
    });
    let holds = known
        .into_iter()
        .flat_map(|known| known.holds.iter().copied());
    // Omnibuses are counted on their own. A tankobon or trade paperback is a volume.
    own.filter(|_| release.collection != Some(EditionKind::Omnibus))
        .into_iter()
        .chain(holds)
        .collect()
}

/// Whether the release is from this series and not another one of the same name. `Ok(true)` when
/// something other than the title says so.
fn match_series(wanted: &Wanted, release: &Release) -> Result<bool, Rejection> {
    let is_comic = wanted.family == FormatFamily::Comic;
    let mut proof = release.names_creator
        || (is_comic && wanted.issue_year.is_some() && wanted.issue_year == release.release_year);
    if is_comic {
        // `Batman v3 001`: beside an issue number, the volume counts the series.
        let issue = release.issue.or(release.bare);
        if let (Some(series), Some(volume), Some(_)) = (wanted.series_volume, release.volume, issue)
        {
            if f64::from(series) != volume.start {
                return Err(Rejection::WrongSeries);
            }
            proof = true;
        }
    }
    if let Some(first) = wanted.first_year {
        // A collection may carry the original run's year. Issues still need the exact run.
        let earliest = match (wanted.family, wanted.unit.span.kind()) {
            (FormatFamily::Comic, UnitKind::Volume) => first.saturating_sub(2),
            (FormatFamily::Comic, _) => first,
            _ => first.saturating_sub(1),
        };
        if let Some(year) = release.series_year {
            if year < earliest || (is_comic && year > first) {
                return Err(Rejection::WrongYear);
            }
            proof |= year == first;
        }
        if let Some(year) = release.release_year {
            let launch = is_comic
                && wanted.unit.span.kind() == UnitKind::Issue
                && wanted.unit.span.start() == 1.0;
            if year < earliest || (launch && year > first.saturating_add(1) && !proof) {
                return Err(Rejection::WrongYear);
            }
            proof |= year == first || launch;
        }
    }
    if wanted.has_namesake
        && !proof
        && matches!(wanted.family, FormatFamily::Comic | FormatFamily::Book)
    {
        return Err(Rejection::Ambiguous);
    }
    Ok(proof)
}

/// Larger than any honest file of its kind.
fn check_size(bytes: Option<u64>, unit: &UnitMatch) -> Result<(), Rejection> {
    let each: u64 = if unit.kind == UnitKind::Volume {
        4 << 30
    } else {
        1 << 30
    };
    match bytes {
        Some(0) => Err(Rejection::Empty),
        Some(bytes) if bytes as f64 > each as f64 * unit.units => Err(Rejection::TooLarge),
        _ => Ok(()),
    }
}

fn format_score(family: FormatFamily, format: Option<FileFormat>) -> i32 {
    use FileFormat::*;
    match (family, format) {
        (FormatFamily::Book, Some(Epub)) => 100,
        (FormatFamily::Book, Some(Pdf)) => 40,
        // Pictures of pages, for a book.
        (FormatFamily::Book, Some(_)) => -40,
        (FormatFamily::Book, None) => 10,
        (_, Some(Cbz)) => 100,
        (_, Some(Cbr)) => 95,
        (_, Some(Pdf)) => 30,
        (_, Some(_)) => 10,
        (_, None) => 60,
    }
}

fn quality(family: FormatFamily, format: Option<FileFormat>, release: &Release) -> i32 {
    let hint = |hint, score| {
        if release.hints.contains(&hint) {
            score
        } else {
            0
        }
    };
    let mut score = format_score(family, format);
    if family == FormatFamily::Book {
        // A scanned PDF is pictures of text, which cannot be resized or searched.
        let scanned = release.hints.contains(&Hint::Scan) || release.hints.contains(&Hint::Ocr);
        score -= if scanned { 60 } else { 0 };
        return score + hint(Hint::Digital, 10);
    }
    score += hint(Hint::Digital, 20) + hint(Hint::HighQuality, 10);
    score += hint(Hint::Scan, -20) + hint(Hint::LowQuality, -40);
    score += match release.pixels {
        Some(height) if height >= 1200 => 15,
        Some(_) => -30,
        None => 0,
    };
    match family {
        // The web is where webtoons are published.
        FormatFamily::Webtoon => score + hint(Hint::Strip, 25),
        // Whole volumes are cleaned up for print. Loose chapters are not.
        FormatFamily::Manga if release.chapter.is_none() => score + hint(Hint::WebRip, -30) + 15,
        // A file that knows its panels comes before any other, unless it is a poor copy. Without
        // one, panels are found by looking at the page, which goes best on clean digital art.
        FormatFamily::Comic => {
            score
                + hint(Hint::WebRip, -30)
                + if release.hints.contains(&Hint::LowQuality)
                    || release.hints.contains(&Hint::Scan)
                {
                    0
                } else {
                    hint(Hint::Panels, 15)
                }
        }
        _ => score + hint(Hint::WebRip, -30),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::release::parse_release;
    use Rejection::*;

    fn span(kind: UnitKind, start: f64, end: f64) -> Span {
        Span::new(kind, start, end).unwrap()
    }

    fn wanted(family: FormatFamily, title: &str, first_year: u16, unit: Span) -> Wanted {
        Wanted {
            family,
            binding: None,
            titles: vec![title.into()],
            publishers: vec![],
            edition_title: None,
            creators: vec![],
            first_year: Some(first_year),
            issue_year: None,
            series_volume: None,
            has_namesake: false,
            standalone: family == FormatFamily::Book,
            unit: Collected {
                span: unit,
                contents: vec![],
            },
            collections: vec![],
            language: Some("en".into()),
        }
    }

    fn dune() -> Wanted {
        Wanted {
            creators: vec!["Frank Herbert".into()],
            ..wanted(FormatFamily::Book, "Dune", 1965, Span::BOOK)
        }
    }

    /// Dark Horse sells it as single volumes and as deluxe editions of three.
    fn berserk(volume: f64) -> Wanted {
        let unit = span(UnitKind::Volume, volume, volume);
        let deluxe = |number: f64| Collection {
            kind: EditionKind::Omnibus,
            number,
            holds: vec![span(UnitKind::Volume, number * 3.0 - 2.0, number * 3.0)],
        };
        Wanted {
            collections: vec![deluxe(1.0), deluxe(2.0)],
            ..wanted(FormatFamily::Manga, "Berserk", 1989, unit)
        }
    }

    fn batman(year: u16, issue: f64) -> Wanted {
        wanted(
            FormatFamily::Comic,
            "Batman",
            year,
            span(UnitKind::Issue, issue, issue),
        )
    }

    fn candidate(name: &str, bytes: Option<u64>) -> Candidate {
        Candidate {
            categories: vec![],
            id: name.into(),
            name: name.into(),
            bytes,
        }
    }

    fn score(wanted: &Wanted, name: &str) -> Result<i32, Rejection> {
        judge(wanted, &candidate(name, None)).map(|(_, score)| score)
    }

    #[test]
    fn title_words_and_real_suffixes_in_both_identity_tiers() {
        let mut requested = wanted(FormatFamily::Book, "The Bell Jar", 1990, Span::BOOK);
        assert!(score(&requested, "The [Bell Jar].epub").is_ok());
        requested.has_namesake = true;
        let mixed = candidate("The Bell [Jar WAV].epub", None);
        assert_eq!(judge(&requested, &mixed).unwrap_err(), Executable);
        assert!(unresolved(&requested, &mixed).is_none());
        for title in [
            "The Bell Jar",
            "Born to Run",
            "The Bat",
            "The Fifth Wave",
            "A [Jar] of Light",
        ] {
            let mut book = wanted(FormatFamily::Book, title, 1990, Span::BOOK);
            for name in [
                format!("{title}.epub"),
                format!("{}.epub", title.replace(' ', ".")),
                title.to_owned(),
            ] {
                let row = candidate(&name, None);
                book.has_namesake = false;
                assert!(judge(&book, &row).is_ok(), "{name}");
                book.has_namesake = true;
                assert_eq!(judge(&book, &row).unwrap_err(), Ambiguous, "{name}");
                assert!(unresolved(&book, &row).is_some(), "{name}");
            }
            for suffix in [
                ".jar",
                ".bat",
                ".wav",
                " [JAR].epub",
                " (WAV).epub",
                ".jar.rar",
                ".jar.zip",
                ".exe.zip",
                ".wav.zip",
                ".jar.7z",
                ".bat.tar.gz",
                ".wav.nzb",
                ".wave.par2",
            ] {
                let row = candidate(&format!("{title}{suffix}"), None);
                assert!(
                    matches!(judge(&book, &row), Err(Executable | Unreadable)),
                    "{row:?}"
                );
                assert!(unresolved(&book, &row).is_none());
            }
        }
    }

    #[test]
    fn full_titles_survive_prefix_aliases_and_repeated_credits() {
        for (base, full, name) in [
            (
                "Fugitive",
                "Fugitive: Life on the Run",
                "Fugitive.Life.on.the.Run",
            ),
            (
                "Surfing",
                "Surfing: Riding the Wave",
                "Surfing.Riding.the.Wave",
            ),
            (
                "The Alchemy",
                "The Alchemy: Magnum Opus",
                "The.Alchemy.Magnum.Opus",
            ),
            (
                "Downfall",
                "Downfall: The Killer App",
                "Downfall.The.Killer.App",
            ),
        ] {
            let mut book = wanted(FormatFamily::Book, base, 1990, Span::BOOK);
            book.titles.push(full.into());
            for suffix in ["epub", "zip", "nzb"] {
                let listing = format!("{name}.{suffix}");
                assert!(score(&book, &listing).is_ok(), "{listing}");
            }
        }
        for (title, creator, name) in [
            (
                "The Fifth Wave",
                "Rick Yancey",
                "Rick.Yancey.-.The.Fifth.Wave.01.-.The.Fifth.Wave.epub",
            ),
            (
                "The Bell Jar",
                "Sylvia Plath",
                "The.Bell.Jar.by.Sylvia.Plath.-.Sylvia.Plath.-.The.Bell.Jar.epub",
            ),
        ] {
            let mut book = wanted(FormatFamily::Book, title, 1990, Span::BOOK);
            book.creators.push(creator.into());
            assert!(score(&book, name).is_ok(), "{name}");
        }
        let book = wanted(FormatFamily::Book, "The Bell Jar", 1963, Span::BOOK);
        assert_eq!(score(&book, "The.Bell.Jar.vol0+1.par2"), Err(Unreadable));
        assert_eq!(
            score(&book, "The.Bell.Jar.jar.vol0+1.par2"),
            Err(Executable)
        );
    }

    #[test]
    fn serial_media_is_refused_before_matching_units_or_subtitles() {
        use FormatFamily::{Manga, Webtoon};
        let volume = span(UnitKind::Volume, 1., 1.);
        let tide = wanted(Manga, "Tide", 2016, volume);
        let comic = batman(2016, 1.);
        let webtoon = wanted(Webtoon, "Breakwater", 2016, volume);
        for (target, name, reason) in [
            (&comic, "Batman (2016) 001.jar.cbz", Executable),
            (&comic, "Batman (2016) 001.bat.cbz", Executable),
            (&comic, "Batman (2016) 001.wav.cbz", Unreadable),
            (&comic, "Batman (2016) 001 BAT.cbz", Executable),
            (&comic, "Batman (2016) 001 WAV.cbz", Unreadable),
            (&tide, "Tide v01 2020.jar.cbz", Executable),
            (&tide, "Tide v01 (2020) JAR.cbz", Executable),
            (&tide, "Tide v01 2020 JAR.cbz", Executable),
            (&tide, "Tide v01 (2020) WAV.cbz", Unreadable),
            (&tide, "Tide v01 Digital.bat.cbz", Executable),
            (&tide, "Tide v01 Digital.jar.cbz", Executable),
            (&tide, "Tide v01 Digital BAT.cbz", Executable),
            (&webtoon, "Breakwater v01 (2020).wav.epub", Unreadable),
        ] {
            let mut row = candidate(name, None);
            row.categories = vec![7030];
            assert_eq!(row.check_media(), Err(reason), "{name}");
            assert_eq!(judge(target, &row).unwrap_err(), reason, "{name}");
            assert!(unresolved(target, &row).is_none(), "{name}");
            assert!(rank(target, [row]).is_empty(), "{name}");
        }
        for name in [
            "Tide v01 - Born to Run.cbz",
            "Tide v01 - Run.cbz",
            "Tide v01 - Wave.cbz",
            "Tide v01 - Complete Run.cbz",
            "Tide v01-PAR.cbz",
        ] {
            assert!(score(&tide, name).is_ok(), "{name}");
        }
    }

    #[test]
    fn us_against_you_ranks_the_explicit_epub_first() {
        let book = Wanted {
            creators: vec!["Fredrik Backman".into()],
            ..wanted(FormatFamily::Book, "Us Against You", 2017, Span::BOOK)
        };
        let epub = "Fredrik Backman - [Beartown 02] - Us Against You (epub)";
        let plain = "Backman, Fredrik - Beartown 02 - Us Against You";
        let suffix = "Fredrik Backman: Us Against You (Beartown #2)";
        // One row per distinct listing, including copies on different indexers.
        let listings = [
            (
                "nzbgeek",
                "Andrew Guthrie Ferguson-Your Data Will Be Used Against You- Policing in the Age of Self-Surveillance [azw3 epub mobi]",
                4_000_000,
                Some(WrongTitle),
            ),
            (
                "nzbgeek",
                "Kristina.R.Gaddy-A.Most.Perilous.World.The.True.Story.Of.The.Young.Abolitionists.And.Their.Crusade.Against.Slavery.2025.RETAIL.EPUB",
                29_731_000,
                Some(WrongTitle),
            ),
            (
                "nzbgeek",
                "Tribune Valerius and Centurion Marcellus series of 4 books Thank you - Mark Richards - [Tribune Valerius, Centurion Marcellus 03] - Revolt Against Rome",
                856_000,
                Some(WrongTitle),
            ),
            ("nzbgeek", epub, 3_893_000, None),
            ("nzbgeek", plain, 3_891_000, None),
            (
                "nzbfinder",
                "The.Beartown.Trilogy_.Beartown,.Us.Against.You,.The.Winners",
                65_702_146,
                Some(WrongTitle),
            ),
            (
                "nzbfinder",
                "Fredrik Backman - Bjornstad 02 - Us Against You mobi",
                6_721_582,
                Some(Unreadable),
            ),
            (
                "nzbfinder",
                "Fredrik Backman - Beartown 2 - Us Against You.par2.",
                472_165_457,
                Some(Unreadable),
            ),
            (
                "nzblife",
                "The.Beartown.Trilogy .Beartown,.Us.Against.You,.The.Winners",
                65_702_146,
                Some(WrongTitle),
            ),
            (
                "nzblife",
                "Fredrik Backman - [Bjornstad 02] - Us Against You (mobi)",
                3_362_212,
                Some(Unreadable),
            ),
            ("nzblife", epub, 3_900_610, None),
            ("nzblife", plain, 3_891_481, None),
            ("knaben", suffix, 3_774_873, None),
        ];
        let candidates = listings.map(|(indexer, name, bytes, rejection)| {
            let hit = Candidate {
                categories: vec![],
                id: format!("{indexer}-{bytes}"),
                ..candidate(name, Some(bytes))
            };
            assert_eq!(judge(&book, &hit).err(), rejection, "{name}");
            hit
        });
        let ranked = rank(&book, candidates);
        assert_eq!(
            ranked
                .iter()
                .map(|r| r.candidate.name.as_str())
                .collect::<Vec<_>>(),
            [epub, epub, plain, plain, suffix]
        );
        for hit in ranked {
            assert!(hit.release.names_creator);
            assert_eq!(hit.release.title, "us against you");
            assert!(!hit.release.specifies_units());
            assert_eq!(coverage(&book, &hit.release).unwrap().span, Span::BOOK);
        }
        for name in [
            "Fredrik Backman - [Beartown 01] - Beartown (epub)",
            "Fredrik Backman - [Beartown 03] - The Winners (epub)",
        ] {
            assert_eq!(score(&book, name), Err(WrongTitle), "{name}");
        }
    }

    #[test]
    fn a_series_position_does_not_number_the_book_itself() {
        for (creator, title, name) in [
            (
                "Brandon Sanderson",
                "Words of Radiance",
                "Brandon Sanderson - [Stormlight Archive 02] - Words of Radiance (epub)",
            ),
            (
                "Brandon Sanderson",
                "Words of Radiance",
                "Sanderson, Brandon - Stormlight Archive 02 - Words of Radiance.epub",
            ),
            (
                "Brandon Sanderson",
                "Words of Radiance",
                "Brandon Sanderson: Words of Radiance (The Stormlight Archive #2).epub",
            ),
            (
                "Brandon Sanderson",
                "Words of Radiance",
                "Brandon Sanderson - Words of Radiance (The Stormlight Archive, Book 2).epub",
            ),
            (
                "Pierce Brown",
                "Golden Son",
                "Pierce Brown - [Red Rising 02] - Golden Son (Retail) (epub)",
            ),
            (
                "J.R.R. Tolkien",
                "The Two Towers",
                "J.R.R. Tolkien - Lord of the Rings 02 - The Two Towers.epub",
            ),
            (
                "James S. A. Corey",
                "Cibola Burn",
                "James S. A. Corey - [The Expanse 04] - Cibola Burn.epub",
            ),
            (
                "Frank Herbert",
                "Dune Messiah",
                "Frank Herbert - [Dune 02] - Dune Messiah.epub",
            ),
        ] {
            let book = Wanted {
                titles: vec![title.into()],
                creators: vec![creator.into()],
                first_year: None,
                ..dune()
            };
            let (release, _) = judge(&book, &candidate(name, None)).expect(name);
            assert!(
                release.names_creator && !release.specifies_units(),
                "{name}"
            );
            assert_eq!(score(&dune(), name), Err(WrongTitle), "{name}");
        }
    }

    #[test]
    fn credited_book_listings_keep_the_title_separate_from_posting_metadata() {
        for (creator, title, releases) in [
            (
                "Rebecca Yarros",
                "Fourth Wing",
                &[
                    "Yarros, Rebecca - The Empyrean 01 - Fourth Wing (2023)",
                    "Rebecca Yarros - The Empyrean 01 - Fourth Wing",
                    "Rebecca.Yarros.-.Fourth.Wing.The.Empyrean.1.2023.RETAIL.EPUB.eBook-CTO-xpost",
                ][..],
            ),
            (
                "Patrick Rothfuss",
                "The Name of the Wind",
                &[
                    "Patrick Rothfuss - [Kingkiller Chronicle 01] - The Name of the Wind (UK) (retail) (epub)",
                    "Patrick Rothfuss - [Kingkiller Chronicle 01] - The Name of the Wind (US) (epub)",
                    "The Name of the Wind by Patrick Rothfuss. - Rothfuss, Patrick - Kingkiller Chronicle 01 - The Name of the Wind (retail) [epub]",
                    "Rothfuss, Patrick - - 01 Name of the Wind, The",
                ],
            ),
            (
                "Frank Herbert",
                "Dune Messiah",
                &[
                    "Frank Herbert [Chronicles of Dune 02] Dune Messiah (epub)",
                    "Frank.Herbert.-.Dune.Messiah.2008.Retail.EPUB.eBook-BitBook-xpost",
                ],
            ),
            (
                "George R. R. Martin",
                "A Clash of Kings",
                &[
                    "George R R Martin - [A Song of Ice and Fire 02] - A Clash of Kings (retail) (epub)",
                    "Martin, George R. R. - Song of Ice and Fire, A 02 - Clash of Kings, A",
                    "Ice & Fire [2]-A Clash of Kings - George R.R. Martin",
                    "George R R Martin - [A Song of Ice and Fire 02] - A Clash of Kings - The Illustrated Edition (epub)",
                    "George.R.R.Martin.A.Clash.Of.Kings.The.Illustrated.Edition.2019.RETAiL.ePub.eBook-LiBRiCiDE-xpost",
                ],
            ),
            (
                "James S. A. Corey",
                "Cibola Burn",
                &[
                    "James S. A. Corey - [The Expanse 04] - Cibola Burn (epub) repost",
                    "James S A Corey - The Expanse 04 Cibola Burn (v5.0)",
                ],
            ),
            (
                "Pierce Brown",
                "Golden Son",
                &[
                    "Pierce Brown - Red Rising 02 Golden Son (v5.0)",
                    "Pierce Brown - [Red Rising 02] - Golden Son (ARC) (epub)",
                ],
            ),
            (
                "Andy Weir",
                "Project Hail Mary",
                &[
                    "Weir, Andy - Project Hail Mary",
                    "Project Hail Mary - Andy Weir;",
                    "Weir,.Andy.-.Project.Hail.Mary.(R)",
                    "Andy.Weir-Project.Hail.Mary.A.Novel.2021.Retail.EPUB.eBook-BitBook",
                ],
            ),
            (
                "James Clear",
                "Atomic Habits",
                &["Atomic Habits by James Clear"],
            ),
            (
                "Cixin Liu",
                "The Three-Body Problem",
                &[
                    "Cixin.Liu.-.The.Three.Body.Problem.2015.Retail.EPUB.eBook-BitBook [453e3698b]-xpost",
                ],
            ),
        ] {
            let book = Wanted {
                titles: vec![title.into()],
                creators: vec![creator.into()],
                first_year: None,
                ..dune()
            };
            for name in releases {
                let (release, _) = judge(&book, &candidate(name, None)).expect(name);
                assert!(
                    release.names_creator && !release.specifies_units(),
                    "{name}"
                );
            }
        }
    }

    #[test]
    fn posting_metadata_cannot_explain_a_different_title_or_another_part() {
        for name in [
            "Dune (UK).epub",
            "Dune (R).epub",
            "Dune repost",
            "Frank Herbert - Dune (Unknown) repost",
            "Frank Herbert - Dune The Messiah Edition.epub",
            "Frank Herbert - Dune The Illustrated Story.epub",
            "Frank Herbert - Dune The Illustrated (Edition).epub",
            "Frank Herbert - Dune Messiah 2.2023.Retail.EPUB.eBook-GROUP",
            "Frank Herbert - Dune The Cycle Part 2.2023.Retail.EPUB.eBook-GROUP",
            "Frank Herbert - Dune The Cycle #2.2023.Retail.EPUB.eBook-GROUP",
            "Frank Herbert - Dune The Cycle 1-3.2023.Retail.EPUB.eBook-GROUP",
            "Frank Herbert - Dune (Other 1) The Cycle 2.2023.Retail.EPUB.eBook-GROUP",
            "Dune by Frank Herbert The Cycle 2.2023.Retail.EPUB.eBook-GROUP",
            "Frank Herbert - Cycle 2 Dune (v5.0)",
            "Frank Herbert - Cycle 02 Dune (v5)",
            "Frank Herbert - Cycle 02 Dune (version5.0)",
            "Frank Herbert - 02 Dune",
            "Frank Herbert 02 Dune",
            "Frank Herbert - 2 Dune",
            "Frank Herbert - Dune, Messiah",
            "Frank Herbert - Dune, The",
            "Dune by Someone Else - Frank Herbert - Dune",
            "Dune Messiah by Frank Herbert - Frank Herbert - Dune",
            "Dune by Frank Herbert - Other Author - Dune",
            "Dune by Frank Herbert - Dune",
            "Dune by Frank Herbert - Frank Herbert - Cycle 01 - Dune Messiah",
            "Cycle [2]-Dune",
            "Other Title - Cycle [2]-Dune by Frank Herbert",
            "Cycle [2] Dune by Frank Herbert",
            "Cycle [1-3]-Dune by Frank Herbert",
            "Cycle [2] [EPUB]-Dune by Frank Herbert",
            "Cycle [2]-Dune by Frank Herbert (Part 2)",
            "Frank.Herbert.Dune.EPUB.eBook-GROUP [Messiah]-xpost",
            "Frank.Herbert.Dune.EPUB.eBook-GROUP [abcdefff]-xpost",
            "Frank.Herbert.Dune.EPUB.eBook-GROUP [1234abcdZ]-xpost",
            "Frank.Herbert.Dune.EPUB.eBook-GROUP [abcd123]-xpost",
            "Frank.Herbert.Dune.EPUB.eBook-GROUP [abcd1234567890123]-xpost",
            "Dune by Frank Herbert [123abcde]-xpost",
        ] {
            assert!(score(&dune(), name).is_err(), "{name}");
        }
        for (name, reason) in [
            (
                "Frank Herbert - [Cycle 02] - Dune (azw3) repost",
                Unreadable,
            ),
            ("Frank Herbert - Dune (UK) (German).epub", WrongLanguage),
            (
                "Frank Herbert - Dune.The.Cycle.1.1920.Retail.EPUB.eBook-GROUP",
                WrongYear,
            ),
            (
                "Frank Herbert - Dune.The.Cycle.1.2023.Retail.M4B.eBook-GROUP",
                Unreadable,
            ),
        ] {
            assert_eq!(score(&dune(), name), Err(reason), "{name}");
        }
    }

    #[test]
    fn alternative_documents_need_a_readable_format_for_this_family() {
        for name in [
            "Dune [epub, fb2]",
            "Dune [rtf, epub]",
            "Dune [mobi azw3 epub]",
        ] {
            assert_eq!(score(&dune(), name), Ok(100), "{name}");
        }
        assert_eq!(score(&dune(), "Dune [rtf, pdf]"), Ok(40));
        for name in [
            "Batman 001 [cbz, fb2]",
            "Batman 001 [rtf cbr]",
            "Batman 001 [cb7, cbz]",
        ] {
            assert!(score(&batman(2016, 1.), name).is_ok(), "{name}");
        }
        assert_eq!(
            score(&batman(2016, 1.), "Batman 001 (cbz).cb7"),
            Err(Unreadable)
        );
        for name in [
            "Dune [fb2 rtf]",
            "Dune [azw3 mobi]",
            "Dune [rtf cbz]",
            "Dune.epub.fb2",
            "Dune (epub).rtf",
            "Dune [epub mp3]",
            "Dune [epub flac]",
            "Dune [epub m4b]",
            "Dune (Audiobook).epub",
            "Dune (epub).par2.",
            "Dune [epub, fb2].txt",
        ] {
            assert_eq!(score(&dune(), name), Err(Unreadable), "{name}");
        }
        assert_eq!(score(&dune(), "Dune [epub fb2].exe"), Err(Executable));
        assert_eq!(score(&dune(), "Dune [epub fb2] (sample)"), Err(Sample));
        assert_eq!(score(&dune(), "Dune [epub fb2] (DRM)"), Err(Protected));
    }

    #[test]
    fn serial_listings_require_the_right_work_and_number() {
        let mut saga = wanted(
            FormatFamily::Comic,
            "Saga",
            2012,
            span(UnitKind::Issue, 63., 63.),
        );
        saga.publishers.push("Image Comics".into());
        let issue = "Image.Comics-Saga.No.63.2023.Retail.Comic";
        let release = judge(&saga, &candidate(issue, None)).unwrap().0;
        assert_eq!(release.issue.unwrap().start, 63.);
        assert_eq!(release.release_year, Some(2023));
        saga.unit.span = span(UnitKind::Issue, 1., 1.);
        assert_eq!(score(&saga, issue), Err(WrongUnit));
        let mut webtoon = wanted(
            FormatFamily::Webtoon,
            "Solo Leveling",
            2018,
            span(UnitKind::Volume, 1., 1.),
        );
        webtoon.publishers.push("Yen Press".into());
        assert!(score(&webtoon, "Yen.Press-Solo.Leveling.Vol.01.2021.Retail.Comic").is_ok());
        assert_eq!(
            score(
                &webtoon,
                "Yen.Press.Solo.Leveling.Ragnarok.Vol.01.2026.Retail.Comic.eBook-BitBook"
            ),
            Err(WrongTitle)
        );
        webtoon.titles = vec!["Lore Olympus".into()];
        assert_eq!(
            score(
                &webtoon,
                "Gods of Olympus 03 - A Message for Iris - Elda Lore (epub)"
            ),
            Err(WrongTitle)
        );
    }

    #[test]
    fn a_series_needs_a_separate_creator_exact_title_and_one_position() {
        let book = Wanted {
            creators: vec!["Fredrik Backman".into()],
            publishers: vec![
                "Simon & Schuster".into(),
                "Atria Books".into(),
                "Backman Books".into(),
            ],
            ..wanted(FormatFamily::Book, "Us Against You", 2017, Span::BOOK)
        };
        for name in [
            "Fredrik Backman - 02 - Us Against You.epub",
            "Fredrik Backman - Us Against You (Beartown 002).epub",
            "Fredrik Backman - Us Against You (Cycle V 2).epub",
            "Us Against You (Beartown, #2) by Fredrik Backman.epub",
            "Us Against You [Fredrik Backman] (Bjornstad 2.5) (Atria Books).epub",
            "Fredrik Backman - Us Against You (Beartown, Book 2) (Simon & Schuster) (Revised Edition).epub",
            "Us Against You (Simon & Schuster).epub",
        ] {
            assert!(score(&book, name).is_ok(), "{name}");
        }
        assert_eq!(
            score(
                &book,
                "Fredrik Backman - Summary of 02 - Us Against You.epub"
            ),
            Err(Sample)
        );
        for name in [
            "Beartown 02 - Us Against You.epub",
            "02 - Us Against You by Fredrik Backman.epub",
            "Us Against You (Beartown #2).epub",
            "Us Against You (Backman #2).epub",
            "Us Against You (Atria Books) (Beartown 02).epub",
            "Us Against You (Backman Books) (Beartown #2).epub",
            "Fredrik Backman - Beartown - Us Against You.epub",
            "Fredrik Backman Beartown 02 - Us Against You.epub",
            "Fredrik Backman - Beartown 02 Us Against You.epub",
            "Fredrik Backman - Book 02 - Us Against You.epub",
            "Fredrik Backman - The Winners - Beartown 02 - Us Against You.epub",
            "Fredrik Backman - Us Against You (Beartown 2) (Bjornstad 3).epub",
            "Fredrik Backman - Beartown 1-3 - Us Against You.epub",
            "Fredrik Backman - Beartown Trilogy 02 - Us Against You.epub",
            "Fredrik Backman - Us Against You (Other Books).epub",
            "Fredrik Backman - Us Against You (Atria Books Extra).epub",
        ] {
            assert_eq!(score(&book, name), Err(WrongTitle), "{name}");
        }
        for group in [
            "Part 2",
            "Book 2",
            "Vol 2",
            "Part Two",
            "Beartown 1-3",
            "Beartown 2 of 3",
            "Beartown 1 3",
            "Beartown Chapter 2",
            "Beartown Trilogy 2",
            "Beartown Omnibus 2",
            "Beartown Box Set 2",
            "Beartown Collection 2",
            "Beartown 2017",
            "Book Two 2",
            "Beartown #2017",
        ] {
            let name = format!("Fredrik Backman - Us Against You ({group}).epub");
            assert!(score(&book, &name).is_err(), "{name}");
        }
        assert_eq!(
            score(
                &book,
                "Fredrik Backman - Us Against You (Beartown #2) (Vol 2).epub"
            ),
            Err(WrongUnit)
        );
        let numbered_creator = Wanted {
            creators: vec!["Studio 54".into()],
            ..book.clone()
        };
        assert!(score(&numbered_creator, "Studio 54 - Us Against You.epub").is_ok());
        let subtitled = Wanted {
            titles: vec!["Us Against You: A Novel".into()],
            ..book
        };
        for name in [
            "Fredrik Backman - Us Against You (Beartown #2).epub",
            "Fredrik Backman - Beartown 02 - Us Against You.epub",
        ] {
            assert_eq!(score(&subtitled, name), Err(WrongTitle), "{name}");
        }
        assert_eq!(score(&dune(), "Dune Vol 2.epub"), Err(WrongUnit));
    }

    #[test]
    fn book_brackets_must_explain_every_word_even_with_a_creator() {
        for tag in [
            "Abridged",
            "Messiah",
            "EPUB Messiah",
            "Unknown",
            "Summary",
            "Frank Herbert Messiah",
        ] {
            for name in [
                format!("Frank Herbert - Dune [{tag}].epub"),
                format!("[{tag}] Frank Herbert - Dune.epub"),
                format!("Frank Herbert - Dune ({tag}).epub"),
                format!("Frank Herbert - Dune {{{tag}}}.epub"),
            ] {
                assert!(score(&dune(), &name).is_err(), "{name}");
            }
        }
        for name in [
            "Dune.epub",
            "Frank Herbert - Dune [EPUB].epub",
            "Dune (Unabridged).epub",
            "Dune [Frank Herbert].epub",
        ] {
            assert!(score(&dune(), name).is_ok(), "{name}");
        }
    }

    #[test]
    fn standalone_books_refuse_collections_without_numbers() {
        for tag in [
            "(3-in-1)",
            "[Omnibus]",
            "Omnibus",
            "(Box Set)",
            "Collection",
        ] {
            assert_eq!(
                score(&dune(), &format!("Dune {tag}.epub")),
                Err(WrongUnit),
                "{tag}"
            );
        }
        assert!(score(&dune(), "Dune.epub").is_ok());
    }

    #[test]
    fn grouped_contents_are_distinct_from_the_serial_number_and_dates() {
        for name in [
            "Berserk v01 [v04-v06] (Omnibus).cbz",
            "Berserk Omnibus v01 {Vol 4 to 6}.cbz",
            "Berserk [4..6].cbz",
        ] {
            assert!(score(&berserk(5.), name).is_ok(), "{name}");
            assert_eq!(score(&berserk(2.), name), Err(WrongUnit), "{name}");
        }
        assert_eq!(score(&berserk(2.), "Berserk [v1 & v3].cbz"), Err(WrongUnit));
        for name in ["Dune (1965-08-01).epub", "Dune [1965] {Unabridged}.epub"] {
            assert!(score(&dune(), name).is_ok(), "{name}");
        }
        for name in [
            "Dune 3-in-1 Edition.epub",
            "Dune [EPUB (1..3)].epub",
            "Dune [1 & 3].epub",
        ] {
            assert!(score(&dune(), name).is_err(), "{name}");
        }
    }

    #[test]
    fn structured_names_do_not_hide_other_books_or_collections() {
        assert_eq!(score(&dune(), "Summary of 1965 Dune.epub"), Err(Sample));
        for name in [
            "Dune (Messiah).epub",
            "Dune (Part Two).epub",
            "Dune (abridged).epub",
        ] {
            assert_eq!(score(&dune(), name), Err(WrongTitle), "{name}");
        }
        assert_eq!(score(&dune(), "Dune (unabridged).epub"), Ok(100));
        assert_eq!(score(&berserk(2.), "Berserk v02.epub"), Err(Unreadable));
        for tag in ["3-in-1 Edition", "2-in-1", "Deluxe Edition", "Omnibus"] {
            assert_eq!(
                score(&berserk(2.), &format!("Berserk ({tag}) Vol. 02.cbz")),
                Err(WrongUnit)
            );
        }
        let planetary = Wanted {
            titles: vec!["Planetary".into()],
            ..batman(1999, 27.)
        };
        assert_eq!(score(&planetary, "Planetary 027 (2009).cbz"), Ok(100));
        let dated = Wanted {
            issue_year: Some(2009),
            has_namesake: true,
            ..planetary
        };
        assert_eq!(score(&dated, "Planetary 027 (2009).cbz"), Ok(110));
        assert_eq!(score(&dated, "Planetary 027 (2008).cbz"), Err(Ambiguous));
    }

    #[test]
    fn books_prefer_epub_then_text_pdf_then_scans() {
        let second = Wanted {
            titles: vec!["Dune Messiah".into()],
            first_year: Some(1969),
            ..dune()
        };
        assert_eq!(
            score(&second, "Frank Herbert - Dune 02 - Dune Messiah.epub"),
            Ok(110)
        );
        let bare = Wanted {
            creators: vec![],
            first_year: None,
            ..dune()
        };
        assert_eq!(score(&bare, "Dune.epub"), Ok(100));
        assert_eq!(score(&bare, "Dune.pdf"), Ok(40));
        assert_eq!(score(&bare, "Dune (scan).pdf"), Ok(-20));
        assert_eq!(score(&bare, "Dune (OCR).pdf"), Ok(-20));
        assert_eq!(score(&bare, "Dune (retail).epub"), Ok(110));
        assert_eq!(score(&bare, "Dune"), Ok(10));
        assert_eq!(score(&bare, "Dune.cbz"), Err(Unreadable));
        assert_eq!(score(&bare, "Dune (pdf) (epub)"), Ok(100));
        assert_eq!(score(&dune(), "Frank Herbert - Dune.epub"), Ok(110));
        assert_eq!(score(&dune(), "Dune.epub"), Ok(100));
        assert_eq!(score(&dune(), "Dune (1965).epub"), Ok(110));
        assert_eq!(score(&dune(), "Dune (2010).epub"), Ok(100));
    }

    #[test]
    fn files_that_cannot_be_read_are_refused() {
        let refused = |name: &str| score(&dune(), name).unwrap_err();
        assert_eq!(refused("Dune.epub.exe"), Executable);
        assert_eq!(refused("Free Books.exe"), Executable);
        assert_eq!(refused("Dune.mobi"), Unreadable);
        assert_eq!(refused("Dune (Audiobook)"), Unreadable);
        assert_eq!(refused("Dune (DRM).epub"), Protected);
        assert_eq!(refused("Dune (sample).epub"), Sample);
        assert_eq!(refused("Emma.epub"), WrongTitle);
        assert_eq!(refused("Dune v02.epub"), WrongUnit);
        assert_eq!(refused("Dune c02.epub"), WrongUnit);
        assert_eq!(refused("Dune #2.epub"), WrongUnit);
        assert_eq!(refused("Dune 1-6.epub"), WrongUnit);
        assert_eq!(refused("Dune (1950).epub"), WrongYear);
        // What is in a plain archive is only known once it is here.
        assert_eq!(score(&dune(), "Dune (2010).zip"), Ok(10));
        assert_eq!(score(&batman(2016, 1.0), "Batman 001 (2016).cbr"), Ok(105));
        assert_eq!(
            score(&batman(2016, 1.0), "Batman 001 (2016).cb7"),
            Err(Unreadable)
        );
    }

    #[test]
    fn sizes_must_be_possible() {
        const GIB: u64 = 1 << 30;
        let sized =
            |wanted: &Wanted, name: &str, bytes| judge(wanted, &candidate(name, Some(bytes))).err();
        assert_eq!(sized(&dune(), "Dune.epub", 0), Some(Empty));
        assert_eq!(sized(&dune(), "Dune.epub", 1), None);
        assert_eq!(sized(&dune(), "Dune.epub", GIB), None);
        assert_eq!(sized(&dune(), "Dune.epub", GIB + 1), Some(TooLarge));
        assert_eq!(sized(&berserk(1.0), "Berserk v01.cbz", 4 * GIB), None);
        assert_eq!(
            sized(&berserk(1.0), "Berserk v01.cbz", 4 * GIB + 1),
            Some(TooLarge)
        );
        assert_eq!(sized(&berserk(1.0), "Berserk v01-v03.cbz", 12 * GIB), None);
        assert_eq!(
            sized(&berserk(1.0), "Berserk v01-v03.cbz", 12 * GIB + 1),
            Some(TooLarge)
        );
        let bonus = Wanted {
            unit: Collected {
                span: span(UnitKind::Chapter, 0.5, 0.5),
                contents: vec![],
            },
            ..berserk(1.0)
        };
        assert_eq!(sized(&bonus, "Berserk c0.5.cbz", GIB), None);
    }

    #[test]
    fn languages_must_match_when_they_are_named() {
        assert_eq!(score(&dune(), "Dune (German).epub"), Err(WrongLanguage));
        assert_eq!(score(&dune(), "Dune (EN FR).epub"), Ok(100));
        assert_eq!(
            score(&berserk(1.0), "Berserk v01 [raw].cbz"),
            Err(WrongLanguage)
        );
        for original in ["ja", "ko", "zh"] {
            let original = Wanted {
                language: Some(original.into()),
                ..berserk(1.0)
            };
            assert_eq!(score(&original, "Berserk v01 [raw].cbz"), Ok(115));
        }
        let any = Wanted {
            language: None,
            ..dune()
        };
        assert_eq!(score(&any, "Dune (German).epub"), Ok(100));
    }

    #[test]
    fn manga_prefers_clean_volumes() {
        let volume = |name: &str| score(&berserk(1.0), name);
        assert_eq!(volume("Berserk v01 (Digital) (HQ) (1920px).cbz"), Ok(160));
        assert_eq!(volume("Berserk v01.cbz"), Ok(115));
        assert_eq!(volume("Berserk v01 (1200px).cbz"), Ok(130));
        assert_eq!(volume("Berserk v01 (1199px).cbz"), Ok(85));
        assert_eq!(volume("Berserk v01 (scan).cbz"), Ok(95));
        assert_eq!(volume("Berserk v01 (webrip) (lq).cbz"), Err(Unreadable));
        assert_eq!(volume("Berserk v01.pdf"), Ok(45));
        assert_eq!(volume("Berserk v01.epub"), Err(Unreadable));
        assert_eq!(volume("Berserk v01"), Ok(75));
        assert_eq!(volume("Berserk (1989) v01.cbz"), Ok(125));
        assert_eq!(volume("Berserk (2003) v01.cbz"), Ok(115));
        assert_eq!(volume("Berserk v01 (1988).cbz"), Ok(115));
        assert_eq!(volume("Berserk v01 (1987).cbz"), Err(WrongYear));
        assert_eq!(volume("Berserk (1987) v01.cbz"), Err(WrongYear));
    }

    #[test]
    fn keep_the_exact_coverage_used_to_rank_the_release() {
        let wanted = berserk(2.);
        let release = parse_release("Berserk v01-v03.cbz");
        assert_eq!(
            coverage(&wanted, &release),
            Ok(Collected {
                span: span(UnitKind::Volume, 1., 3.),
                contents: vec![],
            })
        );
        assert_eq!(coverage(&berserk(4.), &release), Err(WrongUnit));
        let mut wanted = batman(2016, 3.);
        let volume = span(UnitKind::Volume, 1., 1.);
        let issues = span(UnitKind::Issue, 1., 6.);
        wanted.collections.push(Collection {
            kind: EditionKind::Tpb,
            number: 1.,
            holds: vec![volume, issues],
        });
        let trade = Collected {
            span: volume,
            contents: vec![issues],
        };
        assert_eq!(
            coverage(&wanted, &parse_release("Batman TPB 1.cbz")),
            Ok(trade.clone())
        );
        wanted.unit = trade.clone();
        assert_eq!(
            coverage(&wanted, &parse_release("Batman 001-006.cbz")),
            Ok(trade)
        );
    }

    #[test]
    fn an_omnibus_is_measured_by_what_it_holds() {
        assert_eq!(score(&berserk(2.0), "Berserk v01-v03.cbz"), Ok(105));
        assert_eq!(score(&berserk(1.0), "Berserk v01-v41.cbz"), Ok(65));
        assert_eq!(score(&berserk(4.0), "Berserk v01-v03.cbz"), Err(WrongUnit));
        assert_eq!(
            score(&berserk(2.0), "Berserk Deluxe Edition 1.cbz"),
            Ok(105)
        );
        assert_eq!(
            score(&berserk(2.0), "Berserk Deluxe Edition v01.cbz"),
            Ok(105)
        );
        // The second deluxe edition holds 4 to 6 and not volume 2.
        assert_eq!(
            score(&berserk(2.0), "Berserk Deluxe Edition v02.cbz"),
            Err(WrongUnit)
        );
        assert_eq!(
            score(&berserk(5.0), "Berserk Deluxe Edition v02.cbz"),
            Ok(105)
        );
        // Nobody knows what the ninth one holds unless it says so.
        assert_eq!(
            score(&berserk(9.0), "Berserk Deluxe Edition v09.cbz"),
            Err(WrongUnit)
        );
        assert_eq!(
            score(&berserk(9.0), "Berserk Deluxe Edition 3 (v07-v09).cbz"),
            Ok(105)
        );
        assert_eq!(score(&berserk(5.0), "Berserk v02.cbz"), Err(WrongUnit));
        let three = Wanted {
            unit: Collected {
                span: span(UnitKind::Volume, 1.0, 3.0),
                contents: vec![],
            },
            ..berserk(1.0)
        };
        assert_eq!(score(&three, "Berserk v01-v03.cbz"), Ok(115));
        assert_eq!(score(&three, "Berserk v01.cbz"), Err(WrongUnit));
    }

    #[test]
    fn chapters_and_volumes_are_not_mixed_up() {
        let chapter = |n: f64| Wanted {
            unit: Collected {
                span: span(UnitKind::Chapter, n, n),
                contents: vec![],
            },
            collections: vec![Collection {
                kind: EditionKind::Tankobon,
                number: 1.0,
                holds: vec![span(UnitKind::Chapter, 1.0, 8.0)],
            }],
            ..berserk(1.0)
        };
        assert_eq!(
            score(&chapter(5.0), "Berserk c005 (webrip).cbz"),
            Err(Unreadable)
        );
        assert_eq!(score(&chapter(5.0), "Berserk c005.cbz"), Ok(100));
        assert_eq!(score(&chapter(5.0), "Berserk 005.cbz"), Ok(115));
        assert_eq!(score(&chapter(5.0), "Berserk 05.cbz"), Ok(75));
        assert_eq!(score(&chapter(5.0), "Berserk v05.cbz"), Err(WrongUnit));
        assert_eq!(score(&chapter(5.0), "Berserk v01.cbz"), Ok(115));
        assert_eq!(score(&chapter(5.0), "Berserk Tankobon v01.cbz"), Ok(115));
        assert_eq!(
            score(&chapter(5.0), "Berserk Omnibus v01.cbz"),
            Err(WrongUnit)
        );
        assert_eq!(score(&chapter(10.5), "Berserk c10.5.cbz"), Ok(100));
        assert_eq!(score(&chapter(10.5), "Berserk c010-011.cbz"), Ok(95));
        assert_eq!(score(&chapter(10.5), "Berserk c010.cbz"), Err(WrongUnit));
        assert_eq!(score(&berserk(5.0), "Berserk 05.cbz"), Ok(75));
        assert_eq!(score(&berserk(5.0), "Berserk #05.cbz"), Ok(75));
        assert_eq!(score(&berserk(5.0), "Berserk 005.cbz"), Err(WrongUnit));
        assert_eq!(score(&berserk(5.0), "Berserk.cbz"), Err(WrongUnit));
        // Chapters of a volume are the volume only when all of them are there.
        let mut first = berserk(1.0);
        first.unit.contents = vec![span(UnitKind::Chapter, 1.0, 8.0)];
        assert_eq!(score(&first, "Berserk v01 c001-008.cbz"), Ok(100));
        assert_eq!(score(&first, "Berserk v01 c001-003.cbz"), Err(WrongUnit));
        assert_eq!(
            score(&berserk(1.0), "Berserk v01 c001-008.cbz"),
            Err(WrongUnit)
        );
    }

    #[test]
    fn webtoons_count_in_episodes_and_prefer_strips() {
        let episode = wanted(
            FormatFamily::Webtoon,
            "Tower of God",
            2010,
            span(UnitKind::Chapter, 12.0, 12.0),
        );
        assert_eq!(
            score(&episode, "Tower of God Ep. 12 (Webtoon).cbz"),
            Ok(125)
        );
        assert_eq!(score(&episode, "Tower of God 12.cbz"), Ok(100));
        assert_eq!(
            score(&episode, "Tower of God Ep. 12 (webrip).cbz"),
            Err(Unreadable)
        );
        assert_eq!(score(&episode, "Tower of God Ep. 13.cbz"), Err(WrongUnit));
        assert_eq!(score(&episode, "Tower of God v12.cbz"), Err(WrongUnit));
    }

    #[test]
    fn comics_that_know_their_panels_come_first() {
        let new = |name: &str| score(&batman(2016, 1.0), &format!("Batman 001 (2016) {name}"));
        assert_eq!(new("(Digital) (Guided View).cbz"), Ok(145));
        assert_eq!(new("(Guided View).cbz"), Ok(125));
        assert_eq!(new("(c2c) (ACBF).cbz"), Ok(90));
        assert_eq!(new("(Digital-HD) (1920px).cbz"), Ok(155));
        assert_eq!(new("(ComiXology).cbz"), Ok(130));
        assert_eq!(new("(PaperScan) (HD) (1920px).cbz"), Ok(115));
        assert_eq!(new("(PaperScan).cbz"), Ok(90));
        // A poor copy is not saved by it, and one Readwan cannot open is still refused.
        assert_eq!(new("(lq) (Guided View).cbz"), Ok(70));
        assert_eq!(new("(Guided View).cbr"), Ok(120));
        assert_eq!(new("(Guided View).cb7"), Err(Unreadable));
        assert_eq!(
            score(&batman(2016, 1.0), "Batman 001.acbf"),
            Err(Unreadable)
        );
        // It is about comics. Manga and webtoons are ranked as before.
        assert_eq!(
            score(&berserk(1.0), "Berserk v01 (Guided View).cbz"),
            Ok(115)
        );
    }

    #[test]
    fn uncredited_scene_imprints_require_the_whole_title_and_serial_unit() {
        for (title, volume, listing) in [
            ("Vinland Saga", 15., "Kodansha-Vinland.Saga.Vol.15"),
            (
                "Vinland Saga",
                15.,
                "Kodansha-Vinland.Saga.Vol.15.2026.HYBRID.MANGA",
            ),
            (
                "One Piece",
                113.,
                "VIZ.Media-One.Piece.Vol.113.2026.HYBRID.MANGA",
            ),
            (
                "Berserk",
                41.,
                "Dark.Horse-Berserk.Vol.41.2022.Hybrid.Comic.eBook-BitBook",
            ),
            (
                "Solo Leveling",
                12.,
                "Yen.Press-Solo.Leveling.Vol.12.Comic.2025.Retail.Comic",
            ),
            (
                "Solo Leveling",
                14.,
                "Yen.Press-Solo.Leveling.Vol.14.Comic.Side.Stories.1.2025.Retail.Comic",
            ),
            (
                "Saga",
                11.,
                "Image Comics-Saga [2012]-Saga Vol 11-12 [61-72]",
            ),
        ] {
            let request = wanted(
                FormatFamily::Manga,
                title,
                1980,
                span(UnitKind::Volume, volume, volume),
            );
            let (parsed, _) = judge(&request, &candidate(listing, None)).expect(listing);
            assert_eq!(parsed.volume.unwrap().start, volume);
            assert!(parsed.bare.is_none(), "{listing}");
            assert!(!parsed.names_creator);
        }
        let request = wanted(
            FormatFamily::Webtoon,
            "Solo Leveling",
            2018,
            span(UnitKind::Volume, 2., 2.),
        );
        for listing in [
            "Solo.Leveling.Ragnarok.Vol.02",
            "Yen.Press-Solo.Leveling.Ragnarok.Vol.02.comic.2026.Retail.Comic",
            "Solo.Leveling.Ragnarok-Solo.Leveling.Vol.02.Retail.Comic",
            "Other.Vol.01-Solo.Leveling.Vol.02.Retail.Comic",
            "Solo.Leveling.Vol.02.2024.ANiME.DUAL.COMPLETE.BLURAY-iFPD",
            "Solo.Leveling.Vol.02 (BD 1080p)",
            "Solo.Leveling.Vol.02.S01E01",
            "Solo.Leveling.Vol.02.FLAC",
            "Solo.Leveling.Vol.02.Audiobook",
            "Solo.Leveling.Vol.02.vol00+01",
            "Solo.Leveling.Vol.02.par2",
        ] {
            assert!(score(&request, listing).is_err(), "{listing}");
        }
        assert!(
            score(
                &berserk(1.),
                "Dark.Horse-Berserker.Unbound.Vol.01.2020.Hybrid.Comic.eBook-BitBook"
            )
            .is_err()
        );
        let bat = wanted(
            FormatFamily::Comic,
            "Absolute Batman",
            2024,
            span(UnitKind::Issue, 1., 1.),
        );
        assert!(score(&bat, "Absolute Batman-Beyond Ark M 001 [2027] [Digital]").is_err());
        assert!(score(&bat, "Absolute Batman 001 [2024] [Webrip]").is_err());
    }

    #[test]
    fn a_publisher_prefix_requires_a_matching_catalogue_credit() {
        let mut saga = wanted(
            FormatFamily::Comic,
            "Saga",
            2012,
            span(UnitKind::Issue, 1., 1.),
        );
        for (publisher, name) in [
            ("Image", "Image-Saga 001"),
            ("Vertical", "Vertical Saga 001"),
        ] {
            let hit = candidate(name, None);
            saga.publishers.clear();
            assert_eq!(judge(&saga, &hit), Err(WrongTitle));
            saga.publishers.push("Other".into());
            assert_eq!(judge(&saga, &hit), Err(WrongTitle));
            saga.publishers.push(publisher.into());
            assert!(judge(&saga, &hit).is_ok());
        }
    }

    #[test]
    fn comic_indexer_names_identify_the_requested_unit() {
        use UnitKind::{Issue, Volume};
        let batman = "Absolute Batman";
        for (title, first, kind, n, year, publisher, name) in [
            (
                batman,
                2025,
                Volume,
                1.,
                2025,
                None,
                "Absolute Batman v01-The Zoo [2025] [digital] [Son of Ultron-Empire]",
            ),
            (
                batman,
                2025,
                Volume,
                2.,
                2026,
                Some("DC Comics"),
                "DC.Comics-Absolute.Batman.Vol.02.Abomination.2026.HYBRID.COMIC",
            ),
            (
                batman,
                2025,
                Volume,
                3.,
                2026,
                Some("DC Comics"),
                "DC.Comics-Absolute.Batman.Vol.03.Devils.Workshop.2026.HYBRID.COMIC",
            ),
            (
                batman,
                2025,
                Volume,
                3.,
                2026,
                None,
                "Absolute Batman v03 [2026] [Collection] [DC] [Digital] [LeDuch-DCP]",
            ),
            (
                batman,
                2024,
                Issue,
                25.,
                2026,
                None,
                "Absolute Batman 025 [2026] [Digital] [Shan-Empire]",
            ),
            (
                "Ultimate Spider-Man",
                2001,
                Volume,
                13.,
                2019,
                Some("Marvel"),
                "Marvel-Ultimate.Spider-Man.Vol.13.Hobgoblin.2019.HYBRID.COMIC.eBook-21A1",
            ),
            (
                "Ultimate Comics Spider-Man",
                2012,
                Volume,
                4.,
                2012,
                None,
                "Ultimate Comics Spider-Man Vol. 4 - Death Of Spider-Man (2012) (Digital TPB) (Zone-Empire)",
            ),
        ] {
            let mut wanted = wanted(FormatFamily::Comic, title, first, span(kind, n, n));
            wanted.publishers.extend(publisher.map(str::to_owned));
            let names = Names {
                titles: wanted.titles.clone(),
                publishers: wanted.publishers.clone(),
                ..Names::default()
            };
            let parsed = read_as(name, &names).expect(name);
            assert_eq!(parsed.title, title.to_lowercase().replace('-', " "));
            assert_eq!(parsed.release_year, Some(year), "{name}");
            let number = if kind == Volume {
                parsed.volume
            } else {
                parsed.bare
            };
            assert_eq!(number.unwrap().start, n, "{name}");
            assert_eq!(
                judge(&wanted, &candidate(name, None)).expect(name).0,
                parsed
            );
        }
    }

    #[test]
    fn only_collected_comics_allow_two_years_before_publication() {
        let mut trade = wanted(
            FormatFamily::Comic,
            "Absolute Batman",
            2025,
            span(UnitKind::Volume, 1., 1.),
        );
        trade.publishers.push("DC Comics".into());
        for (name, result) in [
            ("Absolute Batman (2024) Vol. 1 - The Zoo (2025)", Ok(70)),
            ("Absolute Batman (2023) v01.cbz", Ok(100)),
            ("Absolute Batman v01 (2023).cbz", Ok(100)),
            ("Absolute Batman (2022) v01.cbz", Err(WrongYear)),
            ("Absolute Batman v01 (2022).cbz", Err(WrongYear)),
            ("Absolute Batman (2026) v01.cbz", Err(WrongYear)),
            ("DC.Comics-Absolute.Batman.Vol.02.cbz", Err(WrongUnit)),
            ("DC.Comics-Absolute.Superman.Vol.01.cbz", Err(WrongTitle)),
            ("DC.Comics-Absolute.Batman.Vol.01.cbr", Ok(95)),
            ("DC.Comics-Absolute.Batman.Vol.01.cb7", Err(Unreadable)),
            ("DC.Comics-Absolute.Batman.Vol.01.cbz.exe", Err(Executable)),
        ] {
            assert_eq!(
                judge(&trade, &candidate(name, None)).map(|(_, score)| score),
                result,
                "{name}"
            );
        }
        assert_eq!(
            score(&batman(2016, 1.), "Batman (1940) 001"),
            Err(WrongYear)
        );
        assert_eq!(
            score(&batman(2016, 1.), "Batman (2015) 001"),
            Err(WrongYear)
        );
    }

    #[test]
    fn comics_of_one_name_are_told_apart() {
        let (old, new) = (batman(1940, 1.0), batman(2016, 1.0));
        assert_eq!(
            score(&new, "Batman 001 (2016) (webrip).cbz"),
            Err(Unreadable)
        );
        assert_eq!(score(&new, "Batman 001 (2016) (Digital).cbz"), Ok(130));
        assert_eq!(
            score(&old, "Batman 001 (2016) (Digital).cbz"),
            Err(WrongYear)
        );
        assert_eq!(score(&old, "Batman 001 (1940) (c2c).cbz"), Ok(90));
        assert_eq!(score(&new, "Batman 001 (1940) (c2c).cbz"), Err(WrongYear));
        assert_eq!(score(&new, "Batman (2016) 001.cbz"), Ok(110));
        assert_eq!(score(&new, "Batman (2011) 001.cbz"), Err(WrongYear));
        assert_eq!(score(&new, "Batman (2017) 001.cbz"), Err(WrongYear));
        assert_eq!(score(&new, "Batman 001 (2015).cbz"), Err(WrongYear));
        assert_eq!(score(&new, "Batman 001 (2017).cbz"), Ok(110));
        assert_eq!(score(&new, "Batman 001 (2018).cbz"), Err(WrongYear));
        // A cover year alone cannot identify a later issue's run.
        for year in [2018, 2025, 2026] {
            assert_eq!(
                score(&batman(2016, 50.), &format!("Batman 050 ({year}).cbz")),
                Ok(100)
            );
        }
        // No year at all proves nothing. That is only a problem when there are two of them.
        assert_eq!(score(&new, "Batman 001.cbz"), Ok(100));
        let namesake = Wanted {
            has_namesake: true,
            ..batman(2016, 1.0)
        };
        assert_eq!(score(&namesake, "Batman 001.cbz"), Err(Ambiguous));
        assert_eq!(score(&namesake, "Batman 001 (2016).cbz"), Ok(110));
        let third = Wanted {
            series_volume: Some(3),
            first_year: None,
            ..namesake
        };
        assert_eq!(score(&third, "Batman v3 001.cbz"), Ok(110));
        assert_eq!(score(&third, "Batman v2 001.cbz"), Err(WrongSeries));
        assert_eq!(score(&third, "Batman 001.cbz"), Err(Ambiguous));
    }

    #[test]
    fn disallow_incomplete_releases_without_penalizing_titles() {
        for word in [
            "Sample",
            "Preview",
            "Excerpt",
            "Summary",
            "Study Guide",
            "CliffsNotes",
            "Ashcan",
            "Solicitation",
            "Audiobook",
            "MP3",
            "M4B",
        ] {
            assert!(
                score(&dune(), &format!("Dune ({word}).epub")).is_err(),
                "{word}"
            );
            let book = wanted(
                FormatFamily::Book,
                &format!("The {word} Book"),
                2020,
                Span::BOOK,
            );
            assert!(
                score(&book, &format!("The {word} Book.epub")).is_err()
                    == matches!(word, "Audiobook" | "MP3" | "M4B"),
                "{word}"
            );
        }
    }

    // Golden 082, 083, 084 and 088.
    #[test]
    fn explicit_comic_bindings_are_not_interchangeable() {
        use EditionKind::{Hardcover, Issue, Omnibus, Tpb};
        for binding in [Tpb, Hardcover, Omnibus, Issue] {
            let unit = if binding == Issue {
                UnitKind::Issue
            } else {
                UnitKind::Volume
            };
            let mut request = wanted(
                FormatFamily::Comic,
                "The Salt Road",
                2016,
                span(unit, 1., 1.),
            );
            request.binding = Some(binding);
            request.unit.contents = vec![span(UnitKind::Issue, 1., 1.)];
            for (kind, name) in [
                (Tpb, "TPB 01"),
                (Tpb, "Trade Paperback 01"),
                (Hardcover, "HC 01"),
                (Omnibus, "Omnibus Vol. 01"),
                (Omnibus, "Omnibus 01"),
                (Issue, "#01"),
            ] {
                let release = format!("The Salt Road {name} (2016)");
                let result = score(&request, &release);
                if binding == kind {
                    assert!(result.is_ok(), "{release} {result:?}");
                } else {
                    assert_eq!(result, Err(WrongUnit), "{binding:?} {release}");
                }
            }
            assert_eq!(
                score(&request, "The Salt Road Omnibus Vol. 02 (2016)"),
                Err(WrongUnit)
            );
        }
    }

    #[test]
    fn trade_paperbacks_hold_their_issues() {
        let collection = |kind, to| Collection {
            kind,
            number: 1.0,
            holds: vec![span(UnitKind::Issue, 1.0, to)],
        };
        let issue = |n: f64| Wanted {
            collections: vec![
                collection(EditionKind::Hardcover, 15.0),
                collection(EditionKind::Tpb, 6.0),
            ],
            ..batman(2016, n)
        };
        assert_eq!(
            score(&issue(6.0), "Batman v01 - I Am Gotham (TPB).cbz"),
            Ok(100)
        );
        assert_eq!(score(&issue(6.0), "Batman TPB 1.cbz"), Ok(100));
        assert_eq!(score(&issue(6.0), "Batman v01.cbz"), Ok(100));
        assert_eq!(score(&issue(7.0), "Batman v01.cbz"), Err(WrongUnit));
        assert_eq!(score(&issue(7.0), "Batman v01 (HC).cbz"), Ok(100));
        assert_eq!(score(&issue(7.0), "Batman v02 (HC).cbz"), Err(WrongUnit));
        assert_eq!(score(&issue(2.0), "Batman TPB #1-6.cbz"), Ok(75));
        assert_eq!(score(&issue(2.0), "Batman TPB 1-6.cbz"), Ok(75));
        assert_eq!(score(&issue(2.0), "Batman.cbz"), Err(WrongUnit));
        assert_eq!(score(&issue(1.0), "Batman #1 TPB.cbz"), Ok(100));
        let all = Wanted {
            unit: Collected {
                span: span(UnitKind::Volume, 1.0, 1.0),
                contents: vec![],
            },
            ..issue(1.0)
        };
        assert_eq!(score(&all, "Batman v01 (TPB) (2017).cbz"), Ok(100));
        assert_eq!(score(&all, "Batman v01 (TPB) (2016).cbz"), Ok(110));
        assert_eq!(score(&all, "Batman v01 (TPB) (2015).cbz"), Ok(100));
        let namesake = Wanted {
            has_namesake: true,
            first_year: Some(1940),
            ..all
        };
        assert_eq!(
            score(&namesake, "Batman v01 (TPB) (2017).cbz"),
            Err(Ambiguous)
        );
    }

    #[test]
    fn ranking_does_not_depend_on_the_order_things_arrive_in() {
        let named = |name: &str, id: &str| Candidate {
            categories: vec![],
            id: id.into(),
            name: name.into(),
            bytes: None,
        };
        let mut candidates = vec![
            named("Dune.pdf", "1"),
            named("Dune.epub", "3"),
            named("Dune (Retail).epub", "4"),
            named("Dune.epub", "2"),
            named("Emma.epub", "5"),
            named("DUNE.epub", "6"),
        ];
        let ids = |candidates: Vec<Candidate>| {
            rank(&dune(), candidates)
                .into_iter()
                .map(|r| r.candidate.id)
                .collect::<Vec<_>>()
                .concat()
        };
        for _ in 0..candidates.len() {
            candidates.rotate_left(1);
            assert_eq!(ids(candidates.clone()), "46231");
        }
        let best = rank(&dune(), candidates).remove(0);
        assert_eq!((best.score, best.release.title.as_str()), (110, "dune"));
    }

    #[test]
    fn refusals_read_as_sentences() {
        assert_eq!(WrongTitle.to_string(), "it has another title");
        assert_eq!(serde_json::to_value(WrongTitle).unwrap(), "wrong_title");
    }

    #[test]
    fn english_manga_and_webtoon_volumes_match_despite_print_year_and_publisher_prefix() {
        let mut berserk_v1 = berserk(1.0);
        berserk_v1.has_namesake = true;
        for name in [
            "Berserk.v01.2003.Digital.danke-Empire",
            "Berserk v01 (2003) (Digital) (danke-Empire)",
        ] {
            assert!(
                score(&berserk_v1, name).is_ok(),
                "{name} -> {:?}",
                score(&berserk_v1, name)
            );
        }

        let mut solo_v1 = wanted(
            FormatFamily::Webtoon,
            "Solo Leveling",
            2018,
            span(UnitKind::Volume, 1.0, 1.0),
        );
        solo_v1.creators = vec!["Chugong".into()];
        solo_v1.has_namesake = true;
        solo_v1.publishers.push("Yen Press".into());
        for name in [
            "Yen.Press-Solo.Leveling.Vol.01.2021.Retail.Comic",
            "Yen.Press.-.Solo.Leveling.Vol.01.2021.Retail.Comic.eBook-BitBook-xpost",
            "Solo Leveling Vol.01 (Digital)(AkaHummingBird)",
            "Solo Leveling v01-07 (2021-2023) (Digital) (LuCaZ)",
        ] {
            assert!(
                judge(&solo_v1, &candidate(name, None)).is_ok(),
                "{name} -> {:?}",
                judge(&solo_v1, &candidate(name, None))
            );
        }
    }
}
