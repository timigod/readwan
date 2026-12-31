//! Smaller copies of page and cover images.

use std::io::Cursor;

use image::{DynamicImage, ImageReader, Limits, codecs::jpeg::JpegEncoder, imageops::FilterType};
use readwan_archive::page_image::MAX_ANALYSED_PIXELS;

// Reuse display copies across turns without retaining decoded pages. The
// library owns the cache so neither tenants nor independent servers share it.
#[derive(Clone, Default)]
pub(crate) struct PageCache(std::sync::Arc<std::sync::Mutex<RecentPages>>);

#[derive(Default)]
struct RecentPages {
    entries: std::collections::VecDeque<(String, bytes::Bytes)>,
    size: usize,
}

impl PageCache {
    const BUDGET: usize = 64 << 20;
    pub fn get(&self, key: &str) -> Option<bytes::Bytes> {
        let mut cache = self.0.lock().ok()?;
        let at = cache.entries.iter().position(|(k, _)| k == key)?;
        let entry = cache.entries.remove(at)?;
        let bytes = entry.1.clone();
        cache.entries.push_front(entry);
        Some(bytes)
    }
    pub fn put(&self, key: String, bytes: bytes::Bytes) {
        if bytes.len() > Self::BUDGET {
            return;
        }
        let Ok(mut cache) = self.0.lock() else { return };
        if cache.entries.iter().any(|(k, _)| *k == key) {
            return;
        }
        cache.size += bytes.len();
        cache.entries.push_front((key, bytes));
        while cache.size > Self::BUDGET || cache.entries.len() > 256 {
            if let Some((_, old)) = cache.entries.pop_back() {
                cache.size -= old.len();
            }
        }
    }
}

pub const COVER_WIDTH: u32 = 640;

/// The image as a JPEG at most `max_width` wide. `None` when it cannot be decoded safely.
pub fn jpeg_at_most(bytes: &[u8], max_width: u32) -> Option<Vec<u8>> {
    let format = image::guess_format(bytes).ok()?;
    let (width, height) = ImageReader::with_format(Cursor::new(bytes), format).into_dimensions().ok()?;
    if width == 0 || height == 0 || width as u64 * height as u64 > MAX_ANALYSED_PIXELS {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_ANALYSED_PIXELS * 4);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    let mut image = on_white(reader.decode().ok()?);
    if width > max_width {
        let height = (height as u64 * max_width as u64 / width as u64).max(1) as u32;
        image = image.resize_exact(max_width, height, FilterType::CatmullRom);
    }
    // JPEG cannot describe anything taller.
    if image.height() > u16::MAX as u32 {
        return None;
    }
    let mut out = Vec::new();
    image.write_with_encoder(JpegEncoder::new_with_quality(&mut out, 85)).ok()?;
    Some(out)
}

/// JPEG has no transparency. See-through areas become white paper, as a reader shows them.
fn on_white(image: DynamicImage) -> DynamicImage {
    let grey = !image.color().has_color();
    if !image.color().has_alpha() {
        return if grey { image.into_luma8().into() } else { image.into_rgb8().into() };
    }
    let mut rgba = image.into_rgba8();
    for pixel in rgba.pixels_mut() {
        let alpha = pixel[3] as u32;
        for c in 0..3 {
            pixel[c] = ((pixel[c] as u32 * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
        }
        pixel[3] = 255;
    }
    let flat = DynamicImage::from(rgba);
    if grey { flat.into_luma8().into() } else { flat.into_rgb8().into() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shrinks_flattens_and_refuses() {
        let clear = image::RgbaImage::from_pixel(1000, 500, image::Rgba([0, 0, 0, 0]));
        let mut png = Cursor::new(Vec::new());
        clear.write_to(&mut png, image::ImageFormat::Png).unwrap();
        let small = image::load_from_memory(&jpeg_at_most(png.get_ref(), 100).unwrap()).unwrap().into_rgb8();
        assert_eq!(small.dimensions(), (100, 50));
        assert!(small.pixels().all(|p| p.0.iter().all(|&v| v > 250)));
        let same = image::load_from_memory(&jpeg_at_most(png.get_ref(), 5000).unwrap()).unwrap();
        assert_eq!(same.width(), 1000, "never enlarged");
        assert!(jpeg_at_most(b"<svg/>", 100).is_none());
    }
}
