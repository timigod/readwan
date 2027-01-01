//! Only indexed library files can supply book text. No prompt or reader data enters this cache.
use crate::{
    App, catalog,
    error::{ApiError, Result},
    library::{Format, open_unchanged},
};
use readwan_auth::{Principal, Scope};
use readwan_companion::{
    prompt::{Ask, Locator},
    rules::SpoilerScope,
};
use roxmltree::{Document, ParsingOptions};
use std::{
    collections::{HashMap, VecDeque},
    fs::File,
    io::{BufReader, Read},
    sync::Arc,
};
use tokio::sync::Mutex;

const INDEX_BYTES: usize = 8 << 20;
const PREFIX_BYTES: usize = 320_000;
const MAX_UNITS: usize = 4096;
#[derive(Default)]
struct Index {
    first: usize,
    units: Vec<String>,
    // Printed page starts in each spine item, keyed by absolute section index.
    pages: HashMap<usize, Vec<(Option<u32>, usize)>>,
}
impl Index {
    fn contains(&self, position: usize) -> bool {
        (self.first..self.first + self.units.len()).contains(&position)
    }
}
type Units = Arc<Index>;
type Entries = VecDeque<(String, Units)>;

#[derive(Clone, Default)]
pub(super) struct Cache(Arc<Mutex<Entries>>);
impl Cache {
    pub async fn attach(&self, app: &App, who: &Principal, input: &mut Ask) -> Result<()> {
        let edition = match catalog::edition(app, who, Scope::Download, &input.edition_id).await {
            Ok(e) => e,
            Err(ApiError::Refused(axum::http::StatusCode::NOT_FOUND, _)) if input.inline() => {
                return Ok(());
            }
            Err(e) => return Err(e),
        };
        if edition.content_hash != input.edition_hash || edition.format.name() != input.format() {
            return Err(ApiError::NOT_FOUND);
        }
        if edition.series.is_some() && who.may(Scope::Browse, edition.format.name()) {
            input.earlier_volume = previous_volume(&app.library.db.read, who, &edition.id).await?;
        }
        input.book_title = Some(edition.title);
        input.author = edition.creator;
        input.series = edition.series;
        let index = input
            .locator
            .as_ref()
            .map(Locator::index)
            .unwrap_or_else(|| input.current_page.unwrap_or(1).saturating_sub(1) as usize);
        let kind = edition.format;
        if !matches!(kind, Format::Epub | Format::Pdf) {
            if index < edition.page_count.unwrap_or(0) as usize {
                input.sources.push(index + 1)
            }
            return Ok(());
        }
        let files = app.library.files(&edition.id).await?;
        let file = tokio::task::spawn_blocking(move || {
            files.iter().find_map(|(p, s)| open_unchanged(p, *s).ok())
        })
        .await?
        .ok_or(ApiError::FILE_GONE)?;
        let key = edition.content_hash;
        // Serialize cold reads and bound resident indexes, including across cancelled requests.
        let mut cache = self.0.clone().lock_owned().await;
        let units = if let Some(i) = cache
            .iter()
            .position(|(k, data)| k == &key && data.contains(index))
        {
            let entry = cache.remove(i).unwrap();
            let units = entry.1.clone();
            cache.push_front(entry);
            units
        } else {
            tokio::task::spawn_blocking(move || {
                let data = match kind {
                    Format::Epub => epub(file, index),
                    Format::Pdf if edition.byte_length <= 512 << 20 => pdf(file, index),
                    _ => None,
                };
                let units = Arc::new(data.unwrap_or_default());
                cache.push_front((key, units.clone()));
                cache.truncate(4);
                units
            })
            .await?
        };
        units.attach(input, kind, index)
    }
}

