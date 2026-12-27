//! A 1,000-file library on disk, built from the labelled pages.

use std::{
    fs,
    io::{Cursor, Write},
    path::Path,
};

use readwan_core::ReadingDirection;
use serde::{Deserialize, Serialize};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

use crate::{
    pages::{Class, LabelledPage, labelled_page},
    parallel_map,
    quality::page_ids,
    rng::Rng,
};

pub const FILES: usize = 1000;
/// Imported before the clock starts, and what the simulated readers read.
pub const WARM: usize = 40;
const COPIES: usize = 20;
const MALFORMED: [&str; 10] = [
    "zip-bomb",
    "path-traversal",
    "overlap",
    "truncated",
    "bad-checksum",
    "duplicate-name",
    "encrypted",
    "not-a-zip",
    "no-pages",
    "unreadable-image",
];
const MALFORMED_EACH: usize = 4;
const LONG_VOLUMES: usize = 2;
const LONG_VOLUME_PAGES: usize = 150;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Expected {
    pub files: usize,
    pub editions: usize,
    pub stored: usize,
    pub deflated: usize,
    pub copies: usize,
    pub malformed: usize,
    pub pages: usize,
}

/// Build the library under `root`, or reuse it when an identical one is already there.
pub fn build(root: &Path, seed: u64) -> std::io::Result<Expected> {
    let library = root.join("library");
    let marker = root.join("complete.json");
    let version = format!("{}-{seed:#x}-{}", env!("CARGO_PKG_VERSION"), generator_fingerprint());
    if let Ok(text) = fs::read_to_string(&marker)
        && let Ok((found, expected)) = serde_json::from_str::<(String, Expected)>(&text)
        && found == version
    {
        return Ok(expected);
    }
    fs::create_dir_all(&library)?;
    let pages: Vec<LabelledPage> = parallel_map(&page_ids(), |&(class, i)| labelled_page(seed, class, i));

    let malformed = MALFORMED.len() * MALFORMED_EACH;
    let good = FILES - malformed - COPIES;
    let numbers: Vec<usize> = (0..good).collect();
    let counts = parallel_map(&numbers, |&n| -> std::io::Result<usize> {
        let mut rng = Rng::for_item(seed ^ 0xB00C, n as u64);
        let class = if n % 2 == 0 { Class::MangaGrid } else { Class::WesternGrid };
        let direction = if n % 2 == 0 { ReadingDirection::Rtl } else { ReadingDirection::Ltr };
        // Mostly short chapters, plus a few whole volumes that need several write batches.
        let count = if (WARM..WARM + LONG_VOLUMES).contains(&n) { LONG_VOLUME_PAGES } else { rng.int(1, 4) as usize };
        let mut zip = Zip::new(if is_stored(n) { CompressionMethod::Stored } else { CompressionMethod::Deflated });
        zip.add("ComicInfo.xml", comic_info(n, direction).as_bytes());
        for p in 0..count {
            let class = if p % 4 == 3 { Class::Irregular } else { class };
            let page = &pages[class as usize * 100 + rng.int(0, 99) as usize];
            zip.add(&format!("page{}.{}", p + 1, page.extension), &page.bytes);
        }
        fs::write(library.join(format!("{n:04}.cbz")), zip.finish())?;
        Ok(count)
    });
    let mut expected = Expected {
        files: FILES,
        editions: good,
        stored: numbers.iter().filter(|&&n| is_stored(n)).count(),
        copies: COPIES,
        malformed,
        ..Default::default()
    };
    expected.deflated = good - expected.stored;
    for count in counts {
        expected.pages += count?;
    }
    for i in 0..COPIES {
        fs::copy(library.join(format!("{:04}.cbz", 100 + i)), library.join(format!("copy-{i:02}.cbz")))?;
    }
    for (k, kind) in MALFORMED.iter().enumerate() {
        for i in 0..MALFORMED_EACH {
            let page = &pages[k * MALFORMED_EACH + i];
            fs::write(library.join(format!("bad-{kind}-{i}.cbz")), malformed_archive(kind, i, page))?;
        }
    }
    let again = root.join("library-again");
    if !again.exists() {
        std::os::unix::fs::symlink("library", again)?;
    }
    fs::write(marker, serde_json::to_string(&(version, &expected))?)?;
    Ok(expected)
}

