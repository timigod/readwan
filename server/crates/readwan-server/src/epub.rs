//! What the server needs to know about an EPUB, read straight from the archive.

use std::{collections::HashMap, fs::File, io::BufReader, io::Read, path::Path};

use percent_encoding::percent_decode_str;
use readwan_archive::{ArchiveError, ArchiveLimits, index_zip};
use readwan_core::ReadingDirection;
use roxmltree::{Document, Node, ParsingOptions};

use crate::library::Section;

const MAX_XML: u64 = 8 << 20;
const MAX_COVER: u64 = 32 << 20;

pub struct Epub {
    pub title: Option<String>,
    pub creator: Option<String>,
    pub series: Option<String>,
    pub language: Option<String>,
    pub direction: ReadingDirection,
    pub sections: Vec<Section>,
    pub page_count: usize,
    pub cover: Option<Vec<u8>>,
}

#[derive(Debug, thiserror::Error)]
pub enum EpubError {
    #[error(transparent)]
    Archive(#[from] ArchiveError),
    #[error("{0}")]
    Invalid(&'static str),
}

type Zip = zip::ZipArchive<BufReader<File>>;

pub fn read(path: &Path, limits: &ArchiveLimits) -> Result<Epub, EpubError> {
    // The same checks a comic gets: size, compression ratio, unsafe names, overlapping entries.
    // `NoPages` is the last of them, and a book without pictures is fine.
    match index_zip(path, limits) {
        Ok(_) | Err(ArchiveError::NoPages) => {}
        Err(error) => return Err(error.into()),
    }
    let file = File::open(path).map_err(ArchiveError::from)?;
    let mut zip = zip::ZipArchive::new(BufReader::new(file)).map_err(ArchiveError::from)?;

    let container = text(&mut zip, "META-INF/container.xml")
        .ok_or(EpubError::Invalid("not an EPUB: META-INF/container.xml is missing"))?;
    let opf_path = parse(&container)
        .and_then(|doc| named(doc.root(), "rootfile").next()?.attribute("full-path").map(str::to_owned))
        .ok_or(EpubError::Invalid("not an EPUB: the container does not name a package file"))?;
    let descriptors: Vec<_> = zip
        .file_names()
        .filter_map(Result::ok)
        .filter(|n| n.eq_ignore_ascii_case("META-INF/encryption.xml"))
        .map(|n| n.into_owned())
        .collect();
    if descriptors.iter().any(|name| text(&mut zip, name).is_none_or(|xml| is_protected(&xml)))
        || zip
            .file_names()
            .filter_map(Result::ok)
            .any(|n| readwan_acquire::verifier::drm(&n) && !n.eq_ignore_ascii_case("META-INF/encryption.xml"))
    {
        return Err(EpubError::Invalid("the book is copy-protected"));
    }
    let opf = text(&mut zip, &opf_path).ok_or(EpubError::Invalid("the EPUB package file is missing"))?;
    let opf = parse(&opf).ok_or(EpubError::Invalid("the EPUB package file is not readable XML"))?;
    let root = opf.root();

    let metadata = |tag: &'static str| {
        let node = named(root, "metadata").next()?;
        named(node, tag).find_map(|n| clean(&all_text(n)))
    };
    let meta = |name: &str| {
        named(root, "meta")
            .find(|n| n.attribute("name") == Some(name))
            .and_then(|n| n.attribute("content"))
            .map(str::to_owned)
    };
    let creators: Vec<String> = named(root, "creator").filter_map(|n| clean(&all_text(n))).take(4).collect();
    let series = named(root, "meta")
        .find(|n| n.attribute("property") == Some("belongs-to-collection"))
        .and_then(|n| clean(&all_text(n)))
        .or_else(|| meta("calibre:series").and_then(|s| clean(&s)));
    let language = metadata("language");

    let items: Vec<Item> = named(root, "item").filter_map(|n| Item::of(n, &opf_path)).collect();
    let by_id: HashMap<&str, &Item> = items.iter().map(|item| (item.id.as_str(), item)).collect();
    let spine = named(root, "spine").next();

    let (titles, print_pages) = navigation(&mut zip, &items, spine.and_then(|s| by_id.get(s.attribute("toc")?).copied()));
    let mut sections = Vec::new();
    for item in spine.into_iter().flat_map(|s| named(s, "itemref")) {
        let Some(item) = item.attribute("idref").and_then(|id| by_id.get(id)) else { continue };
        let Ok(entry) = zip.by_name(&item.path) else { continue };
        let title = titles.get(&item.path).cloned().unwrap_or_else(|| format!("Section {}", sections.len() + 1));
        sections.push(Section { title, weight: entry.size() });
    }
    if sections.is_empty() {
        return Err(EpubError::Invalid("the EPUB has no readable sections"));
    }

    // Reflowable text has no device-independent page size. Prefer print page markers.
    let page_count = if print_pages > 0 { print_pages } else { sections.len() };
    let direction = direction(
        spine.and_then(|s| s.attribute("page-progression-direction")),
        meta("primary-writing-mode").as_deref(),
        language.as_deref(),
    );
    let cover = cover_item(&items, meta("cover").as_deref()).and_then(|item| bytes(&mut zip, &item.path, MAX_COVER));
    let creator = (!creators.is_empty()).then(|| creators.join(", "));
    Ok(Epub { title: metadata("title"), creator, series, language, direction, sections, page_count, cover })
}

/// Books in Chinese or Japanese that turn right to left are set in vertical columns. Others that
/// do, such as Arabic and Hebrew, are set in lines.
fn direction(progression: Option<&str>, writing_mode: Option<&str>, language: Option<&str>) -> ReadingDirection {
    if writing_mode.is_some_and(|mode| mode.starts_with("vertical-rl")) {
        return ReadingDirection::VerticalRl;
    }
    if progression != Some("rtl") {
        return ReadingDirection::Ltr;
    }
    let language = language.unwrap_or_default().to_lowercase();
    match language.split(['-', '_']).next() {
        Some("ja" | "jpn" | "zh" | "zho" | "chi") => ReadingDirection::VerticalRl,
        _ => ReadingDirection::Rtl,
    }
}

struct Item {
    id: String,
    path: String,
    media_type: String,
    properties: String,
}

impl Item {
    fn of(node: Node, opf_path: &str) -> Option<Self> {
        let attribute = |name: &str| node.attribute(name).unwrap_or_default().to_owned();
        Some(Self {
            id: node.attribute("id")?.to_owned(),
            path: resolve(opf_path, node.attribute("href")?)?,
            media_type: attribute("media-type"),
            properties: attribute("properties"),
        })
    }

