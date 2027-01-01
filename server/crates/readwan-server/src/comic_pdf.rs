//! Rewrap raster pages only when the image alone reproduces the whole page.
//! Never flatten a text layer, a panel drawn in PDF graphics, or an annotation.
use std::{borrow::Cow, fs::File, io::Write, path::Path};

use image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};
use lopdf::{Dictionary, Document, Object, ObjectId, Stream, content::Content};
use readwan_archive::{ArchiveLimits, page_image::MAX_ANALYSED_PIXELS};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

use super::{AddError, ArchiveError};

#[path = "comic_pdf/color.rs"]
mod color;

fn inherited<'a>(doc: &'a Document, mut page: &'a Dictionary, key: &[u8]) -> Option<&'a Object> {
    for _ in 0..64 {
        if page.has(key) {
            return Some(page.get_deref(key, doc).unwrap_or(&Object::Null));
        }
        page = page.get_deref(b"Parent", doc).ok()?.as_dict().ok()?;
    }
    None
}

fn numbers(doc: &Document, values: &[Object]) -> Option<[f64; 4]> {
    let [a, b, c, d] = values else { return None };
    Some([
        doc.dereference(a).ok()?.1.as_float_f64().ok()?,
        doc.dereference(b).ok()?.1.as_float_f64().ok()?,
        doc.dereference(c).ok()?.1.as_float_f64().ok()?,
        doc.dereference(d).ok()?.1.as_float_f64().ok()?,
    ])
}

fn image_on_page(doc: &Document, id: ObjectId) -> Option<&Stream> {
    let page = doc.get_dictionary(id).ok()?;
    if (page.has(b"Annots")
        && !page
            .get_deref(b"Annots", doc)
            .ok()?
            .as_array()
            .ok()?
            .is_empty())
        || page.has(b"Group")
        || inherited(doc, page, b"Rotate").is_some_and(|v| v.as_i64().ok() != Some(0))
    {
        return None;
    }
    let bounds = |key: &[u8]| numbers(doc, inherited(doc, page, key)?.as_array().ok()?);
    let media = bounds(b"MediaBox")?;
    if inherited(doc, page, b"CropBox").is_some()
        && bounds(b"CropBox")?
            .iter()
            .zip(media)
            .any(|(a, b)| !a.is_finite() || (a - b).abs() > 0.5)
    {
        return None;
    }
    let [left, bottom, right, top] = media;
    let bytes = doc.get_page_content_with_limit(id, 64 << 10).ok()?;
    let mut matrix = [1., 1., 0., 0.];
    let mut saved = Vec::new();
    let mut image = None;
    for op in Content::decode_strict(&bytes).ok()?.operations {
        match (op.operator.as_str(), op.operands.as_slice()) {
            ("q", []) => saved.push(matrix),
            ("Q", []) => matrix = saved.pop()?,
            ("cm", [a, b, c, d, e, f]) if b.as_float().ok()? == 0. && c.as_float().ok()? == 0. => {
                let [sx, sy, x, y] = matrix;
                matrix = [
                    sx * a.as_float_f64().ok()?,
                    sy * d.as_float_f64().ok()?,
                    x + sx * e.as_float_f64().ok()?,
                    y + sy * f.as_float_f64().ok()?,
                ];
            }
            ("Do", [Object::Name(name)]) if image.is_none() => {
                let [w, h, x, y] = matrix;
                if w <= 0.
                    || h <= 0.
                    || [x - left, y - bottom, x + w - right, y + h - top]
                        .iter()
                        .any(|d| !d.is_finite() || d.abs() > 0.05)
                {
                    return None;
                }
                let resources = inherited(doc, page, b"Resources")?.as_dict().ok()?;
                let objects = resources.get_deref(b"XObject", doc).ok()?.as_dict().ok()?;
                let stream = objects.get_deref(name, doc).ok()?.as_stream().ok()?;
                let (width, height) = dimensions(doc, &stream.dict)?;
                // A CBZ restores the native aspect. Only allow sub-point layout rounding.
                let expected = h * f64::from(width) / f64::from(height);
                if (w - expected).abs() > 0.5_f64.min(w * 0.005) {
                    return None;
                }
                image = Some(stream);
            }
            _ => return None,
        }
    }
    if !saved.is_empty() {
        return None;
    }
    image
}

fn dimensions(doc: &Document, dict: &Dictionary) -> Option<(u32, u32)> {
    let get = |key: &[u8]| u32::try_from(dict.get_deref(key, doc).ok()?.as_i64().ok()?).ok();
    let (w, h) = (get(b"Width")?, get(b"Height")?);
    (1..=MAX_ANALYSED_PIXELS)
        .contains(&(u64::from(w) * u64::from(h)))
        .then_some((w, h))
}

