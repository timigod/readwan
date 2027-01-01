//! Adding files to the library: what a file is, whether it is already known, and where it goes.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

#[path = "comic_pdf.rs"]
mod comic_pdf;
pub(crate) use comic_pdf::tagged_resize;

use md5::Md5;
use readwan_acquire::{
    types::FormatFamily,
    verifier::{self, BookDetails, cbr},
};
use readwan_archive::{
    ArchiveError, ArchiveLimits, ImportOptions, PageReader, Store, book_info,
    comic_info::{self, ComicInfo},
    import::ImportError,
    ZipIndex,
    zip_index::{FileStamp, IndexedEntry, inspect_zip},
};
use readwan_core::ReadingDirection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    db::{Db, now},
    epub::{self, EpubError, clean},
    images,
};

// Revisit older PDFs and strip classifications once, preserving edition identity.
const DISPLAY_VERSION: i64 = 7;

/// Also the library an app password can be limited to: `library_ids: ["epub"]` opens books only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub enum Format {
    Manga,
    Webtoon,
    Comic,
    Epub,
    Pdf,
}

impl Format {
    pub const ALL: [Self; 5] = [Self::Manga, Self::Webtoon, Self::Comic, Self::Epub, Self::Pdf];

    pub fn name(self) -> &'static str {
        match self {
            Self::Manga => "manga",
            Self::Webtoon => "webtoon",
            Self::Comic => "comic",
            Self::Epub => "epub",
            Self::Pdf => "pdf",
        }
    }

    pub(crate) fn family(self) -> FormatFamily {
        match self {
            Self::Pdf | Self::Epub => FormatFamily::Book,
            Self::Manga => FormatFamily::Manga,
            Self::Webtoon => FormatFamily::Webtoon,
            Self::Comic => FormatFamily::Comic,
        }
    }

    pub fn media_type(self) -> &'static str {
        match self {
            Self::Manga | Self::Webtoon | Self::Comic => "application/vnd.comicbook+zip",
            Self::Epub => "application/epub+zip",
            Self::Pdf => "application/pdf",
        }
    }
}

/// One entry of a book's spine. `weight` is its size, which places a whole-book fraction in it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Section {
    pub title: String,
    pub weight: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Added(String),
    AlreadyKnown(String),
    Unchanged(String),
}

impl Outcome {
    pub fn edition(&self) -> &str {
        let (Self::Added(id) | Self::AlreadyKnown(id) | Self::Unchanged(id)) = self;
        id
    }
}

#[derive(Debug, thiserror::Error)]
pub enum AddError {
    /// The file itself is the problem. Trying again will not help.
    #[error("{0}")]
    Unusable(String),
    /// Something around the file went wrong: a full disk, a file still being written.
    #[error("{0}")]
    Later(String),
}

macro_rules! later {
    ($($source:ty),+) => {
        $(impl From<$source> for AddError {
            fn from(error: $source) -> Self {
                Self::Later(error.to_string())
            }
        })+
    };
}
later!(io::Error, sqlx::Error, serde_json::Error);

impl From<ArchiveError> for AddError {
    fn from(error: ArchiveError) -> Self {
        use io::ErrorKind::{InvalidData, InvalidInput, UnexpectedEof};
        let broken = |e: &io::Error| matches!(e.kind(), InvalidData | InvalidInput | UnexpectedEof);
        match &error {
            ArchiveError::FileChanged => Self::Later(error.to_string()),
            ArchiveError::Io(e) | ArchiveError::Zip(zip::result::ZipError::Io(e)) if !broken(e) => {
                Self::Later(error.to_string())
            }
            _ => Self::Unusable(error.to_string()),
        }
    }
}

impl From<EpubError> for AddError {
    fn from(error: EpubError) -> Self {
        match error {
            EpubError::Archive(error) => error.into(),
            EpubError::Invalid(reason) => Self::Unusable(reason.to_owned()),
        }
    }
}

/// Keep the original stem for archive metadata, but never expose a partial ZIP to a scan.
struct ScratchComic(PathBuf);

impl ScratchComic {
    fn new(data: &Path, relative: &Path) -> io::Result<Self> {
        if !relative.components().all(|part| matches!(part, std::path::Component::Normal(_))) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let name = relative.file_name().ok_or(io::ErrorKind::InvalidInput)?;
        let dir = data.join(format!(".cbr-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir)?;
        Ok(Self(dir.join(name).with_extension("cbz")))
    }
}

impl Drop for ScratchComic {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        let _ = fs::remove_dir(self.0.parent().unwrap());
    }
}

/// Where a file ends up.
#[derive(Debug, Clone)]
pub enum Place {
    /// Leave it and remember its path.
    Here,
    /// Move it into this folder, keeping its relative path.
    Into(PathBuf),
}

#[derive(Clone)]
pub struct Library {
    pub db: Db,
    archive: Store,
    pub(crate) display_pages: images::PageCache,
    covers: PathBuf,
    decoded: std::sync::Arc<std::sync::Mutex<std::collections::HashSet<[u8; 32]>>>,
}

type HandoffGuard = Option<tokio::sync::OwnedMutexGuard<()>>;

pub(crate) struct Publication {
    pub lock: std::sync::Arc<tokio::sync::Mutex<()>>,
    pub db: sqlx::SqlitePool,
    pub intent_id: String,
}

impl Publication {
    // Take the fence only after hashing, inspection and archive analysis have finished.
    fn begin(self, runtime: &tokio::runtime::Handle) -> Result<tokio::sync::OwnedMutexGuard<()>, AddError> {
        runtime.block_on(async {
            let guard=self.lock.lock_owned().await;
            if !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM pending_publications WHERE intent_id=? AND intent_id NOT IN (SELECT intent_id FROM retired_imports))")
                .bind(self.intent_id).fetch_one(&self.db).await? {
                return Err(AddError::Unusable("This publication has been retired.".into()));
            }
            Ok(guard)
        })
    }
}
pub(crate) struct VerifiedBook {
    pub publication: Publication,
    pub layout_unknown: bool,
    pub replaces: Option<String>,
    pub track: Track,
    pub details: BookDetails,
    pub family: FormatFamily,
    pub series: Option<String>,
}

pub(crate) struct Track {
    pub series_id: Option<String>,
    pub ordinal: f64,
    pub kind: String,
    pub tier: Option<String>,
    pub key: Option<String>,
}
#[derive(Clone, Copy, sqlx::FromRow)]
struct CachedFormat {
    display_version: i64,
    format: Format,
    page_count: Option<i64>,
    format_family: Option<FormatFamily>,
    converted: bool,
}

struct Facts {
    format: Format,
    direction: ReadingDirection,
    title: Option<String>,
    creator: Option<String>,
    series: Option<String>,
    language: Option<String>,
    sections: Vec<Section>,
    cover: Option<Vec<u8>>,
    page_count: Option<i64>,
    archive: Option<i64>,
}

impl Library {
    pub fn new(db: Db, archive: Store, covers: PathBuf) -> Self {
        Self { db, archive, covers, display_pages: Default::default(), decoded: Default::default() }
    }

    pub fn cover_path(&self, edition: &str) -> PathBuf {
        self.covers.join(format!("{edition}.jpg"))
    }

