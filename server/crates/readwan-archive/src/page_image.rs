//! Facts about one page image: size, whether it is greyscale, and where its margins end.

use std::io::Cursor;

use image::{DynamicImage, ImageFormat, ImageReader, Limits};
use readwan_core::NormRect;
use readwan_panel_cv::{LumaImage, estimate_paper};

/// Pages above this are indexed and served but not analysed. A 1440 x 24000 strip fits.
pub const MAX_ANALYSED_PIXELS: u64 = 64_000_000;

#[derive(Debug, Clone)]
pub struct PageImage {
    pub width: u32,
    pub height: u32,
    pub media_type: &'static str,
    /// `None` when the header is fine but the pixels are damaged or too many to decode safely.
    pub pixels: Option<PagePixels>,
}

#[derive(Debug, Clone)]
pub struct PagePixels {
    pub is_greyscale: bool,
    pub luma: LumaImage,
}

/// Cheap header check for pages outside a verifier's decode sample.
pub fn valid_header(bytes: &[u8]) -> bool {
    header(bytes).is_some()
}

fn header(bytes: &[u8]) -> Option<(ImageFormat, &'static str, u32, u32)> {
    let format = image::guess_format(bytes).ok()?;
    let media_type = match format {
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Png => "image/png",
        ImageFormat::WebP => "image/webp",
        _ => return None,
    };
    let (width, height) = ImageReader::with_format(Cursor::new(bytes), format).into_dimensions().ok()?;
    if width == 0 || height == 0 {
        return None;
    }
    Some((format, media_type, width, height))
}

/// `None` when the bytes are not a supported image at all.
pub fn read_page_image(bytes: &[u8]) -> Option<PageImage> {
    let (format, media_type, width, height) = header(bytes)?;
    let pixels = (width as u64 * height as u64 <= MAX_ANALYSED_PIXELS)
        .then(|| {
            let mut limits = Limits::default();
            limits.max_alloc = Some(MAX_ANALYSED_PIXELS * 4);
            let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
            reader.limits(limits);
            reader.decode().ok()
        })
        .flatten()
        .and_then(to_pixels);
    Some(PageImage { width, height, media_type, pixels })
}

fn to_pixels(image: DynamicImage) -> Option<PagePixels> {
    let (w, h) = (image.width(), image.height());
    if let DynamicImage::ImageLuma8(grey) = image {
        return Some(PagePixels { is_greyscale: true, luma: LumaImage::new(w, h, grey.into_raw())? });
    }
    let rgb = if image.color().has_alpha() {
        // Transparent areas show as white paper, which is how a reader will see them.
        let rgba = image.into_rgba8();
        rgba.pixels()
            .flat_map(|p| {
                let a = p[3] as u32;
                [0, 1, 2].map(|c| ((p[c] as u32 * a + 255 * (255 - a) + 127) / 255) as u8)
            })
            .collect()
    } else {
        image.into_rgb8().into_raw()
    };
    let luma = rgb.as_chunks::<3>().0.iter().map(|&[r, g, b]| luma_of(r, g, b)).collect();
    Some(PagePixels { is_greyscale: is_greyscale(&rgb), luma: LumaImage::new(w, h, luma)? })
}

fn luma_of(r: u8, g: u8, b: u8) -> u8 {
    ((r as u32 * 54 + g as u32 * 183 + b as u32 * 19 + 128) >> 8) as u8
}

/// Black ink on any pale paper is greyscale, including a yellowed scan. We measure how far pixels
/// sit from the line between black and the paper colour, and allow a few stray ones.
fn is_greyscale(rgb: &[u8]) -> bool {
    const MAX_TINT: i32 = 60;
    const OFF_LINE: i32 = 28;
    let pixels = rgb.as_chunks::<3>().0;
    let sample = || pixels.iter().step_by((pixels.len() / 60_000).max(1));

    let brightest = sample().map(|&[r, g, b]| luma_of(r, g, b)).max().unwrap_or(0);
    let (mut sum, mut n) = ([0u64; 3], 0u64);
    for p in sample().filter(|&&[r, g, b]| luma_of(r, g, b) as i32 >= brightest as i32 - 16) {
        (0..3).for_each(|c| sum[c] += p[c] as u64);
        n += 1;
    }
    let mut paper = sum.map(|s| (s / n.max(1)) as i32);
    let tint = paper.iter().max().unwrap_or(&0) - paper.iter().min().unwrap_or(&0);
    if brightest < 160 || tint > MAX_TINT {
        paper = [255; 3];
    }
    let paper_luma = luma_of(paper[0] as u8, paper[1] as u8, paper[2] as u8).max(1) as i32;
    let coloured = sample()
        .filter(|&&[r, g, b]| {
            let l = luma_of(r, g, b) as i32;
            [r, g, b].iter().zip(paper).any(|(&v, p)| (v as i32 - l * p / paper_luma).abs() > OFF_LINE)
        })
        .count();
    coloured * 400 <= sample().count()
}

