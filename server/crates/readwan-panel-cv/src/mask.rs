//! Ink against paper.

use crate::{LumaImage, Rect};

/// Binary ink mask with a summed-area table, so any rectangle's ink count is O(1).
pub struct InkMask {
    pub w: usize,
    pub h: usize,
    ink: Vec<bool>,
    integral: Vec<u32>,
}

/// Luminance distance from paper that always counts as ink, before noise adaptation.
const MIN_CONTRAST: i32 = 18;
const MAX_CONTRAST: i32 = 56;

impl InkMask {
    /// `None` when the page has no consistent paper colour, for example a full-bleed page.
    pub fn from_luma(image: &LumaImage) -> Option<Self> {
        let (w, h) = (image.width() as usize, image.height() as usize);
        if w < 32 || h < 32 {
            return None;
        }
        let paper = estimate_paper(image)?;
        let ink = image
            .data()
            .iter()
            .map(|&v| (v as i32 - paper.level).abs() > paper.contrast)
            .collect();
        Some(Self::from_ink(w, h, ink))
    }

    pub fn from_ink(w: usize, h: usize, ink: Vec<bool>) -> Self {
        let stride = w + 1;
        let mut integral = vec![0u32; stride * (h + 1)];
        for y in 0..h {
            let mut run = 0;
            let (above, row) = integral.split_at_mut((y + 1) * stride);
            let above = &above[y * stride + 1..];
            for ((sum, up), &dot) in row[1..stride].iter_mut().zip(above).zip(&ink[y * w..]) {
                run += dot as u32;
                *sum = up + run;
            }
        }
        Self { w, h, ink, integral }
    }

    pub fn full(&self) -> Rect {
        Rect::new(0, 0, self.w, self.h)
    }

    pub fn count(&self, r: &Rect) -> usize {
        let s = self.w + 1;
        let at = |x: usize, y: usize| self.integral[y * s + x] as i64;
        (at(r.x1, r.y1) - at(r.x0, r.y1) - at(r.x1, r.y0) + at(r.x0, r.y0)) as usize
    }

    pub fn row_ink(&self, r: &Rect, y: usize) -> usize {
        self.count(&Rect::new(r.x0, y, r.x1, y + 1))
    }

    pub fn col_ink(&self, r: &Rect, x: usize) -> usize {
        self.count(&Rect::new(x, r.y0, x + 1, r.y1))
    }

    /// Shrink to the ink inside, ignoring edge lines holding no more than `noise` ink pixels.
    pub fn trim(&self, r: &Rect, noise: usize) -> Option<Rect> {
        let y0 = (r.y0..r.y1).find(|&y| self.row_ink(r, y) > noise)?;
        let y1 = (r.y0..r.y1).rev().find(|&y| self.row_ink(r, y) > noise)? + 1;
        let rows = Rect::new(r.x0, y0, r.x1, y1);
        let x0 = (r.x0..r.x1).find(|&x| self.col_ink(&rows, x) > noise)?;
        let x1 = (r.x0..r.x1).rev().find(|&x| self.col_ink(&rows, x) > noise)? + 1;
        Some(Rect::new(x0, y0, x1, y1))
    }

    /// Paper connected to the rim of the page: margins and gutters, but not blank areas that a
    /// frame closes off. Returned as a mask of its own so it can be counted by rectangle.
    pub fn open_paper(&self) -> InkMask {
        let (w, h) = (self.w, self.h);
        let mut open = vec![false; w * h];
        let mut stack: Vec<usize> = Vec::new();
        let mut visit = |i: usize, stack: &mut Vec<usize>| {
            if !open[i] && !self.ink[i] {
                open[i] = true;
                stack.push(i);
            }
        };
        (0..w).flat_map(|x| [x, (h - 1) * w + x]).for_each(|i| visit(i, &mut stack));
        (0..h).flat_map(|y| [y * w, y * w + w - 1]).for_each(|i| visit(i, &mut stack));
        while let Some(i) = stack.pop() {
            // Four neighbours only, so a one-pixel slanted line still closes a panel.
            let (x, y) = (i % w, i / w);
            if x > 0 {
                visit(i - 1, &mut stack);
            }
            if x + 1 < w {
                visit(i + 1, &mut stack);
            }
            if y > 0 {
                visit(i - w, &mut stack);
            }
            if y + 1 < h {
                visit(i + w, &mut stack);
            }
        }
        InkMask::from_ink(w, h, open)
    }

