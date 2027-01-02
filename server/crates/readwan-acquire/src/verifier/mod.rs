//! Bounded pre-import inspection and per-job staging.
mod rules;
pub use rules::{Format, drm};

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum Failure {
    #[error("the file format does not match the request")]
    Mismatch,
    #[error("the file contains an executable")]
    Executable,
    #[error("unknown or empty file")]
    Unknown,
    #[error("the archive is corrupt or has an inconsistent directory")]
    Archive,
    #[error("the archive is encrypted or uses an unsupported entry type")]
    Protected,
    #[error("unsafe archive path")]
    Unsafe,
    #[error("archive exceeds the expansion or entry limit")]
    Bomb,
    #[error("the archive contains another archive")]
    Nested,
    #[error("no readable comic pages")]
    NoPages,
    #[error("a comic page is corrupt or too large to decode")]
    Image,
    #[error("the EPUB contains encryption or rights metadata")]
    Drm,
    #[error("the EPUB container, package or reading order is invalid")]
    Package,
    #[error("the PDF is encrypted")]
    EncryptedPdf,
    #[error("the PDF is empty or corrupt")]
    Pdf,
}

/// Only verified files produce display metadata. The optional cover is a
/// rendered PNG thumbnail, never markup, a remote address or a file path.
#[derive(Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct BookDetails {
    pub title: String,
    pub author: Option<String>,
    #[sqlx(skip)]
    pub quality: crate::rules::quality::Quality,
    #[sqlx(skip)]
    pub language: Option<String>,
    #[sqlx(skip)]
    pub series: Option<String>,
    #[sqlx(skip)]
    pub number: Option<String>,
    pub cover_png: Option<Vec<u8>>,
}

impl BookDetails {
    /// During staging there is no filename fallback. A ComicInfo title can be an issue subtitle.
    pub(crate) fn conflicts(
        &self,
        format: Format,
        wanted: &crate::rules::scoring::Wanted,
        coverage: &crate::rules::containment::Collected,
    ) -> bool {
        use crate::rules::{
            release::without_series_position,
            title::{key, same_person, words},
        };
        let standalone_book = wanted.standalone
            && wanted.family == crate::types::FormatFamily::Book
            && matches!(format, Format::Epub | Format::Pdf);
        // A series position cannot number a standalone book. ComicInfo numbers,
        // including those on one-shots, still describe coverage.
        if !standalone_book
            && let Some(n) = self
                .number
                .as_deref()
                .and_then(|n| n.trim_start_matches('#').parse::<f64>().ok())
            && !coverage.span.has(coverage.span.kind(), n)
        {
            return true;
        }

        let credit = self
            .author
            .as_deref()
            .filter(|a| !a.is_empty() && !wanted.creators.is_empty());
        if let Some(author) = credit {
            let names = words(author);
            if !wanted.creators.iter().any(|creator| {
                let known = words(creator);
                !known.is_empty()
                    && names
                        .windows(known.len())
                        .any(|part| same_person(part, &known))
            }) {
                return true;
            }
        }

        let title = if format == Format::Cbz {
            self.series.as_deref()
        } else {
            Some(self.title.as_str())
        };
        let Some(title) = title.filter(|t| !t.is_empty() && *t != "Untitled") else {
            return false;
        };
        let found = key(title);
        if wanted
            .titles
            .iter()
            .chain(&wanted.edition_title)
            .any(|t| key(t) == found)
        {
            return false;
        }
        if !standalone_book {
            return true;
        }

        // Only a matching embedded author can corroborate a free-form subtitle.
        // A numbered series label already has a distinct, bounded grammar.
        let matches_title = |main: &str| {
            let main = key(main);
            !main.is_empty() && wanted.titles.iter().any(|t| key(t) == main)
        };
        let subtitle = credit.is_some()
            && title
                .split_once(':')
                .is_some_and(|(main, _)| matches_title(main));
        !subtitle && !without_series_position(title).is_some_and(matches_title)
    }
}

