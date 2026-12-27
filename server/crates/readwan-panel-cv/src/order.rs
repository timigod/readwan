//! Reading order as a precedence graph over panel frames, cross-checked against the order a
//! reader would get by splitting the page into rows and columns.

use readwan_core::ReadingDirection;

use crate::Rect;

#[derive(Debug, Clone, PartialEq)]
pub struct OrderSolution {
    /// Indices into the input, first read first.
    pub order: Vec<usize>,
    pub confidence: f32,
}

/// Vertical overlap, as a share of the shorter panel, above which two panels read side by side.
const SAME_ROW: f32 = 0.20;
/// Distance from `SAME_ROW` at which the choice stops being a judgement call.
const SAME_ROW_MARGIN: f32 = 0.12;
const NESTED: f32 = 0.85;
/// When the gutter between columns is this much wider than the one between rows, a page that
/// could be read either way (four-panel strips) is probably meant to be read down.
const COLUMN_GUTTER_SAFE: f32 = 1.3;
const COLUMN_GUTTER_AMBIGUOUS: f32 = 1.7;

/// Insets are read straight after the panel that holds them, so they are ordered separately and
/// never compared with that panel's neighbours.
pub fn solve_order(frames: &[Rect], direction: ReadingDirection) -> OrderSolution {
    let rtl = !matches!(direction, ReadingDirection::Ltr);
    let host = |i: usize| {
        (0..frames.len())
            .filter(|&j| {
                j != i
                    && frames[j].area() > frames[i].area()
                    && frames[j].intersection(&frames[i]) as f32 >= NESTED * frames[i].area() as f32
            })
            .min_by_key(|&j| frames[j].area())
    };
    let hosts: Vec<Option<usize>> = (0..frames.len()).map(host).collect();
    let mut solution = OrderSolution { order: Vec::with_capacity(frames.len()), confidence: 1.0 };
    place(frames, &hosts, None, rtl, &mut solution);
    solution
}

fn place(frames: &[Rect], hosts: &[Option<usize>], host: Option<usize>, rtl: bool, out: &mut OrderSolution) {
    let group: Vec<usize> = (0..frames.len()).filter(|&i| hosts[i] == host).collect();
    let rects: Vec<Rect> = group.iter().map(|&i| frames[i]).collect();
    let (order, confidence) = order_siblings(&rects, rtl);
    out.confidence = out.confidence.min(confidence);
    for i in order {
        out.order.push(group[i]);
        place(frames, hosts, Some(group[i]), rtl, out);
    }
}

fn order_siblings(frames: &[Rect], rtl: bool) -> (Vec<usize>, f32) {
    let n = frames.len();
    let mut confidence: f32 = 1.0;
    let mut before = vec![vec![false; n]; n];
    for a in 0..n {
        for b in a + 1..n {
            let (a_first, strength) = precedes(&frames[a], &frames[b], rtl);
            confidence = confidence.min(strength);
            let (first, second) = if a_first { (a, b) } else { (b, a) };
            before[first][second] = true;
        }
    }

    // Kahn's algorithm. Every pair has an order, so no free panel means a cycle:
    // carry on from the top of the page, but do not trust the result.
    let mut remaining: Vec<usize> = (0..n).collect();
    let mut order = Vec::with_capacity(n);
    while let Some(topmost) = remaining.iter().copied().min_by_key(|&i| frames[i].y0) {
        let free = remaining.iter().copied().find(|&i| !remaining.iter().any(|&j| before[j][i]));
        let next = free.unwrap_or_else(|| {
            confidence = 0.0;
            topmost
        });
        remaining.retain(|&i| i != next);
        order.push(next);
    }

    let mut by_splitting = Vec::with_capacity(n);
    let mut strength = 1.0;
    split(frames, (0..n).collect(), rtl, &mut by_splitting, &mut strength);
    if by_splitting != order {
        strength = 0.3;
    }
    (order, confidence.min(strength))
}

fn precedes(a: &Rect, b: &Rect, rtl: bool) -> (bool, f32) {
    let overlap_y = a.overlap_y(b) as f32 / a.h().min(b.h()).max(1) as f32;
    let overlap_x = a.overlap_x(b) as f32 / a.w().min(b.w()).max(1) as f32;
    let a_above = (a.y0 + a.y1) < (b.y0 + b.y1);
    if overlap_x > SAME_ROW {
        // Stacked. Overlapping both ways means the boxes themselves are doubtful.
        let strength = if overlap_y > SAME_ROW { 0.0 } else { 1.0 };
        return (a_above, strength);
    }
    let strength = ((overlap_y - SAME_ROW).abs() / SAME_ROW_MARGIN).min(1.0);
    if overlap_y > SAME_ROW {
        let a_left = (a.x0 + a.x1) < (b.x0 + b.x1);
        (a_left != rtl, strength)
    } else {
        (a_above, strength)
    }
}

/// Order from repeatedly splitting into full-width rows, else full-height columns. Frames that
/// interlock, with no straight split between them, are left out of `order`.
fn split(frames: &[Rect], group: Vec<usize>, rtl: bool, order: &mut Vec<usize>, strength: &mut f32) {
    if group.len() < 2 {
        order.extend(group);
        return;
    }
    let (rows, row_gap) = cuts(&group, |i| (frames[i].y0, frames[i].y1));
    let (mut cols, col_gap) = cuts(&group, |i| (frames[i].x0, frames[i].x1));
    let parts = if rows.len() > 1 {
        if cols.len() > 1 {
            let ratio = col_gap / row_gap.max(1.0);
            let doubt = (ratio - COLUMN_GUTTER_SAFE) / (COLUMN_GUTTER_AMBIGUOUS - COLUMN_GUTTER_SAFE);
            *strength = strength.min(1.0 - doubt.clamp(0.0, 1.0));
        }
        rows
    } else if cols.len() > 1 {
        if rtl {
            cols.reverse();
        }
        cols
    } else {
        return;
    };
    for part in parts {
        split(frames, part, rtl, order, strength);
    }
}

/// Partition along one axis wherever a straight line passes between frames, and the mean width of
/// the gaps found. Boxes of slightly rotated panels may overlap by a hair.
fn cuts(group: &[usize], span: impl Fn(usize) -> (usize, usize)) -> (Vec<Vec<usize>>, f32) {
    let mut sorted = group.to_vec();
    sorted.sort_by_key(|&i| span(i));
    let lo = span(sorted[0]).0;
    let hi = sorted.iter().map(|&i| span(i).1).max().unwrap_or(lo);
    let slack = (hi - lo) / 80;
    let mut parts = vec![vec![sorted[0]]];
    let mut reach = span(sorted[0]).1;
    let mut gap = 0;
    for &i in &sorted[1..] {
        let (start, end) = span(i);
        if start + slack >= reach {
            gap += start.saturating_sub(reach);
            parts.push(vec![i]);
        } else {
            parts.last_mut().expect("parts starts non-empty").push(i);
        }
        reach = reach.max(end);
    }
    let mean_gap = gap as f32 / (parts.len() - 1).max(1) as f32;
    (parts, mean_gap)
}