// Match the catalog's track identity and numbering. Grants are format-specific.
// Never send sibling titles or text.
async fn previous_volume(
    db: &sqlx::SqlitePool,
    who: &Principal,
    id: &str,
) -> Result<Option<String>> {
    #[derive(sqlx::FromRow)]
    struct Unit {
        id: String,
        title: String,
        format: Format,
        unit_kind: Option<String>,
        ordinal: Option<f64>,
    }
    impl Unit {
        fn number(&self) -> Option<f64> {
            let marked = catalog::marked_unit(&self.title);
            let kind = self
                .unit_kind
                .as_deref()
                .or_else(|| marked.map(|(k, _)| k.as_str()))?;
            let n = self.ordinal.or_else(|| marked.map(|(_, n)| n))?;
            (kind == "volume" && n.is_finite() && n >= 0.).then_some(n)
        }
    }
    let units: Vec<Unit> = sqlx::query_as(
        "SELECT e.id,e.title,e.format,t.unit_kind,t.ordinal FROM server_editions current
         LEFT JOIN server_tracks c ON c.edition_id=current.id
         JOIN server_editions e ON e.series IS NOT NULL
         LEFT JOIN server_tracks t ON t.edition_id=e.id
         WHERE current.id=? AND coalesce(t.series_id,e.work_id)=coalesce(c.series_id,current.work_id)
         AND EXISTS (SELECT 1 FROM server_files f WHERE f.edition_id=e.id AND f.missing=0)
         AND NOT EXISTS (SELECT 1 FROM server_hidden h WHERE h.edition_id=e.id AND h.account_id=?)",
    ).bind(id).bind(who.account_id()).fetch_all(db).await?;
    let Some(current) = units
        .iter()
        .find(|unit| unit.id == id)
        .and_then(Unit::number)
    else {
        return Ok(None);
    };
    Ok(units
        .iter()
        .filter(|unit| {
            who.may(Scope::Browse, unit.format.name())
                && who.may(Scope::Download, unit.format.name())
        })
        .filter_map(Unit::number)
        .filter(|n| *n < current)
        .max_by(f64::total_cmp)
        .map(|n| catalog::unit_label("volume", n)))
}

impl Index {
    fn attach(self: Arc<Self>, input: &mut Ask, kind: Format, index: usize) -> Result<()> {
        let Some(local) = index
            .checked_sub(self.first)
            .filter(|&i| i < self.units.len())
        else {
            return Ok(());
        };
        let unit = &self.units[local];
        let (offset, end) = match (&kind, &input.locator) {
            (Format::Epub, Some(Locator::Section { offset, cfi, .. })) => {
                let mut end = byte_at(unit, *offset);
                // The reader sends the exact end of the displayed range. A page-only
                // client can instead identify a printed page between two explicit breaks.
                if cfi.is_none()
                    && let Some(page) = input.current_page
                    && let Some(marks) = self.pages.get(&index)
                    && let Some(pair) = marks
                        .windows(2)
                        .find(|pair| pair[0].0 == Some(page) && pair[0].1 <= end && end < pair[1].1)
                {
                    end = pair[1].1;
                }
                input.last_words =
                    unit[unit.ceil_char_boundary(end.saturating_sub(240))..end].to_owned();
                (*offset, end)
            }
            (Format::Pdf, Some(Locator::Page { .. })) => (0, unit.len()),
            (Format::Pdf, None) if input.current_page.is_some_and(|n| n > 0) => (0, unit.len()),
            _ if input.scope == SpoilerScope::SpoilersAllowed => (0, 0),
            _ => return Err(ApiError::bad("Missing or invalid reading position.")),
        };
        if input.scope == SpoilerScope::ThroughHere {
            // Restrict the view before budgeting. Even the distant excerpts and
            // the window for an oversized chapter can only see authorized text.
            let mut visible: Vec<_> = self.units[..=local].iter().map(String::as_str).collect();
            visible[local] = &unit[..end];
            (input.book, input.sources) = prefix(&visible, local, offset, PREFIX_BYTES, self.first);
            if end < unit.len() || self.units[local + 1..].iter().any(|text| !text.is_empty()) {
                input.whole_book = Some(Box::new(move || self.whole(local, offset)));
            }
        } else {
            (input.book, input.sources) = self.whole(local, offset);
        }
        Ok(())
    }

