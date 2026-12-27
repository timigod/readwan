//! Finds pages that are two halves of one drawing, and strips that were sliced across.
//!
//! The idea of correlating a two-pixel luma line on each side of a join comes from MangaReader
//! (Apache-2.0, see NOTICE.md). This is an independent Rust implementation. Flags in
//! `ComicInfo.xml` always win over what the pixels suggest.

use readwan_core::ReadingDirection;
use readwan_panel_cv::LumaImage;

use crate::comic_info::ComicInfo;

pub const SAMPLES: usize = 256;
const LINE_DEPTH: usize = 2;
/// Halves are often scanned a pixel or two apart; this is in samples, about 1% of the page.
const SPREAD_SHIFT: usize = 3;
const STRIP_SHIFT: usize = 1;
const MIN_CONTRAST: f32 = 0.05;
const MIN_CORRELATION: f32 = 0.8;
const MAX_DIFFERENCE: f32 = 0.1;

/// Luma along each edge of a page, `0..=1`, resampled to a fixed length.
#[derive(Debug, Clone)]
pub struct EdgeProfiles {
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub top: Vec<f32>,
    pub bottom: Vec<f32>,
}

impl EdgeProfiles {
    pub fn of(image: &LumaImage) -> Self {
        let (w, h) = (image.width() as usize, image.height() as usize);
        let (dx, dy) = (LINE_DEPTH.min(w), LINE_DEPTH.min(h));
        let at = |x: usize, y: usize| image.data()[y * w + x] as f32 / 255.0;
        let column = |x0: usize| resample(h, |y| (x0..x0 + dx).map(|x| at(x, y)).sum::<f32>() / dx as f32);
        let row = |y0: usize| resample(w, |x| (y0..y0 + dy).map(|y| at(x, y)).sum::<f32>() / dy as f32);
        Self { left: column(0), right: column(w - dx), top: row(0), bottom: row(h - dy) }
    }
}

fn resample(len: usize, value: impl Fn(usize) -> f32) -> Vec<f32> {
    (0..SAMPLES)
        .map(|i| {
            let from = i * len / SAMPLES;
            let to = ((i + 1) * len / SAMPLES).max(from + 1);
            (from..to).map(&value).sum::<f32>() / (to - from) as f32
        })
        .collect()
}

/// How well two edges continue each other, best over small shifts, or `None` if they do not.
/// Blank margins never match: two white edges say nothing.
fn continuity(a: &[f32], b: &[f32], max_shift: usize) -> Option<f32> {
    if deviation(a) < MIN_CONTRAST || deviation(b) < MIN_CONTRAST {
        return None;
    }
    (0..=max_shift)
        .flat_map(|s| {
            let n = a.len() - s;
            [correlation(&a[s..], &b[..n]), correlation(&a[..n], &b[s..])]
        })
        .flatten()
        .max_by(f32::total_cmp)
}

/// Whether `seam` matches, and matches better than edges that have no reason to. A border or
/// gradient repeated on every page would otherwise look like a drawing cut in half.
fn joins(seam: (&[f32], &[f32]), unrelated: &[(&[f32], &[f32])], max_shift: usize) -> bool {
    continuity(seam.0, seam.1, max_shift).is_some_and(|score| {
        unrelated.iter().all(|(a, b)| continuity(a, b, max_shift).is_none_or(|other| other + 0.01 < score))
    })
}

fn mean(v: &[f32]) -> f32 {
    v.iter().sum::<f32>() / v.len() as f32
}

fn deviation(v: &[f32]) -> f32 {
    let m = mean(v);
    (v.iter().map(|x| (x - m) * (x - m)).sum::<f32>() / v.len() as f32).sqrt()
}

fn correlation(a: &[f32], b: &[f32]) -> Option<f32> {
    let (ma, mb) = (mean(a), mean(b));
    let covariance = a.iter().zip(b).map(|(x, y)| (x - ma) * (y - mb)).sum::<f32>() / a.len() as f32;
    let difference = a.iter().zip(b).map(|(x, y)| (x - y).abs()).sum::<f32>() / a.len() as f32;
    let score = covariance / (deviation(a) * deviation(b));
    // A flat pair gives NaN, which compares false.
    (score > MIN_CORRELATION && difference < MAX_DIFFERENCE).then_some(score)
}

