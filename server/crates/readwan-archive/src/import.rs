//! Turns an archive on disk into one ready-to-read edition.

use std::{fs::File, io::Read, path::Path, sync::Mutex};

use readwan_core::{PageGeometryManifest, ReadingDirection};
use readwan_panel_cv::{PageContext, detect_page, manifest_without_panels};
use sha2::{Digest, Sha256};
use tokio::runtime::Handle;

use crate::{
    ArchiveError, ArchiveLimits, PageLocation, PageReader, acbf, comic_info,
    comic_info::ComicInfo,
    index_zip,
    page_image::{margin_crop, read_page_image},
    seam::{EdgeProfiles, PageShape, is_single_image_spread, pair_split_spreads},
    store::{Store, StoreError},
    zip_index::{FileStamp, IndexedEntry},
};

#[derive(Debug, Clone)]
pub struct ImportOptions {
    pub limits: ArchiveLimits,
    /// Used when the archive does not state a direction, normally from the library's kind.
    pub default_direction: ReadingDirection,
}

impl Default for ImportOptions {
    fn default() -> Self {
        Self { limits: ArchiveLimits::default(), default_direction: ReadingDirection::Ltr }
    }
}

#[derive(Debug, Clone)]
pub struct AnalysedEdition {
    /// SHA-256 of the archive. The same bytes are the same edition wherever they are filed.
    pub content_hash: String,
    pub title: String,
    pub author: Option<String>,
    pub cover_page: u32,
    pub direction: ReadingDirection,
    pub pages: Vec<AnalysedPage>,
}

