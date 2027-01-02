use super::{BookDetails, Failure, Format, cover, rules::drm};
use crate::rules::quality::Quality;
use crate::types::FormatFamily;
use readwan_archive::{
    ArchiveError, ArchiveLimits, PageReader, ZipIndex,
    book_info::{pdf_title, resolve},
    comic_info,
    page_image::read_page_image,
    zip_index::{IndexedEntry, inspect_zip},
};
use roxmltree::{Document, ParsingOptions};
use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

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
        zip(path, stem, true)?
    } else {
        return Err(Failure::Unknown);
    };
    Ok((format.check(family, claim)?, details))
}

// Keep the acquisition language in the same form as release and request languages.
// The library retains the original regional tag for display.
fn language(tag: &str) -> Option<String> {
    let code = tag.split(['-', '_']).next()?.trim().to_lowercase();
    if code.is_empty() || code == "und" {
        return None;
    }
    Some(
        crate::rules::release::language(&code)
            .unwrap_or(&code)
            .to_owned(),
    )
}

const MAX_IN_MEMORY_PDF: u64 = 512 << 20;
const MAX_LARGE_PDF: u64 = 2 << 30;

// Both PDF readers recover partial Flate output on errors. Check the zlib
// envelope and Adler-32 of each layer before accepting even an empty result.
fn valid_flate(encoded: &[u8], plain: &[u8]) -> bool {
    if encoded.len() < 8 || encoded[0] & 15 != 8 || encoded[0] > 0x78
        || encoded[1] & 32 != 0 || !u16::from_be_bytes([encoded[0], encoded[1]]).is_multiple_of(31)
    {
        return false;
    }
    let (mut a, mut b) = (1u32, 0u32);
    for chunk in plain.chunks(5552) {
        for &byte in chunk {
            a += u32::from(byte);
            b += a;
        }
        a %= 65521;
        b %= 65521;
    }
    encoded.ends_with(&(b << 16 | a).to_be_bytes())
}

fn stream_filters<'a>(doc: &'a lopdf::Document, stream: &'a lopdf::Stream) -> Check<Vec<&'a [u8]>> {
    use lopdf::{Object, Stream};
    let key = if stream.dict.has(b"Filter") { b"Filter".as_slice() } else { b"F" };
    if !stream.dict.has(key) {
        return Ok(Vec::new());
    }
    match stream.dict.get_deref(key, doc).map_err(|_| Failure::Pdf)? {
        Object::Name(name) => Ok(vec![name.as_slice()]),
        Object::Array(names) if names.len() <= Stream::MAX_FILTERS => names.iter()
            .map(|obj| doc.dereference(obj).and_then(|(_, v)| v.as_name()).map_err(|_| Failure::Pdf))
            .collect(),
        _ => Err(Failure::Pdf),
    }
}

fn append_content(doc: &lopdf::Document, bytes: &mut Vec<u8>, stream: &lopdf::Stream) -> Check<()> {
    let limit = (16_usize << 20).checked_sub(bytes.len()).ok_or(Failure::Pdf)?;
    let data = decode_layers(stream, &stream_filters(doc, stream)?, limit)?;
    bytes.extend_from_slice(&data);
    bytes.push(b'\n');
    Ok(())
}

fn decode_layers<'a>(stream: &'a lopdf::Stream, filters: &[&[u8]], limit: usize) -> Check<std::borrow::Cow<'a, [u8]>> {
    use lopdf::{Object, Stream, dictionary};
    let mut data = std::borrow::Cow::Borrowed(stream.content.as_slice());
    for (i, &filter) in filters.iter().enumerate() {
        let params = match stream.dict.get(b"DecodeParms") {
            Ok(Object::Array(array)) => array.get(i),
            Ok(value) => Some(value),
            _ => None,
        };
        let mut layer = Stream::new(dictionary! {"Filter" => Object::Name(filter.to_vec())}, data.into_owned());
        let decode = |s: &Stream| s.decompressed_content_with_limit(limit).map_err(|_| Failure::Pdf);
        if matches!(filter, b"FlateDecode" | b"Fl") {
            let plain = decode(&layer)?;
            if !valid_flate(&layer.content, &plain) {
                return Err(Failure::Pdf);
            }
            if params.is_none() {
                data = std::borrow::Cow::Owned(plain);
                continue;
            }
        }
        if let Some(params) = params {
            layer.dict.set("DecodeParms", params.clone());
        }
        data = std::borrow::Cow::Owned(decode(&layer)?);
    }
    if data.len() > limit {
        return Err(Failure::Pdf);
    }
    Ok(data)
}

fn visible_page(doc: &lopdf::Document, page: lopdf::ObjectId) -> Check<bool> {
    // get_page_contents silently drops unresolved references and non-streams.
    let dict = doc.get_dictionary(page).map_err(|_| Failure::Pdf)?;
    if !dict.has(b"Contents") {
        return Ok(false);
    }
    let contents = dict.get_deref(b"Contents", doc).map_err(|_| Failure::Pdf)?;
    let mut bytes = Vec::new();
    match contents {
        // Only an actual null dictionary value is absent (ISO 32000-1 7.3.9).
        // Dereferencing must succeed, and every member of an array must be a stream.
        lopdf::Object::Null => return Ok(false),
        lopdf::Object::Stream(stream) => append_content(doc, &mut bytes, stream)?,
        lopdf::Object::Array(items) => {
            for item in items {
                let stream = doc.dereference(item).and_then(|(_, obj)| obj.as_stream()).map_err(|_| Failure::Pdf)?;
                append_content(doc, &mut bytes, stream)?;
            }
        }
        _ => return Err(Failure::Pdf),
    }
    let (direct, ids) = doc.get_page_resources(page).map_err(|_| Failure::Pdf)?;
    let resources = direct.or_else(|| doc.get_dictionary(*ids.first()?).ok());
    visible_content(doc, resources, &bytes, Paint::default(), 0, &mut (32 << 20))
}

#[derive(Clone, Copy, Default)]
struct Paint {
    white_fill: bool,
    white_stroke: bool,
    clear_fill: bool,
    clear_stroke: bool,
    text_mode: i64,
    font: bool,
    collapsed: bool,
}

#[derive(Default)]
struct Drawing {
    start: Option<(f32, f32)>,
    second: Option<(f32, f32)>,
    line: bool,
    area: bool,
}

impl Drawing {
    fn extend(&mut self, point: (f32, f32)) {
        let Some((x, y)) = self.start else { return };
        if point != (x, y) {
            self.line = true;
            let (a, b) = *self.second.get_or_insert(point);
            self.area |= (a - x) * (point.1 - y) != (b - y) * (point.0 - x);
        }
    }
}

fn has_glyph(value: &lopdf::Object) -> bool {
    match value {
        lopdf::Object::String(bytes, _) => bytes.iter().any(|c| !c.is_ascii_whitespace() && *c != 0),
        lopdf::Object::Array(items) => items.iter().any(has_glyph),
        _ => false,
    }
}

