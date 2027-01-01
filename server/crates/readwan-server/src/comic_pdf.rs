//! Rewrap raster pages only when the image alone reproduces the whole page.
//! Never flatten a text layer, a panel drawn in PDF graphics, or an annotation.
use std::{borrow::Cow, fs::File, io::Write, path::Path};

use image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};
use lopdf::{Dictionary, Document, Object, ObjectId, Stream, content::Content};
use readwan_archive::{ArchiveLimits, page_image::MAX_ANALYSED_PIXELS};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

use super::{AddError, ArchiveError};

fn inherited<'a>(doc: &'a Document, mut page: &'a Dictionary, key: &[u8]) -> Option<&'a Object> {
    for _ in 0..64 {
        if page.has(key) {
            return page.get_deref(key, doc).ok();
        }
        page = page.get_deref(b"Parent", doc).ok()?.as_dict().ok()?;
    }
    None
}

fn numbers(values: &[Object]) -> Option<[f64; 4]> {
    let [a, b, c, d] = values else { return None };
    Some([
        a.as_float_f64().ok()?,
        b.as_float_f64().ok()?,
        c.as_float_f64().ok()?,
        d.as_float_f64().ok()?,
    ])
}

fn image_on_page(doc: &Document, id: ObjectId) -> Option<&Stream> {
    let page = doc.get_dictionary(id).ok()?;
    if page.has(b"Annots")
        || page.has(b"Group")
        || inherited(doc, page, b"Rotate").is_some_and(|v| v.as_i64().ok() != Some(0))
    {
        return None;
    }
    let bounds = |key: &[u8]| numbers(inherited(doc, page, key)?.as_array().ok()?);
    let media = bounds(b"MediaBox")?;
    if bounds(b"CropBox").is_some_and(|crop| crop != media) {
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
                image = Some(objects.get_deref(name, doc).ok()?.as_stream().ok()?);
            }
            _ => return None,
        }
    }
    if !saved.is_empty() {
        return None;
    }
    image
}

fn color_space(doc: &Document, dict: &Dictionary) -> Option<ExtendedColorType> {
    let space = dict.get_deref(b"ColorSpace", doc).ok()?;
    let device = |name: &[u8]| match name {
        b"DeviceRGB" => Some(ExtendedColorType::Rgb8),
        b"DeviceGray" => Some(ExtendedColorType::L8),
        _ => None,
    };
    if let Object::Name(name) = space {
        return device(name);
    }
    let [kind, profile] = space.as_array().ok()?.as_slice() else {
        return None;
    };
    if kind.as_name().ok()? != b"ICCBased" {
        return None;
    }
    let profile = &doc.dereference(profile).ok()?.1.as_stream().ok()?.dict;
    let color = match profile.get_deref(b"N", doc).ok()?.as_i64().ok()? {
        1 => ExtendedColorType::L8,
        3 => ExtendedColorType::Rgb8,
        _ => return None,
    };
    if profile.has(b"Alternate")
        && device(profile.get_deref(b"Alternate", doc).ok()?.as_name().ok()?)? != color
    {
        return None;
    }
    Some(color)
}

fn picture<'a>(doc: &Document, stream: &'a Stream) -> Option<(&'static str, Cow<'a, [u8]>)> {
    let dict = &stream.dict;
    if dict.get(b"Subtype").ok()?.as_name().ok()? != b"Image"
        || dict.get(b"BitsPerComponent").ok()?.as_i64().ok()? != 8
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
    let width = u32::try_from(dict.get(b"Width").ok()?.as_i64().ok()?).ok()?;
    let height = u32::try_from(dict.get(b"Height").ok()?.as_i64().ok()?).ok()?;
    let pixels = u64::from(width) * u64::from(height);
    if pixels == 0 || pixels > MAX_ANALYSED_PIXELS {
        return None;
    }
    let color = color_space(doc, dict)?;
    // Never discard an explicit JPEG transform. Flate predictors are handled
    // by the bounded decoder, which accepts direct parameter dictionaries.
    let params = match dict.get(b"DecodeParms").ok() {
        Some(Object::Array(items)) => match items.as_slice() {
            [item] => Some(item),
            _ => return None,
        },
        other => other,
    };
    let params = match params {
        None | Some(Object::Null) => None,
        Some(Object::Dictionary(d)) => Some(d),
        _ => return None,
    };
    match stream.filters().ok()?.as_slice() {
        [b"DCTDecode"] if params.is_none_or(Dictionary::is_empty) => {
            let bytes = &stream.content;
            let dims = image::ImageReader::with_format(
                std::io::Cursor::new(bytes),
                image::ImageFormat::Jpeg,
            )
            .into_dimensions()
            .ok()?;
            (dims == (width, height) && bytes.ends_with(&[0xff, 0xd9]))
                .then_some(("jpg", Cow::Borrowed(bytes)))
        }
        [b"FlateDecode"] => {
            let count = pixels as usize
                * if color == ExtendedColorType::Rgb8 {
                    3
                } else {
                    1
                };
            let data = stream
                .decompressed_content_with_limit(count + height as usize)
                .ok()?;
            if data.len() != count {
                return None;
            }
            let mut png = Vec::new();
            PngEncoder::new(&mut png)
                .write_image(&data, width, height, color)
                .ok()?;
            Some(("png", Cow::Owned(png)))
        }
        _ => None,
    }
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
    use lopdf::dictionary;

    #[test]
    fn an_indirect_icc_array_requires_a_compatible_profile() {
        for (channels, alternate, expected) in [
            (1, None, Some(ExtendedColorType::L8)),
            (3, Some("DeviceRGB"), Some(ExtendedColorType::Rgb8)),
            (1, Some("DeviceRGB"), None),
            (3, Some("Lab"), None),
            (4, None, None),
        ] {
            let mut doc = Document::new();
            let mut profile = dictionary! {"N"=>channels};
            if let Some(space) = alternate {
                profile.set("Alternate", space);
            }
            let id = doc.add_object(Stream::new(profile, vec![]));
            let array = doc.add_object(Object::Array(vec!["ICCBased".into(), id.into()]));
            assert_eq!(
                color_space(&doc, &dictionary! {"ColorSpace"=>array}),
                expected
            );
        }
    }
}
