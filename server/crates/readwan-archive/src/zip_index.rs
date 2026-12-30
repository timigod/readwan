//! Reads a ZIP central directory once and turns it into byte ranges that are safe to serve.

use std::{
    cmp::Ordering,
    fs::File,
    io::{self, BufReader, Read, Seek, SeekFrom},
    path::Path,
    time::UNIX_EPOCH,
};

use serde::{Deserialize, Serialize};

use crate::{ArchiveError, serve::PageLocation};

#[derive(Debug, Clone)]
pub struct ArchiveLimits {
    pub max_entries: usize,
    pub max_expanded_bytes: u64,
    pub max_entry_bytes: u64,
    /// Highest allowed decoded:compressed ratio for entries above `ratio_floor_bytes`.
    pub max_ratio: u64,
    pub ratio_floor_bytes: u64,
}

impl Default for ArchiveLimits {
    fn default() -> Self {
        Self {
            max_entries: 10_000,
            max_expanded_bytes: 8 << 30,
            max_entry_bytes: 64 << 20,
            max_ratio: 100,
            ratio_floor_bytes: 1 << 20,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CompressionMethod {
    Stored,
    Deflated,
}

/// Size and modification time, used to notice that a file was replaced after indexing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileStamp {
    pub len: u64,
    pub mtime_ns: i64,
}

impl FileStamp {
    pub fn of(file: &File) -> io::Result<Self> {
        let meta = file.metadata()?;
        let mtime = meta.modified()?.duration_since(UNIX_EPOCH).unwrap_or_default();
        Ok(Self { len: meta.len(), mtime_ns: mtime.as_nanos() as i64 })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexedEntry {
    pub name: String,
    pub location: PageLocation,
}

#[derive(Debug)]
pub struct ZipIndex {
    pub stamp: FileStamp,
    /// A container declaration is enough to require EPUB package validation.
    pub is_epub: bool,
    /// Comic pages in natural reading order. EPUB artwork is never a comic page.
    pub pages: Vec<IndexedEntry>,
    /// All regular entries, including metadata and non-image payloads.
    pub entries: Vec<IndexedEntry>,
    pub comic_info: Option<IndexedEntry>,
}

pub fn index_zip(path: &Path, limits: &ArchiveLimits) -> Result<ZipIndex, ArchiveError> {
    let index = inspect_zip(path, limits)?;
    if index.pages.is_empty() {
        return Err(ArchiveError::NoPages);
    }
    Ok(index)
}

/// Apply the same directory checks to containers that need not contain comic pages.
pub fn inspect_zip(path: &Path, limits: &ArchiveLimits) -> Result<ZipIndex, ArchiveError> {
    let mut file = File::open(path)?;
    let stamp = FileStamp::of(&file)?;
    let declared = declared_entries(&mut file, stamp.len)?;
    if declared > limits.max_entries as u64 {
        return Err(ArchiveError::TooManyEntries { limit: limits.max_entries });
    }
    let mut archive = zip::ZipArchive::new(BufReader::new(file))?;
    // The reader keys entries by name, so a repeated name shows up as a missing entry.
    if archive.len() as u64 != declared {
        return Err(ArchiveError::AmbiguousDirectory);
    }

    let body_end = archive.central_directory_start();
    let mut expanded = 0u64;
    let mut spans = Vec::with_capacity(archive.len());
    let mut pages = Vec::new();
    let mut entries = Vec::new();
    let mut comic_info = None;
    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i)?;
        let name = entry.name()?.into_owned();
        if !is_safe_path(&name) {
            return Err(ArchiveError::UnsafePath { name });
        }
        let method = match entry.compression() {
            zip::CompressionMethod::Stored => Some(CompressionMethod::Stored),
            zip::CompressionMethod::Deflated => Some(CompressionMethod::Deflated),
            _ => None,
        };
        let (Some(method), false, false) = (method, entry.encrypted(), entry.is_symlink()) else {
            return Err(ArchiveError::UnsupportedEntry { name });
        };
        let data_offset = entry.data_start().ok_or(ArchiveError::AmbiguousDirectory)?;
        let location = PageLocation {
            data_offset,
            compressed_length: entry.compressed_size(),
            decoded_length: entry.size(),
            method,
            crc32: entry.crc32(),
        };
        spans.push((entry.header_start(), data_offset.saturating_add(location.compressed_length)));

        if location.decoded_length > limits.max_entry_bytes {
            return Err(ArchiveError::TooLarge { limit: limits.max_entry_bytes });
        }
        expanded = expanded.saturating_add(location.decoded_length);
        if expanded > limits.max_expanded_bytes {
            return Err(ArchiveError::TooLarge { limit: limits.max_expanded_bytes });
        }
        if location.decoded_length > limits.ratio_floor_bytes
            && location.decoded_length / location.compressed_length.max(1) > limits.max_ratio
        {
            return Err(ArchiveError::CompressionRatio { name, limit: limits.max_ratio });
        }
        if method == CompressionMethod::Stored && location.compressed_length != location.decoded_length {
            return Err(ArchiveError::CorruptEntry { name });
        }

        if entry.is_dir() {
            continue;
        }
        entries.push(IndexedEntry { name: name.clone(), location });
        if is_clutter(&name) {
            continue;
        }
        let base = name.rsplit('/').next().unwrap_or(&name);
        if base.eq_ignore_ascii_case("ComicInfo.xml") {
            comic_info.get_or_insert(IndexedEntry { name, location });
        } else if is_page_image(base) {
            pages.push(IndexedEntry { name, location });
        }
    }

    spans.sort_unstable();
    let disjoint = spans.windows(2).all(|w| w[0].1 <= w[1].0);
    if !disjoint || spans.last().is_some_and(|s| s.1 > body_end) {
        return Err(ArchiveError::OverlappingEntries);
    }
    let is_epub = epub_container(path, stamp, &entries)?;
    if is_epub {
        pages.clear();
    } else {
        pages.sort_by(|a, b| natural_cmp(&a.name, &b.name));
    }
    Ok(ZipIndex { stamp, is_epub, pages, entries, comic_info })
}

// The package path in container.xml need not end in .opf. Leave resolution and
// validation to the book reader, even for damaged books with a usable jacket.
fn epub_container(path: &Path, stamp: FileStamp, entries: &[IndexedEntry]) -> Result<bool, ArchiveError> {
    for entry in entries {
        if entry.name.eq_ignore_ascii_case("META-INF/container.xml") {
            return Ok(true);
        }
        if entry.name.eq_ignore_ascii_case("mimetype") && entry.location.decoded_length <= 256 {
            let mut bytes = Vec::new();
            crate::PageReader::open(path, stamp, &entry.location)?
                .read_to_end(&mut bytes)
                .map_err(|_| ArchiveError::CorruptEntry { name: entry.name.clone() })?;
            if bytes.trim_ascii() == b"application/epub+zip" {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Entry count from the end-of-central-directory record, read before anything is allocated for
/// the entries themselves.
fn declared_entries(file: &mut File, len: u64) -> Result<u64, ArchiveError> {
    const RECORD: usize = 22;
    const LOCATOR64: usize = 20;
    let tail_len = len.min((u16::MAX as usize + RECORD + LOCATOR64) as u64);
    file.seek(SeekFrom::Start(len - tail_len))?;
    let mut tail = Vec::with_capacity(tail_len as usize);
    file.by_ref().take(tail_len).read_to_end(&mut tail)?;
    let u16_at = |b: &[u8], i: usize| u16::from_le_bytes([b[i], b[i + 1]]) as u64;

    let record = (0..=tail.len().saturating_sub(RECORD))
        .rev()
        .find(|&i| {
            tail[i..].starts_with(b"PK\x05\x06")
                && tail.len() >= i + RECORD
                && i + RECORD + u16_at(&tail, i + 20) as usize <= tail.len()
        })
        .ok_or(ArchiveError::AmbiguousDirectory)?;
    let count = u16_at(&tail, record + 10);

    if record >= LOCATOR64 && tail[record - LOCATOR64..].starts_with(b"PK\x06\x07") {
        let at = record - LOCATOR64 + 8;
        let offset = u64::from_le_bytes(tail[at..at + 8].try_into().expect("eight bytes"));
        let mut head = [0u8; 40];
        file.seek(SeekFrom::Start(offset))?;
        file.read_exact(&mut head)?;
        if !head.starts_with(b"PK\x06\x06") {
            return Err(ArchiveError::AmbiguousDirectory);
        }
        return Ok(u64::from_le_bytes(head[32..40].try_into().expect("eight bytes")));
    }
    Ok(count)
}

fn is_safe_path(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('/')
        && !name.contains(['\\', '\0'])
        && name.as_bytes().get(1) != Some(&b':')
        && !name.split('/').any(|part| part == "..")
}

fn is_clutter(name: &str) -> bool {
    name.split('/').any(|part| part.starts_with('.') || part == "__MACOSX")
}

fn is_page_image(base: &str) -> bool {
    base.rsplit_once('.').is_some_and(|(_, ext)| {
        ["jpg", "jpeg", "png", "webp"].iter().any(|known| ext.eq_ignore_ascii_case(known))
    })
}

/// Compare so that `page2` sorts before `page10`.
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut x, mut y) = (a.as_bytes(), b.as_bytes());
    loop {
        match (x.first(), y.first()) {
            (Some(p), Some(q)) if p.is_ascii_digit() && q.is_ascii_digit() => {
                let (dx, rest_x) = take_number(x);
                let (dy, rest_y) = take_number(y);
                let order = dx.len().cmp(&dy.len()).then_with(|| dx.cmp(dy));
                if order.is_ne() {
                    return order;
                }
                (x, y) = (rest_x, rest_y);
            }
            (Some(p), Some(q)) => {
                let order = p.to_ascii_lowercase().cmp(&q.to_ascii_lowercase());
                if order.is_ne() {
                    return order;
                }
                (x, y) = (&x[1..], &y[1..]);
            }
            // Same up to case and leading zeros: fall back to bytes so the order stays total.
            (None, None) => return a.cmp(b),
            (p, q) => return p.is_some().cmp(&q.is_some()),
        }
    }
}

/// Split off a digit run, without its leading zeros.
fn take_number(s: &[u8]) -> (&[u8], &[u8]) {
    let end = s.iter().position(|c| !c.is_ascii_digit()).unwrap_or(s.len());
    let zeros = s[..end].iter().position(|&c| c != b'0').unwrap_or(end);
    (&s[zeros..end], &s[end..])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{ZipBuilder, png_page};

    fn index(path: &Path) -> Result<ZipIndex, ArchiveError> {
        index_zip(path, &ArchiveLimits::default())
    }

    #[test]
    fn pages_come_out_in_natural_order_without_clutter() {
        let png = png_page(8, 8);
        let path = ZipBuilder::new()
            .deflated("ch1/page10.png", &png)
            .stored("ch1/page2.png", &png)
            .stored("ch1/Page1.PNG", &png)
            .stored("__MACOSX/ch1/page1.png", &png)
            .stored("ch1/.hidden.png", &png)
            .stored("notes.txt", b"hi")
            .deflated("ComicInfo.xml", b"<ComicInfo/>")
            .write();
        let index = index(&path).unwrap();
        let names: Vec<_> = index.pages.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["ch1/Page1.PNG", "ch1/page2.png", "ch1/page10.png"]);
        assert_eq!(index.comic_info.unwrap().name, "ComicInfo.xml");
        let methods: Vec<_> = index.pages.iter().map(|p| p.location.method).collect();
        use CompressionMethod::*;
        assert_eq!(methods, [Stored, Stored, Deflated]);

        // The stored offset really is where the bytes are.
        let bytes = std::fs::read(&path).unwrap();
        let at = index.pages[0].location;
        assert_eq!(&bytes[at.data_offset as usize..][..at.compressed_length as usize], png);
        assert_eq!(at.crc32, crc32fast::hash(&png));
    }

    #[test]
    fn epub_artwork_is_never_indexed_as_comic_pages() {
        let cover = png_page(8, 8);
        for (name, bytes) in [
            ("mimetype", b"application/epub+zip".as_slice()),
            ("META-INF/container.xml", b"<container/>"),
        ] {
            let path = ZipBuilder::new().stored("jacket.png", &cover).deflated(name, bytes).write();
            assert!(inspect_zip(&path, &Default::default()).unwrap().is_epub);
            assert!(matches!(index(&path), Err(ArchiveError::NoPages)));
        }
        let path = ZipBuilder::new().stored("mimetype", b"image/png").stored("1.png", &cover).write();
        assert_eq!(index(&path).unwrap().pages.len(), 1);
    }

    #[test]
    fn natural_order_handles_zeros_and_long_numbers() {
        let mut names = ["p010", "p9", "p1", "p01", "p99999999999999999999999", "p", "q0"];
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(names, ["p", "p01", "p1", "p9", "p010", "p99999999999999999999999", "q0"]);
    }

    #[test]
    fn unsafe_paths_are_refused() {
        for name in ["../up.png", "a/../../b.png", "/etc/x.png", "C:/x.png", "a\\..\\b.png"] {
            let path = ZipBuilder::new().stored(name, b"x").write();
            assert!(matches!(index(&path), Err(ArchiveError::UnsafePath { .. })), "{name}");
        }
        assert!(is_safe_path("a..b/c...png"));
    }

    #[test]
    fn bombs_are_refused_from_the_directory_alone() {
        let zeros = vec![0u8; 4 << 20];
        let path = ZipBuilder::new().deflated("p.png", &zeros).write();
        assert!(matches!(index(&path), Err(ArchiveError::CompressionRatio { .. })));

        let small = ArchiveLimits { max_expanded_bytes: 1000, max_ratio: u64::MAX, ..Default::default() };
        let path = ZipBuilder::new().stored("1.png", &[1; 600]).stored("2.png", &[1; 600]).write();
        assert!(matches!(index_zip(&path, &small), Err(ArchiveError::TooLarge { limit: 1000 })));
        let small = ArchiveLimits { max_entry_bytes: 500, ..Default::default() };
        assert!(matches!(index_zip(&path, &small), Err(ArchiveError::TooLarge { limit: 500 })));
        let few = ArchiveLimits { max_entries: 1, ..Default::default() };
        assert!(matches!(index_zip(&path, &few), Err(ArchiveError::TooManyEntries { limit: 1 })));
    }

    #[test]
    fn overlapping_and_duplicate_entries_are_refused() {
        let path = ZipBuilder::new().stored("1.png", &[1; 64]).stored("2.png", &[1; 64]).write();
        let good = std::fs::read(&path).unwrap();

        // Point the second directory record at the first entry's local header.
        let mut overlap = good.clone();
        let second = find_all(&good, b"PK\x01\x02")[1];
        overlap[second + 42..second + 46].copy_from_slice(&0u32.to_le_bytes());
        std::fs::write(&path, &overlap).unwrap();
        assert!(matches!(index(&path), Err(ArchiveError::OverlappingEntries)));

        // Give both entries the same name.
        let mut twin = good.clone();
        for at in find_all(&good, b"2.png") {
            twin[at] = b'1';
        }
        std::fs::write(&path, &twin).unwrap();
        assert!(matches!(index(&path), Err(ArchiveError::AmbiguousDirectory)));
    }

    #[test]
    fn damaged_or_empty_archives_are_refused() {
        let path = ZipBuilder::new().stored("1.png", &[1; 5000]).write();
        let good = std::fs::read(&path).unwrap();
        std::fs::write(&path, &good[..good.len() / 2]).unwrap();
        assert!(matches!(index(&path), Err(ArchiveError::AmbiguousDirectory)));
        std::fs::write(&path, b"").unwrap();
        assert!(index(&path).is_err());
        let path = ZipBuilder::new().stored("readme.txt", b"x").write();
        assert!(matches!(index(&path), Err(ArchiveError::NoPages)));
    }

    fn find_all(hay: &[u8], needle: &[u8]) -> Vec<usize> {
        (0..hay.len()).filter(|&i| hay[i..].starts_with(needle)).collect()
    }
}
