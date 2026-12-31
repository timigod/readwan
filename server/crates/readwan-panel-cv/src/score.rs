//! How far the ink on the page backs up the detected layout. All scores are in `[0, 1]`.

use crate::{mask::InkMask, segment};
use segment::{Layout, Panel};

fn ramp(value: f32, zero_at: f32, one_at: f32) -> f32 {
    ((value - zero_at) / (one_at - zero_at)).clamp(0.0, 1.0)
}

/// A page edge needs no drawn border. Elsewhere require sustained edges, allowing
/// a balloon to obscure part of one. Flood filling through a break in a frame
/// measures the brightness of the artwork, not the quality of the separation.
pub fn panel_confidence(mask: &InkMask, panel: &Panel) -> f32 {
    let f = panel.frame;
    let mut sides = segment::edge_coverage(mask, &f);
    for (side, bleed) in sides.iter_mut().zip([f.y0 == 0, f.y1 == mask.h, f.x0 == 0, f.x1 == mask.w]) {
        if bleed {
            *side = 1.0;
        }
    }
    sides.sort_by(f32::total_cmp);
    ramp(sides[0], 0.25, 0.58).min(ramp(sides[1], 0.5, 0.8)).min(ramp(sides[2], 0.65, 0.9))
}

/// Reject a missing panel even if only its narrow outline remains. Small marks
/// only matter collectively when they amount to a substantial block of text.
pub fn page_evidence(mask: &InkMask, layout: &Layout) -> f32 {
    let area = mask.w * mask.h;
    // An interlocking pair of components can enclose a third panel in its
    // bounding box. A nested inset is fine, a significant partial overlap is not.
    for (i, p) in layout.panels.iter().enumerate() {
        for q in &layout.panels[..i] {
            if p.outer.intersection(&q.outer) * 25 > p.outer.area().min(q.outer.area())
                && !p.outer.contains(&q.outer)
                && !q.outer.contains(&p.outer)
            {
                return 0.0;
            }
        }
    }
    let covered = layout.panels.iter().map(|p| p.outer).chain(layout.explained.iter().copied());
    let outside = mask.outside(covered);
    let missed = outside.count(&mask.full());
    if missed > 0
        && outside
            .components(&mask.full())
            .iter()
            .any(|r| r.w() * 12 >= mask.w && r.h() * 12 >= mask.h && r.area() * 50 >= area)
    {
        return 0.0;
    }
    1.0 - ramp(missed as f32 / area as f32, 0.012, 0.035)
}

/// Repeated, isolated lines of fine type separated from artwork by blank
/// paper are characteristic of credits and captioned galleries. A single
/// page number, caption or burst of detail inside art is not enough.
pub fn caption_rows(image: &crate::LumaImage) -> bool {
    let w = image.width() as usize;
    let h = image.height() as usize;
    if w < 160 || h < 160 {
        return false;
    }
    let mut last_blank = None;
    let mut dense = 0;
    let mut captions = 0;
    for y in 0..h {
        let changes = image.row(y).windows(2).filter(|p| p[0].abs_diff(p[1]) >= 32).count();
        if changes * 50 < w {
            if last_blank.is_some_and(|prev| y - prev <= h / 50) && dense >= 3 {
                captions += 1;
            }
            dense = 0;
            last_blank = Some(y);
        } else if changes * 4 > w {
            dense += 1;
        }
    }
    captions >= 2
}

/// Check for inset borders before expanding any crops. Keep the order based
/// on the frames and extend the viewing rectangles around
/// compact bright islands crossing a ruling so neither crop bisects dialogue.
pub fn refine_crops(image: &crate::LumaImage, panels: &mut Vec<(crate::Rect, f32)>) {
    let (w, h) = (image.width() as usize, image.height() as usize);
    let light = InkMask::from_ink(w, h, image.data().iter().map(|&v| v >= 230).collect());
    let bright = light.components(&light.full());
    segment::restore_insets(&light, &bright, panels);
    let blobs: Vec<_> = bright
        .into_iter()
        .filter(|b| {
            b.w() >= w / 25 && b.h() >= h / 50 && b.w() * 2 < w && b.h() * 4 < h && light.count(b) * 3 > b.area()
        })
        .collect();
    for (r, _) in panels {
        let frame = *r;
        for b in &blobs {
            // The bright moat around an inset may enclose the frame itself.
            if frame.intersection(b) * 5 < b.area() * 2 || frame.contains(b) || b.contains(&frame) {
                continue;
            }
            if frame.overlap_x(b) * 2 >= b.w() && frame.overlap_y(b) < b.h() {
                r.y0 = r.y0.min(b.y0.saturating_sub(3));
                r.y1 = r.y1.max((b.y1 + 3).min(h));
            }
            if frame.overlap_y(b) * 2 >= b.h() && frame.overlap_x(b) < b.w() {
                r.x0 = r.x0.min(b.x0.saturating_sub(3));
                r.x1 = r.x1.max((b.x1 + 3).min(w));
            }
        }
    }
}