// Validate dimensions before allowing a renderer to allocate or repair an
// image. get_deref follows references with lopdf's fixed recursion limit.
fn image_candidate(doc: &lopdf::Document, stream: &lopdf::Stream) -> Check<bool> {
    // A mask has its own dimensions and filters. Validate that stream too,
    // without following nested masks (which cannot mask another mask).
    for key in [b"SMask".as_slice(), b"Mask"] {
        if stream.dict.has(key)
            && let lopdf::Object::Stream(mask) = stream.dict.get_deref(key, doc).map_err(|_| Failure::Pdf)?
        {
            check_image_stream(doc, mask)?;
        }
    }
    check_image_stream(doc, stream)?;
    Ok(!stream.content.is_empty())
}

fn check_image_stream(doc: &lopdf::Document, stream: &lopdf::Stream) -> Check<()> {
    let dimension = |key: &[u8], short: &[u8]| {
        let dict = &stream.dict;
        let value = dict.get_deref(if dict.has(key) { key } else { short }, doc)
            .and_then(lopdf::Object::as_i64).map_err(|_| Failure::Pdf)?;
        u64::try_from(value).map_err(|_| Failure::Pdf)
    };
    let width = dimension(b"Width", b"W")?;
    let height = dimension(b"Height", b"H")?;
    let pixels = width.checked_mul(height).ok_or(Failure::Pdf)?;
    if !(1..=readwan_archive::page_image::MAX_ANALYSED_PIXELS).contains(&pixels) {
        return Err(Failure::Pdf);
    }
    // The renderer tolerates truncated Flate data and trusts JPEG headers.
    // Bound the actual expansion and cross-check intrinsic dimensions first.
    let filters = stream_filters(doc, stream)?;
    match filters.as_slice() {
        [outer @ .., b"DCTDecode" | b"DCT"] => {
            // Small images can still carry colour profiles and Huffman tables.
            let limit = (pixels * 8 + (1 << 20)).min(256 << 20) as usize;
            let jpeg = decode_layers(stream, outer, limit)?;
            super::jpeg::check(&jpeg, width, height)?;
        }
        [b"FlateDecode" | b"Fl"] => {
            let limit = (pixels * 8 + height).min(256 << 20) as usize;
            let layer = lopdf::Stream::new(lopdf::dictionary! {"Filter"=>"FlateDecode"}, stream.content.clone());
            let plain = layer.decompressed_content_with_limit(limit).map_err(|_| Failure::Pdf)?;
            if !valid_flate(&layer.content, &plain) {
                return Err(Failure::Pdf);
            }
        }
        _ => {}
    }
    Ok(())
}

fn coordinates<const N: usize>(doc: &lopdf::Document, dict: &lopdf::Dictionary, key: &[u8]) -> Option<[f32; N]> {
    let values = dict.get_deref(key, doc).ok()?.as_array().ok()?;
    if values.len() != N { return None; }
    let mut out = [0.; N];
    for (n, value) in out.iter_mut().zip(values) {
        *n = doc.dereference(value).ok()?.1.as_float().ok()?;
    }
    Some(out)
}

fn has_box(doc: &lopdf::Document, dict: &lopdf::Dictionary) -> bool {
    coordinates(doc, dict, b"BBox").is_some_and(|[x, y, right, top]| x != right && y != top)
}

fn shading_ink(doc: &lopdf::Document, obj: &lopdf::Object) -> bool {
    let dict = match obj {
        lopdf::Object::Dictionary(d) => d,
        lopdf::Object::Stream(s) if !s.content.is_empty() => &s.dict,
        _ => return false,
    };
    if !dict.has(b"ColorSpace") || (dict.has(b"BBox") && !has_box(doc, dict)) { return false; }
    match dict.get(b"ShadingType").and_then(lopdf::Object::as_i64) {
        Ok(1) => dict.has(b"Function"),
        Ok(2) => dict.has(b"Function") && coordinates(doc, dict, b"Coords")
            .is_some_and(|[x, y, a, b]| x != a || y != b),
        Ok(3) => dict.has(b"Function") && coordinates(doc, dict, b"Coords")
            .is_some_and(|[x, y, r, a, b, s]| r >= 0. && s >= 0. && (r > 0. || s > 0.) && (x, y, r) != (a, b, s)),
        Ok(4..=7) => matches!(obj, lopdf::Object::Stream(_)) && dict.has(b"Decode"),
        _ => false,
    }
}

// The current path is independent of the saved graphics state. Form invocations
// get a private path and inherit the caller's colours, rendering mode and alpha.
fn visible_content(
    doc: &lopdf::Document,
    resources: Option<&lopdf::Dictionary>,
    bytes: &[u8],
    mut paint: Paint,
    depth: usize,
    remaining: &mut usize,
) -> Check<bool> {
    if depth > 24 { return Err(Failure::Pdf); }
    *remaining = remaining.checked_sub(bytes.len()).ok_or(Failure::Pdf)?;
    let mut content = false;
    let mut path = Drawing::default();
    let mut saved = Vec::new();
    for op in lopdf::content::Content::decode_iter(bytes) {
        let op = op.map_err(|_| Failure::Pdf)?;
        let args = &op.operands;
        let number = |i: usize| args.get(i)?.as_float().ok();
        let resource = |key: &[u8]| {
            let name = args.first()?.as_name().ok()?;
            resources?.get_deref(key, doc).ok()?.as_dict().ok()?.get_deref(name, doc).ok()
        };
        let fill = !paint.collapsed && !paint.white_fill && !paint.clear_fill;
        let stroke = !paint.collapsed && !paint.white_stroke && !paint.clear_stroke;
        let operator = op.operator.as_str();
        match operator {
            "cm" => if let (Some(a), Some(b), Some(c), Some(d)) = (number(0), number(1), number(2), number(3)) {
                paint.collapsed |= a * d == b * c;
            },
            "q" => saved.push(paint),
            "Q" => paint = saved.pop().unwrap_or_default(),
            "gs" => if let Some(lopdf::Object::Dictionary(state)) = resource(b"ExtGState") {
                if let Ok(alpha) = state.get_deref(b"ca", doc).and_then(lopdf::Object::as_float) {
                    paint.clear_fill = alpha <= 0.;
                }
                if let Ok(alpha) = state.get_deref(b"CA", doc).and_then(lopdf::Object::as_float) {
                    paint.clear_stroke = alpha <= 0.;
                }
            },
            "g" | "G" | "rg" | "RG" | "k" | "K" | "sc" | "SC" | "scn" | "SCN" => {
                let white = match args.len() {
                    1 | 3 => (0..args.len()).all(|i| number(i) == Some(1.)),
                    4 => (0..4).all(|i| number(i) == Some(0.)),
                    _ => false,
                };
                if operator.as_bytes()[0].is_ascii_uppercase() {
                    paint.white_stroke = white;
                } else {
                    paint.white_fill = white;
                }
            }
            "cs" => paint.white_fill = false,
            "CS" => paint.white_stroke = false,
            "Tf" => paint.font = resource(b"Font").is_some_and(|font| font.as_dict().is_ok())
                && number(1).is_some_and(|size| size != 0.),
            "Tr" => paint.text_mode = number(0).unwrap_or_default() as i64,
            "Tj" | "TJ" | "'" | "\"" => {
                content |= paint.font && (fill && matches!(paint.text_mode, 0 | 2 | 4 | 6)
                    || stroke && matches!(paint.text_mode, 1 | 2 | 5 | 6))
                    && args.last().is_some_and(has_glyph);
            }
            "m" | "re" => {
                path.start = number(0).zip(number(1));
                path.second = None;
                if operator == "re" && let Some((w, h)) = number(2).zip(number(3)) {
                    path.area |= w != 0. && h != 0.;
                    path.line |= w != 0. || h != 0.;
                }
            }
            "l" | "c" | "v" | "y" => {
                for i in (0..args.len()).step_by(2) {
                    if let Some(point) = number(i).zip(number(i + 1)) { path.extend(point); }
                }
            }
            "n" | "S" | "s" | "F" | "f" | "f*" | "B" | "B*" | "b" | "b*" => {
                content |= fill && path.area && matches!(operator, "F" | "f" | "f*" | "B" | "B*" | "b" | "b*")
                    || stroke && path.line && matches!(operator, "S" | "s" | "B" | "B*" | "b" | "b*");
                path = Drawing::default();
            }
            "BI" => if let Some(lopdf::Object::Stream(s)) = args.first() {
                content |= image_candidate(doc, s)? && !paint.collapsed && !paint.clear_fill;
            },
            "sh" => content |= !paint.collapsed && !paint.clear_fill && resource(b"Shading").is_some_and(|obj| shading_ink(doc, obj)),
            "Do" => if let Some(lopdf::Object::Stream(stream)) = resource(b"XObject") {
                match stream.dict.get_deref(b"Subtype", doc).and_then(lopdf::Object::as_name) {
                    Ok(b"Image") => content |= image_candidate(doc, stream)? && !paint.collapsed && !paint.clear_fill,
                    Ok(b"Form") if has_box(doc, &stream.dict) => {
                        let mut form = Vec::new();
                        append_content(doc, &mut form, stream)?;
                        let nested = stream.dict.get_deref(b"Resources", doc).and_then(lopdf::Object::as_dict).ok();
                        content |= visible_content(doc, nested.or(resources), &form, paint, depth + 1, remaining)?;
                    }
                    _ => {}
                }
            },
            _ => {}
        }
    }
    Ok(content)
}