/// Changes whenever the drawing or packing code does, so a stale corpus is never reused.
fn generator_fingerprint() -> u32 {
    let sources = [include_str!("pages.rs"), include_str!("draw.rs"), include_str!("library.rs"), include_str!("rng.rs")];
    let mut crc = flate2::Crc::new();
    sources.iter().for_each(|s| crc.update(s.as_bytes()));
    crc.sum()
}

fn is_stored(n: usize) -> bool {
    (n / 2).is_multiple_of(2)
}

fn comic_info(n: usize, direction: ReadingDirection) -> String {
    let manga = if direction == ReadingDirection::Rtl { "YesAndRightToLeft" } else { "No" };
    format!("<?xml version=\"1.0\"?><ComicInfo><Title>Book {n}</Title><Manga>{manga}</Manga></ComicInfo>")
}

struct Zip {
    writer: ZipWriter<Cursor<Vec<u8>>>,
    method: CompressionMethod,
}

impl Zip {
    fn new(method: CompressionMethod) -> Self {
        Self { writer: ZipWriter::new(Cursor::new(Vec::new())), method }
    }
    fn add(&mut self, name: &str, data: &[u8]) {
        let options = SimpleFileOptions::default().compression_method(self.method).compression_level(
            (self.method == CompressionMethod::Deflated).then_some(6),
        );
        self.writer.start_file(name, options).expect("start entry");
        self.writer.write_all(data).expect("write entry");
    }
    fn finish(self) -> Vec<u8> {
        self.writer.finish().expect("finish archive").into_inner()
    }
}

fn malformed_archive(kind: &str, i: usize, page: &LabelledPage) -> Vec<u8> {
    let method = if i.is_multiple_of(2) { CompressionMethod::Stored } else { CompressionMethod::Deflated };
    let mut zip = Zip::new(method);
    let title = comic_info(9000 + i, ReadingDirection::Ltr);
    zip.add("ComicInfo.xml", format!("{title}<!-- {kind} -->").as_bytes());
    match kind {
        "zip-bomb" => {
            zip.method = CompressionMethod::Deflated;
            zip.add("page1.png", &vec![0u8; (30 + i) << 20]);
        }
        "path-traversal" => zip.add(["../page1.jpg", "/page1.jpg", "a/../../p.jpg", "C:/page1.jpg"][i], &page.bytes),
        "no-pages" => zip.add("readme.txt", b"nothing to read"),
        "unreadable-image" => zip.add("page1.jpg", &page.bytes[page.bytes.len() / 2..]),
        "not-a-zip" => return page.bytes.clone(),
        _ => {
            zip.add("page1.jpg", &page.bytes);
            zip.add("page2.jpg", &page.bytes);
        }
    }
    let mut bytes = zip.finish();
    let directory: Vec<usize> = find_all(&bytes, b"PK\x01\x02");
    match kind {
        "truncated" => bytes.truncate(bytes.len() * 2 / 3),
        "overlap" => {
            let (first, second) = (directory[1] + 42, directory[2] + 42);
            bytes.copy_within(first..first + 4, second);
        }
        "bad-checksum" => {
            // Both copies of the checksum, so only reading the data can reveal it.
            let local = find_all(&bytes, b"PK\x03\x04")[2];
            bytes[local + 14] ^= 0xff;
            bytes[directory[2] + 16] ^= 0xff;
        }
        "duplicate-name" => find_all(&bytes, b"page2.jpg").into_iter().for_each(|at| bytes[at + 4] = b'1'),
        "encrypted" => directory.iter().for_each(|&at| bytes[at + 8] |= 1),
        _ => {}
    }
    bytes
}

fn find_all(hay: &[u8], needle: &[u8]) -> Vec<usize> {
    hay.windows(needle.len()).enumerate().filter(|(_, w)| *w == needle).map(|(i, _)| i).collect()
}