/// Whether `b` carries straight on below `a`, as in a sliced vertical strip.
pub fn is_sliced_strip(a: &EdgeProfiles, b: &EdgeProfiles) -> bool {
    joins(
        (&a.bottom, &b.top),
        &[(&a.top, &a.bottom), (&b.top, &b.bottom), (&a.top, &b.top), (&a.bottom, &b.bottom)],
        STRIP_SHIFT,
    )
}

pub struct PageShape {
    pub width: u32,
    pub height: u32,
    /// `None` when the page could not be decoded.
    pub edges: Option<EdgeProfiles>,
}

impl PageShape {
    fn is_landscape(&self) -> bool {
        self.width as u64 * 10 > self.height as u64 * 11
    }
}

/// Whether one image already holds a whole double-page spread.
pub fn is_single_image_spread(index: u32, page: &PageShape, info: &ComicInfo) -> bool {
    page.is_landscape() && info.double_page.get(&index) != Some(&false)
}

/// For each page, the partner it forms a spread with.
pub fn pair_split_spreads(pages: &[PageShape], info: &ComicInfo, direction: ReadingDirection) -> Vec<Option<u32>> {
    let mut partner = vec![None; pages.len()];
    let mut i = 0;
    while i + 1 < pages.len() {
        if is_split_pair(i, pages, info, direction) {
            partner[i] = Some(i as u32 + 1);
            partner[i + 1] = Some(i as u32);
            i += 1;
        }
        i += 1;
    }
    partner
}

