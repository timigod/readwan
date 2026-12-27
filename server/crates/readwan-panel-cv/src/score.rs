//! How far the ink on the page backs up the detected layout. All scores are in `[0, 1]`.

use crate::{Rect, mask::InkMask, segment};
use segment::{Layout, Panel};

fn ramp(value: f32, zero_at: f32, one_at: f32) -> f32 {
    ((value - zero_at) / (one_at - zero_at)).clamp(0.0, 1.0)
}

/// A real panel shows an unbroken frame line, or art that stops dead, along all four sides.
/// Borderless figures, lettering and slanted frames do not. A balloon may hide part of one side.
///
/// Margin paper reaching inside means the box is wrong: two panels joined by a balloon, or a
/// slanted frame with bare corners.
pub fn panel_confidence(mask: &InkMask, open_paper: &InkMask, panel: &Panel) -> f32 {
    let mut sides = segment::edge_coverage(mask, &panel.frame);
    sides.sort_by(f32::total_cmp);
    let f = panel.frame;
    let (dx, dy) = (segment::EDGE_DEPTH.min(f.w() / 4), segment::EDGE_DEPTH.min(f.h() / 4));
    let inside = Rect::new(f.x0 + dx, f.y0 + dy, f.x1 - dx, f.y1 - dy);
    let leak = open_paper.count(&inside) as f32 / inside.area().max(1) as f32;
    ramp(sides[0], 0.35, 0.7).min(ramp(sides[1], 0.55, 0.92)).min(1.0 - ramp(leak, 0.004, 0.015))
}

/// Lettering or art that no panel accounts for means Guided View would skip part of the story.
pub fn page_evidence(mask: &InkMask, layout: &Layout) -> f32 {
    let covered: usize = layout
        .panels
        .iter()
        .enumerate()
        .filter(|(i, p)| {
            !layout.panels.iter().enumerate().any(|(j, q)| j != *i && q.outer != p.outer && q.outer.contains(&p.outer))
        })
        .map(|(_, p)| mask.count(&p.outer))
        .sum();
    let missed = mask.count(&mask.full()).saturating_sub(covered + layout.explained_ink);
    1.0 - ramp(missed as f32 / (mask.w * mask.h) as f32, 0.001, 0.004)
}