impl BookDetails {
    pub fn pdf_author(doc: &lopdf::Document) -> Option<String> {
        doc.trailer
            .get_deref(b"Info", doc)
            .and_then(lopdf::Object::as_dict)
            .and_then(|info| info.get_deref(b"Author", doc))
            .and_then(lopdf::decode_text_string)
            .ok()
            .and_then(|author| readwan_archive::book_info::clean(&author))
            .or_else(|| pdf_xmp(doc, "creator"))
    }

    /// Local books may have a repaired cross-reference table or incomplete
    /// metadata. Require an actual readable leaf, not the declared /Count.
    /// The caller holds the import permit until it finishes with the document.
    pub fn local_pdf(path: &Path, len: u64) -> Check<(usize, Option<lopdf::Document>)> {
        if len > MAX_LARGE_PDF {
            return Err(Failure::Pdf);
        }
        if len > MAX_IN_MEMORY_PDF {
            return Ok((large_pdf(path, len, "")?.quality.pages, None));
        }
        if let Ok(doc) = lopdf::Document::load(path) {
            if doc.is_encrypted() || doc.was_encrypted() {
                return Err(Failure::EncryptedPdf);
            }
            let pages = doc.get_pages();
            let candidates = pages.values().map(|&page| visible_page(&doc, page)).collect::<Check<Vec<_>>>()?;
            require_rendered_ink(path, &candidates)?;
            return Ok((pages.len(), Some(doc)));
        }
        // The renderer has its own recovery parser for older, non-standard files.
        Ok((renderable_pages(path)?, None))
    }
}

// A drawing instruction is only a candidate. Composite the page on white,
// including image samples, masks, transforms, Form clips and later overpaint.
// All streams have already been checked, so stop rendering at the first ink.
fn require_rendered_ink(path: &Path, candidates: &[bool]) -> Check<()> {
    if !candidates.contains(&true) {
        return Err(Failure::Pdf);
    }
    let bytes = std::fs::read(path).map_err(|_| Failure::Pdf)?;
    let pdf = hayro::hayro_syntax::Pdf::new(bytes).map_err(|_| Failure::Pdf)?;
    let pages = pdf.pages();
    if pages.len() != candidates.len() || !pages.iter().zip(candidates)
        .any(|(page, candidate)| *candidate && rendered_ink(page)) {
        return Err(Failure::Pdf);
    }
    Ok(())
}

fn rendered_ink(page: &hayro::hayro_syntax::page::Page<'_>) -> bool {
    let crop = page.intersected_crop_box();
    if crop.width() <= 0. || crop.height() <= 0. {
        return false;
    }
    let (w, h) = page.render_dimensions();
    let scale = 1024. / w.max(h);
    if (1.0..=1025.).contains(&(w * scale)) && (1.0..=1025.).contains(&(h * scale)) {
        let bitmap = hayro::render(
            page, &hayro::RenderCache::new(), &hayro::hayro_interpret::InterpreterSettings {
                render_content: hayro::hayro_interpret::RenderContent::PAGE,
                ..Default::default()
            }, &Default::default(),
            &hayro::PixmapSettings {
                x_scale: scale, y_scale: scale,
                bg_color: hayro::vello_cpu::color::palette::css::WHITE,
            },
        );
        return bitmap.data_as_u8_slice().iter().any(|&channel| channel != 255);
    }
    false
}

// Reuse the same bounded stream checks when only the recovery parser can
// read the object graph (including PDFs too large for a second parser).
fn recovery_stream(stream: &hayro::hayro_syntax::object::Stream<'_>) -> Check<lopdf::Stream> {
    use hayro::hayro_syntax::object::{Name, Object};
    let mut fields = lopdf::Dictionary::new();
    if stream.dict().contains_key(b"Filter") {
        let name = |n: Name<'_>| lopdf::Object::Name(n.as_ref().to_vec());
        let filters = match stream.dict().get::<Object>(b"Filter") {
            Some(Object::Name(n)) => name(n),
            Some(Object::Array(a)) => {
                let names: Vec<_> = a.iter::<Name>().map(name).collect();
                if names.len() != a.raw_iter().count() {
                    return Err(Failure::Pdf);
                }
                lopdf::Object::Array(names)
            }
            _ => return Err(Failure::Pdf),
        };
        fields.set("Filter", filters);
    }
    for key in [b"Width".as_slice(), b"Height"] {
        if let Some(n) = stream.dict().get::<i32>(key) {
            fields.set(key, n);
        }
    }
    Ok(lopdf::Stream::new(fields, stream.raw_data().into_owned()))
}

