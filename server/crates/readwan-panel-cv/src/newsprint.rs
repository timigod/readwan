//! Narrow ruled gutters on aged paper. A continuous bright ridge with darker
//! ink on both sides survives a slight skew even when there is no blank row.
use crate::{Analysis, LumaImage, ReadingDirection, Rect, solve_order};

/// Find paper ridges across at least four fifths of a row or column. Permit
/// two pixels of drift either way, never a wide channel through the artwork.
fn cuts(image: &LumaImage, region: Rect, horizontal: bool, required: usize) -> Vec<usize> {
    let (start, end, lo, hi) = if horizontal {
        (region.y0, region.y1, region.x0, region.x1)
    } else {
        (region.x0, region.x1, region.y0, region.y1)
    };
    let mut votes = vec![0usize; end];
    for along in lo..hi {
        let pixel = |i| {
            if horizontal {
                image.row(i)[along]
            } else {
                image.row(along)[i]
            }
        };
        let mut last = 0;
        for i in start + 7..end - 7 {
            let light = pixel(i);
            if light >= 210
                && (i - 7..i).any(|j| pixel(j) <= light - 40)
                && (i + 1..=i + 7).any(|j| pixel(j) <= light - 40)
            {
                for v in &mut votes[(i - 2).max(last)..i + 3] {
                    *v += 1;
                }
                last = i + 3;
            }
        }
    }
    let mut peaks: Vec<usize> = vec![];
    for i in start + 40..end - 40 {
        if 100 * votes[i] < required * (hi - lo) {
            continue;
        }
        if let Some(p) = peaks.last_mut()
            && i - *p < 24
        {
            if votes[i] > votes[*p] {
                *p = i;
            }
        } else {
            peaks.push(i);
        }
    }
    peaks
}

pub(super) fn detect(image: &LumaImage, direction: ReadingDirection) -> Option<Analysis> {
    let (w, h) = (image.width() as usize, image.height() as usize);
    if w < 320 || h < 400 {
        return None;
    }
    let full = Rect::new(0, 0, w, h);
    let rows = cuts(image, full, true, 80);
    if !(2..=7).contains(&rows.len()) {
        return None;
    }
    // A grid floating in a splash, or blank margins beyond a block of
    // lettering, must not turn into a page of panels.
    let dark = |v: u8| v < 185;
    let framed_x = (0..w)
        .filter(|&x| (0..16).any(|y| dark(image.row(y)[x])) && (h - 24..h).any(|y| dark(image.row(y)[x])))
        .count();
    let framed_y = (0..h)
        .filter(|&y| image.row(y)[..16].iter().copied().any(dark) && image.row(y)[w - 16..].iter().copied().any(dark))
        .count();
    if framed_x * 5 < w * 4 || framed_y * 5 < h * 4 {
        return None;
    }
    let mut frames = vec![];
    let mut top = 0;
    for bottom in rows.into_iter().chain([h]) {
        if bottom - top < h / 10 {
            return None;
        }
        let row = Rect::new(0, top, w, bottom);
        let columns = cuts(image, row, false, 80);
        // A single banner may span the opening row. All other rows must
        // consist of regularly spaced, independently framed cells.
        if columns.is_empty() && top == 0 {
            frames.push(row);
            top = bottom;
            continue;
        }
        if !(1..=7).contains(&columns.len()) {
            return None;
        }
        let typical = w / (columns.len() + 1);
        let mut left = 0;
        let mut subdivided = false;
        for right in columns.into_iter().chain([w]) {
            if (right - left).abs_diff(typical) > typical / 8 {
                return None;
            }
            let cell = Rect::new(left, top, right, bottom);
            let mut y = top;
            // A tall last row can end with two shorter panels in one column.
            if cell.h() > h / 3 {
                for split in cuts(image, cell, true, 88) {
                    if subdivided || bottom != h || split - y < h / 10 || bottom - split < h / 10 {
                        return None;
                    }
                    frames.push(Rect::new(left, y, right, split));
                    y = split;
                    subdivided = true;
                }
            }
            frames.push(Rect::new(left, y, right, bottom));
            left = right;
        }
        top = bottom;
    }
    let order = solve_order(&frames, direction);
    if order.confidence < 0.9 {
        return None;
    }
    // Keep captions in the paper band and both sides of thin or skewed frames.
    let panels = order
        .order
        .into_iter()
        .map(|i| {
            let r = frames[i];
            let outer = Rect::new(
                r.x0.saturating_sub(4),
                r.y0.saturating_sub(4),
                (r.x1 + 4).min(w),
                (r.y1 + 12).min(h),
            );
            (outer, 0.9)
        })
        .collect();
    Some(Analysis {
        panels,
        order_confidence: order.confidence,
    })
}