impl std::fmt::Debug for BookDetails {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BookDetails")
            .field("has_cover", &self.cover_png.is_some())
            .finish_non_exhaustive()
    }
}

pub mod cbr;
mod cover;
mod inspect;
mod jpeg;
mod opf;
mod stage;
mod title_page;
pub use inspect::{inspect, inspect_book, local_epub, pdf_cover, pdf_embedded_title};
pub use stage::{Outcome, Stage};

/// Only the two standard EPUB font obfuscation methods are readable.
pub fn is_protected(xml: &str) -> bool {
    let Ok(doc) = roxmltree::Document::parse_with_options(
        xml,
        roxmltree::ParsingOptions {
            nodes_limit: 50000,
            ..Default::default()
        },
    ) else {
        return true;
    };
    doc.root_element().tag_name().name() != "encryption"
        || doc
            .descendants()
            .filter(|n| n.tag_name().name() == "EncryptedData")
            .any(|data| {
                let references = data
                    .descendants()
                    .filter(|n| n.tag_name().name() == "CipherReference")
                    .count();
                let mut methods = data
                    .children()
                    .filter(|n| n.tag_name().name() == "EncryptionMethod");
                references != 1
                    || !matches!(
                        methods.next().and_then(|m| m.attribute("Algorithm")),
                        Some(
                            "http://www.idpf.org/2008/embedding" | "http://ns.adobe.com/pdf/enc#RC"
                        )
                    )
                    || methods.next().is_some()
                    || data.descendants().any(|n| match n.tag_name().name() {
                        "CipherReference" => n.attribute("URI").is_none_or(|uri| {
                            !matches!(
                                uri.rsplit('.')
                                    .next()
                                    .unwrap_or("")
                                    .to_ascii_lowercase()
                                    .as_str(),
                                "otf" | "ttf" | "woff" | "woff2" | "ttc"
                            )
                        }),
                        "Transform" | "CipherValue" => true,
                        _ => false,
                    })
            })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        rules::{
            containment::{Collected, Span},
            scoring::Wanted,
        },
        types::{FormatFamily, UnitKind},
    };

    fn request(title: &str, author: &str) -> Wanted {
        Wanted {
            family: FormatFamily::Book,
            binding: None,
            titles: vec![title.into()],
            publishers: vec![],
            edition_title: None,
            creators: vec![author.into()],
            first_year: None,
            issue_year: None,
            series_volume: None,
            has_namesake: false,
            standalone: true,
            unit: Collected {
                span: Span::BOOK,
                contents: vec![],
            },
            collections: vec![],
            language: None,
        }
    }

    fn embedded(title: &str, author: Option<&str>) -> BookDetails {
        BookDetails {
            title: title.into(),
            author: author.map(str::to_owned),
            quality: Default::default(),
            language: None,
            series: None,
            number: None,
            cover_png: None,
        }
    }

    #[test]
    fn embedded_subtitles_require_a_matching_author_and_full_main_title() {
        for (title, creator, subtitle) in [
            ("Us Against You", "Fredrik Backman", "A Novel"),
            (
                "Atomic Habits",
                "James Clear",
                "An Easy & Proven Way to Build Good Habits & Break Bad Ones",
            ),
            (
                "Words of Radiance",
                "Brandon Sanderson",
                "Book Two of the Stormlight Archive",
            ),
        ] {
            let mut wanted = request(title, creator);
            let full = format!("{title}: {subtitle}");
            for format in [Format::Epub, Format::Pdf] {
                for (author, conflict) in [
                    (Some(creator), false),
                    (None, true),
                    (Some(""), true),
                    (Some("Other Writer"), true),
                ] {
                    assert_eq!(
                        embedded(&full, author).conflicts(format, &wanted, &wanted.unit),
                        conflict,
                        "{format:?} {full} {author:?}"
                    );
                }
                assert!(embedded(title, Some("Other Writer")).conflicts(
                    format,
                    &wanted,
                    &wanted.unit
                ));
            }
            wanted.creators.clear();
            assert!(embedded(&full, Some(creator)).conflicts(Format::Epub, &wanted, &wanted.unit));
            assert!(!embedded(title, Some(creator)).conflicts(Format::Epub, &wanted, &wanted.unit));
            wanted.creators.push(String::new());
            assert!(embedded(&full, Some(creator)).conflicts(Format::Epub, &wanted, &wanted.unit));
        }
        let mut wanted = request("Dune", "Frank Herbert");
        wanted.edition_title = Some("Alternate Edition".into());
        for (title, conflict) in [
            ("Dune", false),
            ("Alternate Edition", false),
            ("Untitled", false),
            ("", false),
            ("Dune: Subtitle", false),
            ("Dune Messiah", true),
            ("Dune Messiah: Subtitle", true),
            ("Summary of Dune", true),
            (": Another Title", true),
            ("Alternate Edition: Other", true),
            ("Dune (Messiah)", true),
            ("Dune (Part Two)", true),
            ("Dune (abridged)", true),
            ("Dune (Part 2)", true),
            ("Dune (Book 2)", true),
            ("Dune (Vol 2)", true),
            ("Dune (Cycle 1-3)", true),
            ("Dune (Cycle 2) extra", true),
            ("Dune ((Cycle 2)", true),
            ("Dune (Cycle [2])", true),
        ] {
            let details = embedded(title, Some("Herbert, Frank"));
            assert_eq!(
                details.conflicts(Format::Epub, &wanted, &wanted.unit),
                conflict,
                "{title}"
            );
        }
    }

    #[test]
    fn series_metadata_never_renumbers_a_book_or_overrides_an_author() {
        let wanted = request("Us Against You", "Fredrik Backman");
        for title in [
            "Us Against You",
            "Us Against You (Beartown #2)",
            "Us Against You (Beartown, Book 2)",
            "Us Against You (Beartown 2.5)",
        ] {
            let mut details = embedded(title, None);
            details.number = Some("2".into());
            for format in [Format::Epub, Format::Pdf] {
                assert!(!details.conflicts(format, &wanted, &wanted.unit), "{title}");
            }
            details.author = Some("Other Writer".into());
            assert!(details.conflicts(Format::Epub, &wanted, &wanted.unit));
        }
        for title in [
            "Beartown",
            "The Winners (Beartown #3)",
            "Us Against You (Beartown 02) (Cycle 2)",
        ] {
            assert!(embedded(title, Some("Fredrik Backman")).conflicts(
                Format::Epub,
                &wanted,
                &wanted.unit
            ));
        }
    }

    #[test]
    fn serial_pdfs_and_comic_info_still_require_the_right_series_and_coverage() {
        let mut wanted = request("Harbour", "Ada");
        wanted.family = FormatFamily::Comic;
        wanted.unit.span = Span::one(UnitKind::Issue, 1.).unwrap();
        let mut details = embedded("Harbour: Another Title", Some("Ada"));
        details.series = Some("Harbour".into());
        assert!(details.conflicts(Format::Pdf, &wanted, &wanted.unit));
        assert!(!details.conflicts(Format::Cbz, &wanted, &wanted.unit));
        details.series = Some("Harbour (Cycle 2)".into());
        assert!(details.conflicts(Format::Cbz, &wanted, &wanted.unit));
        details.series = None;
        details.title = "Harbour".into();
        for format in [Format::Pdf, Format::Cbz] {
            for (number, conflict) in [("#1", false), ("#2", true)] {
                details.number = Some(number.into());
                assert_eq!(details.conflicts(format, &wanted, &wanted.unit), conflict);
            }
        }
        wanted.standalone = false;
        wanted.family = FormatFamily::Book;
        assert!(details.conflicts(Format::Pdf, &wanted, &wanted.unit));
    }
}
