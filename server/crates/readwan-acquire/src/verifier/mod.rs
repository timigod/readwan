//! Bounded pre-import inspection and per-job staging.
mod rules;
pub use rules::Format;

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
    pub cover_png: Option<Vec<u8>>,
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
pub use inspect::{inspect, inspect_book, local_epub};
pub use stage::{Outcome, Stage};
