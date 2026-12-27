//! Scores crop, panels and reading order against the labelled pages.

use std::collections::BTreeMap;

use readwan_archive::{
    comic_info::ComicInfo,
    page_image::{margin_crop, read_page_image},
    seam::{EdgeProfiles, PageShape, pair_split_spreads},
};
use readwan_core::{NormRect, PageGeometryManifest, ReadingDirection};
use readwan_panel_cv::{AUTO_GUIDED_MIN_CONFIDENCE, LumaImage, PageContext, detect_page};
use serde::Serialize;

use crate::{
    draw::Box2,
    pages::{Class, H, W, labelled_page},
    parallel_map,
};

/// A detected panel counts as right when it overlaps the drawn one at least this much.
const MIN_IOU: f32 = 0.8;

#[derive(Default, Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tally {
    pub pages: u32,
    /// Pages where Guided View would start by itself.
    pub accepted: u32,
    /// Accepted pages with every panel right and in the right order.
    pub accepted_exact: u32,
    /// Same test on every page, ignoring confidence.
    pub exact: u32,
    pub ink_clipped: u32,
    pub cropped: u32,
    pub greyscale_wrong: u32,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QualityReport {
    pub seed: u64,
    pub classes: BTreeMap<Class, Tally>,
    pub irregular_kinds: BTreeMap<&'static str, Tally>,
    pub wrong_accepts: Vec<String>,
    pub missed_grids: Vec<String>,
    pub ink_clips: Vec<String>,
    pub spreads: SpreadTally,
    pub crop_ink_clip_rate: f64,
    pub guided_view_order_exactness: f64,
    pub guided_view_grid_coverage: f64,
    pub mean_analysis_ms: f64,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpreadTally {
    pub split_pairs: u32,
    pub found: u32,
    pub unrelated_pairs: u32,
    pub false_joins: u32,
}

pub fn page_ids() -> Vec<(Class, u64)> {
    [Class::MangaGrid, Class::WesternGrid, Class::Irregular]
        .into_iter()
        .flat_map(|class| (0..100).map(move |i| (class, i)))
        .collect()
}

pub fn analyse(bytes: &[u8], direction: ReadingDirection) -> (PageGeometryManifest, LumaImage) {
    let image = read_page_image(bytes).expect("a supported image");
    let pixels = image.pixels.expect("intact pixels");
    let ctx = PageContext {
        page_index: 0,
        width: image.width,
        height: image.height,
        is_greyscale: pixels.is_greyscale,
        is_spread: false,
        crop_rect: margin_crop(&pixels.luma),
        direction,
    };
    (detect_page(&pixels.luma, &ctx), pixels.luma)
}

fn iou(a: &NormRect, b: &Box2) -> f32 {
    let (x, y, w, h) = (a.x * W as f32, a.y * H as f32, a.w * W as f32, a.h * H as f32);
    let ix = ((x + w).min(b.right()) - x.max(b.x)).max(0.0);
    let iy = ((y + h).min(b.bottom()) - y.max(b.y)).max(0.0);
    ix * iy / (w * h + b.w * b.h - ix * iy)
}

pub fn is_exact(m: &PageGeometryManifest, truth: &[Box2]) -> bool {
    // `panels` is stored in reading order.
    m.panels.len() == truth.len() && m.panels.iter().zip(truth).all(|(p, t)| iou(&p.rect, t) >= MIN_IOU)
}

/// More than one pixel of deliberate ink lost on any side.
fn clips_ink(crop: Option<NormRect>, ink: Option<Box2>) -> bool {
    let (Some(c), Some(ink)) = (crop, ink) else { return false };
    let (x, y) = (c.x * W as f32, c.y * H as f32);
    let (right, bottom) = (x + c.w * W as f32, y + c.h * H as f32);
    ink.x < x - 1.0 || ink.y < y - 1.0 || ink.right() > right + 1.0 || ink.bottom() > bottom + 1.0
}

pub fn evaluate(seed: u64) -> QualityReport {
    let results = parallel_map(&page_ids(), |&(class, i)| {
        let page = labelled_page(seed, class, i);
        let started = std::time::Instant::now();
        let (manifest, _) = analyse(&page.bytes, page.direction);
        let ms = started.elapsed().as_secs_f64() * 1000.0;
        let accepted = manifest.supports_auto_guided_view(AUTO_GUIDED_MIN_CONFIDENCE);
        let exact = is_exact(&manifest, &page.panels);
        let tally = Tally {
            pages: 1,
            accepted: accepted as u32,
            accepted_exact: (accepted && exact) as u32,
            exact: exact as u32,
            ink_clipped: clips_ink(manifest.crop_rect, page.ink) as u32,
            cropped: manifest.crop_rect.is_some() as u32,
            greyscale_wrong: (manifest.is_greyscale != page.is_greyscale) as u32,
        };
        (class, i, page.kind, tally, ms)
    });

    let mut report = QualityReport { seed, spreads: evaluate_spreads(seed), ..Default::default() };
    for (class, i, kind, tally, ms) in &results {
        add(report.classes.entry(*class).or_default(), tally);
        if *class == Class::Irregular {
            add(report.irregular_kinds.entry(kind).or_default(), tally);
        }
        let name = format!("{class:?}-{i}-{kind}");
        if tally.accepted > tally.accepted_exact {
            report.wrong_accepts.push(name.clone());
        }
        if tally.ink_clipped > 0 {
            report.ink_clips.push(name.clone());
        }
        if *class != Class::Irregular && tally.accepted == 0 {
            report.missed_grids.push(name);
        }
        report.mean_analysis_ms += ms / results.len() as f64;
    }
    let sum = |f: fn(&Tally) -> u32| report.classes.values().map(f).sum::<u32>() as f64;
    let grids = [Class::MangaGrid, Class::WesternGrid].map(|c| &report.classes[&c]);
    let ratio = |part: f64, whole: f64| if whole > 0.0 { part / whole } else { 0.0 };
    report.crop_ink_clip_rate = ratio(sum(|t| t.ink_clipped), sum(|t| t.pages));
    report.guided_view_order_exactness = ratio(sum(|t| t.accepted_exact), sum(|t| t.accepted));
    report.guided_view_grid_coverage =
        ratio(grids.iter().map(|t| t.accepted as f64).sum(), grids.iter().map(|t| t.pages as f64).sum());
    report
}

fn add(total: &mut Tally, t: &Tally) {
    total.pages += t.pages;
    total.accepted += t.accepted;
    total.accepted_exact += t.accepted_exact;
    total.exact += t.exact;
    total.ink_clipped += t.ink_clipped;
    total.cropped += t.cropped;
    total.greyscale_wrong += t.greyscale_wrong;
}

/// Cut full-bleed drawings down the middle, shift one half slightly, and see which pairs rejoin.
fn evaluate_spreads(seed: u64) -> SpreadTally {
    let ids: Vec<u64> = (0..40).collect();
    let pairs = parallel_map(&ids, |&i| {
        let luma = |n: u64| {
            let page = labelled_page(seed ^ 0x5EA9, Class::Irregular, n * 12);
            analyse(&page.bytes, page.direction).1
        };
        let (whole, other) = (luma(i), luma(i + 100));
        let offset = (i % 4) as usize;
        let left = cut(&whole, 0, 600, 0);
        let right = cut(&whole, 600, 1200, offset);
        let stranger = cut(&other, 600, 1200, 0);
        let joined = |a: &LumaImage, b: &LumaImage| {
            let shapes = [a, b].map(|p| PageShape {
                width: p.width(),
                height: p.height(),
                edges: Some(EdgeProfiles::of(p)),
            });
            pair_split_spreads(&shapes, &ComicInfo::default(), ReadingDirection::Ltr)[0].is_some()
        };
        (joined(&left, &right), joined(&left, &stranger))
    });
    SpreadTally {
        split_pairs: pairs.len() as u32,
        found: pairs.iter().filter(|p| p.0).count() as u32,
        unrelated_pairs: pairs.len() as u32,
        false_joins: pairs.iter().filter(|p| p.1).count() as u32,
    }
}

fn cut(page: &LumaImage, x0: usize, x1: usize, drop_rows: usize) -> LumaImage {
    let rows = drop_rows..page.height() as usize;
    let height = rows.len() as u32;
    let data = rows.flat_map(|y| page.row(y)[x0..x1].iter().copied()).collect();
    LumaImage::new((x1 - x0) as u32, height, data).expect("cut stays inside the page")
}

impl QualityReport {
    pub fn print(&self) {
        println!("Panel detection, seed {:#x} (analysis {:.1} ms per page)", self.seed, self.mean_analysis_ms);
        println!(
            "| {:<20} | pages | auto-accepted | exact of accepted | exact of all | ink clipped | cropped | grey wrong |",
            "class"
        );
        println!("| {:-<20} | ----- | ------------- | ----------------- | ------------ | ----------- | ------- | ---------- |", "");
        let row = |name: &str, t: &Tally| {
            println!(
                "| {name:<20} | {:>5} | {:>13} | {:>17} | {:>12} | {:>11} | {:>7} | {:>10} |",
                t.pages, t.accepted, t.accepted_exact, t.exact, t.ink_clipped, t.cropped, t.greyscale_wrong
            );
        };
        for (class, t) in &self.classes {
            row(&format!("{class:?}"), t);
        }
        for (kind, t) in &self.irregular_kinds {
            row(&format!("  {kind}"), t);
        }
        println!("Split spreads: {:?}", self.spreads);
        println!("Accepted but wrong: {:?}", self.wrong_accepts);
        println!("Grids not accepted: {:?}", self.missed_grids);
        println!("Ink clipped: {:?}", self.ink_clips);
    }
}

/// CPU time per step for one page on one thread. CPU time, so a busy machine does not distort it.
pub fn print_timing() {
    let now = || {
        let t = rustix::time::clock_gettime(rustix::time::ClockId::ThreadCPUTime);
        t.tv_sec as f64 * 1e3 + t.tv_nsec as f64 / 1e6
    };
    let pages: Vec<_> = (0..12).map(|i| labelled_page(1, Class::WesternGrid, i)).collect();
    let mut total = [0.0; 4];
    for page in &pages {
        let mut lap = now();
        let mut take = |slot: usize| {
            total[slot] += (now() - lap) / pages.len() as f64;
            lap = now();
        };
        let image = read_page_image(&page.bytes).expect("fixture decodes");
        let luma = image.pixels.expect("fixture pixels decode").luma;
        take(0);
        let crop_rect = margin_crop(&luma);
        take(1);
        let _ = EdgeProfiles::of(&luma);
        take(2);
        let ctx = PageContext {
            page_index: 0,
            width: W,
            height: H,
            is_greyscale: false,
            is_spread: false,
            crop_rect,
            direction: page.direction,
        };
        let _ = detect_page(&luma, &ctx);
        take(3);
    }
    let [decode, crop, edges, panels] = total;
    println!("CPU ms per page: decode and colour {decode:.1}, crop {crop:.1}, edges {edges:.1}, panels {panels:.1}");
}