fn recovery_images(
    bytes: &[u8], resources: &hayro::hayro_syntax::page::Resources<'_>, depth: usize, remaining: &mut usize,
) -> Check<()> {
    use hayro::hayro_syntax::{object::{Dict, Name, Stream}, page::Resources};
    if depth > 24 { return Err(Failure::Pdf); }
    *remaining = remaining.checked_sub(bytes.len()).ok_or(Failure::Pdf)?;
    let doc = lopdf::Document::new();
    for op in lopdf::content::Content::decode_iter(bytes) {
        let op = op.map_err(|_| Failure::Pdf)?;
        if op.operator == "BI" && let Some(lopdf::Object::Stream(s)) = op.operands.first() {
            image_candidate(&doc, s)?;
        }
        if op.operator != "Do" { continue; }
        let name = op.operands.first().and_then(|arg| arg.as_name().ok()).ok_or(Failure::Pdf)?;
        let Some(stream) = resources.get_x_object(&Name::new_unescaped(name)) else { continue };
        let dict = stream.dict();
        match dict.get::<Name>(b"Subtype").as_deref() {
            Some(b"Image") => {
                for key in [b"SMask".as_slice(), b"Mask"] {
                    if let Some(mask) = dict.get::<Stream>(key) {
                        check_image_stream(&doc, &recovery_stream(&mask)?)?;
                    }
                }
                check_image_stream(&doc, &recovery_stream(&stream)?)?;
            }
            Some(b"Form") => {
                let mut form = Vec::new();
                append_content(&doc, &mut form, &recovery_stream(&stream)?)?;
                let nested = dict.get::<Dict>(b"Resources").map(Resources::new);
                recovery_images(&form, nested.as_ref().unwrap_or(resources), depth + 1, remaining)?;
            }
            _ => {}
        }
    }
    Ok(())
}

fn renderable_pages(path: &Path) -> Check<usize> {
    let bytes = std::fs::read(path).map_err(|_| Failure::Pdf)?;
    let doc = hayro::hayro_syntax::Pdf::new(bytes).map_err(|_| Failure::Pdf)?;
    let pages = doc.pages();
    use hayro::hayro_syntax::object::{Object, Stream};
    let mut visible = false;
    for page in pages.iter() {
        let dict = page.raw();
        if !dict.contains_key(b"Contents") {
            continue;
        }
        let mut bytes = Vec::new();
        let mut append = |stream: Stream<'_>| {
            append_content(&lopdf::Document::new(), &mut bytes, &recovery_stream(&stream)?)
        };
        match dict.get::<Object>(b"Contents") {
            Some(Object::Null(_)) => continue,
            Some(Object::Stream(stream)) => append(stream)?,
            Some(Object::Array(items)) => {
                let mut streams = items.iter::<Stream>();
                for _ in items.raw_iter() {
                    append(streams.next().ok_or(Failure::Pdf)?)?;
                }
            }
            _ => return Err(Failure::Pdf),
        }
        recovery_images(&bytes, page.resources(), 0, &mut (32 << 20))?;
        // This recovery parser owns its own object graph. Let its renderer
        // resolve inherited resources, clipping and graphics state after the
        // strict stream checks, without loading a second copy of a large PDF.
        if !visible && !bytes.is_empty() {
            visible = rendered_ink(page);
        }
    }
    if !visible {
        return Err(Failure::Pdf);
    }
    Ok(pages.len())
}

fn pdf(path: &Path, stem: &str) -> Check<BookDetails> {
    use lopdf::Document;
    let len = path.metadata().map_err(|_| Failure::Pdf)?.len();
    if len > MAX_LARGE_PDF {
        return Err(Failure::Pdf);
    }
    let _permit = readwan_archive::import::heavy_import();
    if len > MAX_IN_MEMORY_PDF {
        return large_pdf(path, len, stem);
    }
    let metadata = Document::load_metadata(path).map_err(|_| Failure::Pdf)?;
    if metadata.encrypted {
        return Err(Failure::EncryptedPdf);
    }
    if metadata.page_count == 0 {
        return Err(Failure::Pdf);
    }
    let doc = Document::load(path).map_err(|_| Failure::Pdf)?;
    let pages = doc.get_pages();
    if pages.len() != metadata.page_count as usize {
        return Err(Failure::Pdf);
    }
    let mut candidates = Vec::with_capacity(pages.len());
    let mut visible = 0;
    let mut text_pages = 0;
    for (&number, &page) in &pages {
        let candidate = visible_page(&doc, page)?;
        candidates.push(candidate);
        if candidate {
            visible += 1;
            let text = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                doc.extract_text_with_limit(&[number], 1 << 20)
            }))
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
            if text.chars().filter(|c| c.is_alphanumeric()).count() >= 12 {
                text_pages += 1
            }
        }
    }
    require_rendered_ink(path, &candidates)?;
    let embedded_title = pdf_embedded_title(&doc, stem);
    let book = resolve(stem, embedded_title.as_deref(), BookDetails::pdf_author(&doc).as_deref());
    let cover_png = pdf_cover(path, doc, &book.title, metadata.page_count);
    Ok(BookDetails {
        series: None,
        number: None,
        language: None,
        quality: Quality {
            searchable: text_pages * 10 >= visible * 7,
            pages: pages.len(),
            ..Default::default()
        },
        title: book.title,
        author: book.author,
        cover_png,
    })
}

/// Resolve each candidate before moving on to the next metadata source.
pub fn pdf_embedded_title(doc: &lopdf::Document, stem: &str) -> Option<String> {
    let info = doc
        .trailer
        .get_deref(b"Info", doc)
        .and_then(lopdf::Object::as_dict)
        .and_then(|info| info.get_deref(b"Title", doc))
        .and_then(lopdf::decode_text_string)
        .ok();
    info.as_deref()
        .and_then(|title| pdf_title(title, stem))
        .or_else(|| pdf_xmp(doc, "title").and_then(|title| pdf_title(&title, stem)))
}

/// XMP is optional. Ignore malformed or excessively large metadata without losing the PDF.
fn pdf_xmp(doc: &lopdf::Document, field: &str) -> Option<String> {
    let stream = doc.catalog().ok()?.get_deref(b"Metadata", doc).ok()?.as_stream().ok()?;
    let bytes = stream.get_plain_content_with_limit(1 << 20).ok()?;
    let xml = Document::parse_with_options(
        std::str::from_utf8(&bytes).ok()?,
        ParsingOptions {
            nodes_limit: 50_000,
            ..Default::default()
        },
    )
    .ok()?;
    let entry = xml
        .descendants()
        .find(|node| node.has_tag_name(("http://purl.org/dc/elements/1.1/", field)))?;
    // Dublin Core titles can be plain text or an rdf:Alt list of translations.
    let mut values = entry.descendants().filter(|node| node.is_text())
        .filter_map(|node| readwan_archive::book_info::clean(node.text()?));
    let first = values.next()?;
    if field == "creator" {
        return Some(std::iter::once(first).chain(values).collect::<Vec<_>>().join(", "));
    }
    Some(first)
}

/// Reuse the parsed document. The caller holds the shared import permit.
pub fn pdf_cover(path: &Path, doc: lopdf::Document, title: &str, count: u32) -> Option<Vec<u8>> {
    let index = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let text = |n| {
            doc.extract_text_with_limit(&[n], 1 << 20)
                .unwrap_or_default()
        };
        super::title_page::select(title, &text(1), (2..=count).map(text))
    }))
    .unwrap_or_default();
    std::panic::catch_unwind(|| cover::pdf(path, index))
        .ok()
        .flatten()
}

fn pdf_name_delimiter(byte: u8) -> bool {
    byte.is_ascii_whitespace()
        || matches!(
            byte,
            0 | b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
        )
}

fn has_pdf_name(haystack: &[u8], name: &[u8]) -> bool {
    haystack.windows(name.len()).enumerate().any(|(i, window)| {
        window == name
            && haystack
                .get(i + name.len())
                .is_none_or(|b| pdf_name_delimiter(*b))
    })
}

fn find_last(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .rposition(|window| window == needle)
}