    // Cache successful decodes by content, never by path, timestamp or size.
    // The response always uses the exact bytes that passed validation.
    async fn cached_cover(&self, id: &str) -> Option<Vec<u8>> {
        let path = self.cover_path(id);
        let decoded = self.decoded.clone();
        tokio::task::spawn_blocking(move || {
            let meta = path.symlink_metadata().ok()?;
            if !meta.is_file() || meta.len() > 64 << 20 {
                return None;
            }
            let bytes = fs::read(path).ok()?;
            // JPEG readers can recover a partial raster without the end marker.
            if !bytes.ends_with(&[0xff, 0xd9]) {
                return None;
            }
            let hash: [u8; 32] = Sha256::digest(&bytes).into();
            if !decoded.lock().ok()?.contains(&hash) {
                image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg).ok()?;
                let mut cache = decoded.lock().ok()?;
                if cache.len() >= 4096 {
                    cache.clear();
                }
                cache.insert(hash);
            }
            Some(bytes)
        }).await.ok()?
    }

    /// Repair only the derived image. Never reset owner edits or publication history.
    pub(crate) async fn cover(&self, id: &str) -> Option<Vec<u8>> {
        if let Some(bytes) = self.cached_cover(id).await {
            return Some(bytes);
        }
        let edition: crate::catalog::Edition = sqlx::query_as(
            "SELECT * FROM server_editions WHERE id=? AND has_cover=1",
        ).bind(id).fetch_optional(&self.db.read).await.ok()??;
        let replacement = self.derive_cover(edition).await;
        // Owner edits and retirement take this same write lock. Recheck after
        // rendering so a newer custom jacket always wins over a repair.
        let mut write = self.db.begin().await.ok()?;
        let current: bool = sqlx::query_scalar("SELECT has_cover FROM server_editions WHERE id=?")
            .bind(id).fetch_optional(&mut *write).await.ok()??;
        if !current {
            return None;
        }
        if let Some(bytes) = self.cached_cover(id).await {
            return Some(bytes);
        }
        let path = self.cover_path(id);
        if let Some(jpeg) = &replacement {
            // A read-only or full cache must not prevent serving good bytes.
            let _ = fs::create_dir_all(&self.covers).and_then(|_| write_whole(&path, jpeg));
        } else {
            let _ = fs::remove_file(path);
        }
        write.commit().await.ok()?;
        replacement
    }

    async fn derive_cover(&self, edition: crate::catalog::Edition) -> Option<Vec<u8>> {
        let files = self.files(&edition.id).await.ok()?;
        let page = match edition.archive_edition {
            Some(archive) => Some(self.archive.book_info(archive).await.ok()?.1),
            None => None,
        };
        tokio::task::spawn_blocking(move || {
            for (path, stamp) in files {
                let Ok(mut file) = open_unchanged(&path, stamp) else { continue };
                if sha256(&mut file).ok().as_ref() != Some(&edition.content_hash) {
                    continue;
                }
                let _permit = (edition.format != Format::Epub).then(readwan_archive::import::heavy_import);
                let raw = match edition.format {
                    // Acquired books can also use their first spine illustration.
                    Format::Epub => verifier::inspect_book(&path, FormatFamily::Book, Some(verifier::Format::Epub))
                        .ok().and_then(|(_, book)| book.cover_png)
                        .or_else(|| verifier::local_epub(&path).ok()?.cover_png)
                        .or_else(|| book_facts(&path).ok()?.cover),
                    Format::Pdf => {
                        let (count, doc) = BookDetails::local_pdf(&path, stamp.len).ok()?;
                        verifier::pdf_cover(&path, doc?, &edition.title, count as u32)
                    }
                    _ => {
                        let limits = ArchiveLimits::default();
                        let index = inspect_zip(&path, &limits).ok()?;
                        read_start(&path, stamp, index.pages.get(page? as usize)?, limits.max_entry_bytes).ok()
                    }
                }?;
                let jpeg = images::jpeg_at_most(&raw, images::COVER_WIDTH)?;
                open_unchanged(&path, stamp).ok()?;
                return Some(jpeg);
            }
            None
        }).await.ok()?
    }

    /// Add one file. `relative` is its path inside the library or incoming folder; the folders in
    /// it help tell a webtoon from a comic.
    pub async fn add(&self, path: &Path, relative: &Path, place: Place) -> Result<Outcome, AddError> {
        let in_place = matches!(place, Place::Here);
        let result = self.add_with_details(path, relative, place, None).await;
        if in_place && matches!(result, Err(AddError::Unusable(_))) {
            // A damaged replacement is no longer a source of the previous edition.
            let mut write = self.db.begin().await?;
            sqlx::query("UPDATE server_files SET missing=1 WHERE path=? AND missing=0")
                .bind(path.to_string_lossy()).execute(&mut *write).await?;
            write.commit().await?;
        }
        result.map(|(outcome, _)| outcome)
    }

    pub(crate) async fn add_with_details(
        &self,
        path: &Path,
        relative: &Path,
        place: Place,
        verified: Option<VerifiedBook>,
    ) -> Result<(Outcome, HandoffGuard), AddError> {
        let (library, path, relative) = (self.clone(), path.to_owned(), relative.to_owned());
        let runtime = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            if verified.is_none() && matches!(Kind::of(&relative), Some(Kind::Archive { .. })) {
                if cbr::is_rar_file(&path) {
                    return library.add_rar(&runtime, &path, &relative, &place);
                }
                if relative.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("cbr")) {
                    return Err(AddError::Unusable("this is not a RAR archive, or it is damaged".into()));
                }
            }
            library.add_blocking(&runtime, &path, &relative, &place, verified, None)
        })
        .await
        .unwrap_or_else(|stopped| {
            let reason = "the file could not be read".to_owned();
            // A decoder that panics on a file has found a broken file. A shutdown has not.
            Err(if stopped.is_panic() { AddError::Unusable(reason) } else { AddError::Later(reason) })
        })
    }

    fn add_rar(
        &self,
        runtime: &tokio::runtime::Handle,
        path: &Path,
        relative: &Path,
        place: &Place,
    ) -> Result<(Outcome, HandoffGuard), AddError> {
        let stamp = FileStamp::of(&File::open(path)?)?;
        let scratch = ScratchComic::new(&self.covers, relative)?;
        let refused = |reason| AddError::Unusable(format!("RAR archive: {reason}"));
        let repacked = {
            let _permit = readwan_archive::import::heavy_import();
            cbr::repack_to_cbz(path, &scratch.0)
        };
        open_unchanged(path, stamp)?;
        repacked.map_err(refused)?;
        verifier::inspect(&scratch.0, FormatFamily::Comic, Some(verifier::Format::Cbz)).map_err(refused)?;

        // An in-place collection can be read-only. Only consume an incoming source,
        // and only after the verified copy or its duplicate is on the shelf.
        let folder = match place {
            Place::Into(folder) => folder.clone(),
            Place::Here => self.converted_dir(),
        };
        let name = relative.with_extension("cbz");
        let original = if matches!(place, Place::Here) {
            let hash = sha256(&mut open_unchanged(path, stamp)?)?;
            open_unchanged(path, stamp)?;
            Some((path, hash))
        } else {
            None
        };
        let result = self.add_blocking(runtime, &scratch.0, &name, &Place::Into(folder), None, original)?;
        if matches!(place, Place::Into(_)) {
            open_unchanged(path, stamp)?;
            fs::remove_file(path)?;
        }
        Ok(result)
    }

    pub(crate) fn converted_dir(&self) -> PathBuf {
        self.covers.with_file_name("converted")
    }

    pub(crate) fn converted_path(&self, id: &str) -> PathBuf {
        // Retirement asks for the one derivative left after publication.
        let pdf = self.converted_dir().join(format!("{id}.pdf"));
        if pdf.is_file() { pdf } else { pdf.with_extension("cbz") }
    }

    fn add_blocking(
        &self,
        runtime: &tokio::runtime::Handle,
        path: &Path,
        relative: &Path,
        place: &Place,
        verified: Option<VerifiedBook>,
        original: Option<(&Path, String)>,
    ) -> Result<(Outcome, HandoffGuard), AddError> {
        let kind = Kind::of(relative).ok_or_else(|| {
            AddError::Unusable("this kind of file is not supported. Use CBZ, CBR, ZIP, EPUB or PDF".to_owned())
        })?;
        let mut file = File::open(path)?;
        let stamp = FileStamp::of(&file)?;
        if verified.is_none()
            && matches!(place, Place::Here)
            && let Some((edition, has_cover)) = runtime.block_on(self.known_file(path, stamp))?
        {
            if has_cover {
                runtime.block_on(self.cover(&edition));
            }
            return Ok((Outcome::Unchanged(edition), None));
        }
        // A jacket is an image too. Resolve the container before checking a
        // handoff or attaching these bytes to an edition from an older scan.
        let index = if matches!(kind, Kind::Archive { .. }) {
            let index = match inspect_zip(path, &ArchiveLimits::default()).map_err(AddError::from) {
                Err(AddError::Unusable(reason)) => {
                    return Err(AddError::Unusable(not_a_zip(&mut file)?.map_or(reason, str::to_owned)));
                }
                result => result?,
            };
            if index.stamp != stamp {
                return Err(ArchiveError::FileChanged.into());
            }
            Some(index)
        } else {
            None
        };
        let kind = if index.as_ref().is_some_and(|zip| zip.is_epub) { Kind::Epub } else { kind };
        if let Some(book) = &verified {
            let container = match kind {
                Kind::Archive { .. } => verifier::Format::Cbz,
                Kind::Epub => verifier::Format::Epub,
                Kind::Pdf(_) => verifier::Format::Pdf,
            };
            container.check(book.family, None).map_err(|e| AddError::Unusable(e.to_string()))?;
        }
        let content_hash = sha256(&mut file)?;
        // Reimporting a downloaded conversion should find the original PDF's
        // edition too. A native archive normally has its own hash as the ID.
        let alias = if kind != Kind::Epub {
            runtime.block_on(sqlx::query_scalar::<_, String>(
                "SELECT id FROM server_editions WHERE content_hash=?",
            ).bind(&content_hash).fetch_optional(&self.db.read))?
        } else {
            None
        };
        let id = alias.unwrap_or_else(|| content_hash[..32].to_owned());

        // Keep an in-place repack at a stable, app-owned path, independent of
        // the display title and the directory the original came from.
        let repack = original.as_ref().map(|_| PathBuf::from(format!("{id}.cbz")));
        let destination = repack.as_deref().unwrap_or(relative);
        let known = runtime.block_on(self.cached_format(&id))?;
        let is_pdf = matches!(kind, Kind::Pdf(_));
        let family = verified.as_ref().map(|v| v.family)
            .or_else(|| known.and_then(|k| k.format_family))
            .or(match kind {
                Kind::Pdf(folder) => folder,
                _ => None,
            });
        if let Some(CachedFormat { display_version: version, format, page_count: pages, converted, .. }) = known
            && version > 0
            && match kind {
                Kind::Epub => format == Format::Epub,
                Kind::Pdf(_) => version >= DISPLAY_VERSION && pages.is_some_and(|n| n > 0)
                    && (!converted || !content_hash.starts_with(&id) || self.converted_path(&id).is_file()),
                Kind::Archive { .. } => !matches!(format, Format::Epub | Format::Pdf)
                    && (version >= DISPLAY_VERSION || !content_hash.starts_with(&id)),
            }
        {
            if matches!(place, Place::Into(_)) && runtime.block_on(self.has_live_file(&id))? {
                if let Some((source, hash)) = original {
                    runtime.block_on(async {
                        let mut write = self.db.begin().await?;
                        remember_source(&mut write, source, &id, &hash, true).await?;
                        write.commit().await
                    })?;
                }
                fs::remove_file(path)?;
                return Ok((Outcome::AlreadyKnown(id), None));
            }
            let (path, stamp) = settle(path, destination, stamp, &content_hash, place)?;
            let mut guard = None;
            let verified = if let Some(v) = verified {
                guard = Some(v.publication.begin(runtime)?);
                Some((v.track, v.replaces, v.series))
            } else {
                None
            };
            runtime.block_on(async {
                let mut write = self.db.begin().await?;
                link(&mut write, &path, &id, stamp, &content_hash, original).await?;
                if let Some((track,replaces,series))=verified {
                    reconcile(&mut write,&id,track,replaces.as_deref()).await?;
                    sqlx::query("UPDATE server_editions SET format_family=? WHERE id=?")
                        .bind(family).bind(&id).execute(&mut *write).await?;
                    if let Some(series)=series {
                        sqlx::query("UPDATE server_editions SET series=?,search_text=search_text||char(10)||?,manifest_revision=manifest_revision+1 WHERE id=? AND series IS NOT ?")
                            .bind(&series).bind(series.to_lowercase()).bind(&id).bind(&series).execute(&mut *write).await?;
                    }
                }
                write.commit().await?;
                Ok::<_,AddError>(())
            })?;
            if matches!(place, Place::Here) {
                runtime.block_on(self.cover(&id));
            }
            return Ok((Outcome::AlreadyKnown(id), guard));
        }

        let source_md5 = partial_md5(&mut file)?;
        // Keep the parsed PDF under the shared memory permit through cover rendering.
        let mut pdf_permit = is_pdf.then(readwan_archive::import::heavy_import);
        let stem = relative.file_stem().unwrap_or_default().to_string_lossy();
        let facts = match kind {
            Kind::Archive { format, sure } => {
                let (format, sure) = match family {
                    Some(FormatFamily::Manga)
                        if verified.as_ref().is_some_and(|b| b.layout_unknown) =>
                    {
                        (Format::Manga, false)
                    }
                    Some(FormatFamily::Comic) => (Format::Comic, true),
                    Some(FormatFamily::Webtoon) => (Format::Webtoon, true),
                    Some(FormatFamily::Manga) => (Format::Manga, true),
                    _ if known.is_some_and(|k| k.format == Format::Webtoon) => (Format::Webtoon, true),
                    _ if !sure && known.is_some_and(|k| k.format == Format::Comic) => (Format::Comic, false),
                    _ => (format, sure),
                };
                self.picture_facts(runtime, path, index.as_ref().expect("archive index"), &content_hash, format, sure).map(|facts| (facts, None))
            }
            Kind::Epub => book_facts(path).map(|facts| (facts, None)),
            Kind::Pdf(_) => pdf_facts(
                &self.covers,
                path,
                &mut file,
                stamp.len,
                &stem,
            ),
        };
        let (mut facts, mut pdf) = match facts {
            Err(AddError::Unusable(reason)) if !is_pdf => {
                Err(AddError::Unusable(not_a_zip(&mut file)?.map_or(reason, str::to_owned)))
            }
            facts => facts,
        }?;
        // The source remains in server_files for scans, removal, and edition
        // identity. Only the downloadable representation changes. The archive
        // store owns the indexed CBZ path and stamp, just as for any other ZIP.
        let mut served_hash = content_hash.clone();
        let mut served_len = stamp.len;
        let mut served_md5 = None;
        let mut converted_mtime = None;
        if let Some(doc) = &mut pdf {
            let visual = family.is_some_and(|f| f != FormatFamily::Book);
            let scratch = ScratchComic::new(&self.covers, Path::new("pages.pdf"))?;
            if comic_pdf::extract(doc, &scratch.0, &content_hash, visual)? {
                drop(pdf.take());
                drop(pdf_permit.take());
                let target = self.converted_dir().join(format!("{id}.cbz"));
                fs::create_dir_all(target.parent().unwrap())?;
                open_unchanged(path, stamp)?;
                let hash = sha256(&mut File::open(&scratch.0)?)?;
                if !target.is_file() || sha256(&mut File::open(&target)?)? != hash {
                    fs::rename(&scratch.0, &target)?;
                }
                let index = inspect_zip(&target, &ArchiveLimits::default())?;
                let format = match family {
                    Some(FormatFamily::Manga) => Format::Manga,
                    Some(FormatFamily::Webtoon) => Format::Webtoon,
                    _ => Format::Comic,
                };
                let mut comic = self.picture_facts(runtime, &target, &index, &hash, format, true)?;
                comic.title = facts.title;
                comic.creator = facts.creator;
                comic.series = facts.series;
                comic.language = facts.language;
                facts = comic;
                served_hash = hash;
                served_len = index.stamp.len;
                served_md5 = Some(partial_md5(&mut File::open(target)?)?);
            } else if comic_pdf::should_repack(doc, stamp.len) {
                let target = self.converted_dir().join(format!("{id}.pdf"));
                fs::create_dir_all(self.converted_dir())?;
                let mut output = io::BufWriter::new(File::create(&scratch.0)?);
                comic_pdf::repack(doc, &mut output)?;
                output.into_inner().map_err(|e| e.into_error())?.sync_all()?;
                let mut derived = File::open(&scratch.0)?;
                served_hash = sha256(&mut derived)?;
                served_md5 = Some(partial_md5(&mut derived)?);
                open_unchanged(path, stamp)?;
                fs::rename(&scratch.0, &target)?;
                let saved = FileStamp::of(&derived)?;
                served_len = saved.len;
                converted_mtime = Some(saved.mtime_ns);
            }
        }
        // Ordinary imports can include books a strict download verifier would decline.
        // Keep their existing reading support and use whatever metadata is available.
        let verified_title_changed = verified.as_ref().is_none_or(|v| facts.title.as_ref() != Some(&v.details.title));
        let mut publication = None;
        let mut track = None;
        let details = verified
            .map(|book| {
                publication = Some(book.publication);
                track = Some((book.track, book.replaces));
                if facts.series.is_none() {
                    facts.series = book.series.as_deref().and_then(clean);
                }
                book.details
            })
            .or_else(|| (kind == Kind::Epub).then(|| verifier::local_epub(path).ok()).flatten());
        if let Some(book) = details {
            // A staged PDF can acquire its display title after verification.
            if pdf.is_none() || facts.title.is_none() {
                facts.title = Some(book.title);
            }
            facts.creator = book.author;
            if let Some(cover) = book.cover_png {
                facts.cover = Some(cover);
            }
        }
        let book = book_info::resolve(&stem, facts.title.as_deref(), facts.creator.as_deref());
        if let (Some(doc), Some(count)) = (pdf, facts.page_count)
            && (facts.cover.is_none() || verified_title_changed) {
            facts.cover = verifier::pdf_cover(path, doc, &book.title, count as u32).or(facts.cover);
        }
        drop(pdf_permit);
        facts.creator = book.author.as_deref().and_then(clean);
        facts.cover = facts.cover.and_then(|bytes| images::jpeg_at_most(&bytes, images::COVER_WIDTH));
        if FileStamp::of(&File::open(path)?)? != stamp {
            return Err(ArchiveError::FileChanged.into());
        }
        let upgrade = known.is_some_and(|k| {
            k.display_version >= 2 && (is_pdf && k.page_count.is_some_and(|n| n > 0)
                || matches!(kind, Kind::Archive { .. }))
        });
        if let Some(cover) = &facts.cover && !(upgrade && self.cover_path(&id).is_file()) {
            write_whole(&self.cover_path(&id), cover)?;
        }
        let title = clean(&book.title).unwrap_or(book.title);
        let (path, stamp) = settle(path, destination, stamp, &content_hash, place)?;
        let guard = publication.map(|p| p.begin(runtime)).transpose()?;
        let family = family.unwrap_or_else(|| facts.format.family());
        let archive = facts.archive.is_some();
        runtime.block_on(self.insert(&id, &served_hash, served_len, &source_md5, served_md5, converted_mtime,
            family, &title, facts, &path, stamp, track, upgrade, &content_hash, original))?;
        if is_pdf && upgrade {
            let ext = if archive { "pdf" } else { "cbz" };
            let _ = fs::remove_file(self.converted_dir().join(format!("{id}.{ext}")));
        }
        Ok((if known.is_some() { Outcome::AlreadyKnown(id) } else { Outcome::Added(id) }, guard))
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert(
        &self,
        id: &str,
        content_hash: &str,
        served_len: u64,
        partial_md5: &str,
        served_md5: Option<String>,
        converted_mtime: Option<i64>,
        family: FormatFamily,
        title: &str,
        facts: Facts,
        path: &Path,
        stamp: FileStamp,
        track: Option<(Track, Option<String>)>,
        upgrade: bool,
        source_hash: &str,
        original: Option<(&Path, String)>,
    ) -> Result<(), AddError> {
        let Facts { format, direction, creator, series, language, sections, cover, archive, page_count, .. } = facts;
        let search_text = [Some(title), creator.as_deref(), series.as_deref()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join("\n")
            .to_lowercase();
        let mut write = self.db.begin().await?;
        if upgrade {
            // Preserve title edits, work, track, bookmarks, progress and added_at.
            sqlx::query("UPDATE server_editions SET display_version=?, format=?, direction=?, content_hash=?,
                byte_length=?, archive_edition=?, has_cover=max(has_cover,?),
                manifest_revision=manifest_revision+(archive_edition IS NOT ? OR format<>? OR direction<>? OR content_hash<>?)
                WHERE id=? AND display_version>=2")
                .bind(DISPLAY_VERSION).bind(format).bind(direction_name(direction)).bind(content_hash).bind(served_len as i64)
                .bind(archive).bind(cover.is_some()).bind(archive).bind(format).bind(direction_name(direction)).bind(content_hash).bind(id).execute(&mut *write).await?;
        } else {
            sqlx::query(
            "INSERT INTO server_editions (id, work_id, content_hash, partial_md5, format, direction, title, creator,
               series, language, search_text, sort_key, byte_length, page_count, sections, has_cover,
               archive_edition, added_at, display_version)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET content_hash=excluded.content_hash, byte_length=excluded.byte_length, format=excluded.format, direction=excluded.direction, sections=excluded.sections,
                work_id=excluded.work_id, title=excluded.title, creator=excluded.creator,
                series=excluded.series, language=excluded.language, page_count=excluded.page_count,
                search_text=excluded.search_text, sort_key=excluded.sort_key, has_cover=excluded.has_cover,
                archive_edition=excluded.archive_edition, display_version=excluded.display_version,
                manifest_revision=server_editions.manifest_revision+1 WHERE server_editions.display_version<2
                OR (server_editions.format='pdf' AND coalesce(server_editions.page_count,0)<=0)",
        )
            .bind(id)
            .bind(work_id(title, creator.as_deref(), series.as_deref()))
            .bind(content_hash)
            .bind(partial_md5)
            .bind(format)
            .bind(direction_name(direction))
            .bind(title)
            .bind(&creator)
            .bind(&series)
            .bind(&language)
            .bind(search_text)
            .bind(sort_key(title))
            .bind(served_len as i64)
            .bind(page_count)
            .bind(serde_json::to_string(&sections)?)
            .bind(cover.is_some())
            .bind(archive)
            .bind(now())
            .bind(DISPLAY_VERSION)
            .execute(&mut *write)
            .await?;
        }
        sqlx::query("UPDATE server_editions SET format_family=?, served_partial_md5=?, converted_mtime_ns=?
                     WHERE id=? AND content_hash=?")
            .bind(family).bind(served_md5).bind(converted_mtime).bind(id).bind(content_hash)
            .execute(&mut *write).await?;
        link(&mut write, path, id, stamp, source_hash, original).await?;
        if let Some((t, old)) = track {
            reconcile(&mut write, id, t, old.as_deref()).await?;
        }
        write.commit().await?;
        Ok(())
    }

    async fn known_file(&self, path: &Path, stamp: FileStamp) -> sqlx::Result<Option<(String, bool)>> {
        // A returning mount must establish the content hash before reactivating a link.
        let row: Option<(String, bool, bool)> = sqlx::query_as(
            "SELECT f.edition_id, e.has_cover, e.id<>substr(e.content_hash,1,32) FROM server_files f JOIN server_editions e ON f.edition_id=e.id
             WHERE f.path = ? AND f.len = ? AND f.mtime_ns = ? AND f.missing=0 AND e.display_version>=2
               AND EXISTS (SELECT 1 FROM server_sources s WHERE s.path=f.path AND s.removed=0)
               AND (e.format != 'pdf' OR e.page_count > 0)
               AND (e.format='epub' OR e.display_version>=?)",
        )
        .bind(path.to_string_lossy())
        .bind(stamp.len as i64)
        .bind(stamp.mtime_ns)
        .bind(DISPLAY_VERSION)
        .fetch_optional(&self.db.read)
        .await?;
        Ok(row.and_then(|(id, cover, converted)| {
            (!converted || self.converted_path(&id).is_file()).then_some((id, cover))
        }))
    }

    async fn cached_format(&self, id: &str) -> sqlx::Result<Option<CachedFormat>> {
        sqlx::query_as("SELECT display_version, format, page_count, format_family, id<>substr(content_hash,1,32) AS converted FROM server_editions WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.db.read)
            .await
    }

    async fn has_live_file(&self, id: &str) -> sqlx::Result<bool> {
        Ok(self.files(id).await?.iter().any(|(path, stamp)| open_unchanged(path, *stamp).is_ok()))
    }

    /// Titles of these editions, in shelf order.
    pub async fn titles(&self, editions: &[String]) -> sqlx::Result<Vec<String>> {
        sqlx::query_scalar(
            "SELECT title FROM server_editions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY sort_key, id",
        )
        .bind(serde_json::json!(editions).to_string())
        .fetch_all(&self.db.read)
        .await
    }

    /// Every place these bytes were last seen.
    pub async fn files(&self, id: &str) -> sqlx::Result<Vec<(PathBuf, FileStamp)>> {
        let rows: Vec<(String, i64, i64)> =
            sqlx::query_as("SELECT f.path, f.len, f.mtime_ns FROM server_files f JOIN server_editions e ON e.id=f.edition_id
                WHERE f.edition_id=?1 AND missing=0 AND (e.id=substr(e.content_hash,1,32)
                    OR (e.format='pdf' AND EXISTS(SELECT 1 FROM server_sources s WHERE s.path=f.path AND s.content_hash=e.content_hash)))
                UNION ALL SELECT ?2,e.byte_length,e.converted_mtime_ns FROM server_editions e
                WHERE e.id=?1 AND e.format='pdf' AND e.converted_mtime_ns IS NOT NULL
                AND EXISTS (SELECT 1 FROM server_files WHERE edition_id=?1 AND missing=0)
                UNION ALL SELECT a.path,a.len,a.mtime_ns FROM files a JOIN server_editions e ON e.archive_edition=a.edition_id
                WHERE e.id=?1 AND e.id<>substr(e.content_hash,1,32)
                AND EXISTS (SELECT 1 FROM server_files WHERE edition_id=?1 AND missing=0)")
                .bind(id)
                .bind(self.converted_dir().join(format!("{id}.pdf")).to_string_lossy())
                .fetch_all(&self.db.read)
                .await?;
        Ok(rows
            .into_iter()
            .map(|(path, len, mtime_ns)| (path.into(), FileStamp { len: len as u64, mtime_ns }))
            .collect())
    }

    // Explicit imports bypass this check. A successful link replaces a tombstone,
    // including when the owner has put a different book at the same path.
    pub(crate) async fn removed_sources(&self) -> sqlx::Result<std::collections::HashMap<PathBuf, String>> {
        let rows: Vec<(String, String)> = sqlx::query_as("SELECT path,content_hash FROM server_sources WHERE removed=1")
            .fetch_all(&self.db.read).await?;
        Ok(rows.into_iter().map(|(path, hash)| (path.into(), hash)).collect())
    }

    pub(crate) async fn matches_source(path: &Path, hash: &str) -> io::Result<bool> {
        let path = path.to_owned();
        let hash = hash.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut file = File::open(&path)?;
            let stamp = FileStamp::of(&file)?;
            let matches = sha256(&mut file)?.starts_with(&hash);
            open_unchanged(&path, stamp).map_err(io::Error::other)?;
            Ok(matches)
        }).await.map_err(io::Error::other)?
    }

    // A restored database can precede the converted files. Reuse the normal
    // verified import so both indexes get fresh file stamps. A changed external
    // original must never be silently imported in place of the missing book.
    async fn rebuild_conversions(&self) -> sqlx::Result<()> {
        let sources: Vec<(String, String, String, String, bool)> = sqlx::query_as(
            "SELECT DISTINCT s.path,s.content_hash,s.edition_id,f.path,s.preserved
             FROM server_sources s JOIN server_files f ON f.edition_id=s.edition_id
             JOIN server_editions e ON e.id=s.edition_id
             WHERE s.removed=0 AND (s.preserved OR (s.content_hash<>e.content_hash AND s.path=f.path))",
        ).fetch_all(&self.db.read).await?;
        for (source, hash, id, file, preserved) in sources {
            let target = if preserved {
                let file = PathBuf::from(file);
                if !file.starts_with(self.converted_dir()) { continue; }
                file
            } else {
                self.converted_path(&id)
            };
            if target.is_file() { continue; }
            let path = Path::new(&source);
            if path.symlink_metadata().is_ok_and(|m| m.is_file())
                && Self::matches_source(path, &hash).await.unwrap_or(false)
                && let Err(error) = self.add(path, Path::new(path.file_name().unwrap()), Place::Here).await
            {
                tracing::warn!(%error, "could not rebuild converted comic");
            }
        }
        Ok(())
    }

    /// Hide books whose files are gone from `folder`. Their reading progress stays.
    pub async fn mark_missing(&self, folder: &Path) -> sqlx::Result<()> {
        self.rebuild_conversions().await?;
        let paths: Vec<(String, String, bool)> = sqlx::query_as(
            "SELECT f.path,e.id,e.id<>substr(e.content_hash,1,32) AND s.content_hash IS NOT e.content_hash
             FROM server_files f JOIN server_editions e ON e.id=f.edition_id
             LEFT JOIN server_sources s ON s.path=f.path WHERE f.missing=0",
        ).fetch_all(&self.db.read).await?;
        let converted = self.converted_dir();
        let gone: Vec<String> = paths.into_iter().filter_map(|(path,id,derived)| {
            let watched = Path::new(&path).starts_with(folder) || Path::new(&path).starts_with(&converted);
            let missing = |path: &Path| matches!(fs::metadata(path), Err(e) if e.kind() == io::ErrorKind::NotFound);
            ((watched && missing(Path::new(&path))) || (derived && missing(&self.converted_path(&id)))).then_some(path)
        }).collect();
        if gone.is_empty() {
            return Ok(());
        }
        let mut write = self.db.begin().await?;
        for path in gone {
            sqlx::query("UPDATE server_files SET missing = 1 WHERE path = ?").bind(path).execute(&mut *write).await?;
        }
        write.commit().await
    }

    fn picture_facts(
        &self,
        runtime: &tokio::runtime::Handle,
        path: &Path,
        index: &ZipIndex,
        content_hash: &str,
        guess: Format,
        sure: bool,
    ) -> Result<Facts, AddError> {
        if index.pages.is_empty() {
            return Err(ArchiveError::NoPages.into());
        }
        let xml = match &index.comic_info {
            Some(entry) => read_start(path, index.stamp, entry, 1 << 20)?,
            None => Vec::new(),
        };
        let info = comic_info::parse(&xml).unwrap_or_default();
        let language = comic_language(&xml);
        let (format, direction) = classify(guess, sure, &info, is_strip(path, index.stamp, &index.pages));

        let options = ImportOptions { default_direction: direction, ..Default::default() };
        readwan_archive::import::import_indexed(runtime, &self.archive, path, &options, content_hash, index).map_err(
            |error| match error {
                ImportError::Archive(error) => error.into(),
                ImportError::Store(error) => AddError::Later(error.to_string()),
            },
        )?;
        // The page index is found by content, so a file swapped in the meantime finds nothing.
        let archive: Option<(i64, i64)> = runtime.block_on(
            sqlx::query_as("SELECT id, page_count FROM editions WHERE content_hash = ? AND ready = 1")
                .bind(content_hash)
                .fetch_optional(&self.db.read),
        )?;
        let archive = archive.ok_or(ArchiveError::FileChanged)?;
        let (book, cover) =
            runtime.block_on(self.archive.book_info(archive.0)).map_err(|error| AddError::Later(error.to_string()))?;
        let page = index.pages.get(cover as usize).ok_or(ArchiveError::FileChanged)?;
        let _memory = readwan_archive::import::heavy_import();
        let front = read_start(path, index.stamp, page, ArchiveLimits::default().max_entry_bytes)?;
        Ok(Facts {
            format,
            direction,
            title: Some(book.title),
            creator: book.author,
            series: info.series.as_deref().and_then(clean),
            language,
            sections: Vec::new(),
            cover: Some(front),
            page_count: Some(archive.1),
            archive: Some(archive.0),
        })
    }
}

fn book_facts(path: &Path) -> Result<Facts, AddError> {
    let book = epub::read(path, &ArchiveLimits::default())?;
    Ok(Facts {
        format: Format::Epub,
        direction: book.direction,
        title: book.title,
        creator: book.creator,
        series: book.series,
        language: book.language,
        page_count: Some(book.page_count as i64),
        sections: book.sections,
        cover: book.cover,
        archive: None,
    })
}

/// A clearer reason for a file that was refused because it is something else altogether.
fn not_a_zip(file: &mut File) -> io::Result<Option<&'static str>> {
    file.seek(SeekFrom::Start(0))?;
    let mut start = Vec::new();
    file.take(8).read_to_end(&mut start)?;
    Ok(match start.as_slice() {
        [b'P', b'K', ..] => None,
        [b'R', b'a', b'r', b'!', ..] => Some("this RAR archive is damaged or unsupported"),
        [b'7', b'z', 0xbc, 0xaf, ..] => Some("this is a 7-Zip archive. Convert it to CBZ first"),
        _ => Some("this is not a ZIP archive, or it is damaged"),
    })
}

/// Metadata and covers are optional. A readable page tree is required.
fn pdf_facts(
    scratch_dir: &Path,
    path: &Path,
    file: &mut File,
    len: u64,
    stem: &str,
) -> Result<(Facts, Option<lopdf::Document>), AddError> {
    let mut window = |from: u64, size: u64| -> io::Result<Vec<u8>> {
        file.seek(SeekFrom::Start(from))?;
        let mut bytes = Vec::new();
        file.by_ref().take(size).read_to_end(&mut bytes)?;
        Ok(bytes)
    };
    let has = |bytes: &[u8], mark: &[u8]| bytes.windows(mark.len()).any(|w| w == mark);
    if !has(&window(0, 1024)?, b"%PDF-") {
        return Err(AddError::Unusable("not a PDF".to_owned()));
    }
    const TAIL: u64 = 64 << 10;
    if !has(&window(len.saturating_sub(TAIL), TAIL)?, b"%%EOF") {
        return Err(AddError::Unusable("the PDF is cut short".to_owned()));
    }
    let unusable = |error: verifier::Failure| AddError::Unusable(error.to_string());
    let (pages, doc) = match BookDetails::local_pdf(path, len) {
        Err(error @ verifier::Failure::Pdf) if len <= 512 << 20 => {
            let mut doc = lopdf::Document::load(path).map_err(|_| unusable(error))?;
            if doc.is_encrypted() || doc.was_encrypted() || !comic_pdf::direct_dimensions(&mut doc) {
                return Err(unusable(error));
            }
            let scratch = ScratchComic::new(scratch_dir, Path::new("dimensions.pdf"))?;
            let size = doc.save(&scratch.0)?.metadata()?.len();
            drop(doc);
            BookDetails::local_pdf(&scratch.0, size).map_err(unusable)?
        }
        result => result.map_err(unusable)?,
    };
    let mut facts = Facts {
        format: Format::Pdf,
        direction: ReadingDirection::Ltr,
        title: None,
        creator: None,
        series: None,
        language: None,
        sections: Vec::new(),
        cover: None,
        page_count: Some(pages as i64),
        archive: None,
    };
    if let Some(doc) = doc {
        let text = |dict: &lopdf::Dictionary, key: &[u8]| {
            let value = dict.get_deref(key, &doc).ok()?;
            clean(&lopdf::decode_text_string(value).ok()?)
        };
        facts.language = doc.catalog().ok().and_then(|c| text(c, b"Lang"));
        if let Ok(info) = doc.trailer.get_deref(b"Info", &doc).and_then(lopdf::Object::as_dict) {
            facts.series = text(info, b"Series");
        }
        facts.creator = BookDetails::pdf_author(&doc);
        facts.title = verifier::pdf_embedded_title(&doc, stem);
        return Ok((facts, Some(doc)));
    }
    Ok((facts, None))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// `sure` when a folder name says what it is.
    Archive {
        format: Format,
        sure: bool,
    },
    Epub,
    Pdf(Option<FormatFamily>),
}

impl Kind {
    /// The same path rules as `inferFormatFromPath` in the web app's bake contract.
    fn of(relative: &Path) -> Option<Self> {
        let extension = relative.extension()?.to_str()?.to_ascii_lowercase();
        let inside = |names: &[&str]| {
            relative.parent().into_iter().flat_map(Path::components).any(|folder| {
                let folder = folder.as_os_str().to_string_lossy().to_lowercase();
                names.contains(&folder.as_str())
            })
        };
        let visual_folder = || {
            if inside(&["webtoon", "webtoons", "manhwa", "strip"]) {
                Some(Format::Webtoon)
            } else if inside(&["comic", "comics", "western", "gn"]) {
                Some(Format::Comic)
            } else {
                None
            }
        };
        let archive = |format, sure| Some(Self::Archive { format, sure });
        match extension.as_str() {
            "epub" => Some(Self::Epub),
            "pdf" => Some(Self::Pdf(visual_folder().map(Format::family)
                .or_else(|| inside(&["manga"]).then_some(FormatFamily::Manga)))),
            "zip" => archive(Format::Comic, false),
            "cbz" | "cbr" => match visual_folder() {
                Some(format) => archive(format, true),
                None => archive(Format::Manga, false),
            },
            _ => None,
        }
    }
}

/// A webtoon can be sold as a paginated print volume. The catalogue identifies
/// the work, while the actual archive determines how to turn its pages.
fn classify(guess: Format, sure: bool, info: &ComicInfo, strip: bool) -> (Format, ReadingDirection) {
    use ReadingDirection::{Ltr, Rtl};
    match (guess, info.direction) {
        (_, Some(Rtl)) => (Format::Manga, Rtl),
        (Format::Webtoon, _) if strip => (Format::Webtoon, Ltr),
        (Format::Webtoon, _) => (Format::Comic, Ltr),
        _ if strip && !sure => (Format::Webtoon, Ltr),
        (_, None) if info.manga == Some(true) => (Format::Manga, Rtl),
        (Format::Manga, None) => (Format::Manga, Rtl),
        _ => (Format::Comic, Ltr),
    }
}

/// Sample the midpoint of each band so covers and credits do not dominate.
fn is_strip(path: &Path, stamp: FileStamp, pages: &[IndexedEntry]) -> bool {
    let bands = pages.len().min(8);
    let shapes = (0..bands).filter_map(|i| {
        let page = &pages[(2 * i + 1) * pages.len() / (2 * bands)];
        let head = read_start(path, stamp, page, 256 << 10).ok()?;
        let reader = image::ImageReader::new(io::Cursor::new(head)).with_guessed_format().ok()?;
        let (width, height) = reader.into_dimensions().ok()?;
        Some((width, height))
    });
    readwan_acquire::rules::quality::is_strip(shapes)
}

fn read_start(path: &Path, stamp: FileStamp, entry: &IndexedEntry, limit: u64) -> Result<Vec<u8>, ArchiveError> {
    let mut bytes = Vec::new();
    PageReader::open(path, stamp, &entry.location)?
        .take(limit)
        .read_to_end(&mut bytes)
        .map_err(|_| ArchiveError::CorruptEntry { name: entry.name.clone() })?;
    Ok(bytes)
}

fn comic_language(xml: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(xml).ok()?.trim_start_matches('\u{feff}');
    let doc = roxmltree::Document::parse(text).ok()?;
    doc.root_element().children().find(|n| n.has_tag_name("LanguageISO"))?.text().and_then(clean)
}

pub fn direction_name(direction: ReadingDirection) -> &'static str {
    match direction {
        ReadingDirection::Ltr => "ltr",
        ReadingDirection::Rtl => "rtl",
        ReadingDirection::VerticalRl => "vertical-rl",
    }
}