    fn whole(&self, local: usize, offset: usize) -> (String, Vec<usize>) {
        let all: Vec<_> = self.units.iter().map(String::as_str).collect();
        prefix(&all, local, offset, PREFIX_BYTES, self.first)
    }
}

fn byte_at(text: &str, offset: usize) -> usize {
    let mut pos = 0;
    text.char_indices()
        .find(|(_, c)| {
            pos += c.len_utf16();
            pos > offset
        })
        .map_or(text.len(), |(p, _)| p)
}

fn prefix(
    units: &[&str],
    index: usize,
    offset: usize,
    budget: usize,
    first: usize,
) -> (String, Vec<usize>) {
    if units.is_empty() {
        return Default::default();
    }
    let center = index.min(units.len() - 1);
    let mut room = budget;
    let mut pieces = vec![""; units.len()];
    let mut order: Vec<_> = (0..units.len()).collect();
    order.sort_by_key(|i| i.abs_diff(center));
    // Reserve a short opening for distant chapters. Grow one contiguous window around the reader.
    let whole = units.iter().map(|u| u.len() + 32).sum::<usize>() <= budget;
    let reserve = if whole {
        0
    } else {
        (units.len() * 192).min(budget / 4)
    };
    for i in order {
        let unit = units[i];
        if room < unit.len() + 32 + reserve {
            if i == center {
                let length = room.saturating_sub(reserve + 32);
                let byte = byte_at(unit, offset);
                let start = unit.ceil_char_boundary(
                    byte.saturating_sub(length / 2)
                        .min(unit.len().saturating_sub(length)),
                );
                pieces[i] =
                    &unit[start..unit.floor_char_boundary((start + length).min(unit.len()))];
                room = room.saturating_sub(pieces[i].len() + 32);
            }
            break;
        }
        pieces[i] = unit;
        room -= unit.len() + 32;
    }
    let count = pieces.iter().filter(|s| s.is_empty()).count().max(1);
    let excerpt = (room / count).saturating_sub(32);
    let mut text = String::new();
    let mut sources = Vec::new();
    for (i, part) in pieces.into_iter().enumerate() {
        let unit = units[i];
        let part = if part.is_empty() {
            &unit[..unit.floor_char_boundary(excerpt.min(unit.len()))]
        } else {
            part
        };
        if part.is_empty() {
            continue;
        }
        let label = if part.len() == unit.len() {
            ""
        } else {
            " excerpt"
        };
        text.push_str(&format!("\n[Source {}{}]\n{}", first + i + 1, label, part));
        sources.push(first + i + 1);
    }
    (text, sources)
}

// Start at the requested unit so the byte and chapter limits never discard the reader's place.
// Cold reads visit neighbouring units first. The resulting index is always in spine order.
fn index_near(
    count: usize,
    position: usize,
    mut extract: impl FnMut(usize) -> Option<String>,
) -> Index {
    if count == 0 {
        return Index::default();
    }
    let position = position.min(count - 1);
    let size = count.min(MAX_UNITS);
    let start = position.saturating_sub(size / 2).min(count - size);
    let mut order: Vec<_> = (start..start + size).collect();
    order.sort_by_key(|i| i.abs_diff(position));
    let mut remaining = INDEX_BYTES;
    let mut units = VecDeque::new();
    let mut first = position;
    for i in order {
        let Some(text) = extract(i) else { break };
        let Some(left) = remaining.checked_sub(text.len()) else {
            break;
        };
        remaining = left;
        if i < first {
            first = i;
            units.push_front(text)
        } else {
            units.push_back(text)
        }
    }
    Index {
        first,
        units: units.into(),
        pages: HashMap::new(),
    }
}

