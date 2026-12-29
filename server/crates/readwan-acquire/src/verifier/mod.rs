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
        use crate::rules::title::{key, same_person, words};
        let title = if format == Format::Cbz {
            self.series.as_deref()
        } else {
            Some(self.title.as_str())
        };
        if let Some(title) = title.filter(|t| !t.is_empty() && *t != "Untitled") {
            let found = key(title);
            if !wanted
                .titles
                .iter()
                .chain(&wanted.edition_title)
                .any(|t| key(t) == found)
            {
                return true;
            }
        }
        if let Some(n) = self
            .number
            .as_deref()
            .and_then(|n| n.trim_start_matches('#').parse::<f64>().ok())
            && !coverage.span.has(coverage.span.kind(), n)
        {
            return true;
        }
        if let Some(author) = self.author.as_deref().filter(|a| !a.is_empty())
            && !wanted.creators.is_empty()
        {
            let names = words(author);
            return !wanted.creators.iter().any(|creator| {
                let known = words(creator);
                !known.is_empty()
                    && names
                        .windows(known.len())
                        .any(|part| same_person(part, &known))
            });
        }
        false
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
