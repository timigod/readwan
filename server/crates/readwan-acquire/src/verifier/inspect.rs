use super::{BookDetails, Failure, Format, cover, rules::drm};
use crate::types::FormatFamily;
use readwan_archive::{
    ArchiveError, ArchiveLimits, PageReader, ZipIndex,
    book_info::resolve,
    comic_info,
    page_image::read_page_image,
    zip_index::{IndexedEntry, inspect_zip},
};
use roxmltree::{Document, ParsingOptions};
use std::{collections::HashMap, fs::File, io::Read, path::Path};

type Check<T> = Result<T, Failure>;

/// Inspects the bytes on disk. Call on a blocking thread.
pub fn inspect(path: &Path, family: FormatFamily, claim: Option<Format>) -> Check<Format> {
    inspect_book(path, family, claim).map(|(format, _)| format)
}

/// Inspect an original file, falling back to its own filename for missing fields.
pub fn inspect_book(
    path: &Path,
    family: FormatFamily,
    claim: Option<Format>,
) -> Check<(Format, BookDetails)> {
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    inspect_as(path, family, claim, &stem)
}

pub(super) fn inspect_as(
    path: &Path,
    family: FormatFamily,
    claim: Option<Format>,
    stem: &str,
) -> Check<(Format, BookDetails)> {
    let mut file = File::open(path).map_err(|_| Failure::Unknown)?;
    let mut head = [0; 8];
    let n = file.read(&mut head).map_err(|_| Failure::Unknown)?;
    let head = &head[..n];
    let (format, details) = if executable(head) {
        return Err(Failure::Executable);
    } else if head.starts_with(b"%PDF-") {
        (Format::Pdf, pdf(path, stem)?)
    } else if head.starts_with(b"PK\x03\x04") {
        zip(path, stem)?
    } else {
        return Err(Failure::Unknown);
    };
    Ok((format.check(family, claim)?, details))
}

fn pdf(path: &Path, stem: &str) -> Check<BookDetails> {
    use lopdf::Document;
    if path.metadata().map_err(|_| Failure::Pdf)?.len() > 512 << 20 {
        return Err(Failure::Pdf);
    }
    let metadata = Document::load_metadata(path).map_err(|_| Failure::Pdf)?;
    if metadata.encrypted {
        return Err(Failure::EncryptedPdf);
    }
    if metadata.page_count == 0 || metadata.xref_recovery.is_some() {
        return Err(Failure::Pdf);
    }
    let doc = Document::load(path).map_err(|_| Failure::Pdf)?;
    let pages = doc.get_pages();
    if pages.len() != metadata.page_count as usize {
        return Err(Failure::Pdf);
    }
    let mut content = false;
    for &page in pages.values() {
        // The convenience page reader accepts a damaged compressed stream
        // as raw bytes. Require every referenced content stream to decode.
        let mut bytes = Vec::new();
        for id in doc.get_page_contents(page) {
            let stream = doc
                .get_object(id)
                .and_then(lopdf::Object::as_stream)
                .map_err(|_| Failure::Pdf)?;
            let remaining = (16_usize << 20)
                .checked_sub(bytes.len())
                .ok_or(Failure::Pdf)?;
            stream
                .decompress_to_writer(&mut bytes, remaining)
                .map_err(|_| Failure::Pdf)?;
            bytes.push(b'\n');
        }
        for op in lopdf::content::Content::decode_iter(&bytes) {
            let op = op.map_err(|_| Failure::Pdf)?;
            content |= matches!(
                op.operator.as_str(),
                "Tj" | "TJ"
                    | "'"
                    | "\""
                    | "Do"
                    | "BI"
                    | "sh"
                    | "S"
                    | "s"
                    | "F"
                    | "f"
                    | "f*"
                    | "B"
                    | "B*"
                    | "b"
                    | "b*"
            );
        }
    }
    if !content {
        return Err(Failure::Pdf);
    }
    let book = resolve(stem, metadata.title.as_deref(), metadata.author.as_deref());
    // Extraction is optional. Discard the document even if a font cannot be decoded.
    let title = &book.title;
    let index = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let text = |n| {
            doc.extract_text_with_limit(&[n], 1 << 20)
                .unwrap_or_default()
        };
        super::title_page::select(title, &text(1), (2..=metadata.page_count).map(text))
    }))
    .unwrap_or_default();
    let cover_png = std::panic::catch_unwind(|| cover::pdf(path, index))
        .ok()
        .flatten();
    Ok(BookDetails {
        title: book.title,
        author: book.author,
        cover_png,
    })
}