fn pdf(file: File, position: usize) -> Option<Index> {
    use lopdf::{LoadOptions, Object, ObjectId};

    const WINDOW: usize = 32;
    const LIMIT: usize = 512 << 20;
    let _permit = readwan_archive::import::heavy_import();
    let size = usize::try_from(file.metadata().ok()?.len()).ok()?;
    if size > LIMIT {
        return None;
    }
    // lopdf needs the cross-reference table and page tree. Discard artwork
    // during loading, before it can accumulate a second copy of the file.
    fn text_object(id: ObjectId, obj: &mut Object) -> Option<(ObjectId, Object)> {
        if let Object::Stream(s) = obj {
            if s.dict.get(b"Subtype").and_then(Object::as_name).ok() == Some(b"Image")
                || (!s.dict.has_type(b"ObjStm") && s.content.len() > 2 << 20)
            {
                return None;
            }
            // Normal objects are retained in place. Only members of object
            // streams use the returned value, and those cannot be streams.
            return Some((id, Object::Null));
        }
        Some((id, obj.clone()))
    }
    let mut bytes = Vec::with_capacity(size);
    file.take(size as u64).read_to_end(&mut bytes).ok()?;
    let mut doc = lopdf::Document::load_mem_with_options(
        &bytes,
        LoadOptions {
            filter: Some(text_object),
            max_decompressed_size: Some(16 << 20),
            ..Default::default()
        },
    )
    .ok()?;
    drop(bytes);
    // Restrict the tree walked by extract_text to one window, keeping each
    // leaf's original parent for inherited font resources and absolute citations.
    let first = position.saturating_sub(WINDOW / 2);
    let kids: Vec<_> = doc
        .page_iter()
        .skip(first)
        .take(WINDOW)
        .map(Object::Reference)
        .collect();
    let count = kids.len();
    if position - first >= count {
        return None;
    }
    let root = doc
        .catalog()
        .ok()?
        .get(b"Pages")
        .ok()?
        .as_reference()
        .ok()?;
    // Parent nodes carry inherited resources, but their other children, links
    // and outlines can keep the entire book reachable. Cut those edges before
    // pruning so only the selected leaves and their dependencies survive.
    for obj in doc.objects.values_mut() {
        if let Object::Dictionary(dict) = obj {
            if dict.has_type(b"Pages") {
                dict.remove(b"Kids");
            } else if dict.has_type(b"Page") {
                dict.remove(b"Annots");
            }
        }
    }
    *doc.catalog_mut().ok()? = lopdf::dictionary! { "Type" => "Catalog", "Pages" => root };
    let tree = doc.get_dictionary_mut(root).ok()?;
    tree.set("Kids", kids);
    tree.set("Count", count as i64);
    doc.prune_objects();
    let mut index = index_near(count, position - first, |i| {
        Some(
            doc.extract_text_with_limit(&[i as u32 + 1], 2 << 20)
                .unwrap_or_default(),
        )
    });
    index.first += first;
    Some(index)
}