// The shared admission check currently tests direct image dimensions. Retry
// that same check on a scratch copy only when it missed indirect dimensions.
pub(super) fn direct_dimensions(doc: &mut Document) -> bool {
    let mut updates = Vec::new();
    for (&id, obj) in &doc.objects {
        let Object::Stream(stream) = obj else {
            continue;
        };
        let dict = &stream.dict;
        if dict
            .get_deref(b"Subtype", doc)
            .and_then(Object::as_name)
            .ok()
            == Some(b"Image")
            && [b"Width".as_slice(), b"Height"]
                .iter()
                .any(|key| matches!(dict.get(key), Ok(Object::Reference(_))))
            && let Some(size) = dimensions(doc, dict)
        {
            updates.push((id, size));
        }
    }
    for &(id, (w, h)) in &updates {
        if let Some(Object::Stream(stream)) = doc.objects.get_mut(&id) {
            stream.dict.set("Width", i64::from(w));
            stream.dict.set("Height", i64::from(h));
        }
    }
    !updates.is_empty()
}

fn single<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Object> {
    match doc.dereference(obj).ok()?.1 {
        Object::Array(a) => {
            let [item] = a.as_slice() else { return None };
            Some(doc.dereference(item).ok()?.1)
        }
        value => Some(value),
    }
}

fn decoded(doc: &Document, stream: &Stream, limit: usize) -> Option<Vec<u8>> {
    if !stream.dict.has(b"Filter") {
        return stream.get_plain_content_with_limit(limit).ok();
    }
    if single(doc, stream.dict.get(b"Filter").ok()?)?
        .as_name()
        .ok()?
        != b"FlateDecode"
    {
        return None;
    }
    // lopdf does not dereference filters when decoding a stream in isolation.
    let mut normalized = stream.clone();
    normalized.dict.set("Filter", "FlateDecode");
    if let Ok(params) = stream.dict.get(b"DecodeParms") {
        normalized
            .dict
            .set("DecodeParms", single(doc, params)?.clone());
    }
    normalized.decompressed_content_with_limit(limit).ok()
}

// Read SOF directly. A JPEG decoder may report RGB after converting four-component input.
fn jpeg<'a>(bytes: &'a [u8], components: u8, profile: Option<&[u8]>) -> Option<Cow<'a, [u8]>> {
    if !bytes.starts_with(&[255, 216]) || !bytes.ends_with(&[255, 217]) {
        return None;
    }
    let mut pos = 2;
    let mut frame = false;
    let mut output = Vec::new();
    let mut from = 0;
    loop {
        let start = pos;
        if *bytes.get(pos)? != 255 {
            return None;
        }
        while *bytes.get(pos)? == 255 {
            pos += 1;
        }
        let marker = *bytes.get(pos)?;
        pos += 1;
        let len = u16::from_be_bytes(bytes.get(pos..pos + 2)?.try_into().ok()?) as usize;
        let data = bytes.get(pos + 2..pos + len)?;
        match marker {
            0xc0..=0xc2 => {
                if frame || *data.first()? != 8 || *data.get(5)? != components {
                    return None;
                }
                frame = true;
            }
            0xe2 if data.starts_with(b"ICC_PROFILE\0") => {
                // The PDF colour space controls the image. Avoid duplicate profiles.
                output.extend_from_slice(&bytes[from..start]);
                from = pos + len;
            }
            0xda if frame => break,
            _ => {}
        }
        pos += len;
    }
    if profile.is_none() && from == 0 {
        return Some(Cow::Borrowed(bytes));
    }
    output.extend_from_slice(&bytes[from..pos - 2]);
    if let Some(profile) = profile {
        const CHUNK: usize = 65535 - 16;
        let count = u8::try_from(profile.len().div_ceil(CHUNK)).ok()?;
        for (i, part) in profile.chunks(CHUNK).enumerate() {
            output.extend([255, 226]);
            output.extend(((part.len() + 16) as u16).to_be_bytes());
            output.extend(b"ICC_PROFILE\0");
            output.extend([i as u8 + 1, count]);
            output.extend(part);
        }
    }
    output.extend_from_slice(&bytes[pos - 2..]);
    Some(Cow::Owned(output))
}