/// Rectangle left after removing blank white margins. `None` when there is nothing safe to trim.
///
/// The original image is never altered. When a mark might be ink it is kept: only marks smaller
/// than one analysis cell are treated as dust.
pub fn margin_crop(luma: &LumaImage) -> Option<NormRect> {
    const MAX_TRIM: f32 = 0.20;
    const MIN_GAIN: f32 = 0.01;
    // Mid-tone gutters can separate panels, but are not blank white margins.
    let paper = estimate_paper(luma).filter(|p| p.level >= 200)?;
    let (w, h) = (luma.width() as usize, luma.height() as usize);
    let cell = w.max(h).div_ceil(700);
    let (cols, rows) = (w.div_ceil(cell), h.div_ceil(cell));

    // Strong marks count from two pixels. Faint ones, such as pencil or light tone, count when
    // the whole cell is off, because averaging removes scanner noise.
    let mut strong = vec![0u32; cols * rows];
    let mut sum = vec![0i64; cols * rows];
    let mut strong_in = vec![0u32; w];
    let mut sum_in = vec![0i32; w];
    for row in 0..rows {
        // Whole lines first, which the compiler vectorises; then gather them into cells.
        strong_in.fill(0);
        sum_in.fill(0);
        for y in row * cell..((row + 1) * cell).min(h) {
            for ((s, t), &v) in strong_in.iter_mut().zip(&mut sum_in).zip(luma.row(y)) {
                let d = v as i32 - paper.level;
                *s += (d.abs() > paper.contrast) as u32;
                *t += d;
            }
        }
        for (c, (s, t)) in strong_in.chunks(cell).zip(sum_in.chunks(cell)).enumerate() {
            strong[row * cols + c] = s.iter().sum();
            sum[row * cols + c] = t.iter().sum::<i32>() as i64;
        }
    }
    let faint = (paper.contrast / 2).max(9) as i64;
    let ink: Vec<bool> = (0..cols * rows)
        .map(|c| {
            let cw = cell.min(w - (c % cols) * cell);
            let ch = cell.min(h - (c / cols) * cell);
            let n = (cw * ch) as i64;
            strong[c] as i64 >= n.min(2) || sum[c].abs() > faint * n
        })
        .collect();
    let connected = |x: usize, y: usize| {
        (y.saturating_sub(1)..(y + 2).min(rows))
            .any(|ny| (x.saturating_sub(1)..(x + 2).min(cols)).any(|nx| (nx, ny) != (x, y) && ink[ny * cols + nx]))
    };

    let (mut x0, mut y0, mut x1, mut y1) = (cols, rows, 0, 0);
    for y in 0..rows {
        for x in 0..cols {
            if ink[y * cols + x] && connected(x, y) {
                (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x + 1), y1.max(y + 1));
            }
        }
    }
    if x0 >= x1 {
        return None;
    }
    let breathing_room = w.max(h) as f32 * 0.008;
    let side = |ink_px: usize, len: usize| ((ink_px as f32 - breathing_room) / len as f32).clamp(0.0, MAX_TRIM);
    let left = side(x0 * cell, w);
    let top = side(y0 * cell, h);
    let right = side(w.saturating_sub(x1 * cell), w);
    let bottom = side(h.saturating_sub(y1 * cell), h);
    if left + right < MIN_GAIN && top + bottom < MIN_GAIN {
        return None;
    }
    Some(NormRect { x: left, y: top, w: 1.0 - left - right, h: 1.0 - top - bottom })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::encode_png;
    use image::{GrayImage, Luma, Rgb, RgbImage, Rgba, RgbaImage};

    fn read(image: impl Into<DynamicImage>) -> PageImage {
        read_page_image(&encode_png(image.into())).unwrap()
    }

    fn is_grey(image: RgbImage) -> bool {
        read(image).pixels.unwrap().is_greyscale
    }

    #[test]
    fn greyscale_survives_yellowed_paper_but_not_colour() {
        let on_paper = |paper: [u8; 3], ink: fn(u32, u32) -> f32| {
            RgbImage::from_fn(200, 300, move |x, y| Rgb(paper.map(|c| (c as f32 * ink(x, y)) as u8)))
        };
        let shading = |x: u32, y: u32| ((x * 3 + y) % 256) as f32 / 255.0;
        assert!(is_grey(on_paper([255; 3], shading)));
        assert!(is_grey(on_paper([244, 232, 200], shading)), "yellowed scan");
        let mut colour = on_paper([255; 3], shading);
        for (x, y) in (0..40).flat_map(|x| (0..40).map(move |y| (x, y))) {
            colour.put_pixel(100 + x, 100 + y, Rgb([210, 60, 50]));
        }
        assert!(!is_grey(colour));
        assert!(!is_grey(on_paper([40, 60, 200], |_, _| 1.0)), "one flat colour is still colour");
        assert!(read(GrayImage::new(10, 10)).pixels.unwrap().is_greyscale);
    }

    #[test]
    fn transparency_is_read_as_white_paper() {
        let page = read(RgbaImage::from_pixel(20, 20, Rgba([0, 0, 0, 0])));
        let pixels = page.pixels.unwrap();
        assert!(pixels.is_greyscale);
        assert!(pixels.luma.data().iter().all(|&v| v == 255));
    }

    #[test]
    fn damaged_pixels_keep_the_size_and_unknown_bytes_are_refused() {
        let bytes = encode_png(GrayImage::from_fn(300, 400, |x, y| Luma([(x * y) as u8])).into());
        let page = read_page_image(&bytes[..bytes.len() / 2]).unwrap();
        assert_eq!((page.width, page.height, page.media_type), (300, 400, "image/png"));
        assert!(page.pixels.is_none());
        assert!(read_page_image(b"GIF89a, or so it says").is_none());
        assert!(read_page_image(b"").is_none());
    }

    fn page_with(marks: &[(u32, u32, u32, u32, u8)]) -> LumaImage {
        let mut img = GrayImage::from_pixel(1000, 1400, Luma([250]));
        for &(x0, y0, x1, y1, v) in marks {
            for (x, y) in (x0..x1).flat_map(|x| (y0..y1).map(move |y| (x, y))) {
                img.put_pixel(x, y, Luma([v]));
            }
        }
        LumaImage::new(1000, 1400, img.into_raw()).unwrap()
    }

    fn edges(luma: &LumaImage) -> Option<[i32; 4]> {
        margin_crop(luma).map(|r| {
            [r.x * 1000.0, r.y * 1400.0, (r.x + r.w) * 1000.0, (r.y + r.h) * 1400.0].map(|v| v.round() as i32)
        })
    }

    #[test]
    fn crop_leaves_breathing_room_around_all_ink() {
        let art = (100, 120, 900, 1300, 0);
        assert_eq!(edges(&page_with(&[art])), Some([89, 109, 911, 1311]));
        // Dust does not hold the margin open; a small page number and faint tone do.
        assert_eq!(edges(&page_with(&[art, (20, 700, 21, 701, 0)])), Some([89, 109, 911, 1311]));
        assert_eq!(edges(&page_with(&[art, (500, 1360, 506, 1368, 30)])), Some([89, 109, 911, 1379]));
        assert_eq!(edges(&page_with(&[art, (40, 600, 90, 700, 235)])), Some([29, 109, 911, 1311]));
    }

    #[test]
    fn crop_is_skipped_when_unsafe_or_pointless() {
        assert_eq!(edges(&page_with(&[])), None, "blank page");
        assert_eq!(edges(&page_with(&[(5, 5, 995, 1395, 0)])), None, "nothing to trim");
        let dark = LumaImage::new(400, 400, vec![10; 160_000]).unwrap();
        assert_eq!(margin_crop(&dark), None, "dark margins are part of the art");
        let mut tinted = vec![182; 400 * 400];
        for y in 50..350 {
            tinted[y * 400 + 50..y * 400 + 350].fill(30);
        }
        assert_eq!(margin_crop(&LumaImage::new(400, 400, tinted).unwrap()), None);
        // A short line on an empty page is not blown up to fill the screen.
        assert_eq!(edges(&page_with(&[(450, 690, 550, 700, 0)])), Some([200, 280, 800, 1120]));
    }
}
