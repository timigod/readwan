//! Page → panel boxes: recursive cuts along blank gutters, then connected components for layouts
//! that straight cuts cannot separate (skewed scans, interlocked frames) and for inset panels.

use crate::{Rect, mask::InkMask};

/// One panel. `outer` holds everything drawn in the panel, including a balloon that pokes past the
/// frame. `frame` is the frame itself, which is what scoring and ordering should look at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Panel {
    pub outer: Rect,
    pub frame: Rect,
}

pub struct Layout {
    pub panels: Vec<Panel>,
    /// Ink no panel is expected to cover: page numbers, and balloons where they cross a gutter.
    pub explained: Vec<Rect>,
}

/// How far inside a box edge we look for the frame line. Allows for slight scan rotation.
pub const EDGE_DEPTH: usize = 6;

const MIN_PANEL_AREA: f32 = 0.012;
const MIN_PANEL_SIDE: f32 = 0.05;
const MARGIN_BAND: f32 = 0.09;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Axis {
    Rows,
    Cols,
}

pub fn segment(mask: &InkMask) -> Layout {
    let mut layout = Layout { panels: Vec::new(), explained: Vec::new() };
    if let Some(root) = mask.trim(&mask.full(), 1) {
        cut(mask, root, &mut layout);
    }
    layout
}

fn min_gutter(mask: &InkMask) -> usize {
    (mask.w.max(mask.h) / 250).max(3)
}

fn cut(mask: &InkMask, region: Rect, layout: &mut Layout) {
    let Some(region) = mask.trim(&region, 0) else { return };
    if !is_panel_sized(mask, &region) {
        return emit(mask, region, layout);
    }
    let gaps = [Axis::Rows, Axis::Cols]
        .iter()
        .map(|&axis| (axis, clean_gaps(mask, &region, axis)))
        .chain([Axis::Rows, Axis::Cols].iter().map(|&axis| (axis, bridged_gaps(mask, &region, axis))))
        .find(|(_, gaps)| !gaps.is_empty());
    let Some((axis, gaps)) = gaps else {
        return emit(mask, region, layout);
    };
    let (mut start, end) = match axis {
        Axis::Rows => (region.y0, region.y1),
        Axis::Cols => (region.x0, region.x1),
    };
    for (gap_start, gap_end) in gaps.into_iter().chain([(end, end)]) {
        layout.explained.push(strip(&region, axis, gap_start, gap_end));
        cut(mask, strip(&region, axis, start, gap_start), layout);
        start = gap_end;
    }
}

fn strip(r: &Rect, axis: Axis, from: usize, to: usize) -> Rect {
    match axis {
        Axis::Rows => Rect::new(r.x0, from, r.x1, to),
        Axis::Cols => Rect::new(from, r.y0, to, r.y1),
    }
}

/// Runs of lines whose ink count passes `blank`, strictly inside the region.
fn gaps_where(mask: &InkMask, r: &Rect, axis: Axis, blank: impl Fn(usize) -> bool) -> Vec<(usize, usize)> {
    let (from, to) = match axis {
        Axis::Rows => (r.y0, r.y1),
        Axis::Cols => (r.x0, r.x1),
    };
    let mut gaps = Vec::new();
    let mut run = None;
    for i in from..to {
        if blank(mask.count(&strip(r, axis, i, i + 1))) {
            run.get_or_insert(i);
        } else if let Some(start) = run.take()
            && start > from
            && i - start >= min_gutter(mask)
        {
            gaps.push((start, i));
        }
    }
    gaps
}

fn clean_gaps(mask: &InkMask, r: &Rect, axis: Axis) -> Vec<(usize, usize)> {
    // One stray pixel is dust. Two could be the side frame lines of an empty white panel.
    gaps_where(mask, r, axis, |ink| ink <= 1)
}

/// Gutters that a balloon or sound effect crosses. Believed only when frame lines run along both
/// sides and the gutter runs out into blank paper at one end at least. Inside a single panel, the
/// panel's own side frames close both ends.
fn bridged_gaps(mask: &InkMask, r: &Rect, axis: Axis) -> Vec<(usize, usize)> {
    let length = match axis {
        Axis::Rows => r.w(),
        Axis::Cols => r.h(),
    };
    let across = match axis {
        Axis::Rows => Axis::Cols,
        Axis::Cols => Axis::Rows,
    };
    let (a0, a1) = match axis {
        Axis::Rows => (r.x0, r.x1),
        Axis::Cols => (r.y0, r.y1),
    };
    let end = (length / 30).max(2);
    gaps_where(mask, r, axis, |ink| ink * 4 <= length)
        .into_iter()
        .filter(|&(g0, g1)| {
            // On a crooked scan the frame lines themselves dip into the band, so test its core.
            let slack = ((g1 - g0) / 3).min(3);
            let band = strip(r, axis, g0 + slack, g1 - slack);
            let runs_out = mask.count(&strip(&band, across, a0, a0 + end)) <= 1
                || mask.count(&strip(&band, across, a1 - end, a1)) <= 1;
            let before = strip(r, axis, g0.saturating_sub(EDGE_DEPTH).max(axis_start(r, axis)), g0);
            let after = strip(r, axis, g1, (g1 + EDGE_DEPTH).min(axis_end(r, axis)));
            runs_out
                && !crossed_by_panel(mask, r, &band, axis)
                && coverage(mask, &before, across) >= 0.75
                && coverage(mask, &after, across) >= 0.75
        })
        .collect()
}