// The resize encoder preserves numeric gray/RGB samples but drops metadata.
// Carry the original encoding through to the display copy as well.
pub(crate) fn tagged_resize(original: &[u8], resized: Vec<u8>) -> Option<Vec<u8>> {
    use image::ImageDecoder;
    if !original.starts_with(&[255, 216]) && !original.starts_with(b"\x89PNG") {
        return Some(resized);
    }
    let mut decoder = image::ImageReader::new(std::io::Cursor::new(original))
        .with_guessed_format()
        .ok()?
        .into_decoder()
        .ok()?;
    let Some(profile) = decoder.icc_profile().ok()? else {
        return Some(resized);
    };
    let channels = match profile.get(16..20)? {
        b"GRAY" => 1,
        b"RGB " => 3,
        _ => return None,
    };
    Some(jpeg(&resized, channels, Some(&profile))?.into_owned())
}

fn picture<'a>(doc: &Document, stream: &'a Stream) -> Option<(&'static str, Cow<'a, [u8]>)> {
    let dict = &stream.dict;
    if dict.get_deref(b"Subtype", doc).ok()?.as_name().ok()? != b"Image"
        || [
            b"Decode".as_slice(),
            b"SMask",
            b"Mask",
            b"ImageMask",
            b"OC",
            b"Alternates",
        ]
        .iter()
        .any(|k| dict.has(k))
    {
        return None;
    }
    let (width, height) = dimensions(doc, dict)?;
    let bits = dict
        .get_deref(b"BitsPerComponent", doc)
        .ok()?
        .as_i64()
        .ok()?;
    let color = color::space(doc, dict.get(b"ColorSpace").ok()?, true)?;
    let channels = color.kind.channel_count();
    let filter = single(doc, dict.get(b"Filter").ok()?)?.as_name().ok()?;
    match filter {
        b"DCTDecode" if bits == 8 && color.palette.is_none() => {
            if let Ok(params) = dict.get(b"DecodeParms") {
                match single(doc, params)? {
                    Object::Null => (),
                    Object::Dictionary(d) if d.is_empty() => (),
                    _ => return None,
                }
            }
            let bytes = &stream.content;
            let dims = image::ImageReader::with_format(
                std::io::Cursor::new(bytes),
                image::ImageFormat::Jpeg,
            )
            .into_dimensions()
            .ok()?;
            if dims != (width, height) {
                return None;
            }
            Some(("jpg", jpeg(bytes, channels, color.profile.as_deref())?))
        }
        b"FlateDecode" => {
            let channels = channels as usize;
            let row = if color.palette.is_some() && matches!(bits, 1 | 2 | 4 | 8) {
                (width as usize * bits as usize).div_ceil(8)
            } else if bits == 8 {
                width as usize * channels
            } else {
                return None;
            };
            let count = row * height as usize;
            let mut data = decoded(doc, stream, count + height as usize)?;
            if data.len() != count {
                return None;
            }
            if let Some(table) = color.palette {
                let bits = bits as usize;
                let mut expanded = Vec::with_capacity(width as usize * height as usize * channels);
                for line in data.chunks_exact(row) {
                    for x in 0..width as usize {
                        let bit = x * bits;
                        let index =
                            (line[bit / 8] as usize >> (8 - bits - bit % 8)) & ((1 << bits) - 1);
                        expanded.extend_from_slice(
                            table.get(index * channels..(index + 1) * channels)?,
                        );
                    }
                }
                data = expanded;
            }
            let mut png = Vec::new();
            let mut encoder = PngEncoder::new(&mut png);
            if let Some(profile) = color.profile {
                encoder.set_icc_profile(profile).ok()?;
            }
            encoder.write_image(&data, width, height, color.kind).ok()?;
            Some(("png", Cow::Owned(png)))
        }
        _ => None,
    }
}

pub(super) fn should_repack(doc: &Document, len: u64) -> bool {
    let pages = doc.get_pages();
    (len >= 4 << 20 || pages.len() >= 50)
        && doc.xref_recovery.is_none()
        && !doc.is_encrypted()
        && !doc.was_encrypted()
        && pages.values().any(|id| {
            matches!(
                doc.reference_table.get(id.0),
                Some(lopdf::xref::XrefEntry::Normal { .. })
            )
        })
        && !doc.objects.values().any(|obj| {
            obj.as_dict()
                .is_ok_and(|d| d.has(b"ByteRange") || d.has_type(b"Sig"))
        })
}

pub(super) fn repack(doc: &mut Document, out: &mut impl Write) -> std::io::Result<()> {
    // Offsets in earlier revisions and linearization hints refer to the source.
    for key in [b"Prev".as_slice(), b"XRefStm", b"DecodeParms"] {
        doc.trailer.remove(key);
    }
    for obj in doc.objects.values_mut() {
        if let Object::Dictionary(dict) = obj
            && dict.has(b"Linearized")
            && dict.has(b"L")
            && dict.has(b"H")
        {
            dict.remove(b"Linearized");
        }
    }
    doc.compress();
    doc.save_modern(out)
}