/// Lowercase, with numbers padded so volume 2 comes before volume 10.
pub(crate) fn sort_key(title: &str) -> String {
    let mut key = String::new();
    let mut digits = String::new();
    for c in title.to_lowercase().chars().chain(['\0']) {
        if c.is_ascii_digit() {
            digits.push(c);
            continue;
        }
        if !digits.is_empty() {
            key.push_str(&format!("{:0>12}", digits.trim_start_matches('0')));
            digits.clear();
        }
        key.push(c);
    }
    key.pop();
    key
}

/// Volumes of a series share a work, and so do two files of one book.
pub(crate) fn work_id(title: &str, creator: Option<&str>, series: Option<&str>) -> String {
    let key = match series {
        Some(series) => format!("series\n{}", series.to_lowercase()),
        None => format!("title\n{}\n{}", title.to_lowercase(), creator.unwrap_or_default().to_lowercase()),
    };
    hex(&Sha256::digest(key.as_bytes()))[..32].to_owned()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn sha256(file: &mut File) -> io::Result<String> {
    file.seek(SeekFrom::Start(0))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 << 10];
    loop {
        match file.read(&mut buffer)? {
            0 => return Ok(hex(&hasher.finalize())),
            n => hasher.update(&buffer[..n]),
        }
    }
}