fn executable(head: &[u8]) -> bool {
    head.starts_with(b"MZ")
        || head.starts_with(b"\x7fELF")
        || head.starts_with(b"#!")
        || head.starts_with(b"\xcf\xfa\xed\xfe")
        || head.starts_with(b"\xfe\xed\xfa\xcf")
}

fn archive_error(e: ArchiveError) -> Failure {
    match e {
        ArchiveError::UnsupportedEntry { .. } => Failure::Protected,
        ArchiveError::TooManyEntries { .. }
        | ArchiveError::TooLarge { .. }
        | ArchiveError::CompressionRatio { .. } => Failure::Bomb,
        ArchiveError::UnsafePath { .. } => Failure::Unsafe,
        _ => Failure::Archive,
    }
}

fn zip(path: &Path, stem: &str) -> Check<(Format, BookDetails)> {
    let index = inspect_zip(path, &ArchiveLimits::default()).map_err(archive_error)?;
    let read = |entry: &IndexedEntry| -> Check<Vec<u8>> {
        let mut reader =
            PageReader::open(path, index.stamp, &entry.location).map_err(archive_error)?;
        let mut data = Vec::new();
        reader
            .read_to_end(&mut data)
            .map_err(|_| Failure::Archive)?;
        Ok(data)
    };
    let mut package = false;
    for e in &index.entries {
        let name = e.name.to_ascii_lowercase();
        if drm(&name) {
            return Err(Failure::Drm);
        }
        let ext = name.rsplit('.').next().unwrap_or_default();
        if matches!(
            ext,
            "exe"
                | "dll"
                | "msi"
                | "com"
                | "bat"
                | "scr"
                | "cmd"
                | "vbs"
                | "ps1"
                | "apk"
                | "jar"
                | "lnk"
                | "sh"
                | "dmg"
                | "iso"
        ) {
            return Err(Failure::Executable);
        }
        if matches!(
            ext,
            "zip" | "cbz" | "epub" | "rar" | "cbr" | "7z" | "tar" | "gz"
        ) {
            return Err(Failure::Nested);
        }
        let mut head = [0; 8];
        let n = PageReader::open(path, index.stamp, &e.location)
            .map_err(archive_error)?
            .read(&mut head)
            .map_err(|_| Failure::Archive)?;
        let bytes = &head[..n];
        if executable(bytes) {
            return Err(Failure::Executable);
        }
        if bytes.starts_with(b"PK\x03\x04")
            || bytes.starts_with(b"Rar!")
            || bytes.starts_with(b"7z\xbc\xaf")
        {
            return Err(Failure::Nested);
        }
        package |= matches!(name.as_str(), "meta-inf/container.xml" | "mimetype") || ext == "opf";
    }
    if package {
        return Ok((Format::Epub, epub(&index, read, stem)?));
    }
    if index.pages.is_empty() {
        return Err(Failure::NoPages);
    }
    let info = index
        .comic_info
        .as_ref()
        .filter(|e| e.location.decoded_length <= 1 << 20)
        .and_then(|e| comic_info::parse(&read(e).ok()?))
        .unwrap_or_default();
    let book = info.book(stem);
    let front = info.cover_page(index.pages.len()) as usize;
    let mut cover_png = None;
    let last = index.pages.len() - 1;
    for (i, entry) in index.pages.iter().enumerate() {
        let data = read(entry)?;
        // Every page has to pass its CRC and image header. The cover decode
        // also counts as a spot check when it belongs to the sample.
        if i == front
            && let Some(png) = cover::image(&data)
        {
            cover_png = Some(png);
        } else if [0, last / 2, last].contains(&i) {
            read_page_image(&data)
                .and_then(|page| page.pixels)
                .ok_or(Failure::Image)?;
        } else if !readwan_archive::page_image::valid_header(&data) {
            return Err(Failure::Image);
        }
    }
    Ok((
        Format::Cbz,
        BookDetails {
            title: book.title,
            author: book.author,
            cover_png,
        },
    ))
}

pub(super) fn xml(data: &[u8]) -> Check<Document<'_>> {
    let text = std::str::from_utf8(data).map_err(|_| Failure::Package)?;
    Document::parse_with_options(
        text,
        ParsingOptions {
            nodes_limit: 100_000,
            ..Default::default()
        },
    )
    .map_err(|_| Failure::Package)
}

