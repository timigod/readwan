//! Find rulings directly in continuous-tone art. A gutter need not have
//! anything in common with the margin, or even with the next gutter.

use crate::{Analysis, LumaImage, ReadingDirection, Rect, solve_order};

#[derive(Clone, Copy, Debug)]
struct Rule {
    at: usize,
    tone: u8,
    support: usize,
}

struct Lines<'a> {
    image: &'a LumaImage,
    rows: bool,
    rect: Rect,
}

impl Lines<'_> {
    fn span(&self) -> (usize, usize, usize, usize) {
        let r = self.rect;
        if self.rows { (r.y0, r.y1, r.x0, r.x1) } else { (r.x0, r.x1, r.y0, r.y1) }
    }

    fn pixel(&self, line: usize, i: usize) -> u8 {
        if self.rows { self.image.row(line)[i] } else { self.image.row(i)[line] }
    }

    // A narrow band may drift a few pixels on a scan. Count each position
    // only once, and require evidence of contrast on BOTH sides at that
    // position. This rejects broad washes, rays and one-sided horizons.
    fn find(&self) -> Vec<Rule> {
        let (start, end, lo, hi) = self.span();
        let extent = if self.rows { self.image.height() } else { self.image.width() } as usize;
        let margin = (extent / 10).max(16);
        let step = (hi - lo).div_ceil(180);
        let samples = (lo..hi).step_by(step);
        let n = samples.len();
        let mut values = Vec::with_capacity(n);
        let mut rules: Vec<Rule> = Vec::new();
        for at in start + margin..end.saturating_sub(margin) {
            values.clear();
            values.extend(samples.clone().map(|i| self.pixel(at, i)));
            let tone = *values.select_nth_unstable(n / 2).1;
            let matching = values.iter().filter(|&&v| v.abs_diff(tone) <= 16).count();
            if matching * 100 < 58 * n {
                continue;
            }
            let precise = values.iter().filter(|&&v| v.abs_diff(tone) <= 7).count();
            if (40..210).contains(&tone) && precise * 100 < 85 * n {
                continue;
            }
            let mut flat = 0;
            let mut paired = 0;
            for i in samples.clone() {
                let delta = |j| self.pixel(j, i).abs_diff(tone);
                if !(at - 2..=at + 2).any(|j| delta(j) <= 13) {
                    continue;
                }
                flat += 1;
                if (1..=15).any(|d| delta(at - d) >= 25) && (1..=15).any(|d| delta(at + d) >= 25) {
                    paired += 1;
                }
            }
            if flat * 100 < n * 75 || paired * 100 < n * 43 {
                continue;
            }
            if (precise * 100 < n * 72 && flat * 100 < n * 92)
                || (paired * 100 < n * 60 && matching * 100 < n * 90 && flat * 100 < n * 95)
            {
                continue;
            }
            let support = (paired * 2 + matching) * 100 / (3 * n);
            let rule = Rule { at, tone, support };
            if let Some(last) = rules.last_mut()
                && at - last.at < margin
            {
                if support > last.support {
                    *last = rule;
                }
            } else {
                rules.push(rule);
            }
        }
        rules
    }
}

fn spans(rules: &[Rule], end: usize) -> impl Iterator<Item = (usize, usize)> + '_ {
    std::iter::once(0).chain(rules.iter().map(|r| r.at)).zip(rules.iter().map(|r| r.at).chain([end]))
}

// Ignore the uniform margins of inset rows without using their colour to
// classify the rest of the page. Stop on the first transition into artwork.
fn trim(image: &LumaImage, mut rect: Rect) -> Rect {
    for rows in [false, true] {
        let lines = Lines { image, rows, rect };
        let (start, end, lo, hi) = lines.span();
        let flat = |l, edge| {
            let samples = (lo..hi).step_by((hi - lo).div_ceil(100));
            let n = samples.len();
            let mut values: Vec<_> = samples.map(|i| lines.pixel(l, i)).collect();
            let tone = *values.select_nth_unstable(n / 2).1;
            let limit = if rows { image.height() } else { image.width() } as usize;
            let required = if edge == 0 || edge + 1 == limit { 94 } else { 75 };
            values.iter().filter(|&&v| v.abs_diff(tone) < 12).count() * 100 >= required * n
        };
        let limit = (end - start) / 7;
        let leading = (start..start + limit).take_while(|&l| flat(l, start)).count();
        let trailing = (end - limit..end).rev().take_while(|&l| flat(l, end - 1)).count();
        let a = if leading == limit && limit > 0 && flat(start + limit, start) {
            start
        } else {
            start + leading.saturating_sub(3)
        };
        let b = if trailing == limit && limit > 0 && flat(end - limit - 1, end - 1) {
            end
        } else {
            end - trailing.saturating_sub(3)
        };
        if rows {
            rect.y0 = a;
            rect.y1 = b;
        } else {
            rect.x0 = a;
            rect.x1 = b;
        }
    }
    rect
}