    /// Bounding boxes of 8-connected ink components inside `r`.
    pub fn components(&self, r: &Rect) -> Vec<Rect> {
        // Work on horizontal runs of ink instead of single pixels, joining runs that touch the
        // row above with union-find.
        let mut boxes: Vec<Rect> = Vec::new();
        let mut parent: Vec<usize> = Vec::new();
        fn root(parent: &mut [usize], mut i: usize) -> usize {
            while parent[i] != i {
                parent[i] = parent[parent[i]];
                i = parent[i];
            }
            i
        }
        let mut above: Vec<(usize, usize, usize)> = Vec::new();
        let mut current = Vec::new();
        for y in r.y0..r.y1 {
            let row = &self.ink[y * self.w + r.x0..y * self.w + r.x1];
            let mut x = 0;
            let mut touching = 0;
            while let Some(start) = row[x..].iter().position(|&ink| ink).map(|d| x + d) {
                let end = row[start..].iter().position(|&ink| !ink).map_or(row.len(), |d| start + d);
                let run = boxes.len();
                boxes.push(Rect::new(r.x0 + start, y, r.x0 + end, y + 1));
                parent.push(run);
                while touching < above.len() && above[touching].1 < start {
                    touching += 1;
                }
                for &(_, _, other) in above[touching..].iter().take_while(|a| a.0 <= end) {
                    let (a, b) = (root(&mut parent, run), root(&mut parent, other));
                    parent[a.max(b)] = a.min(b);
                }
                current.push((start, end, run));
                x = end;
            }
            std::mem::swap(&mut above, &mut current);
            current.clear();
        }
        for i in 0..boxes.len() {
            let to = root(&mut parent, i);
            let (b, t) = (boxes[i], &mut boxes[to]);
            *t = Rect::new(t.x0.min(b.x0), t.y0.min(b.y0), t.x1.max(b.x1), t.y1.max(b.y1));
        }
        (0..boxes.len()).filter(|&i| parent[i] == i).map(|i| boxes[i]).collect()
    }
}

/// Paper (gutter) luminance, and how far from it a pixel must be to count as ink.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Paper {
    pub level: i32,
    pub contrast: i32,
}

/// The gutter colour is whatever the outer rim of the page mostly is. Panels that bleed off the
/// page take part of the rim, so only half of it has to agree. `None` when it does not.
pub fn estimate_paper(image: &LumaImage) -> Option<Paper> {
    let (w, h) = (image.width() as usize, image.height() as usize);
    let rim = (w.min(h) / 100).max(2);
    let mut hist = [0usize; 256];
    for y in 0..h {
        let row = image.row(y);
        if y < rim || y >= h - rim {
            row.iter().for_each(|&v| hist[v as usize] += 1);
        } else {
            row[..rim].iter().chain(&row[w - rim..]).for_each(|&v| hist[v as usize] += 1);
        }
    }
    let total: usize = hist.iter().sum();
    const HALF_BAND: usize = 12;
    let band = |c: usize| hist[c.saturating_sub(HALF_BAND)..(c + HALF_BAND + 1).min(256)].iter().sum::<usize>();
    let level = (0..256).max_by_key(|&c| (band(c), hist[c]))?;
    if band(level) * 2 < total || (56..200).contains(&level) {
        return None;
    }
    // Spread of the paper itself: noisy scans need more contrast before a pixel counts as ink.
    let near = level.saturating_sub(40)..(level + 41).min(256);
    let near_total: usize = hist[near.clone()].iter().sum();
    let var = near.map(|v| hist[v] as f64 * (v as f64 - level as f64).powi(2)).sum::<f64>()
        / near_total.max(1) as f64;
    let contrast = ((var.sqrt() * 5.0) as i32).clamp(MIN_CONTRAST, MAX_CONTRAST);
    Some(Paper { level: level as i32, contrast })
}