fn is_split_pair(i: usize, pages: &[PageShape], info: &ComicInfo, direction: ReadingDirection) -> bool {
    let (first, second) = (&pages[i], &pages[i + 1]);
    if first.is_landscape() || second.is_landscape() {
        return false;
    }
    let flag = |k: usize| info.double_page.get(&(k as u32)).copied();
    match (flag(i), flag(i + 1)) {
        (Some(false), _) | (_, Some(false)) => return false,
        (Some(true), Some(true)) => return true,
        _ => {}
    }
    if first.height.abs_diff(second.height) as u64 * 50 > first.height as u64 {
        return false;
    }
    let (Some(first), Some(second)) = (&first.edges, &second.edges) else { return false };
    let (left, right) = match direction {
        ReadingDirection::Ltr => (first, second),
        ReadingDirection::Rtl | ReadingDirection::VerticalRl => (second, first),
    };
    joins((&left.right, &right.left), &[(&left.left, &left.right), (&right.left, &right.right)], SPREAD_SHIFT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ReadingDirection::{Ltr, Rtl};

    /// Smooth pseudo-random drawing, different for each seed.
    fn art(w: u32, h: u32, seed: f32) -> LumaImage {
        let data = (0..h).flat_map(|y| {
            (0..w).map(move |x| {
                let (x, y) = (x as f32, y as f32);
                let v = (x * 0.021 + seed).sin() + (y * 0.05 + seed * 3.0 + x * 0.01).sin() + (y * 0.013 * seed).cos();
                (127.0 + v * 40.0) as u8
            })
        });
        LumaImage::new(w, h, data.collect()).unwrap()
    }

    fn columns(img: &LumaImage, x0: usize, x1: usize) -> LumaImage {
        let data = (0..img.height() as usize).flat_map(|y| img.row(y)[x0..x1].to_vec()).collect();
        LumaImage::new((x1 - x0) as u32, img.height(), data).unwrap()
    }

    fn shape(img: &LumaImage) -> PageShape {
        PageShape { width: img.width(), height: img.height(), edges: Some(EdgeProfiles::of(img)) }
    }

    fn blank() -> LumaImage {
        LumaImage::new(400, 600, vec![250; 240_000]).unwrap()
    }

    #[test]
    fn edge_profiles_average_two_pixels_and_resample_evenly() {
        // 512 pixels a side, so each sample averages two positions along the edge, two deep.
        let value = |x: u32, y: u32| (x / 4 + y / 8) as u8;
        let data = (0..512).flat_map(|y| (0..512).map(move |x| value(x, y))).collect();
        let edges = EdgeProfiles::of(&LumaImage::new(512, 512, data).unwrap());
        let close = |got: f32, want: f32| assert!((got * 255.0 - want).abs() < 0.01, "{} is not {want}", got * 255.0);
        for i in [0, 1, 100, 255] {
            let (along_x, along_y) = ((i * 2 / 4) as f32, (i * 2 / 8) as f32);
            close(edges.left[i], along_y);
            close(edges.right[i], 127.0 + along_y);
            close(edges.top[i], along_x);
            close(edges.bottom[i], along_x + 63.0);
        }
        // Fewer pixels than samples: every sample still lands on a real pixel.
        let tiny = EdgeProfiles::of(&LumaImage::new(1, 3, vec![0, 100, 200]).unwrap());
        close(tiny.left[0], 0.0);
        close(tiny.left[128], 100.0);
        close(tiny.right[255], 200.0);
    }

    #[test]
    fn split_drawing_pairs_up_in_reading_direction() {
        let spread = art(800, 600, 1.7);
        let (l, r) = (columns(&spread, 0, 400), columns(&spread, 400, 800));
        let other = art(400, 600, 9.1);
        let none = ComicInfo::default();
        let ltr = [shape(&other), shape(&l), shape(&r), shape(&blank())];
        assert_eq!(pair_split_spreads(&ltr, &none, Ltr), [None, Some(2), Some(1), None]);
        assert_eq!(pair_split_spreads(&ltr, &none, Rtl), [None; 4]);
        let rtl = [shape(&r), shape(&l)];
        assert_eq!(pair_split_spreads(&rtl, &none, Rtl), [Some(1), Some(0)]);
    }

    #[test]
    fn explicit_flags_win_over_pixels() {
        let spread = art(800, 600, 1.7);
        let halves = [shape(&columns(&spread, 0, 400)), shape(&columns(&spread, 400, 800))];
        let flags = |a, b| ComicInfo { double_page: [(0, a), (1, b)].into(), ..Default::default() };
        assert_eq!(pair_split_spreads(&halves, &flags(true, false), Ltr), [None, None]);
        let blanks = [shape(&blank()), shape(&blank())];
        assert_eq!(pair_split_spreads(&blanks, &ComicInfo::default(), Ltr), [None, None]);
        assert_eq!(pair_split_spreads(&blanks, &flags(true, true), Ltr), [Some(1), Some(0)]);

        let wide = shape(&spread);
        assert!(is_single_image_spread(0, &wide, &ComicInfo::default()));
        assert!(!is_single_image_spread(0, &wide, &flags(false, false)));
        assert!(!is_single_image_spread(0, &halves[0], &flags(true, true)));
    }

    #[test]
    fn repeated_borders_are_not_spreads_or_strips() {
        // The same stripes at every edge of both pages.
        let stripes = |seed: usize| {
            let data = (0..600usize).flat_map(|y| {
                (0..400usize).map(move |x| {
                    let edge = !(6..394).contains(&x) || !(6..594).contains(&y);
                    if edge { ((x / 20 + y / 20) % 2 * 200) as u8 } else { (x * seed % 255) as u8 }
                })
            });
            LumaImage::new(400, 600, data.collect()).unwrap()
        };
        let pages = [shape(&stripes(3)), shape(&stripes(5))];
        assert_eq!(pair_split_spreads(&pages, &ComicInfo::default(), Ltr), [None, None]);
        let [a, b] = pages.map(|p| p.edges.unwrap());
        assert!(!is_sliced_strip(&a, &b));
    }

    #[test]
    fn sliced_strip_continues_downwards_only() {
        let strip = art(400, 1200, 2.3);
        let part = |y0: usize| {
            LumaImage::new(400, 600, strip.data()[y0 * 400..(y0 + 600) * 400].to_vec()).unwrap()
        };
        let (a, b) = (EdgeProfiles::of(&part(0)), EdgeProfiles::of(&part(600)));
        assert!(is_sliced_strip(&a, &b));
        assert!(!is_sliced_strip(&b, &a));
    }
}