type Zip = zip::ZipArchive<BufReader<File>>;
fn read(zip: &mut Zip, path: &str, room: &mut usize) -> Option<String> {
    let entry = zip.by_name(path).ok()?;
    let limit = (*room).min(4 << 20);
    if entry.size() > limit as u64 {
        return None;
    }
    let mut xml = String::new();
    entry.take(limit as u64).read_to_string(&mut xml).ok()?;
    *room -= xml.len();
    Some(xml.replace("&nbsp;", " "))
}
fn parse(xml: &str) -> Option<Document<'_>> {
    Document::parse_with_options(
        xml,
        ParsingOptions {
            allow_dtd: true,
            nodes_limit: 150_000,
            ..Default::default()
        },
    )
    .ok()
}
fn chapter(xml: &str, pages: &mut Vec<(Option<u32>, usize)>) -> Option<String> {
    let doc = parse(xml)?;
    let body = doc.descendants().find(|n| n.has_tag_name("body"))?;
    let mut text = String::new();
    let mut block = None;
    for node in body.descendants() {
        let page_break = node.attribute("role") == Some("doc-pagebreak")
            || node.attribute(("http://www.idpf.org/2007/ops", "type")) == Some("pagebreak");
        if !node.is_text() && !page_break {
            continue;
        }
        if node.ancestors().any(|n| {
            n.has_attribute("hidden")
                || matches!(n.tag_name().name(), "script" | "style" | "rt" | "rp")
        }) {
            continue;
        }
        if page_break {
            let label = node
                .attribute("title")
                .or_else(|| node.attribute("aria-label"));
            pages.push((label.and_then(|s| s.parse().ok()), text.len()));
            continue;
        }
        let parent = node.ancestors().find(|n| {
            matches!(
                n.tag_name().name(),
                "p" | "div"
                    | "li"
                    | "td"
                    | "th"
                    | "h1"
                    | "h2"
                    | "h3"
                    | "h4"
                    | "h5"
                    | "h6"
                    | "blockquote"
                    | "section"
            )
        });
        if text.is_empty() || parent != block {
            text.push('\n')
        }
        block = parent;
        let raw = node.text()?;
        if text.len() + raw.len() > INDEX_BYTES {
            return None;
        }
        text.push_str(raw);
    }
    Some(text)
}
fn epub(file: File, position: usize) -> Option<Index> {
    let mut zip = Zip::new(BufReader::new(file)).ok()?;
    let mut room = 32 << 20;
    let container = read(&mut zip, "META-INF/container.xml", &mut room)?;
    let package_doc = parse(&container)?;
    let package = package_doc
        .descendants()
        .find(|n| n.has_tag_name("rootfile"))?
        .attribute("full-path")?;
    let opf = read(&mut zip, package, &mut room)?;
    let doc = parse(&opf)?;
    let base = url::Url::parse("https://book.invalid/")
        .ok()?
        .join(package)
        .ok()?;
    let paths: HashMap<_, _> = doc
        .descendants()
        .filter(|n| n.has_tag_name("item"))
        .filter_map(|n| {
            let path = base.join(n.attribute("href")?).ok()?;
            if path.origin() != base.origin() {
                return None;
            }
            Some((
                n.attribute("id")?,
                percent_encoding::percent_decode_str(path.path().trim_start_matches('/'))
                    .decode_utf8()
                    .ok()?
                    .into_owned(),
            ))
        })
        .collect();
    let spine: Vec<_> = doc
        .descendants()
        .filter(|n| n.has_tag_name("itemref"))
        .collect();
    let mut pages = HashMap::new();
    let mut index = index_near(spine.len(), position, |i| {
        let entry = spine[i].attribute("idref").and_then(|id| paths.get(id));
        let Some(path) = entry else {
            return Some(String::new());
        };
        if zip
            .by_name(path)
            .ok()
            .is_some_and(|e| e.size() > room as u64)
        {
            return None;
        }
        Some(
            read(&mut zip, path, &mut room)
                .and_then(|xml| chapter(&xml, pages.entry(i).or_default()))
                .unwrap_or_default(),
        )
    });
    index.pages = pages;
    Some(index)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn only_earlier_visible_volumes_in_the_same_series_are_identified() {
        let db = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(
            "
            CREATE TABLE server_editions(id TEXT,title TEXT,format TEXT,series TEXT,work_id TEXT);
            CREATE TABLE server_tracks(edition_id TEXT,series_id TEXT,unit_kind TEXT,ordinal REAL);
            CREATE TABLE server_files(edition_id TEXT,missing INTEGER);
            CREATE TABLE server_hidden(edition_id TEXT,account_id TEXT);
            INSERT INTO server_editions VALUES
                ('a','Part A','comic','S','s'), ('b','S Volume 2','comic','S','s'),
                ('c','S Volume 3','comic','S','s'), ('d','S #1','comic','S','s'),
                ('e','S Volume 1','pdf','S','s'), ('f','S Volume 1','comic','S','other'),
                ('g','S Volume 1','comic','S','s');
            INSERT INTO server_files SELECT id,id='g' FROM server_editions;
            INSERT INTO server_tracks VALUES ('a',NULL,'volume',1);
            INSERT INTO server_hidden VALUES ('a','other');
        ",
        )
        .execute(&db)
        .await
        .unwrap();
        let grant = |account: &str, formats: &[&str], scopes: Vec<Scope>| {
            Principal::Grant(readwan_auth::GrantAccess {
                account_id: account.into(),
                grant_id: "g".into(),
                device_id: "d".into(),
                protocol: readwan_auth::Protocol::Api,
                scopes,
                library_ids: formats.iter().map(|s| s.to_string()).collect(),
            })
        };
        let both = vec![Scope::Browse, Scope::Download];
        let me = grant("me", &["comic"], both.clone());
        let other = grant("other", &["comic"], both.clone());
        assert_eq!(
            previous_volume(&db, &me, "b").await.unwrap().as_deref(),
            Some("Vol. 1")
        );
        assert_eq!(previous_volume(&db, &other, "b").await.unwrap(), None);
        assert_eq!(previous_volume(&db, &me, "a").await.unwrap(), None);
        assert_eq!(previous_volume(&db, &me, "d").await.unwrap(), None);
        let all = grant("other", &["comic", "pdf"], both);
        assert_eq!(
            previous_volume(&db, &all, "b").await.unwrap().as_deref(),
            Some("Vol. 1")
        );
        for scope in [Scope::Browse, Scope::Download] {
            let limited = grant("other", &["comic", "pdf"], vec![scope]);
            assert_eq!(previous_volume(&db, &limited, "b").await.unwrap(), None);
        }
        sqlx::query("UPDATE server_files SET missing=1 WHERE edition_id='e'")
            .execute(&db)
            .await
            .unwrap();
        assert_eq!(previous_volume(&db, &all, "b").await.unwrap(), None);
    }

    #[test]
    fn screen_end_is_exclusive_even_in_oversized_sections_and_after_cache_reuse() {
        let first = "海".repeat(PREFIX_BYTES);
        let index = Arc::new(Index {
            first: 8,
            units: vec![
                "Previous".into(),
                format!("{first}🦆FuturePage"),
                "FutureChapter".into(),
            ],
            ..Default::default()
        });
        for (offset, suffix) in [
            (PREFIX_BYTES + 2, "🦆"),
            (PREFIX_BYTES + 1, "海"),
            (0, "Previous"),
        ] {
            let mut ask: Ask = serde_json::from_value(serde_json::json!({
                "threadId":"reading","editionId":"edition","editionHash":"hash",
                "format":"epub","direction":"ltr","locator":{"sectionIndex":9,"offset":offset},
                "horizonLabel":"here","horizonFraction":0.3,"focus":{"kind":"book"},
                "question":"Who is speaking?", "before":[], "history":[]
            }))
            .unwrap();
            index.clone().attach(&mut ask, Format::Epub, 9).unwrap();
            assert!(ask.book.len() <= PREFIX_BYTES);
            assert!(ask.book.ends_with(suffix));
            assert!(!ask.book.contains("Future") && !ask.last_words.contains("Future"));
            assert_eq!(ask.sources, if offset == 0 { vec![9] } else { vec![9, 10] });
            let (whole, ids) = ask.whole_book.take().unwrap()();
            assert!(whole.contains("FutureChapter"));
            assert_eq!(ids, [9, 10, 11]);
        }
    }

    #[test]
    fn pdf_text_keeps_the_physical_page_order() {
        use lopdf::{Document, Stream, dictionary};
        use std::io::Seek;
        let mut doc = Document::with_version("1.5");
        let pages = doc.new_object_id();
        let font =
            doc.add_object(dictionary! {"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica"});
        let resources = doc.add_object(dictionary! {"Font"=>dictionary!{"F1"=>font}});
        let mut kids = vec![];
        for n in 1..=80 {
            let line = format!("Page {n}");
            let contents = doc.add_object(Stream::new(
                dictionary! {},
                format!("BT /F1 12 Tf ({line}) Tj ET").into_bytes(),
            ));
            let page=doc.add_object(dictionary!{"Type"=>"Page","Parent"=>pages,"Resources"=>resources,"Contents"=>contents});
            kids.push(page.into());
        }
        doc.objects.insert(
            pages,
            dictionary! {"Type"=>"Pages","Count"=>80,"Kids"=>kids}.into(),
        );
        let root = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
        doc.trailer.set("Root", root);
        let mut file = tempfile::tempfile().unwrap();
        doc.save_to(&mut file).unwrap();
        file.rewind().unwrap();
        let index = pdf(file, 49).unwrap();
        assert_eq!(index.first, 33);
        assert_eq!(index.units.len(), 32);
        assert_eq!(index.units[16].trim(), "Page 50");
        assert_eq!(index.units[17].trim(), "Page 51");
        let (book, sources) = index.whole(16, 0);
        assert!(book.contains("[Source 50]\nPage 50"));
        assert_eq!(sources, (34..=65).collect::<Vec<_>>());
    }

    #[test]
    fn large_indexes_keep_the_actual_page_and_source_number() {
        let index = index_near(10_000, 8999, |i| Some(format!("page {}", i + 1)));
        assert!(index.contains(8999));
        assert!(!index.contains(0));
        assert_eq!(index.units.len(), MAX_UNITS);
        let (text, ids) = index.whole(8999 - index.first, 0);
        assert!(text.contains("[Source 9000]\npage 9000"));
        assert!(ids.contains(&9000));
        assert_eq!(byte_at("a🦆b", 3), 5);
    }

    #[test]
    fn reads_the_edition_spine_instead_of_zip_or_manifest_order() {
        use std::io::{Seek, Write};
        let mut zip = zip::ZipWriter::new(tempfile::tempfile().unwrap());
        for (name, data) in [
            (
                "META-INF/container.xml",
                "<container><rootfile full-path='OPS/book.opf'/></container>",
            ),
            (
                "OPS/book.opf",
                "<package><manifest><item id='b' href='two.xhtml'/><item id='a' href='one%20chapter.xhtml'/></manifest><spine><itemref idref='a'/><itemref idref='b'/></spine></package>",
            ),
            ("OPS/two.xhtml", "<html><body><p>Later</p></body></html>"),
            (
                "OPS/one chapter.xhtml",
                "<html><body><p>First</p></body></html>",
            ),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(data.as_bytes()).unwrap();
        }
        let mut file = zip.finish().unwrap();
        file.rewind().unwrap();
        let index = epub(file, 1).unwrap();
        assert_eq!(index.units, ["\nFirst", "\nLater"]);
    }

    #[test]
    fn text_follows_dom_and_excludes_hidden_content() {
        assert_eq!(chapter("<html><head><title>Ignore</title></head><body><p>A <b>word</b>.</p><script>oops</script><p hidden=''>secret</p><p>Next.</p></body></html>", &mut vec![]).unwrap(),"\nA word.\nNext.");
    }
    #[test]
    fn stable_small_prefix_and_whole_neighbours_with_distant_outlines() {
        let units = (0..10)
            .map(|i| format!("Chapter {i} {}", "海".repeat(500)))
            .collect::<Vec<_>>();
        let units = units.iter().map(String::as_str).collect::<Vec<_>>();
        assert_eq!(
            prefix(&units, 1, 0, 20000, 0),
            prefix(&units, 9, 5, 20000, 0)
        );
        let (text, ids) = prefix(&units, 6, 12, 7000, 0);
        assert!(text.len() <= 7000);
        assert_eq!(ids, (1..=10).collect::<Vec<_>>());
        assert!(text.contains(units[5]) && text.contains(units[6]) && text.contains(units[7]));
        assert!(!text.contains(units[0]));
    }
}