/// All pages must succeed, including the last. The caller owns the scratch path.
pub(super) fn extract(
    doc: &Document,
    target: &Path,
    source_hash: &str,
    visual: bool,
) -> Result<bool, AddError> {
    let pages = doc.get_pages();
    let limits = ArchiveLimits::default();
    if pages.len() < if visual { 1 } else { 2 } || pages.len() > limits.max_entries {
        return Ok(false);
    }
    let Some(images) = pages
        .values()
        .map(|id| image_on_page(doc, *id))
        .collect::<Option<Vec<_>>>()
    else {
        return Ok(false);
    };
    let mut zip = ZipWriter::new(File::create_new(target)?);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    // Two distinct source editions may use the very same set of pictures.
    zip.set_comment(source_hash).map_err(ArchiveError::from)?;
    let mut total = 0;
    for (i, image) in images.into_iter().enumerate() {
        let Some((ext, bytes)) = picture(doc, image) else {
            return Ok(false);
        };
        total += bytes.len() as u64;
        if bytes.len() as u64 > limits.max_entry_bytes || total > limits.max_expanded_bytes {
            return Ok(false);
        }
        zip.start_file(format!("{:05}.{ext}", i + 1), options)
            .map_err(ArchiveError::from)?;
        zip.write_all(&bytes)?;
    }
    zip.finish().map_err(ArchiveError::from)?.sync_all()?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageDecoder;
    use lopdf::dictionary;

    #[test]
    fn calibrated_flate_preserves_samples_and_embeds_the_tone_curve() {
        for (space, channels) in [("CalRGB", 3), ("CalGray", 1)] {
            let mut doc = Document::new();
            let params = doc.add_object(dictionary!{"WhitePoint"=>vec![0.9505.into(),1.into(),1.089.into()],
                "Gamma"=>if channels == 1 { Object::Real(2.2) } else { Object::Array(vec![2.2.into();3]) }});
            let mut image = Stream::new(
                dictionary! {"Subtype"=>"Image","Width"=>32,"Height"=>24,
                "ColorSpace"=>vec![space.into(),params.into()],"BitsPerComponent"=>8},
                vec![47; 32 * 24 * channels],
            );
            image.compress().unwrap();
            let (_, png) = picture(&doc, &image).unwrap();
            let mut decoder =
                image::codecs::png::PngDecoder::new(std::io::Cursor::new(&png)).unwrap();
            let profile = decoder.icc_profile().unwrap().unwrap();
            assert_eq!(
                &profile[16..20],
                if channels == 1 { b"GRAY" } else { b"RGB " }
            );
            assert!(profile.windows(4).any(|s| s == b"curv"));
            assert_eq!(
                image::load_from_memory(&png).unwrap().as_bytes(),
                vec![47; 32 * 24 * channels]
            );
        }
    }

    #[test]
    fn indexed_samples_expand_in_order_skipping_row_padding() {
        let mut doc = Document::new();
        let table = doc.add_object(Stream::new(dictionary! {}, vec![1, 2, 3, 4, 5, 6]));
        let mut image = Stream::new(
            dictionary! {"Subtype"=>"Image","Width"=>3,"Height"=>80,
            "ColorSpace"=>vec!["Indexed".into(),"DeviceRGB".into(),1.into(),table.into()],
            "BitsPerComponent"=>1},
            vec![0b10100000; 80],
        );
        image.compress().unwrap();
        let (_, png) = picture(&doc, &image).unwrap();
        assert_eq!(
            image::load_from_memory(&png).unwrap().as_bytes(),
            [4, 5, 6, 1, 2, 3, 4, 5, 6].repeat(80)
        );
        image
            .dict
            .set("Filter", vec!["FlateDecode".into(), "DCTDecode".into()]);
        assert!(picture(&doc, &image).is_none());
    }

    #[test]
    fn mismatched_icc_alternates_are_not_reinterpreted() {
        for (channels, alternate) in [(1, "DeviceRGB"), (3, "Lab"), (4, "DeviceCMYK")] {
            let mut doc = Document::new();
            let profile = doc.add_object(Stream::new(
                dictionary! {"N"=>channels,"Alternate"=>alternate},
                vec![],
            ));
            let array = doc.add_object(Object::Array(vec!["ICCBased".into(), profile.into()]));
            assert!(color::space(&doc, &array.into(), true).is_none());
        }
    }
}