/// KOReader's document hash: 1 KiB at 0, 1 KiB, 4 KiB, 16 KiB and so on up to 1 GiB.
fn partial_md5(file: &mut File) -> io::Result<String> {
    let mut hasher = Md5::new();
    for offset in std::iter::once(0).chain((0..=10).map(|i| 1024u64 << (2 * i))) {
        file.seek(SeekFrom::Start(offset))?;
        let mut sample = Vec::with_capacity(1024);
        file.by_ref().take(1024).read_to_end(&mut sample)?;
        if sample.is_empty() {
            break;
        }
        hasher.update(&sample);
    }
    Ok(hex(&hasher.finalize()))
}

/// Open a file only if it is still the one that was imported.
pub fn open_unchanged(path: &Path, stamp: FileStamp) -> Result<File, ArchiveError> {
    let file = File::open(path)?;
    if FileStamp::of(&file)? != stamp {
        return Err(ArchiveError::FileChanged);
    }
    Ok(file)
}

async fn reconcile(db: &mut sqlx::SqliteConnection, id: &str, t: Track, old: Option<&str>) -> Result<(), AddError> {
    let changed = sqlx::query(
        "INSERT INTO server_tracks VALUES(?,?,?,?,?,?)
        ON CONFLICT(edition_id) DO UPDATE SET quality_tier=coalesce(excluded.quality_tier,quality_tier),
        work_key=coalesce(excluded.work_key,work_key),series_id=coalesce(excluded.series_id,series_id)
        WHERE ordinal IS excluded.ordinal AND unit_kind IS excluded.unit_kind
        AND (series_id IS NULL OR series_id IS excluded.series_id)
        AND (work_key IS NULL OR excluded.work_key IS NULL OR work_key=excluded.work_key)",
    )
    .bind(id)
    .bind(t.series_id)
    .bind(t.ordinal)
    .bind(t.kind)
    .bind(t.tier)
    .bind(t.key)
    .execute(&mut *db)
    .await?;
    if changed.rows_affected() != 1 {
        return Err(AddError::Unusable("This file already belongs to another series or unit.".into()));
    }
    if let Some(old) = old
        && old != id
        && sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM server_files WHERE edition_id=?)")
            .bind(old)
            .fetch_one(&mut *db)
            .await?
    {
        crate::manage::retire(db, old, &uuid::Uuid::now_v7().to_string(), Some(id)).await?;
    }
    Ok(())
}