fn starts_with_indirect_obj(bytes: &[u8]) -> bool {
    let rest = bytes.trim_ascii_start();
    let n1 = rest.iter().take_while(|b| b.is_ascii_digit()).count();
    if n1 == 0 {
        return false;
    }
    let rest = &rest[n1..];
    if !rest.first().is_some_and(u8::is_ascii_whitespace) {
        return false;
    }
    let rest = rest.trim_ascii_start();
    let n2 = rest.iter().take_while(|b| b.is_ascii_digit()).count();
    if n2 == 0 {
        return false;
    }
    let rest = &rest[n2..];
    if !rest.first().is_some_and(u8::is_ascii_whitespace) {
        return false;
    }
    let rest = rest.trim_ascii_start();
    rest.starts_with(b"obj")
        && rest
            .get(3)
            .is_none_or(|b| pdf_name_delimiter(*b))
}

/// Reject bad headers and trailers before loading a large document. The renderer
/// resolves the page tree lazily, without copying every embedded image into lopdf.
fn large_pdf(path: &Path, len: u64, stem: &str) -> Check<BookDetails> {
    let mut file = File::open(path).map_err(|_| Failure::Pdf)?;
    let mut head = [0u8; 1024];
    let n = file.read(&mut head).map_err(|_| Failure::Pdf)?;
    let head = &head[..n];
    let Some(magic) = head.windows(5).position(|w| w == b"%PDF-") else {
        return Err(Failure::Pdf);
    };
    let ver = head.get(magic + 5..magic + 8).ok_or(Failure::Pdf)?;
    if !(matches!(ver[0], b'1' | b'2') && ver[1] == b'.' && ver[2].is_ascii_digit()) {
        return Err(Failure::Pdf);
    }

    const TAIL_BYTES: u64 = 64 << 10;
    let tail_start = len.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(tail_start))
        .map_err(|_| Failure::Pdf)?;
    let mut tail = Vec::with_capacity((len - tail_start) as usize);
    file.read_to_end(&mut tail).map_err(|_| Failure::Pdf)?;

    let eof_pos = find_last(&tail, b"%%EOF").ok_or(Failure::Pdf)?;
    let before_eof = &tail[..eof_pos];
    let sx_pos = find_last(before_eof, b"startxref").ok_or(Failure::Pdf)?;
    let after_sx = before_eof[sx_pos + b"startxref".len()..].trim_ascii_start();
    let digits = after_sx
        .iter()
        .take_while(|b| b.is_ascii_digit())
        .copied()
        .collect::<Vec<_>>();
    let xref_offset: u64 = std::str::from_utf8(&digits)
        .ok()
        .and_then(|s| s.parse().ok())
        .filter(|&off| off > 0 && off < len)
        .ok_or(Failure::Pdf)?;

    file.seek(SeekFrom::Start(xref_offset))
        .map_err(|_| Failure::Pdf)?;
    let mut probe = vec![0u8; 4096];
    let read = file.read(&mut probe).map_err(|_| Failure::Pdf)?;
    probe.truncate(read);
    let trimmed = probe.trim_ascii_start();

    let classic_xref = trimmed.starts_with(b"xref")
        && trimmed.get(4).is_some_and(u8::is_ascii_whitespace);
    let xref_stream =
        starts_with_indirect_obj(trimmed) && has_pdf_name(trimmed, b"/XRef");
    if !classic_xref && !xref_stream {
        return Err(Failure::Pdf);
    }

    if classic_xref {
        let tr_pos = find_last(&before_eof[..sx_pos], b"trailer").ok_or(Failure::Pdf)?;
        let trailer = &before_eof[tr_pos..sx_pos];
        if !trailer.windows(2).any(|w| w == b"<<") {
            return Err(Failure::Pdf);
        }
        if has_pdf_name(trailer, b"/Encrypt") {
            return Err(Failure::EncryptedPdf);
        }
    } else if has_pdf_name(trimmed, b"/Encrypt") {
        return Err(Failure::EncryptedPdf);
    }

    let book = resolve(stem, None, None);
    Ok(BookDetails {
        series: None,
        number: None,
        language: None,
        quality: Quality {
            searchable: false,
            pages: renderable_pages(path)?,
            ..Default::default()
        },
        title: book.title,
        author: book.author,
        cover_png: None,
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

pub fn local_epub(path: &Path) -> Check<BookDetails> {
    let (format, book) = zip(
        path,
        &path.file_stem().unwrap_or_default().to_string_lossy(),
        false,
    )?;
    format.check(FormatFamily::Book, Some(Format::Epub))?;
    Ok(book)
}
fn zip(path: &Path, stem: &str, strict: bool) -> Check<(Format, BookDetails)> {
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
    for e in &index.entries {
        let name = e.name.to_ascii_lowercase();
        if name == "meta-inf/encryption.xml" {
            if e.location.decoded_length > 8 << 20
                || std::str::from_utf8(&read(e)?).map_or(true, super::is_protected)
            {
                return Err(Failure::Drm);
            }
        } else if drm(&name) {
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
    }
    if index.is_epub {
        return Ok((Format::Epub, epub(&index, read, stem, strict)?));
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
    let frames = index
        .entries
        .iter()
        .find(|e| {
            e.name.to_lowercase().ends_with(".acbf")
                && e.location.decoded_length <= readwan_archive::acbf::MAX_BYTES as u64
        })
        .and_then(|e| readwan_archive::acbf::parse(&e.name, &read(e).ok()?));
    let mut widths = vec![];
    let mut heights = vec![];
    let mut colour = 0;
    let mut guided = 0;
    for (i, entry) in index.pages.iter().enumerate() {
        let _permit = readwan_archive::import::heavy_import();
        let data = read(entry)?;
        let page = read_page_image(&data).ok_or(Failure::Image)?;
        let pixels = page.pixels.ok_or(Failure::Image)?;
        colour += usize::from(!pixels.is_greyscale);
        widths.push(page.width);
        heights.push(page.height);
        guided += usize::from(
            frames
                .as_ref()
                .is_some_and(|f| f.valid_page(&entry.name, page.width, page.height)),
        );
        if i == front {
            cover_png = cover::image(&data);
        }
    }
    let strip =
        crate::rules::quality::is_strip(widths.iter().copied().zip(heights.iter().copied()));
    widths.sort_unstable();
    heights.sort_unstable();
    let pages = widths.len();
    let width = widths[(pages - 1) / 2];
    let height = heights[(pages - 1) / 2];
    let quality = Quality {
        width,
        height,
        pages,
        strip,
        cbz: true,
        colour: colour * 2 >= pages,
        panels: guided * 5 >= pages * 4,
        ..Default::default()
    };
    let mut language_tag = None;
    if let Some(entry) = index
        .comic_info
        .as_ref()
        .filter(|e| e.location.decoded_length <= 1 << 20)
    {
        let bytes = read(entry)?;
        if let Ok(doc) = xml(&bytes) {
            let field = |name: &str| doc.descendants().find(|n| n.has_tag_name(name))?.text();
            if field("PageCount")
                .and_then(|v| v.trim().parse::<usize>().ok())
                .is_some_and(|expected| pages < expected)
            {
                return Err(Failure::Mismatch);
            }
            language_tag = field("LanguageISO").and_then(language);
        }
    }
    let language = language_tag;
    Ok((
        Format::Cbz,
        BookDetails {
            series: info.series,
            number: info.number,
            quality,
            language,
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

/// Strip external DOCTYPE declarations (refusing internal DTD subsets) and expand
/// non-XML HTML named entities so retail EPUB 2 XHTML parses cleanly without DTD execution.
fn sanitize_xhtml(input: &str) -> Check<String> {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find("<!") {
        let after = &rest[pos..];
        if after.len() >= 9 && after.as_bytes()[..9].eq_ignore_ascii_case(b"<!doctype") {
            out.push_str(&rest[..pos]);
            let end = after.find('>').ok_or(Failure::Package)?;
            if after[..end].contains('[') {
                return Err(Failure::Package);
            }
            rest = &after[end + 1..];
        } else {
            out.push_str(&rest[..pos + 2]);
            rest = &rest[pos + 2..];
        }
    }
    out.push_str(rest);

    let mut clean = String::with_capacity(out.len());
    let mut s = out.as_str();
    while let Some(amp) = s.find('&') {
        clean.push_str(&s[..amp]);
        let tail = &s[amp + 1..];
        if let Some(semi) = tail.find(';').filter(|&n| (2..=32).contains(&n)) {
            let name = &tail[..semi];
            if name.starts_with('#')
                || matches!(name, "amp" | "lt" | "gt" | "quot" | "apos")
            {
                clean.push('&');
                clean.push_str(name);
                clean.push(';');
                s = &tail[semi + 1..];
                continue;
            }
            if name.bytes().all(|b| b.is_ascii_alphanumeric()) {
                if name.eq_ignore_ascii_case("copy") {
                    clean.push('©');
                } else {
                    clean.push(' ');
                }
                s = &tail[semi + 1..];
                continue;
            }
        }
        clean.push('&');
        s = tail;
    }
    clean.push_str(s);
    Ok(clean)
}

fn epub(
    index: &ZipIndex,
    read: impl Fn(&IndexedEntry) -> Check<Vec<u8>>,
    stem: &str,
    strict: bool,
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
        let nav = item.attribute("properties").is_some_and(|p| p.split_whitespace().any(|s| s == "nav"))
            || item.attribute("media-type") == Some("application/x-dtbncx+xml");
        if manifest.insert(id, (href, nav)).is_some() {
            return Err(Failure::Package);
        }
    }
    let mut count = 0;
    let mut body = 0;
    let meta = child("metadata").ok();
    let book = super::opf::credits(meta, stem);
    let mut pictures = std::collections::HashSet::new();
    let mut first_image = None;

    let mut seen = std::collections::HashSet::new();
    for item in child("spine")?
        .children()
        .filter(|n| n.has_tag_name("itemref"))
    {
        let id = item.attribute("idref").ok_or(Failure::Package)?;
        let &(href, navigation) = manifest.get(id).ok_or(Failure::Package)?;
        let name = resource(opf, href)?;
        let page = entry(&name)?;
        if page.location.decoded_length == 0 {
            return Err(Failure::Package);
        }
        if !seen.insert(name.clone()) {
            continue;
        }

        if !strict || navigation {
            count += 1;
            continue;
        }
        if page.location.decoded_length > 16 << 20 {
            return Err(Failure::Package);
        }
        let bytes = read(page)?;
        let raw = std::str::from_utf8(&bytes).map_err(|_| Failure::Package)?;
        let raw = sanitize_xhtml(raw)?;
        let section = Document::parse_with_options(
            &raw,
            ParsingOptions {
                nodes_limit: 200000,
                ..Default::default()
            },
        )
        .map_err(|_| Failure::Package)?;

        for node in section.descendants() {
            // Publication semantics apply to the subtree, including illustrations.
            if !node.ancestors().any(|n| n.has_tag_name("body"))
                || node.ancestors().any(|n| {
                    matches!(n.tag_name().name(), "head" | "title" | "style" | "script" | "nav")
                        || n.attribute(("http://www.idpf.org/2007/ops", "type")).is_some_and(|types| {
                            types.split_whitespace().any(|t| matches!(t, "copyright-page" | "titlepage" | "colophon" | "toc" | "cover"))
                        })
                })
            {
                continue;
            }
            if node.is_text() && !node.ancestors().any(|n| matches!(n.tag_name().name(), "h1" | "h2" | "h3" | "h4" | "h5" | "h6")) {
                let text = node.text().unwrap_or_default().trim();
                if text.eq_ignore_ascii_case(&book.title)
                    || book.author.as_ref().is_some_and(|a| text.eq_ignore_ascii_case(a))
                {
                    continue;
                }
                body += text.chars().filter(|c| c.is_alphabetic()).count();
            }
            if let Some(href) = super::opf::image_href(node)
                && let Ok(res) = resource(&name, href)
                && entries.contains_key(res.as_str())
            {
                pictures.insert(res.clone());
                if count == 0 {
                    first_image.get_or_insert(res);
                }
            }
        }

        count += 1;
    }
    // Count letters independently of the language's word spacing.
    if count == 0 || strict && pictures.len() < 2 && body < 10 {
        return Err(Failure::Package);
    }

    let guide = super::opf::guide(root);
    let mut cover = super::opf::cover(meta, items)
        .or(guide)
        .and_then(|href| resource(opf, href).ok());
    if let Some(name) = &cover
        && name.to_lowercase().ends_with("html")
    {
        cover = metadata(name).ok().and_then(|bytes| {
            xml(&bytes)
                .ok()?
                .descendants()
                .find_map(super::opf::image_href)
                .and_then(|href| resource(name, href).ok())
        });
    }
    let cover = cover.or(first_image);
    let language = meta
        .and_then(|m| m.children().find(|n| n.has_tag_name("language"))?.text())
        .and_then(language);
    // A declared navigation file alone is not usable navigation. Check its destinations.
    let navigation = items
        .children()
        .filter(|n| {
            n.attribute("properties")
                .is_some_and(|p| p.split_whitespace().any(|s| s == "nav"))
                || n.attribute("media-type") == Some("application/x-dtbncx+xml")
        })
        .filter_map(|n| resource(opf, n.attribute("href")?).ok())
        .take(4)
        .any(|name| {
            let Ok(bytes) = metadata(&name) else {
                return false;
            };
            let Ok(raw) = std::str::from_utf8(&bytes) else {
                return false;
            };
            let raw = raw.replace("<!DOCTYPE html>", "").replace("&nbsp;", " ");
            let Ok(nav) = xml(raw.as_bytes()) else {
                return false;
            };
            let mut links = nav
                .descendants()
                .filter_map(|n| {
                    if n.has_tag_name("content") {
                        n.attribute("src")
                    } else if n.has_tag_name("a") && n.ancestors().any(|a| a.has_tag_name("nav")) {
                        n.attribute("href")
                    } else {
                        None
                    }
                })
                .filter(|s| !s.contains(':'))
                .peekable();
            links.peek().is_some()
                && links.all(|href| {
                    resource(&name, href).is_ok_and(|path| entries.contains_key(path.as_str()))
                })
        });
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
        series: None,
        number: None,
        language,
        quality: Quality {
            epub: true,
            navigation,
            pages: count,
            ..Default::default()
        },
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
    fn chained_jpeg_masks_require_complete_scans() {
        use lopdf::{Document, Object, Stream, dictionary};
        let encode = |bytes: &[u8]| {
            let mut out = vec![];
            for chunk in bytes.chunks(4) {
                let mut padded = [0; 4];
                padded[..chunk.len()].copy_from_slice(chunk);
                let mut n = u32::from_be_bytes(padded);
                let mut group = [0; 5];
                for b in group.iter_mut().rev() {
                    *b = b'!' + (n % 85) as u8;
                    n /= 85;
                }
                out.extend_from_slice(&group[..chunk.len() + 1]);
            }
            out.extend(b"~>");
            out
        };
        let full = include_bytes!("progressive.jpg");
        let mut cut = full[..full.len() - 12].to_vec();
        cut.extend([0xff, 0xd9]);
        for (data, ok) in [(full.as_slice(), true), (&full[..full.len() - 2], false), (&cut, false)] {
            let mut doc = Document::new();
            let filter = doc.add_object(Object::Name(b"DCT".to_vec()));
            let mask = doc.add_object(Stream::new(dictionary! {
                "Width"=>23, "Height"=>32, "Filter"=>vec![Object::from("ASCII85Decode"), filter.into()]
            }, encode(data)));
            for key in ["Mask", "SMask"] {
                let scan = Stream::new(dictionary! {"Width"=>1, "Height"=>1, key=>mask}, vec![0]);
                assert_eq!(image_candidate(&doc, &scan).is_ok(), ok);
            }
        }
    }

    #[test]
    fn recovery_parser_checks_images_in_inherited_forms_after_visible_ink() {
        use lopdf::{Document, Object, Stream, dictionary};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("scanned.pdf");
        let mut doc = Document::with_version("1.5");
        let pages = doc.new_object_id();
        let width = doc.add_object(23);
        let jpeg = include_bytes!("progressive.jpg");
        let image = doc.add_object(Stream::new(dictionary! {
            "Subtype"=>"Image", "Width"=>width, "Height"=>32, "Filter"=>"DCTDecode",
            "ColorSpace"=>"DeviceRGB", "BitsPerComponent"=>8
        }, jpeg.to_vec()));
        let form = doc.add_object(Stream::new(dictionary! {
            "Subtype"=>"Form", "BBox"=>vec![0.into(),0.into(),100.into(),100.into()],
            "Resources"=>dictionary! {"XObject"=>dictionary! {"Scan"=>image}}
        }, b"q 100 0 0 100 0 0 cm /Scan Do Q".to_vec()));
        let mut kids = vec![];
        for program in [b"0 0 20 20 re f".as_slice(), b"/Form Do"] {
            let content = doc.add_object(Stream::new(dictionary! {}, program.to_vec()));
            kids.push(Object::Reference(doc.add_object(dictionary! {
                "Type"=>"Page", "Parent"=>pages, "Contents"=>content,
                "MediaBox"=>vec![0.into(),0.into(),100.into(),100.into()]
            })));
        }
        doc.set_object(pages, dictionary! {"Type"=>"Pages", "Kids"=>kids, "Count"=>2,
            "Resources"=>dictionary! {"XObject"=>dictionary! {"Form"=>form}}});
        let root = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>pages});
        doc.trailer.set("Root", root);
        doc.save(&path).unwrap();
        assert_eq!(renderable_pages(&path), Ok(2));
        doc.get_object_mut(image).unwrap().as_stream_mut().unwrap().set_content(jpeg[..jpeg.len()-2].to_vec());
        doc.save(&path).unwrap();
        assert_eq!(renderable_pages(&path), Err(Failure::Pdf));
    }

    #[test]
    fn image_masks_have_independent_allocation_limits() {
        use lopdf::{Document, Stream, dictionary};
        let mut doc = Document::new();
        let width = doc.add_object(readwan_archive::page_image::MAX_ANALYSED_PIXELS as i64 + 1);
        let mask = doc.add_object(Stream::new(dictionary! {"Width"=>width, "Height"=>1}, vec![255]));
        let scan = Stream::new(dictionary! {"Width"=>1, "Height"=>1, "SMask"=>mask}, vec![0]);
        assert_eq!(image_candidate(&doc, &scan), Err(Failure::Pdf));
        doc.set_object(width, 1);
        assert_eq!(image_candidate(&doc, &scan), Ok(true));
    }

    #[test]
    fn page_ink_requires_geometry_visible_paint_and_resolved_resources() {
        use lopdf::{Document, Stream, dictionary};
        let mut doc = Document::new();
        let form = |program: &[u8]| Stream::new(
            dictionary! {"Subtype"=>"Form", "BBox"=>vec![0.into(),0.into(),10.into(),10.into()]},
            program.to_vec(),
        );
        let empty = doc.add_object(form(b"q S Q"));
        let nested = doc.add_object(form(b"/Pixel Do"));
        let pixel = doc.add_object(Stream::new(dictionary! {
            "Subtype"=>"Image", "Width"=>1, "Height"=>1, "ColorSpace"=>"DeviceGray", "BitsPerComponent"=>8
        }, vec![0]));
        let resources = dictionary! {
            "Font"=>dictionary!{"F1"=>dictionary!{"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica"}},
            "XObject"=>dictionary!{"Pixel"=>pixel, "Empty"=>empty, "Nested"=>nested},
            "ExtGState"=>dictionary!{"Gone"=>dictionary!{"ca"=>0, "CA"=>0}},
        };
        let ink = |program: &str| visible_content(
            &doc, Some(&resources), program.as_bytes(), Paint::default(), 0, &mut (32 << 20),
        ).unwrap();
        for program in [
            "q S Q", "0 0 0 0 re f", "1 g 0 0 300 400 re f", "q /Im0 Do Q", "0 0 m 10 10 l f",
            "1 1 1 RG 0 0 m 10 10 l S", "0 0 0 0 k 0 0 1 1 re f", "0 0 20 20 re n B",
            "BT 3 Tr (hidden) Tj ET", "BT 7 Tr (clip) ' ET", "BT [( ) 10 <2020>] TJ ET",
            "BT /Bad 12 Tf (unresolved) Tj ET", "BT /F1 12 Tf 1 g (white) Tj ET", "/Gone gs 0 0 3 3 re B /Nested Do", "/Empty Do", "/Missing sh", "0 0 0 0 0 0 cm /Pixel Do",
        ] {
            assert!(!ink(program), "{program}");
        }
        for program in [
            "q 1 g Q 0 0 5 5 re f", "q /Gone gs Q 0 0 m 0 8 l S", "0 0 m 1 1 l 3 0 l f",
            "0 0 m 1 1 2 4 4 4 c B", "BT /F1 12 Tf 1 g 1 Tr (visible) Tj ET", "BT /F1 12 Tf [10 (a)] TJ ET",
            "/Nested Do", "BI /W 1 /H 1 /BPC 8 /CS /G ID x EI ",
        ] {
            assert!(ink(program), "{program}");
        }
    }

    #[test]
    fn pdf_titles_decode_indirect_text_strings_in_both_encodings() {
        use lopdf::{Object, dictionary};
        for (bytes, expected) in [
            (b"\xfe\xff\x00S\x00e\x00a".as_slice(), "Sea"),
            (b"Caf\xe9".as_slice(), "Café"),
        ] {
            let mut doc = lopdf::Document::new();
            let title = doc.add_object(Object::string_literal(bytes));
            let info = doc.add_object(dictionary! { "Title" => title });
            doc.trailer.set("Info", info);
            assert_eq!(pdf_embedded_title(&doc, "River").as_deref(), Some(expected));
        }
    }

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

    #[test]
    fn sanitize_xhtml_allows_retail_epub2_and_refuses_internal_dtd_subsets() {
        let epub2 = r#"<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Copyright &copy; 1991 &mdash; &ldquo;Hello&rdquo; &amp; welcome.</p></body></html>"#;
        let clean = sanitize_xhtml(epub2).unwrap();
        let doc = Document::parse(&clean).unwrap();
        let text: String = doc
            .descendants()
            .filter(|n| n.is_text())
            .filter_map(|n| n.text())
            .collect();
        assert!(text.contains("Copyright \u{00a9} 1991"));
        assert!(text.contains("& welcome."));

        let xxe = r#"<!DOCTYPE html [<!ENTITY lol "lol">]><html><body><p>&lol;</p></body></html>"#;
        assert_eq!(sanitize_xhtml(xxe), Err(Failure::Package));

        let unicode_comment = "<!DOCTYPE html><!-- 日本語の章 --><html><body><p>Hello</p></body></html>";
        let clean_unicode = sanitize_xhtml(unicode_comment).unwrap();
        assert!(Document::parse(&clean_unicode).is_ok());

        let ascii_comment = "<!DOCTYPE html><!-- chapter 1 --><html><body><p>Hello</p></body></html>";
        assert!(Document::parse(&sanitize_xhtml(ascii_comment).unwrap()).is_ok());
    }

    #[test]
    fn large_pdf_counts_real_pages_in_either_xref_format() {
        use lopdf::{Document, Object, Stream, dictionary, xref::XrefType};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Book.pdf");
        for xref in [XrefType::CrossReferenceTable, XrefType::CrossReferenceStream] {
            let mut doc = Document::with_version("1.5");
            doc.reference_table.cross_reference_type = xref;
            let pages = doc.new_object_id();
            let stream = doc.add_object(Stream::new(dictionary! {}, b"0 0 40 60 re f".to_vec()));
            let page = doc.add_object(dictionary! {
                "Type"=>"Page", "Parent"=>pages, "Contents"=>stream,
                "MediaBox"=>vec![0.into(),0.into(),120.into(),180.into()]
            });
            let mut kids = vec![Object::Reference(page)];
            let null = doc.add_object(Object::Null);
            for contents in [Object::Null, Object::Reference(null), Object::Array(Vec::new())] {
                let blank = doc.add_object(dictionary! {
                    "Type"=>"Page", "Parent"=>pages, "Contents"=>contents,
                    "MediaBox"=>vec![0.into(),0.into(),120.into(),180.into()]
                });
                kids.push(Object::Reference(blank));
            }
            doc.set_object(pages, dictionary! {
                "Type"=>"Pages", "Kids"=>kids, "Count"=>4
            });
            let catalog = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>pages});
            doc.trailer.set("Root", catalog);
            doc.save(&path).unwrap();
            let book = large_pdf(&path, path.metadata().unwrap().len(), "Book").unwrap();
            assert_eq!(book.quality.pages, 4);
            doc.get_dictionary_mut(page).unwrap().set("Contents", Object::Null);
            doc.save(&path).unwrap();
            assert_eq!(renderable_pages(&path), Err(Failure::Pdf));
        }
    }

    #[test]
    fn large_pdf_validates_classic_and_xref_streams_and_rejects_encrypted_or_corrupt() {
        let dir = tempfile::tempdir().unwrap();

        let write_file = |name: &str, bytes: &[u8]| {
            let p = dir.path().join(name);
            std::fs::write(&p, bytes).unwrap();
            p
        };

        // 1. Classic xref + trailer.
        let mut classic = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n".to_vec();
        let xref_off = classic.len();
        classic.extend_from_slice(
            format!(
                "xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 /Root 1 0 R >>\nstartxref\n{xref_off}\n%%EOF\n"
            )
            .as_bytes(),
        );
        let p = write_file("Solo Leveling Vol 1.pdf", &classic);
        // Neither cross-reference format proves a page exists.
        assert_eq!(large_pdf(&p, classic.len() as u64, "Solo Leveling Vol 1"), Err(Failure::Pdf));

        // 2. PDF 1.5+ cross-reference stream.
        let mut stream = b"%PDF-1.5\n1 0 obj\n<< /Type /Catalog >>\nendobj\n".to_vec();
        let xref_off = stream.len();
        stream.extend_from_slice(
            format!(
                "2 0 obj\n<< /Type /XRef /Size 3 /W [1 2 1] /Encrypted false >>\nstream\n\nendstream\nendobj\nstartxref\n{xref_off}\n%%EOF\n"
            )
            .as_bytes(),
        );
        let p = write_file("stream.pdf", &stream);
        assert_eq!(large_pdf(&p, stream.len() as u64, "Solo Leveling"), Err(Failure::Pdf));

        // 3. Encrypted classic trailer -> EncryptedPdf.
        let mut enc_classic = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n".to_vec();
        let xref_off = enc_classic.len();
        enc_classic.extend_from_slice(
            format!(
                "xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 /Root 1 0 R /Encrypt 9 0 R >>\nstartxref\n{xref_off}\n%%EOF\n"
            )
            .as_bytes(),
        );
        let p = write_file("enc_classic.pdf", &enc_classic);
        assert_eq!(
            large_pdf(&p, enc_classic.len() as u64, "enc"),
            Err(Failure::EncryptedPdf)
        );

        // 4. Encrypted XRef stream -> EncryptedPdf.
        let mut enc_stream = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n".to_vec();
        let xref_off = enc_stream.len();
        enc_stream.extend_from_slice(
            format!(
                "2 0 obj\n<< /Type/XRef/Encrypt<< /V 4 >> >>\nstream\nendstream\nendobj\nstartxref\n{xref_off}\n%%EOF\n"
            )
            .as_bytes(),
        );
        let p = write_file("enc_stream.pdf", &enc_stream);
        assert_eq!(
            large_pdf(&p, enc_stream.len() as u64, "enc"),
            Err(Failure::EncryptedPdf)
        );

        // 5. Truncated / missing %%EOF -> Pdf.
        let trunc = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
        let p = write_file("trunc.pdf", trunc);
        assert_eq!(large_pdf(&p, trunc.len() as u64, "trunc"), Err(Failure::Pdf));

        // 6. Invalid startxref pointing to junk -> Pdf.
        let bad_off = b"%PDF-1.7\nnot an xref table\nstartxref\n9\n%%EOF\n";
        let p = write_file("bad.pdf", bad_off);
        assert_eq!(
            large_pdf(&p, bad_off.len() as u64, "bad"),
            Err(Failure::Pdf)
        );

        // 7. Classic xref without trailer dictionary -> Pdf.
        let mut missing_trailer = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n".to_vec();
        let xref_off = missing_trailer.len();
        missing_trailer.extend_from_slice(
            format!("xref\n0 1\n0000000000 65535 f \nstartxref\n{xref_off}\n%%EOF\n").as_bytes(),
        );
        let p = write_file("missing_trailer.pdf", &missing_trailer);
        assert_eq!(
            large_pdf(&p, missing_trailer.len() as u64, "missing"),
            Err(Failure::Pdf)
        );
    }
}
