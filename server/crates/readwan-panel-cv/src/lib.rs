//! Clean-room classical panel detector for Guided View.
//!
//! Written from first principles (projection profiles, connected components and a precedence
//! graph). No code, constants or structure come from Kumiko, Panelizer or Kavita.
//!
//! The pipeline is: shrink the page luminance, separate ink from paper, split the page along
//! blank gutters, pull inset panels out with connected components, order the result, then score
//! how much the evidence supports it. Any doubt lowers a score, because a wrong guided order is
//! worse for a reader than simply showing the full page.

mod luma;
mod mask;
mod newsprint;
mod order;
mod score;
mod segment;

pub use luma::LumaImage;
pub use mask::{Paper, estimate_paper};
pub use order::{OrderSolution, solve_order};

use readwan_core::{DetectedPanel, NormRect, PageGeometryManifest, ReadingDirection};

pub const DETECTOR_VERSION: &str = "readwan-cv-2";

/// Panel and order confidence a page must reach before Guided View may start by itself.
pub const AUTO_GUIDED_MIN_CONFIDENCE: f32 = 0.85;

/// Longest edge of the image the detector works on.
pub const WORKING_LONG_EDGE: u32 = 1000;

/// Pixel rectangle, half open: `x0..x1`, `y0..y1`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x0: usize,
    pub y0: usize,
    pub x1: usize,
    pub y1: usize,
}

impl Rect {
    pub fn new(x0: usize, y0: usize, x1: usize, y1: usize) -> Self {
        debug_assert!(x0 <= x1 && y0 <= y1);
        Self { x0, y0, x1, y1 }
    }
    pub fn w(&self) -> usize {
        self.x1 - self.x0
    }
    pub fn h(&self) -> usize {
        self.y1 - self.y0
    }
    pub fn area(&self) -> usize {
        self.w() * self.h()
    }
    pub fn overlap_x(&self, other: &Rect) -> usize {
        self.x1.min(other.x1).saturating_sub(self.x0.max(other.x0))
    }
    pub fn overlap_y(&self, other: &Rect) -> usize {
        self.y1.min(other.y1).saturating_sub(self.y0.max(other.y0))
    }
    pub fn intersection(&self, other: &Rect) -> usize {
        self.overlap_x(other) * self.overlap_y(other)
    }
    pub fn contains(&self, other: &Rect) -> bool {
        self.x0 <= other.x0 && self.y0 <= other.y0 && self.x1 >= other.x1 && self.y1 >= other.y1
    }
}

/// What ingest already knows about the page.
#[derive(Debug, Clone)]
pub struct PageContext {
    pub page_index: u32,
    /// Original page size. Every output rectangle is relative to this, never to a crop.
    pub width: u32,
    pub height: u32,
    pub is_greyscale: bool,
    pub is_spread: bool,
    pub crop_rect: Option<NormRect>,
    pub direction: ReadingDirection,
}

/// Detect panels and their order on one page. `luma` must cover the whole uncropped page.
pub fn detect_page(luma: &LumaImage, ctx: &PageContext) -> PageGeometryManifest {
    let small = luma.shrink_to(WORKING_LONG_EDGE);
    let mut analysis = analyse(&small, ctx.direction);
    if (analysis.order_confidence < AUTO_GUIDED_MIN_CONFIDENCE
        || analysis.panels.iter().any(|(_, c)| *c < AUTO_GUIDED_MIN_CONFIDENCE))
        && let Some(grid) = newsprint::detect(&small, ctx.direction)
    {
        analysis = grid;
    }
    let (w, h) = (small.width() as f32, small.height() as f32);

    let panels: Vec<DetectedPanel> = analysis
        .panels
        .iter()
        .enumerate()
        .map(|(i, (rect, confidence))| DetectedPanel {
            id: format!("p{i}"),
            rect: NormRect {
                x: rect.x0 as f32 / w,
                y: rect.y0 as f32 / h,
                w: rect.w() as f32 / w,
                h: rect.h() as f32 / h,
            },
            confidence: *confidence,
        })
        .collect();

    PageGeometryManifest {
        reading_order: panels.iter().map(|p| p.id.clone()).collect(),
        panels,
        order_confidence: analysis.order_confidence,
        ..manifest_without_panels(ctx)
    }
}

/// What a page that could not be analysed gets: its known facts, and no guided panels.
pub fn manifest_without_panels(ctx: &PageContext) -> PageGeometryManifest {
    PageGeometryManifest {
        page_index: ctx.page_index,
        width: ctx.width,
        height: ctx.height,
        is_greyscale: ctx.is_greyscale,
        is_spread: ctx.is_spread,
        crop_rect: ctx.crop_rect,
        panels: Vec::new(),
        reading_order: Vec::new(),
        order_confidence: 0.0,
        detector_version: DETECTOR_VERSION.to_string(),
    }
}

struct Analysis {
    /// Already in reading order.
    panels: Vec<(Rect, f32)>,
    order_confidence: f32,
}

fn analyse(image: &LumaImage, direction: ReadingDirection) -> Analysis {
    let nothing = Analysis { panels: Vec::new(), order_confidence: 0.0 };
    let Some(mask) = mask::InkMask::from_luma(image) else {
        return nothing;
    };
    let layout = segment::segment(&mask);
    if layout.panels.is_empty() {
        return nothing;
    }
    let frames: Vec<Rect> = layout.panels.iter().map(|p| p.frame).collect();
    let solution = solve_order(&frames, direction);
    let open_paper = mask.open_paper();
    let page = score::page_evidence(&mask, &layout);
    let panels = solution
        .order
        .iter()
        .map(|&i| (layout.panels[i].outer, score::panel_confidence(&mask, &open_paper, &layout.panels[i]) * page))
        .collect::<Vec<_>>();
    // Guided View over one panel is just the page, so a single panel never activates it.
    let order_confidence = if panels.len() < 2 { 0.0 } else { solution.confidence * page };
    Analysis { panels, order_confidence }
}

#[cfg(test)]
mod tests;