async fn remember_source(
    db: &mut sqlx::SqliteConnection, path: &Path, edition: &str, hash: &str, preserved: bool,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO server_sources(path,edition_id,content_hash,preserved) VALUES(?,?,?,?)
         ON CONFLICT(path) DO UPDATE SET edition_id=excluded.edition_id, content_hash=excluded.content_hash,
           preserved=excluded.preserved, removed=0",
    )
    .bind(path.to_string_lossy()).bind(edition).bind(hash).bind(preserved).execute(db).await?;
    Ok(())
}

async fn link(
    db: &mut sqlx::SqliteConnection, path: &Path, edition: &str, stamp: FileStamp,
    hash: &str, original: Option<(&Path, String)>,
) -> sqlx::Result<()> {
    remember_source(db, path, edition, hash, false).await?;
    if let Some((source, hash)) = original {
        remember_source(db, source, edition, &hash, true).await?;
    }
    // Converted PDFs serve both downloads and pages from the archive index.
    // Register a byte-identical CBZ alias there even on a cached import.
    if !hash.starts_with(edition) {
        sqlx::query(
            "INSERT INTO files(path,edition_id,len,mtime_ns)
             SELECT ?,archive_edition,?,? FROM server_editions
             WHERE id=? AND content_hash=? AND archive_edition IS NOT NULL
             ON CONFLICT(path) DO UPDATE SET edition_id=excluded.edition_id,
               len=excluded.len,mtime_ns=excluded.mtime_ns",
        )
        .bind(path.to_string_lossy()).bind(stamp.len as i64).bind(stamp.mtime_ns)
        .bind(edition).bind(hash).execute(&mut *db).await?;
    }
    sqlx::query(
        "INSERT INTO server_files (path, edition_id, len, mtime_ns) VALUES (?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET edition_id = excluded.edition_id, len = excluded.len,
           mtime_ns = excluded.mtime_ns, missing = 0",
    )
    .bind(path.to_string_lossy())
    .bind(edition)
    .bind(stamp.len as i64)
    .bind(stamp.mtime_ns)
    .execute(db)
    .await?;
    Ok(())
}