    fn has(&self, property: &str) -> bool {
        self.properties.split_whitespace().any(|p| p == property)
    }
}

fn cover_item<'a>(items: &'a [Item], named_cover: Option<&str>) -> Option<&'a Item> {
    // Only plain pictures. An SVG cover could carry a script.
    let picture = |i: &&Item| matches!(i.media_type.as_str(), "image/jpeg" | "image/jpg" | "image/png" | "image/webp");
    let mut pictures = items.iter().filter(picture);
    pictures
        .clone()
        .find(|i| i.has("cover-image"))
        .or_else(|| pictures.clone().find(|i| named_cover.is_some_and(|c| c == i.id)))
        .or_else(|| pictures.find(|i| i.id.to_lowercase().contains("cover") || i.path.to_lowercase().contains("cover")))
}

/// Section titles by file and the print page list from EPUB 3 navigation or EPUB 2 NCX.
fn navigation(zip: &mut Zip, items: &[Item], ncx: Option<&Item>) -> (HashMap<String, String>, usize) {
    let mut titles = HashMap::new();
    let mut pages = 0;
    let mut add = |from: &str, href: Option<&str>, label: String| {
        if let (Some(path), Some(label)) = (href.and_then(|h| resolve(from, h)), clean(&label)) {
            titles.entry(path).or_insert(label);
        }
    };
    if let Some(nav) = items.iter().find(|i| i.has("nav"))
        && let Some(xml) = text(zip, &nav.path)
        && let Some(doc) = parse(&xml)
    {
        for list in named(doc.root(), "nav") {
            let has = |kind| list.attributes()
                .any(|a| a.name() == "type" && a.value().split_whitespace().any(|v| v == kind));
            if has("page-list") {
                pages = named(list, "a").count();
            }
            if has("toc") {
                for link in named(list, "a") {
                    add(&nav.path, link.attribute("href"), all_text(link));
                }
            }
        }
    }
    let ncx = ncx.or_else(|| items.iter().find(|i| i.media_type == "application/x-dtbncx+xml"));
    if let Some(ncx) = ncx
        && let Some(xml) = text(zip, &ncx.path)
        && let Some(doc) = parse(&xml)
    {
        if pages == 0 {
            pages = named(doc.root(), "pageTarget").count();
        }
        for point in named(doc.root(), "navPoint") {
            let label = named(point, "navLabel").next().map(all_text).unwrap_or_default();
            add(&ncx.path, named(point, "content").next().and_then(|c| c.attribute("src")), label);
        }
    }
    (titles, pages)
}

