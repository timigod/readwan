//! Archive indexing, page image facts and the library store.
//!
//! An archive is read once at import. After that a page is a byte range in the original file:
//! stored entries are sent as they are, deflated entries go through a bounded decoder, and the
//! archive is never unpacked to disk.

pub mod acbf;
pub mod book_info;
pub mod comic_info;
pub mod import;
pub mod page_image;
pub mod seam;
pub mod serve;
pub mod store;
pub mod zip_index;

pub use import::{ImportOptions, ImportOutcome, analyse_archive, import_file};
pub use serve::{PageLocation, PageReader};
pub use store::Store;
pub use zip_index::{ArchiveLimits, CompressionMethod, ZipIndex, index_zip};

use std::io;

#[derive(Debug, thiserror::Error)]
pub enum ArchiveError {
    #[error("could not read the archive: {0}")]
    Io(#[from] io::Error),
    #[error("not a usable ZIP archive: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("more than {limit} entries")]
    TooManyEntries { limit: usize },
    #[error("expands past the {limit}-byte limit")]
    TooLarge { limit: u64 },
    #[error("{name:?} is compressed more than {limit} to 1")]
    CompressionRatio { name: String, limit: u64 },
    #[error("unsafe entry path {name:?}")]
    UnsafePath { name: String },
    #[error("entries share the same bytes or point outside the archive body")]
    OverlappingEntries,
    #[error("the entry list is inconsistent or repeats a name")]
    AmbiguousDirectory,
    #[error("{name:?} is encrypted, a link, or uses an unsupported compression method")]
    UnsupportedEntry { name: String },
    #[error("{name:?} does not match its recorded size or checksum")]
    CorruptEntry { name: String },
    #[error("{name:?} is not a readable image")]
    UnreadableImage { name: String },
    #[error("no pages found")]
    NoPages,
    #[error("the file changed after it was indexed")]
    FileChanged,
}

#[cfg(test)]
mod test_support;