/// Move the file if asked to, and return where it is now.
fn settle(
    path: &Path,
    relative: &Path,
    stamp: FileStamp,
    content_hash: &str,
    place: &Place,
) -> Result<(PathBuf, FileStamp), AddError> {
    let Place::Into(folder) = place else { return Ok((path.to_owned(), stamp)) };
    let placed = move_into(path, folder, relative)?;
    // Checked after the move, when nothing can write to it under the old name any more.
    let mut file = File::open(&placed)?;
    let now = FileStamp::of(&file)?;
    if now != stamp && sha256(&mut file)? != content_hash {
        return Err(ArchiveError::FileChanged.into());
    }
    Ok((placed, now))
}

/// Move a file to `folder/relative` without ever replacing another one. A taken name gets a number.
pub fn move_into(from: &Path, folder: &Path, relative: &Path) -> io::Result<PathBuf> {
    place_file(from, folder, relative, true)
}

/// A pending publication already has a durable destination. Never silently
/// choose another path if an unrelated file races the placement.
pub(crate) fn place_file(from: &Path, folder: &Path, relative: &Path, allow_rename: bool) -> io::Result<PathBuf> {
    // Names SQLite can store and every later read can open again.
    let relative = PathBuf::from(relative.to_string_lossy().into_owned());
    let wanted = folder.join(&relative);
    let parent = wanted.parent().unwrap_or(folder);
    fs::create_dir_all(parent)?;
    let stem = wanted.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let extension = wanted.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let mut target = wanted.clone();
    let mut number = 1;
    // An empty file of our own holds the name, so the rename below can only replace that.
    while let Err(error) = OpenOptions::new().write(true).create_new(true).open(&target) {
        if !allow_rename || error.kind() != io::ErrorKind::AlreadyExists {
            return Err(error);
        }
        number += 1;
        target = parent.join(format!("{stem} ({number}){extension}"));
    }
    let moved = match fs::rename(from, &target) {
        Err(error) if error.kind() == io::ErrorKind::CrossesDevices => copy_across(from, parent, &target),
        moved => moved,
    };
    if let Err(error) = moved {
        let _ = fs::remove_file(&target);
        return Err(error);
    }
    Ok(target)
}