fn epub(
    index: &ZipIndex,
    read: impl Fn(&IndexedEntry) -> Check<Vec<u8>>,
    stem: &str,
) -> Check<BookDetails> {
    let entries: HashMap<_, _> = index.entries.iter().map(|e| (e.name.as_str(), e)).collect();
    let entry = |name: &str| entries.get(name).copied().ok_or(Failure::Package);
    let metadata = |name: &str| {
        let e = entry(name)?;
        if e.location.decoded_length > 4 << 20 {
            return Err(Failure::Package);
        }
        read(e)
    };
    if entries.contains_key("mimetype")
        && metadata("mimetype")?.trim_ascii() != b"application/epub+zip"
    {
        return Err(Failure::Package);
    }
    let container = metadata("META-INF/container.xml")?;
    let doc = xml(&container)?;
    let root = doc.root_element();
    if !root.has_tag_name("container") {
        return Err(Failure::Package);
    }
    let opf = root
        .children()
        .find(|n| n.has_tag_name("rootfiles"))
        .and_then(|r| r.children().find(|n| n.has_tag_name("rootfile")))
        .and_then(|r| r.attribute("full-path"))
        .ok_or(Failure::Package)?;
    let package = metadata(opf)?;
    let doc = xml(&package)?;
    let root = doc.root_element();
    if !root.has_tag_name("package") {
        return Err(Failure::Package);
    }
    let child = |name: &str| {
        root.children()
            .find(|n| n.has_tag_name(name))
            .ok_or(Failure::Package)
    };
    let mut manifest = HashMap::new();
    let items = child("manifest")?;
    for item in items.children().filter(|n| n.has_tag_name("item")) {
        let id = item.attribute("id").ok_or(Failure::Package)?;
        let href = item.attribute("href").ok_or(Failure::Package)?;
        if manifest.insert(id, href).is_some() {
            return Err(Failure::Package);
        }
    }
    let mut count = 0;
    for item in child("spine")?
        .children()
        .filter(|n| n.has_tag_name("itemref"))
    {
        let id = item.attribute("idref").ok_or(Failure::Package)?;
        let href = manifest.get(id).ok_or(Failure::Package)?;
        let name = resource(opf, href)?;
        let page = entry(&name)?;
        if page.location.decoded_length == 0 {
            return Err(Failure::Package);
        }
        count += 1;
    }
    if count == 0 {
        return Err(Failure::Package);
    }
    let meta = child("metadata").ok();
    let book = super::opf::credits(meta, stem);
    let cover = super::opf::cover(meta, items).and_then(|href| resource(opf, href).ok());
    let mut cover_png = None;
    // Validate checksums once per entry, even when many spine references share a resource.
    for e in &index.entries {
        let bytes = read(e)?;
        if cover.as_deref() == Some(e.name.as_str()) {
            cover_png = if e.name.to_ascii_lowercase().ends_with(".svg") {
                std::panic::catch_unwind(|| cover::svg(&bytes))
                    .ok()
                    .flatten()
            } else {
                cover::image(&bytes)
            };
        }
    }
    Ok(BookDetails {
        title: book.title,
        author: book.author,
        cover_png,
    })
}

fn resource(opf: &str, href: &str) -> Check<String> {
    let base = url::Url::parse("https://book.invalid/").expect("fixed URL");
    let target = base
        .join(opf)
        .and_then(|u| u.join(href))
        .map_err(|_| Failure::Package)?;
    if target.origin() != base.origin() {
        return Err(Failure::Package);
    }
    let name = percent_encoding::percent_decode_str(&target.path()[1..])
        .decode_utf8()
        .map_err(|_| Failure::Package)?;
    Ok(name.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_xml_is_bounded_even_with_tiny_elements() {
        let dense = format!("<package>{}</package>", "<x/>".repeat(100_000));
        assert!(matches!(xml(dense.as_bytes()), Err(Failure::Package)));
        assert!(xml(b"<!DOCTYPE package><package/>").is_err());
        assert!(xml(b"<package/>").is_ok());
        assert!(xml(b"<package>").is_err());
        assert!(xml(&[255]).is_err());
    }

    #[test]
    fn executable_magic_is_independent_of_filename() {
        for header in [
            b"MZ".as_slice(),
            b"\x7fELF",
            b"#!",
            b"\xcf\xfa\xed\xfe",
            b"\xfe\xed\xfa\xcf",
        ] {
            assert!(executable(header));
        }
        assert!(!executable(b"%PDF-1.7"));
        assert!(!executable(b"PK\x03\x04"));
    }
}
