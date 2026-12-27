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

mod inspect;
mod stage;
pub use inspect::inspect;
pub use stage::{Outcome, Stage};