/// Whether a neighbouring panel, rather than a balloon, runs through the band. A panel has a
/// straight side with ink on one hand and blank gutter on the other, well past the band.
fn crossed_by_panel(mask: &InkMask, r: &Rect, band: &Rect, axis: Axis) -> bool {
    const SIDE: usize = 3;
    let across = if axis == Axis::Rows { Axis::Cols } else { Axis::Rows };
    let reach = mask.w.max(mask.h) / 12;
    let (a0, a1) = (axis_start(r, across), axis_end(r, across));
    let long = strip(
        r,
        axis,
        axis_start(band, axis).saturating_sub(reach).max(axis_start(r, axis)),
        (axis_end(band, axis) + reach).min(axis_end(r, axis)),
    );
    let length = axis_end(&long, axis) - axis_start(&long, axis);
    let inked = |i: usize| mask.count(&strip(band, across, i, i + 1)) > 0;
    let is_side = |inner: (usize, usize), outer: (usize, usize)| {
        let gutter = strip(&long, across, outer.0, outer.1);
        coverage(mask, &strip(&long, across, inner.0, inner.1), axis) >= 0.95
            && mask.count(&gutter) * 20 <= gutter.area().max(length)
    };
    (a0..a1).filter(|&i| inked(i)).any(|i| {
        let left = (i == a0 || !inked(i - 1)) && is_side((i, (i + SIDE).min(a1)), (i.saturating_sub(SIDE).max(a0), i));
        let right = (i + 1 == a1 || !inked(i + 1))
            && is_side(((i + 1).saturating_sub(SIDE).max(a0), i + 1), (i + 1, (i + 1 + SIDE).min(a1)));
        left || right
    })
}

fn axis_start(r: &Rect, axis: Axis) -> usize {
    if axis == Axis::Rows { r.y0 } else { r.x0 }
}
fn axis_end(r: &Rect, axis: Axis) -> usize {
    if axis == Axis::Rows { r.y1 } else { r.x1 }
}

/// Share of positions along `along` where the band holds any ink.
fn coverage(mask: &InkMask, band: &Rect, along: Axis) -> f32 {
    let (from, to) = (axis_start(band, along), axis_end(band, along));
    if to == from {
        return 0.0;
    }
    let hit = (from..to).filter(|&i| mask.count(&strip(band, along, i, i + 1)) > 0).count();
    hit as f32 / (to - from) as f32
}

/// Frame-line coverage of the top, bottom, left and right edges of `r`.
pub fn edge_coverage(mask: &InkMask, r: &Rect) -> [f32; 4] {
    let dy = EDGE_DEPTH.min(r.h());
    let dx = EDGE_DEPTH.min(r.w());
    [
        coverage(mask, &Rect::new(r.x0, r.y0, r.x1, r.y0 + dy), Axis::Cols),
        coverage(mask, &Rect::new(r.x0, r.y1 - dy, r.x1, r.y1), Axis::Cols),
        coverage(mask, &Rect::new(r.x0, r.y0, r.x0 + dx, r.y1), Axis::Rows),
        coverage(mask, &Rect::new(r.x1 - dx, r.y0, r.x1, r.y1), Axis::Rows),
    ]
}

/// Pull each side in to the nearest frame line when something small pokes out past it.
fn snap_to_frame(mask: &InkMask, r: &Rect) -> Rect {
    const FRAME: f32 = 0.88;
    let mut f = *r;
    let (max_dx, max_dy) = (r.w() / 8, r.h() / 8);
    let find = |max: usize, probe: &dyn Fn(usize) -> f32| (0..=max).find(|&o| probe(o) >= FRAME).unwrap_or(0);
    let d = EDGE_DEPTH.min(r.w() / 4).min(r.h() / 4);
    f.y0 += find(max_dy, &|o| coverage(mask, &Rect::new(f.x0, r.y0 + o, f.x1, r.y0 + o + d), Axis::Cols));
    f.y1 -= find(max_dy, &|o| coverage(mask, &Rect::new(f.x0, r.y1 - o - d, f.x1, r.y1 - o), Axis::Cols));
    f.x0 += find(max_dx, &|o| coverage(mask, &Rect::new(r.x0 + o, f.y0, r.x0 + o + d, f.y1), Axis::Rows));
    f.x1 -= find(max_dx, &|o| coverage(mask, &Rect::new(r.x1 - o - d, f.y0, r.x1 - o, f.y1), Axis::Rows));
    f
}