use readwan_acquire::verifier::is_protected;
/// Elements by local name, whatever prefix the book uses.
fn named<'a, 'i: 'a>(node: Node<'a, 'i>, name: &'static str) -> impl Iterator<Item = Node<'a, 'i>> + Clone {
    node.descendants().filter(move |n| n.is_element() && n.tag_name().name() == name)
}

fn all_text(node: Node) -> String {
    node.descendants().filter(|n| n.is_text()).filter_map(|n| n.text()).collect()
}

/// One line without control characters, at most 500 long.
pub fn clean(text: &str) -> Option<String> {
    let words: Vec<&str> = text.split(|c: char| c.is_whitespace() || c.is_control()).filter(|w| !w.is_empty()).collect();
    let line: String = words.join(" ").chars().take(500).collect();
    (!line.is_empty()).then_some(line)
}

fn parse(xml: &str) -> Option<Document<'_>> {
    // Table of contents files often name a DTD. It is never fetched, and entity loops are refused.
    let options = ParsingOptions { allow_dtd: true, nodes_limit: 500_000, ..Default::default() };
    Document::parse_with_options(xml.trim_start_matches('\u{feff}'), options).ok()
}

fn text(zip: &mut Zip, name: &str) -> Option<String> {
    let text = String::from_utf8(bytes(zip, name, MAX_XML)?).ok()?;
    // Defined by XHTML, not by XML.
    Some(text.replace("&nbsp;", "\u{a0}"))
}

fn bytes(zip: &mut Zip, name: &str, limit: u64) -> Option<Vec<u8>> {
    let entry = zip.by_name(name).ok()?;
    if entry.size() > limit {
        return None;
    }
    let mut out = Vec::new();
    entry.take(limit).read_to_end(&mut out).ok()?;
    Some(out)
}

/// An href inside `from`, as an entry name. `None` when it points outside the book.
fn resolve(from: &str, href: &str) -> Option<String> {
    let href = href.split(['#', '?']).next()?;
    let href = percent_decode_str(href).decode_utf8().ok()?;
    let mut parts: Vec<&str> = from.split('/').collect();
    parts.pop();
    for part in href.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part => parts.push(part),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hrefs_stay_inside_the_book() {
        assert_eq!(resolve("OEBPS/content.opf", "text/ch%201.xhtml#a").as_deref(), Some("OEBPS/text/ch 1.xhtml"));
        assert_eq!(resolve("OEBPS/nav/toc.ncx", "../a.xhtml").as_deref(), Some("OEBPS/a.xhtml"));
        assert_eq!(resolve("content.opf", "../../etc/passwd"), None);
    }

    #[test]
    fn direction_follows_the_script() {
        use ReadingDirection::*;
        assert_eq!(direction(Some("rtl"), None, Some("ja-JP")), VerticalRl);
        assert_eq!(direction(Some("rtl"), None, Some("ar")), Rtl);
        assert_eq!(direction(Some("rtl"), None, None), Rtl);
        assert_eq!(direction(Some("ltr"), None, Some("ja")), Ltr);
        assert_eq!(direction(None, Some("vertical-rl"), None), VerticalRl);
    }

    #[test]
    fn scrambled_fonts_are_fine_and_locked_books_are_not() {
        let with = |algorithm: &str| {
            format!(
                "<encryption xmlns:e='x'><e:EncryptedData><e:EncryptionMethod Algorithm='{algorithm}'/><e:CipherData><e:CipherReference URI='Fonts/regular.otf'/></e:CipherData></e:EncryptedData></encryption>"
            )
        };
        assert!(!is_protected(&with("http://www.idpf.org/2008/embedding")));
        assert!(is_protected(&with("http://www.w3.org/2001/04/xmlenc#aes128-cbc")));
        assert!(!is_protected("<encryption/>"));
    }
}