/// Copy under a hidden name first, so no scan ever sees half a book.
fn copy_across(from: &Path, parent: &Path, target: &Path) -> io::Result<()> {
    let partial = parent.join(format!(".{}.part", uuid::Uuid::new_v4()));
    let copied = (|| {
        let expected = fs::metadata(from)?.len();
        if fs::copy(from, &partial)? != expected {
            return Err(io::Error::other("the file changed while it was copied"));
        }
        File::open(&partial)?.sync_all()?;
        fs::rename(&partial, target)
    })();
    if copied.is_err() {
        let _ = fs::remove_file(&partial);
        return copied;
    }
    fs::remove_file(from)
}

pub(crate) fn write_whole(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let partial = path.with_extension(format!("{}.part", uuid::Uuid::new_v4()));
    let result = fs::write(&partial, bytes).and_then(|_| fs::rename(&partial, path));
    if result.is_err() {
        let _ = fs::remove_file(partial);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn repeated_receipts_cannot_reassign_the_same_bytes_to_a_different_unit() {
        use sqlx::Connection;
        let mut db = sqlx::SqliteConnection::connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE server_tracks(edition_id TEXT PRIMARY KEY,series_id TEXT,ordinal REAL,unit_kind TEXT,quality_tier TEXT,work_key TEXT)").execute(&mut db).await.unwrap();
        let track = |ordinal| Track {
            series_id: Some("series".into()),
            key: Some("work".into()),
            ordinal,
            kind: "issue".into(),
            tier: Some("A".into()),
        };
        for _ in 0..2 {
            reconcile(&mut db, "same", track(1.), None).await.unwrap();
        }
        // Even inspecting the predecessor would fail here. A conflict must be decided first.
        assert!(matches!(reconcile(&mut db, "same", track(2.), Some("old")).await, Err(AddError::Unusable(_))));
        assert_eq!(
            sqlx::query_scalar::<_, f64>("SELECT ordinal FROM server_tracks").fetch_one(&mut db).await.unwrap(),
            1.
        );
    }

    #[test]
    fn paths_say_what_a_file_is() {
        let archive = |format, sure| Some(Kind::Archive { format, sure });
        for (path, expected) in [
            ("One Piece/v01.cbz", archive(Format::Manga, false)),
            ("Webtoons/Tower/1.CBZ", archive(Format::Webtoon, true)),
            ("comics/Saga.cbz", archive(Format::Comic, true)),
            ("comics.cbz", archive(Format::Manga, false)),
            ("webtoon/a.zip", archive(Format::Comic, false)),
            ("a.epub", Some(Kind::Epub)),
            ("a.PDF", Some(Kind::Pdf(None))),
            ("a.cbr", archive(Format::Manga, false)),
            ("Comics/a.CBR", archive(Format::Comic, true)),
            ("cbz", None),
        ] {
            assert_eq!(Kind::of(Path::new(path)), expected, "{path}");
        }
    }

    #[test]
    fn a_file_describes_itself_better_than_its_extension() {
        use ReadingDirection::{Ltr, Rtl};
        let yes = comic_info::parse(b"<ComicInfo><Manga>Yes</Manga></ComicInfo>").unwrap();
        assert_eq!(classify(Format::Comic, false, &yes, false), (Format::Manga, Rtl));
        let says = |direction| ComicInfo { direction, ..Default::default() };
        for (guess, sure, info, strip, expected) in [
            (Format::Manga, false, None, false, (Format::Manga, Rtl)),
            (Format::Manga, false, Some(Ltr), false, (Format::Comic, Ltr)),
            (Format::Manga, false, None, true, (Format::Webtoon, Ltr)),
            (Format::Manga, false, Some(Rtl), true, (Format::Manga, Rtl)),
            (Format::Comic, false, Some(Rtl), false, (Format::Manga, Rtl)),
            (Format::Comic, false, None, true, (Format::Webtoon, Ltr)),
            (Format::Comic, true, None, true, (Format::Comic, Ltr)),
            (Format::Webtoon, true, Some(Rtl), false, (Format::Manga, Rtl)),
            (Format::Webtoon, true, None, false, (Format::Comic, Ltr)),
            (Format::Webtoon, true, None, true, (Format::Webtoon, Ltr)),
        ] {
            assert_eq!(classify(guess, sure, &says(info), strip), expected, "{guess:?} {sure} {info:?} {strip}");
        }
    }

    #[test]
    fn titles_sort_and_read_naturally() {
        assert!(sort_key("Vol 2") < sort_key("Vol 10"));
        assert!(sort_key("Vol 10") < sort_key("vol 10b"));
    }

    #[test]
    fn partial_md5_matches_koreader() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.epub");
        let bytes: Vec<u8> = (0..20_000u32).map(|i| (i % 251) as u8).collect();
        fs::write(&path, &bytes).unwrap();
        let mut expected = Md5::new();
        for offset in [0, 1024, 4096, 16384] {
            expected.update(&bytes[offset..offset + 1024]);
        }
        assert_eq!(partial_md5(&mut File::open(&path).unwrap()).unwrap(), hex(&expected.finalize()));
    }

    #[test]
    fn moving_never_replaces_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("library");
        for (i, expected) in ["sub/a.cbz", "sub/a (2).cbz", "sub/a (3).cbz"].iter().enumerate() {
            let from = dir.path().join("a.cbz");
            fs::write(&from, [i as u8]).unwrap();
            let placed = move_into(&from, &library, Path::new("sub/a.cbz")).unwrap();
            assert_eq!(placed, library.join(expected));
            assert_eq!(fs::read(placed).unwrap(), [i as u8]);
            assert!(!from.exists());
        }
        let from = dir.path().join("b.cbz");
        fs::write(&from, b"b").unwrap();
        copy_across(&from, &library, &library.join("b.cbz")).unwrap();
        assert_eq!(fs::read(library.join("b.cbz")).unwrap(), b"b");
        assert!(!from.exists());
    }
}
