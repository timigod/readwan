//! Adding files to the library: what a file is, whether it is already known, and where it goes.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

use md5::Md5;
use readwan_archive::{
    ArchiveError, ArchiveLimits, ImportOptions, PageReader, Store,
    comic_info::{self, ComicInfo},
    import::ImportError,
    import_file, index_zip,
    zip_index::{FileStamp, IndexedEntry},
};
use readwan_core::ReadingDirection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    db::{Db, now},
    epub::{self, EpubError, clean},
    images,
};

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
    covers: PathBuf,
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
    /// In the archive crate's page index: its id and number of pages.
    archive: Option<(i64, i64)>,
}

impl Library {
    pub fn new(db: Db, archive: Store, covers: PathBuf) -> Self {
        Self { db, archive, covers }
    }

    pub fn cover_path(&self, edition: &str) -> PathBuf {
        self.covers.join(format!("{edition}.jpg"))
    }

    /// Add one file. `relative` is its path inside the library or incoming folder; the folders in
    /// it help tell a webtoon from a comic.
    pub async fn add(&self, path: &Path, relative: &Path, place: Place) -> Result<Outcome, AddError> {
        let (library, path, relative) = (self.clone(), path.to_owned(), relative.to_owned());
        let runtime = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || library.add_blocking(&runtime, &path, &relative, &place))
            .await
            .unwrap_or_else(|stopped| {
                let reason = "the file could not be read".to_owned();
                // A decoder that panics on a file has found a broken file. A shutdown has not.
                Err(if stopped.is_panic() { AddError::Unusable(reason) } else { AddError::Later(reason) })
            })
    }

    fn add_blocking(
        &self,
        runtime: &tokio::runtime::Handle,
        path: &Path,
        relative: &Path,
        place: &Place,
    ) -> Result<Outcome, AddError> {
        let kind = Kind::of(relative).ok_or_else(|| {
            AddError::Unusable("this kind of file is not supported. Use CBZ, ZIP, EPUB or PDF".to_owned())
        })?;
        let mut file = File::open(path)?;
        let stamp = FileStamp::of(&file)?;
        if matches!(place, Place::Here)
            && let Some(edition) = runtime.block_on(self.known_file(path, stamp))?
        {
            return Ok(Outcome::Unchanged(edition));
        }
        let content_hash = sha256(&mut file)?;
        let id = content_hash[..32].to_owned();

        if runtime.block_on(self.is_known(&id))? {
            if matches!(place, Place::Into(_)) && runtime.block_on(self.has_live_file(&id))? {
                fs::remove_file(path)?;
                return Ok(Outcome::AlreadyKnown(id));
            }
            let (path, stamp) = settle(path, relative, stamp, &content_hash, place)?;
            runtime.block_on(async {
                let mut write = self.db.begin().await?;
                link(&mut write, &path, &id, stamp).await?;
                write.commit().await
            })?;
            return Ok(Outcome::AlreadyKnown(id));
        }

        let partial_md5 = partial_md5(&mut file)?;
        let facts = match kind {
            Kind::Archive { format, sure } => self.picture_facts(runtime, path, &content_hash, format, sure),
            Kind::Epub => book_facts(path),
            Kind::Pdf => pdf_facts(&mut file, stamp.len),
        };
        let facts = match facts {
            Err(AddError::Unusable(reason)) if kind != Kind::Pdf => {
                Err(AddError::Unusable(not_a_zip(&mut file)?.map_or(reason, str::to_owned)))
            }
            facts => facts,
        }?;
        if FileStamp::of(&File::open(path)?)? != stamp {
            return Err(ArchiveError::FileChanged.into());
        }
        if let Some(cover) = &facts.cover {
            write_whole(&self.cover_path(&id), cover)?;
        }
        let title = facts.title.clone().unwrap_or_else(|| title_from(relative));
        let (path, stamp) = settle(path, relative, stamp, &content_hash, place)?;
        runtime.block_on(self.insert(&id, &content_hash, &partial_md5, &title, facts, &path, stamp))?;
        Ok(Outcome::Added(id))
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert(
        &self,
        id: &str,
        content_hash: &str,
        partial_md5: &str,
        title: &str,
        facts: Facts,
        path: &Path,
        stamp: FileStamp,
    ) -> Result<(), AddError> {
        let Facts { format, direction, creator, series, language, sections, cover, archive, .. } = facts;
        let search_text = [Some(title), creator.as_deref(), series.as_deref()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join("\n")
            .to_lowercase();
        let mut write = self.db.begin().await?;
        sqlx::query(
            "INSERT INTO server_editions (id, work_id, content_hash, partial_md5, format, direction, title, creator,
               series, language, search_text, sort_key, byte_length, page_count, sections, has_cover,
               archive_edition, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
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
        .bind(stamp.len as i64)
        .bind(archive.map(|(_, pages)| pages))
        .bind(serde_json::to_string(&sections)?)
        .bind(cover.is_some())
        .bind(archive.map(|(edition, _)| edition))
        .bind(now())
        .execute(&mut *write)
        .await?;
        link(&mut write, path, id, stamp).await?;
        write.commit().await?;
        Ok(())
    }

    async fn known_file(&self, path: &Path, stamp: FileStamp) -> sqlx::Result<Option<String>> {
        let known: Option<(String, bool)> = sqlx::query_as(
            "SELECT edition_id, missing FROM server_files WHERE path = ? AND len = ? AND mtime_ns = ?",
        )
        .bind(path.to_string_lossy())
        .bind(stamp.len as i64)
        .bind(stamp.mtime_ns)
        .fetch_optional(&self.db.read)
        .await?;
        let Some((edition, missing)) = known else { return Ok(None) };
        if missing {
            // The same file is back, for instance after a disk was mounted again.
            let mut write = self.db.begin().await?;
            link(&mut write, path, &edition, stamp).await?;
            write.commit().await?;
        }
        Ok(Some(edition))
    }

    async fn is_known(&self, id: &str) -> sqlx::Result<bool> {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM server_editions WHERE id = ?)")
            .bind(id)
            .fetch_one(&self.db.read)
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
            sqlx::query_as("SELECT path, len, mtime_ns FROM server_files WHERE edition_id = ? AND missing = 0")
                .bind(id)
                .fetch_all(&self.db.read)
                .await?;
        Ok(rows
            .into_iter()
            .map(|(path, len, mtime_ns)| (path.into(), FileStamp { len: len as u64, mtime_ns }))
            .collect())
    }

    /// Hide books whose files are gone from `folder`. Their reading progress stays.
    pub async fn mark_missing(&self, folder: &Path) -> sqlx::Result<()> {
        let paths: Vec<String> = sqlx::query_scalar("SELECT path FROM server_files WHERE missing = 0")
            .fetch_all(&self.db.read)
            .await?;
        let gone = |path: &String| {
            Path::new(path).starts_with(folder)
                && matches!(fs::metadata(path), Err(e) if e.kind() == io::ErrorKind::NotFound)
        };
        let gone: Vec<String> = paths.into_iter().filter(gone).collect();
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
        content_hash: &str,
        guess: Format,
        sure: bool,
    ) -> Result<Facts, AddError> {
        let index = index_zip(path, &ArchiveLimits::default())?;
        let xml = match &index.comic_info {
            Some(entry) => read_start(path, index.stamp, entry, 1 << 20)?,
            None => Vec::new(),
        };
        let info = comic_info::parse(&xml).unwrap_or_default();
        let (creator, language) = credits(&xml);
        let (format, direction) = classify(guess, sure, &info, is_strip(path, index.stamp, &index.pages));

        let options = ImportOptions { default_direction: direction, ..Default::default() };
        import_file(runtime, &self.archive, path, &options).map_err(|error| match error {
            ImportError::Archive(error) => error.into(),
            ImportError::Store(error) => AddError::Later(error.to_string()),
        })?;
        // The page index is found by content, so a file swapped in the meantime finds nothing.
        let archive: Option<(i64, i64)> =
            runtime.block_on(sqlx::query_as("SELECT id, page_count FROM editions WHERE content_hash = ? AND ready = 1")
                .bind(content_hash)
                .fetch_optional(&self.db.read))?;
        let archive = archive.ok_or(ArchiveError::FileChanged)?;
        let first = read_start(path, index.stamp, &index.pages[0], ArchiveLimits::default().max_entry_bytes)?;
        Ok(Facts {
            format,
            direction,
            title: info.title.as_deref().and_then(clean),
            creator,
            series: info.series.as_deref().and_then(clean),
            language,
            sections: Vec::new(),
            cover: images::jpeg_at_most(&first, images::COVER_WIDTH),
            archive: Some(archive),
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
        sections: book.sections,
        cover: book.cover.and_then(|bytes| images::jpeg_at_most(&bytes, images::COVER_WIDTH)),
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
        [b'R', b'a', b'r', b'!', ..] => Some("this is a RAR archive. Convert it to CBZ first"),
        [b'7', b'z', 0xbc, 0xaf, ..] => Some("this is a 7-Zip archive. Convert it to CBZ first"),
        _ => Some("this is not a ZIP archive, or it is damaged"),
    })
}

/// The browser does the real parsing. This only turns away other files and cut-off downloads.
fn pdf_facts(file: &mut File, len: u64) -> Result<Facts, AddError> {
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
    Ok(Facts {
        format: Format::Pdf,
        direction: ReadingDirection::Ltr,
        title: None,
        creator: None,
        series: None,
        language: None,
        sections: Vec::new(),
        cover: None,
        archive: None,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// `sure` when a folder name says what it is.
    Archive { format: Format, sure: bool },
    Epub,
    Pdf,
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
        let archive = |format, sure| Some(Self::Archive { format, sure });
        match extension.as_str() {
            "epub" => Some(Self::Epub),
            "pdf" => Some(Self::Pdf),
            "zip" => archive(Format::Comic, false),
            "cbz" if inside(&["webtoon", "webtoons", "manhwa", "strip"]) => archive(Format::Webtoon, true),
            "cbz" if inside(&["comic", "comics", "western", "gn"]) => archive(Format::Comic, true),
            "cbz" => archive(Format::Manga, false),
            _ => None,
        }
    }
}

/// What the file says about itself beats a guess from its extension, but not a folder name.
fn classify(guess: Format, sure: bool, info: &ComicInfo, strip: bool) -> (Format, ReadingDirection) {
    use ReadingDirection::{Ltr, Rtl};
    match (guess, info.direction) {
        (Format::Webtoon, _) => (Format::Webtoon, Ltr),
        (_, Some(Rtl)) => (Format::Manga, Rtl),
        _ if strip && !sure => (Format::Webtoon, Ltr),
        (Format::Manga, None) => (Format::Manga, Rtl),
        _ => (Format::Comic, Ltr),
    }
}

/// Whether most of the first pages are much taller than any printed page.
fn is_strip(path: &Path, stamp: FileStamp, pages: &[IndexedEntry]) -> bool {
    let shapes: Vec<bool> = pages
        .iter()
        .take(8)
        .filter_map(|page| {
            let head = read_start(path, stamp, page, 256 << 10).ok()?;
            let reader = image::ImageReader::new(io::Cursor::new(head)).with_guessed_format().ok()?;
            let (width, height) = reader.into_dimensions().ok()?;
            Some(height as u64 * 2 > width as u64 * 5)
        })
        .collect();
    shapes.iter().filter(|&&tall| tall).count() * 2 > shapes.len()
}

fn read_start(path: &Path, stamp: FileStamp, entry: &IndexedEntry, limit: u64) -> Result<Vec<u8>, ArchiveError> {
    let mut bytes = Vec::new();
    PageReader::open(path, stamp, &entry.location)?
        .take(limit)
        .read_to_end(&mut bytes)
        .map_err(|_| ArchiveError::CorruptEntry { name: entry.name.clone() })?;
    Ok(bytes)
}

/// Writer and language from `ComicInfo.xml`.
fn credits(xml: &[u8]) -> (Option<String>, Option<String>) {
    let text = std::str::from_utf8(xml).unwrap_or_default().trim_start_matches('\u{feff}');
    let Ok(doc) = roxmltree::Document::parse(text) else { return (None, None) };
    let field = |tag: &str| doc.root_element().children().find(|n| n.has_tag_name(tag))?.text().and_then(clean);
    (field("Writer"), field("LanguageISO"))
}

pub fn direction_name(direction: ReadingDirection) -> &'static str {
    match direction {
        ReadingDirection::Ltr => "ltr",
        ReadingDirection::Rtl => "rtl",
        ReadingDirection::VerticalRl => "vertical-rl",
    }
}

/// `one_piece-v01.cbz` reads as "one piece v01".
fn title_from(relative: &Path) -> String {
    let stem = relative.file_stem().unwrap_or_default().to_string_lossy().replace(['_', '-'], " ");
    clean(&stem).unwrap_or_else(|| "Untitled".to_owned())
}

/// Lowercase, with numbers padded so volume 2 comes before volume 10.
fn sort_key(title: &str) -> String {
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
fn work_id(title: &str, creator: Option<&str>, series: Option<&str>) -> String {
    let key = match series {
        Some(series) => format!("series\n{}", series.to_lowercase()),
        None => format!("title\n{}\n{}", title.to_lowercase(), creator.unwrap_or_default().to_lowercase()),
    };
    hex(&Sha256::digest(key.as_bytes()))[..32].to_owned()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256(file: &mut File) -> io::Result<String> {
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

async fn link(db: &mut sqlx::SqliteConnection, path: &Path, edition: &str, stamp: FileStamp) -> sqlx::Result<()> {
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
        if error.kind() != io::ErrorKind::AlreadyExists {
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

fn write_whole(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let partial = path.with_extension(format!("{}.part", uuid::Uuid::new_v4()));
    fs::write(&partial, bytes)?;
    fs::rename(partial, path)
}

#[cfg(test)]
mod tests {
    use super::*;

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
            ("a.PDF", Some(Kind::Pdf)),
            ("a.cbr", None),
            ("cbz", None),
        ] {
            assert_eq!(Kind::of(Path::new(path)), expected, "{path}");
        }
    }

    #[test]
    fn a_file_describes_itself_better_than_its_extension() {
        use ReadingDirection::{Ltr, Rtl};
        let says = |direction| ComicInfo { direction, ..Default::default() };
        for (guess, sure, info, strip, expected) in [
            (Format::Manga, false, None, false, (Format::Manga, Rtl)),
            (Format::Manga, false, Some(Ltr), false, (Format::Comic, Ltr)),
            (Format::Manga, false, None, true, (Format::Webtoon, Ltr)),
            (Format::Manga, false, Some(Rtl), true, (Format::Manga, Rtl)),
            (Format::Comic, false, Some(Rtl), false, (Format::Manga, Rtl)),
            (Format::Comic, false, None, true, (Format::Webtoon, Ltr)),
            (Format::Comic, true, None, true, (Format::Comic, Ltr)),
            (Format::Webtoon, true, Some(Rtl), false, (Format::Webtoon, Ltr)),
        ] {
            assert_eq!(classify(guess, sure, &says(info), strip), expected, "{guess:?} {sure} {info:?} {strip}");
        }
    }

    #[test]
    fn titles_sort_and_read_naturally() {
        assert_eq!(title_from(Path::new("a/one_piece-v01.cbz")), "one piece v01");
        assert_eq!(title_from(Path::new("a/__.cbz")), "Untitled");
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