/// Avoid interpreting strokes in lettering, halftone dots or the sides of
/// overlapping frames as a full page of rulings. Detail should be distributed
/// throughout each proposed cell. A solid wash also qualifies if delimited
/// by an almost uninterrupted band.
fn artwork(image: &LumaImage, f: Rect, tone: u8, solid: bool) -> bool {
    let (mut detailed, mut tiles, mut ink, mut total) = (0, 0, 0, 0);
    for top in (f.y0..f.y1).step_by(16) {
        for left in (f.x0..f.x1).step_by(16) {
            let mut min = 255;
            let mut max = 0;
            for y in (top..(top + 16).min(f.y1)).step_by(2) {
                for &v in image.row(y)[left..(left + 16).min(f.x1)].iter().step_by(2) {
                    min = min.min(v);
                    max = max.max(v);
                    ink += usize::from(v.abs_diff(tone) > 24);
                    total += 1;
                }
            }
            detailed += usize::from(max - min >= 44);
            tiles += 1;
        }
    }
    ink * 4 >= total && (detailed * 100 >= tiles * 43 || (solid && ink * 10 >= total * 9))
}

pub(super) fn detect(image: &LumaImage, direction: ReadingDirection) -> Option<Analysis> {
    let (w, h) = (image.width() as usize, image.height() as usize);
    if w < 160 || h < 160 {
        return None;
    }
    let full = Rect::new(0, 0, w, h);
    let rows = Lines { image, rows: true, rect: full }.find();
    let mut frames = Vec::new();
    let full_cols = std::cell::LazyCell::new(|| Lines { image, rows: false, rect: full }.find());
    let mut evidence = rows.clone();
    for (top, bottom) in spans(&rows, h) {
        let row = Rect::new(0, top, w, bottom);
        let band = trim(image, row);
        let mut cols = Lines { image, rows: false, rect: row }.find();
        // Prefer separators that continue across rows over isolated bars within the art.
        let aligned = |c: &Rule| full_cols.iter().any(|f| f.at.abs_diff(c.at) < 8);
        if rows.len() >= 2 && cols.len() > 1 && cols.iter().any(aligned) {
            cols.retain(|c| aligned(c) || rows.iter().any(|r| r.tone.abs_diff(c.tone) < 18));
        }
        evidence.extend_from_slice(&cols);
        for (left, right) in spans(&cols, w) {
            let cell = Rect::new(left, top, right, bottom);
            let mut y = band.y0;
            if !cols.is_empty() {
                for cut in (Lines { image, rows: true, rect: cell }).find() {
                    if cut.at <= y
                        || cut.at >= band.y1
                        || cut.support < 80
                        || !cols.iter().any(|c| c.tone.abs_diff(cut.tone) < 24)
                    {
                        continue;
                    }
                    evidence.push(cut);
                    frames.push(trim(image, Rect::new(left, y, right, cut.at)));
                    y = cut.at;
                }
            }
            frames.push(trim(image, Rect::new(left, y, right, band.y1)));
        }
    }
    let best = evidence.iter().max_by_key(|r| r.support)?;
    // Isolated marks need nearly complete two-sided evidence. A repeated
    // ruling can be partly hidden, but never rely on weak edges alone.
    if best.support < 80 || (evidence.len() == 1 && best.support < 90) {
        return None;
    }
    let weakest = evidence.iter().map(|r| r.support).min()?;
    if weakest < 60
        || frames.iter().any(|&f| f.area() * 50 < w * h || !artwork(image, f, best.tone, weakest >= 90))
    {
        return None;
    }
    let order = solve_order(&frames, direction);
    let mean = evidence.iter().map(|r| r.support).sum::<usize>() as f32 / (100 * evidence.len()) as f32;
    // The shared border may be partly obscured. Back it up with the other
    // independent rulings, but never take the strongest as the page score.
    let confidence = (0.6 + 0.4 * mean).min(0.95);
    Some(Analysis {
        panels: order.order.into_iter().map(|i| (frames[i], confidence)).collect(),
        order_confidence: order.confidence,
    })
}