fn is_panel_sized(mask: &InkMask, r: &Rect) -> bool {
    r.area() as f32 >= (mask.w * mask.h) as f32 * MIN_PANEL_AREA
        && r.w() as f32 >= mask.w as f32 * MIN_PANEL_SIDE
        && r.h() as f32 >= mask.h as f32 * MIN_PANEL_SIDE
}

fn emit(mask: &InkMask, leaf: Rect, layout: &mut Layout) {
    let page_area = (mask.w * mask.h) as f32;
    if !is_panel_sized(mask, &leaf) {
        let (mx, my) = (mask.w as f32 * MARGIN_BAND, mask.h as f32 * MARGIN_BAND);
        let in_margin = (leaf.y1 as f32) < my
            || leaf.y0 as f32 > mask.h as f32 - my
            || (leaf.x1 as f32) < mx
            || leaf.x0 as f32 > mask.w as f32 - mx;
        // A dark line hugging the paper's edge is the scanner's shadow.
        let on_edge = leaf.x0 == 0 || leaf.y0 == 0 || leaf.x1 == mask.w || leaf.y1 == mask.h;
        if in_margin && (on_edge || (leaf.area() as f32) < page_area * 0.01) {
            layout.explained.push(leaf);
        }
        return;
    }

    let mut components: Vec<Rect> =
        mask.components(&leaf).into_iter().filter(|r| is_panel_sized(mask, r)).collect();
    components.sort_by_key(|r| std::cmp::Reverse(r.area()));

    let mut boxes: Vec<Rect> = Vec::new();
    let mut insets: Vec<Rect> = Vec::new();
    for c in components {
        absorb(mask, &mut boxes, &mut insets, c);
    }
    if boxes.len() < 2 {
        boxes = vec![leaf];
    }
    layout
        .panels
        .extend(boxes.into_iter().chain(insets).map(|outer| Panel { outer, frame: snap_to_frame(mask, &outer) }));
}

fn absorb(mask: &InkMask, boxes: &mut Vec<Rect>, insets: &mut Vec<Rect>, mut c: Rect) {
    if let Some(host) = boxes.iter().find(|b| b.intersection(&c) as f32 >= 0.9 * c.area() as f32) {
        if is_inset(mask, &c, host) && !insets.iter().any(|i| i.contains(&c)) {
            insets.push(c);
        }
        return;
    }
    while let Some(i) = boxes
        .iter()
        .position(|b| b.intersection(&c) as f32 > 0.15 * b.area().min(c.area()) as f32)
    {
        let b = boxes.swap_remove(i);
        c = Rect::new(b.x0.min(c.x0), b.y0.min(c.y0), b.x1.max(c.x1), b.y1.max(c.y1));
    }
    boxes.push(c);
}

/// A framed rectangle with paper all the way round it, set clear of the edges of a bigger panel.
fn is_inset(mask: &InkMask, r: &Rect, host: &Rect) -> bool {
    let big_enough = r.area() as f32 >= 0.015 * (mask.w * mask.h) as f32;
    let clear = r.x0 >= host.x0 + EDGE_DEPTH
        && r.y0 >= host.y0 + EDGE_DEPTH
        && r.x1 + EDGE_DEPTH <= host.x1
        && r.y1 + EDGE_DEPTH <= host.y1;
    let framed = edge_coverage(mask, r).iter().all(|&c| c >= 0.92);
    let moat = Rect::new(
        r.x0.saturating_sub(3),
        r.y0.saturating_sub(3),
        (r.x1 + 3).min(mask.w),
        (r.y1 + 3).min(mask.h),
    );
    let ring = moat.area() - r.area();
    let ring_ink = mask.count(&moat) - mask.count(r);
    big_enough && clear && framed && ring_ink * 12 <= ring
}

/// An effect crossing the white border of an inset joins its ink to its
/// host. The opposite polarity can still show a complete rectangular ring.
/// Recover only an unambiguous single inset, immediately after its host.
pub fn restore_insets(light: &InkMask, blobs: &[Rect], panels: &mut Vec<(Rect, f32)>) {
    let ring = |b: &Rect| {
        if b.area() * 60 < light.w * light.h || b.w().min(b.h()) < 40 || light.count(b) * 2 > b.area() {
            return false;
        }
        let mut edges = edge_coverage(light, b);
        edges.sort_by(f32::total_cmp);
        edges[0] >= 0.78 && edges[1] >= 0.94
    };
    let rings: Vec<_> = blobs.iter().copied().filter(ring).collect();
    for i in (0..panels.len()).rev() {
        let (host, confidence) = panels[i];
        let mut candidates = rings.iter().filter(|b| {
            b.area() * 2 < host.area()
                && b.x0 >= host.x0 + EDGE_DEPTH
                && b.y0 >= host.y0 + EDGE_DEPTH
                && b.x1 + EDGE_DEPTH <= host.x1
                && b.y1 + EDGE_DEPTH <= host.y1
        });
        if let Some(&inset) = candidates.next()
            && candidates.next().is_none()
            && !panels.iter().any(|(other, _)| *other != host && host.contains(other))
        {
            panels.insert(i + 1, (inset, confidence.min(0.9)));
        }
    }
}