#[derive(Debug, Clone)]
pub struct AnalysedPage {
    pub name: String,
    pub media_type: &'static str,
    pub location: PageLocation,
    pub geometry: PageGeometryManifest,
    /// The page holding the other half of a split double-page drawing.
    pub spread_with: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportOutcome {
    Added { edition: i64 },
    /// The bytes were already known; this path now points at the existing edition.
    AlreadyKnown { edition: i64 },
    /// Path, size and modification time all match the last import.
    Unchanged { edition: i64 },
}

#[derive(Debug, thiserror::Error)]
pub enum ImportError {
    #[error(transparent)]
    Archive(#[from] ArchiveError),
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// Serialize memory-intensive import work across server and acquisition workers.
pub fn heavy_import() -> std::sync::MutexGuard<'static, ()> {
    static MEMORY: Mutex<()> = Mutex::new(());
    MEMORY.lock().unwrap_or_else(|e| e.into_inner())
}

/// Import one file. Blocks on disk, CPU and the database, so call it from a scan thread and not
/// from an async task.
pub fn import_file(
    runtime: &Handle,
    store: &Store,
    path: &Path,
    options: &ImportOptions,
) -> Result<ImportOutcome, ImportError> {
    let mut file = File::open(path).map_err(ArchiveError::from)?;
    let stamp = FileStamp::of(&file).map_err(ArchiveError::from)?;
    // Validate the container before reusing any pre-existing comic link.
    let index = index_zip(path, &options.limits)?;
    if index.stamp != stamp {
        return Err(ArchiveError::FileChanged.into());
    }
    if let Some(edition) = runtime.block_on(store.edition_for_file(path, stamp))? {
        return Ok(ImportOutcome::Unchanged { edition });
    }
    let content_hash = hash_file(&mut file)?;
    if let Some(edition) = runtime.block_on(store.link_file(path, stamp, &content_hash))? {
        return Ok(ImportOutcome::AlreadyKnown { edition });
    }
    save_indexed(runtime, store, path, options, &content_hash, &index)
}

/// Reuse the hash and central directory from a scan of this same stamped file.
pub fn import_indexed(
    runtime: &Handle,
    store: &Store,
    path: &Path,
    options: &ImportOptions,
    content_hash: &str,
    index: &crate::ZipIndex,
) -> Result<ImportOutcome, ImportError> {
    if index.pages.is_empty() {
        return Err(ArchiveError::NoPages.into());
    }
    if FileStamp::of(&File::open(path).map_err(ArchiveError::from)?).map_err(ArchiveError::from)? != index.stamp {
        return Err(ArchiveError::FileChanged.into());
    }
    if let Some(edition) = runtime.block_on(store.link_file(path, index.stamp, content_hash))? {
        return Ok(ImportOutcome::AlreadyKnown { edition });
    }
    save_indexed(runtime, store, path, options, content_hash, index)
}
fn save_indexed(
    runtime: &Handle,
    store: &Store,
    path: &Path,
    options: &ImportOptions,
    content_hash: &str,
    index: &crate::ZipIndex,
) -> Result<ImportOutcome, ImportError> {
    let stamp = index.stamp;
    let edition = analyse_indexed(path, content_hash.to_owned(), options, index)?;
    if FileStamp::of(&File::open(path).map_err(ArchiveError::from)?).map_err(ArchiveError::from)? != stamp {
        return Err(ArchiveError::FileChanged.into());
    }
    let (edition, added) = runtime.block_on(store.add_edition(path, stamp, edition))?;
    Ok(if added { ImportOutcome::Added { edition } } else { ImportOutcome::AlreadyKnown { edition } })
}

/// Everything import learns about an archive, without a database.
pub fn analyse_archive(path: &Path, options: &ImportOptions) -> Result<AnalysedEdition, ArchiveError> {
    let content_hash = hash_file(&mut File::open(path)?)?;
    analyse(path, content_hash, options)
}

fn hash_file(file: &mut File) -> Result<String, ArchiveError> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 128 << 10];
    loop {
        match file.read(&mut buf)? {
            0 => break,
            n => hasher.update(&buf[..n]),
        }
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn analyse(path: &Path, content_hash: String, options: &ImportOptions) -> Result<AnalysedEdition, ArchiveError> {
    let index = index_zip(path, &options.limits)?;
    analyse_indexed(path, content_hash, options, &index)
}
fn analyse_indexed(
    path: &Path,
    content_hash: String,
    options: &ImportOptions,
    index: &crate::ZipIndex,
) -> Result<AnalysedEdition, ArchiveError> {
    let info = match &index.comic_info {
        Some(entry) if entry.location.decoded_length <= 1 << 20 => {
            comic_info::parse(&read_entry(path, index.stamp, entry)?).unwrap_or_default()
        }
        _ => ComicInfo::default(),
    };
    let direction = info.direction.unwrap_or(options.default_direction);

    // Optional metadata must never prevent an otherwise readable comic from opening.
    let frames = index.entries
        .iter()
        .find(|e| e.name.to_ascii_lowercase().ends_with(".acbf"))
        .filter(|e| e.location.decoded_length <= acbf::MAX_BYTES as u64)
        .and_then(|e| acbf::parse(&e.name, &read_entry(path, index.stamp, e).ok()?))
        .unwrap_or_default();

    let mut shapes = Vec::with_capacity(index.pages.len());
    let mut pages = Vec::with_capacity(index.pages.len());
    for (i, entry) in index.pages.iter().enumerate() {
        let mut permit = (entry.location.decoded_length > 4 << 20).then(heavy_import);
        let bytes = read_entry(path, index.stamp, entry)?;
        if permit.is_none() && is_large(&bytes) {
            permit = Some(heavy_import());
        }
        let page = analyse_page(i as u32, entry, bytes, &info, direction, &frames)?;
        drop(permit);
        shapes.push(page.1);
        pages.push(page.0);
    }
    for (page, partner) in pages.iter_mut().zip(pair_split_spreads(&shapes, &info, direction)) {
        page.spread_with = partner;
    }
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let book = info.book(&stem);
    Ok(AnalysedEdition {
        content_hash, title: book.title, author: book.author, cover_page: info.cover_page(pages.len()), direction, pages,
    })
}

/// Holds an entry in memory. Entry size is already capped by [`ArchiveLimits`].
pub(crate) fn read_entry(path: &Path, stamp: FileStamp, entry: &IndexedEntry) -> Result<Vec<u8>, ArchiveError> {
    let mut reader = PageReader::open(path, stamp, &entry.location)?;
    let mut bytes = Vec::with_capacity(entry.location.decoded_length as usize);
    reader.read_to_end(&mut bytes).map_err(|_| ArchiveError::CorruptEntry { name: entry.name.clone() })?;
    Ok(bytes)
}

fn analyse_page(
    index: u32,
    entry: &IndexedEntry,
    bytes: Vec<u8>,
    info: &ComicInfo,
    direction: ReadingDirection,
    frames: &acbf::Frames,
) -> Result<(AnalysedPage, PageShape), ArchiveError> {
    let image = read_page_image(&bytes).ok_or_else(|| ArchiveError::UnreadableImage { name: entry.name.clone() })?;
    drop(bytes);
    let mut shape = PageShape { width: image.width, height: image.height, edges: None };
    let mut ctx = PageContext {
        page_index: index,
        width: image.width,
        height: image.height,
        is_greyscale: false,
        is_spread: is_single_image_spread(index, &shape, info),
        crop_rect: None,
        direction,
    };
    if let Some(pixels) = &image.pixels {
        shape.edges = Some(EdgeProfiles::of(&pixels.luma));
        ctx.is_greyscale = pixels.is_greyscale;
        ctx.crop_rect = margin_crop(&pixels.luma);
    }
    let geometry = frames.manifest(&entry.name, &ctx).unwrap_or_else(|| match image.pixels {
        Some(pixels) => detect_page(&pixels.luma, &ctx),
        None => manifest_without_panels(&ctx),
    });
    let page = AnalysedPage {
        name: entry.name.clone(),
        media_type: image.media_type,
        location: entry.location,
        geometry,
        spread_with: None,
    };
    Ok((page, shape))
}

fn is_large(bytes: &[u8]) -> bool {
    image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()
        .and_then(|r| r.into_dimensions().ok())
        .is_some_and(|(w, h)| w as u64 * h as u64 > 8_000_000)
}