/// Slightly tilted full-bleed grids. Sweep a narrow range of slopes for
/// repeated bright gutters bounded by dark frame lines. Work in the grid's
/// coordinates for ordering, then enclose both ends of each sloped side.
impl Lines<'_> {
    fn tilted(&self) -> Vec<(usize, usize)> {
        let (start, end, lo, hi) = self.span();
        let margin = ((end - start) / 8).max((hi - lo) / 20 + 13);
        let step = (hi - lo).div_ceil(80);
        let positions = (lo..hi).step_by(step);
        let n = positions.len();
        let mut peaks = Vec::new();
        for at in start + margin..end.saturating_sub(margin) {
            // Every candidate passes through the centre of the span.
            if self.pixel(at, (lo + hi) / 2) < 225 {
                continue;
            }
            let mut best = (0, 0);
            for slope in [-8i32, -6, -4, -3, -2, 2, 3, 4, 6, 8] {
                let mut hits = 0;
                for (seen, i) in positions.clone().enumerate() {
                    let offset = (i as i32 - ((lo + hi) / 2) as i32) * slope / 100;
                    // The margin includes the maximum drift plus the 12-pixel probe.
                    let line = (at as i32 + offset) as usize;
                    let dark = |j| self.pixel(j, i) < 160;
                    if self.pixel(line, i) >= 225
                        && (2..=12).any(|d| dark(line - d))
                        && (2..=12).any(|d| dark(line + d))
                    {
                        hits += 1;
                    }
                    if (seen + 1 - hits) * 10 > n {
                        break;
                    }
                }
                if hits > best.0 {
                    best = (hits, slope.unsigned_abs() as usize);
                }
            }
            if best.0 * 10 >= n * 9 {
                peaks.push((at, best.0, best.1 * (hi - lo) / 200 + 3));
            }
        }
        let mut cuts: Vec<(usize, usize, usize)> = Vec::new();
        for peak in peaks {
            if let Some(last) = cuts.last_mut()
                && peak.0 - last.0 < margin
            {
                if peak.1 > last.1 {
                    *last = peak;
                }
            } else {
                cuts.push(peak);
            }
        }
        cuts.into_iter().map(|(at, _, pad)| (at, pad)).collect()
    }
}

pub(super) fn tilted_grid(image: &LumaImage, direction: ReadingDirection) -> Option<Analysis> {
    let (w, h) = (image.width() as usize, image.height() as usize);
    if w < 320 || h < 400 {
        return None;
    }
    let full = Rect::new(0, 0, w, h);
    let rows = Lines { image, rows: true, rect: full }.tilted();
    if rows.len() < 2 {
        return None;
    }
    let mut cells = Vec::new();
    let mut boxes = Vec::new();
    let (mut top, mut up) = (0, 0);
    for (bottom, down) in rows.into_iter().chain([(h, 0)]) {
        let row = Rect::new(0, top, w, bottom);
        let cols = Lines { image, rows: false, rect: row }.tilted();
        let (mut left, mut before) = (0, 0);
        for (right, after) in cols.into_iter().chain([(w, 0)]) {
            cells.push(Rect::new(left, top, right, bottom));
            boxes.push(Rect::new(
                left.saturating_sub(before),
                top.saturating_sub(up),
                (right + after).min(w),
                (bottom + down).min(h),
            ));
            (left, before) = (right, after);
        }
        (top, up) = (bottom, down);
    }
    if !cells.iter().all(|&f| artwork(image, f, 255, false)) {
        return None;
    }
    let solution = solve_order(&cells, direction);
    Some(Analysis {
        panels: solution.order.into_iter().map(|i| (boxes[i], 0.90)).collect(),
        order_confidence: solution.confidence,
    })
}
