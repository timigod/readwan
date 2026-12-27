//! Labelled synthetic pages: 100 manga grids, 100 Western grids, 100 irregular pages.
//!
//! Labels come from the layout that was drawn, never from the detector.

use std::io::Cursor;

use image::{ImageEncoder, codecs::jpeg::JpegEncoder, codecs::png::PngEncoder};
use readwan_core::ReadingDirection;

use crate::{
    draw::{BLACK, Box2, Canvas, Colour, Quad, WHITE, grey},
    rng::Rng,
};

pub const W: u32 = 1200;
pub const H: u32 = 1800;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Class {
    MangaGrid,
    WesternGrid,
    Irregular,
}

pub struct LabelledPage {
    pub kind: &'static str,
    pub direction: ReadingDirection,
    pub is_greyscale: bool,
    /// Panels in reading order, in pixels.
    pub panels: Vec<Box2>,
    /// Everything deliberately drawn, before dust, shadows and noise.
    pub ink: Option<Box2>,
    pub bytes: Vec<u8>,
    pub extension: &'static str,
}

struct Panel {
    shape: Quad,
    /// Outline thickness; 0 for art that simply stops at the edge.
    outline: f32,
    /// Lies on top of the previous panel with a paper border of this width.
    inset_border: Option<f32>,
}

impl Panel {
    fn new(b: Box2, outline: f32) -> Self {
        Self { shape: b.into(), outline, inset_border: None }
    }
}

struct Style {
    colour: bool,
    paper: Colour,
}

pub fn labelled_page(seed: u64, class: Class, index: u64) -> LabelledPage {
    let mut rng = Rng::for_item(seed, class as u64 * 1_000_000 + index);
    match class {
        Class::MangaGrid => grid_page(&mut rng, class, index),
        Class::WesternGrid => grid_page(&mut rng, class, index),
        Class::Irregular => irregular_page(&mut rng, index),
    }
}

// --- conventional grids -------------------------------------------------------------------------

fn margins(rng: &mut Rng) -> Box2 {
    let [l, r] = [rng.range(34.0, 120.0), rng.range(34.0, 120.0)];
    let [t, b] = [rng.range(40.0, 130.0), rng.range(50.0, 130.0)];
    Box2::new(l, t, W as f32 - l - r, H as f32 - t - b)
}

fn split(rng: &mut Rng, from: f32, length: f32, parts: usize, gutter: f32) -> Vec<(f32, f32)> {
    let weights: Vec<f32> = (0..parts).map(|_| rng.range(0.7, 1.4)).collect();
    let usable = length - gutter * (parts - 1) as f32;
    let total: f32 = weights.iter().sum();
    let mut at = from;
    weights
        .iter()
        .map(|w| {
            let size = usable * w / total;
            let start = at;
            at += size + gutter;
            (start, size)
        })
        .collect()
}

/// Panels in reading order.
fn grid_layout(rng: &mut Rng, area: Box2, rtl: bool, row_gutter: f32, col_gutter: f32) -> Vec<Box2> {
    let rows = rng.int(2, 4) as usize;
    let mut out = Vec::new();
    let bands = split(rng, area.y, area.h, rows, row_gutter);
    let mut i = 0;
    while i < rows {
        let (y, h) = bands[i];
        // One tall panel beside two stacked ones.
        if i + 1 < rows && rng.chance(0.25) {
            let (y2, h2) = bands[i + 1];
            let cols = split(rng, area.x, area.w, 2, col_gutter);
            let tall_first = rng.chance(0.5);
            let (first, second) = if rtl { (cols[1], cols[0]) } else { (cols[0], cols[1]) };
            let tall = |c: (f32, f32)| Box2::new(c.0, y, c.1, y2 + h2 - y);
            let stack = |c: (f32, f32)| [Box2::new(c.0, y, c.1, h), Box2::new(c.0, y2, c.1, h2)];
            if tall_first {
                out.push(tall(first));
                out.extend(stack(second));
            } else {
                out.extend(stack(first));
                out.push(tall(second));
            }
            i += 2;
            continue;
        }
        let count = if rows == 2 { rng.int(2, 3) } else { rng.int(1, 3) } as usize;
        let mut cols = split(rng, area.x, area.w, count, col_gutter);
        if rtl {
            cols.reverse();
        }
        out.extend(cols.into_iter().map(|(x, w)| Box2::new(x, y, w, h)));
        i += 1;
    }
    out
}

fn grid_page(rng: &mut Rng, class: Class, index: u64) -> LabelledPage {
    let manga = class == Class::MangaGrid;
    let area = margins(rng);
    let (row_gutter, col_gutter) = if manga {
        (rng.range(16.0, 36.0), rng.range(10.0, 22.0))
    } else {
        let g = rng.range(12.0, 28.0);
        (g, g * rng.range(0.9, 1.1))
    };
    let boxes = grid_layout(rng, area, manga, row_gutter, col_gutter);
    let paper = if manga && rng.chance(0.06) { BLACK } else { WHITE };
    let style = Style { colour: !manga, paper };
    let outlined = manga || rng.chance(0.75);
    let outline = if outlined { rng.range(3.0, 6.0) } else { 0.0 };

    let mut panels: Vec<Panel> = Vec::new();
    for b in &boxes {
        panels.push(Panel::new(*b, outline));
        let roomy = b.w > 480.0 && b.h > 380.0;
        if roomy && rng.chance(if manga { 0.04 } else { 0.2 }) {
            let (w, h) = (b.w * rng.range(0.36, 0.48), b.h * rng.range(0.36, 0.48));
            let x = if rng.chance(0.5) { b.x + 26.0 } else { b.right() - w - 26.0 };
            let y = if rng.chance(0.5) { b.y + 26.0 } else { b.bottom() - h - 26.0 };
            let border = rng.range(8.0, 14.0);
            panels.push(Panel { inset_border: Some(border), ..Panel::new(Box2::new(x, y, w, h), outline.max(3.0)) });
        }
    }

    let mut canvas = Canvas::new(W, H, paper);
    draw_panels(&mut canvas, rng, &style, &panels);
    if paper == WHITE {
        spill_over_gutters(&mut canvas, rng, &boxes);
        if rng.chance(0.5) {
            let x = if rng.chance(0.5) { W as f32 / 2.0 } else { area.x + 10.0 };
            canvas.lettering(Box2::new(x, H as f32 - 32.0, 44.0, 20.0), 18.0, rng);
        }
    }
    let direction = if manga { ReadingDirection::Rtl } else { ReadingDirection::Ltr };
    finish(rng, canvas, class, "grid", direction, &style, &panels, index)
}

/// Balloons and sound effects that ignore frames, as they often do.
fn spill_over_gutters(canvas: &mut Canvas, rng: &mut Rng, boxes: &[Box2]) {
    if rng.chance(0.22) {
        let b = boxes[rng.int(0, boxes.len() as i32 - 1) as usize];
        let (w, h) = (rng.range(110.0, 190.0).min(b.w * 0.6), rng.range(110.0, 180.0).min(b.h * 0.6));
        let x = rng.range(b.x + 14.0, b.right() - w - 14.0);
        let y = if b.bottom() < H as f32 - 200.0 { b.bottom() - h * 0.6 } else { b.y - h * 0.3 };
        canvas.balloon(Box2::new(x, y, w, h), rng);
    }
    if rng.chance(0.1) {
        let b = boxes[rng.int(0, boxes.len() as i32 - 1) as usize];
        let everywhere: Quad = Box2::new(0.0, 0.0, W as f32, H as f32).into();
        for i in 0..3 {
            let (x, y) = (b.right() - 60.0 + i as f32 * 34.0, b.y + b.h * 0.4 + i as f32 * 22.0);
            canvas.line(&everywhere, (x, y), (x + 26.0, y + 60.0), 9.0, BLACK);
        }
    }
}

// --- irregular pages ----------------------------------------------------------------------------

fn irregular_page(rng: &mut Rng, index: u64) -> LabelledPage {
    const KINDS: [&str; 12] = [
        "full-bleed-splash",
        "framed-splash",
        "diagonal",
        "borderless",
        "bleed-panels",
        "overlapping",
        "four-panel-strips",
        "text-only",
        "pinwheel",
        "open-panels",
        "staggered-columns",
        "insets-on-splash",
    ];
    let kind = KINDS[index as usize % KINDS.len()];
    let rtl = kind == "four-panel-strips" || rng.chance(0.5);
    let style = Style { colour: !rtl && rng.chance(0.7), paper: WHITE };
    let page = Box2::new(0.0, 0.0, W as f32, H as f32);
    let area = margins(rng);
    let line = rng.range(3.0, 6.0);
    let g = rng.range(14.0, 28.0);
    let mut canvas = Canvas::new(W, H, WHITE);
    let mut panels: Vec<Panel> = Vec::new();
    // Mirror a left-to-right box for right-to-left pages, so one description serves both.
    let place = |b: Box2| if rtl { Box2::new(W as f32 - b.right(), b.y, b.w, b.h) } else { b };

    match kind {
        "full-bleed-splash" => {
            panels.push(Panel::new(page, 0.0));
            draw_panels(&mut canvas, rng, &style, &panels);
        }
        "framed-splash" => {
            panels.push(Panel::new(area, line));
            draw_panels(&mut canvas, rng, &style, &panels);
        }
        "diagonal" => {
            let rows = rng.int(2, 3) as usize;
            let slant = rng.range(50.0, 150.0) * if rng.chance(0.5) { 1.0 } else { -1.0 };
            let step = area.h / rows as f32;
            for r in 0..rows {
                let (l, t) = (area.x, area.y + r as f32 * step);
                let up = if r == 0 { 0.0 } else { slant };
                let down = if r + 1 == rows { 0.0 } else { slant };
                let bottom = t + step - if r + 1 == rows { 0.0 } else { g };
                panels.push(Panel {
                    shape: Quad([(l, t), (area.right(), t + up), (area.right(), bottom + down), (l, bottom)]),
                    outline: line,
                    inset_border: None,
                });
            }
            draw_panels(&mut canvas, rng, &style, &panels);
        }
        "borderless" => {
            for b in grid_layout(rng, area, rtl, 60.0, 60.0) {
                figure(&mut canvas, rng, &style, b.grow(-20.0));
                panels.push(Panel::new(b, 0.0));
            }
        }
        "bleed-panels" => {
            // Clear gutters, but the outer panels run off the paper.
            let boxes = grid_layout(rng, page.grow(12.0), rtl, g, g);
            panels.extend(boxes.into_iter().map(|b| Panel::new(b, line)));
            draw_panels(&mut canvas, rng, &style, &panels);
            for p in &mut panels {
                let b = p.shape.bounds();
                let (x, y) = (b.x.max(0.0), b.y.max(0.0));
                p.shape = Box2::new(x, y, b.right().min(W as f32) - x, b.bottom().min(H as f32) - y).into();
            }
        }
        "overlapping" => {
            for (x, y, w, h) in [(0.0, 0.0, 0.62, 0.4), (0.45, 0.25, 0.55, 0.38), (0.05, 0.55, 0.6, 0.45)] {
                let b = Box2::new(area.x + x * area.w, area.y + y * area.h, w * area.w, h * area.h);
                panels.push(Panel { inset_border: Some(8.0), ..Panel::new(place(b), line) });
            }
            draw_panels(&mut canvas, rng, &style, &panels);
        }
        "four-panel-strips" => {
            let middle = g * rng.range(1.8, 3.0);
            let cols = split_even(area.x, area.w, 2, middle);
            for &(x, w) in cols.iter().rev() {
                for (y, h) in split_even(area.y, area.h, 4, g) {
                    panels.push(Panel::new(Box2::new(x, y, w, h), line));
                }
            }
            draw_panels(&mut canvas, rng, &style, &panels);
        }
        "text-only" => {
            canvas.lettering(Box2::new(area.x + 80.0, area.y + 60.0, area.w - 160.0, 90.0), 60.0, rng);
            for (y, h) in split(rng, area.y + 260.0, area.h - 360.0, 4, 70.0) {
                canvas.lettering(Box2::new(area.x + 60.0, y, area.w - 120.0, h), 24.0, rng);
            }
        }
        "pinwheel" => {
            let (a, b) = (rng.range(0.28, 0.4), rng.range(0.6, 0.72));
            let (ax, bx, ay, by) = (a * area.w, b * area.w, a * area.h, b * area.h);
            let boxes = [
                Box2::new(0.0, 0.0, bx, ay),
                Box2::new(bx + g, 0.0, area.w - bx - g, by),
                Box2::new(0.0, ay + g, ax, area.h - ay - g),
                Box2::new(ax + g, ay + g, bx - ax - g, by - ay - g),
                Box2::new(ax + g, by + g, area.w - ax - g, area.h - by - g),
            ];
            panels.extend(boxes.map(|b| Panel::new(place(Box2::new(b.x + area.x, b.y + area.y, b.w, b.h)), line)));
            draw_panels(&mut canvas, rng, &style, &panels);
        }
        "open-panels" => {
            for (i, b) in grid_layout(rng, area, rtl, g, g).into_iter().enumerate() {
                if i % 2 == 0 {
                    figure(&mut canvas, rng, &style, b.grow(-10.0));
                    panels.push(Panel::new(b, 0.0));
                } else {
                    let p = Panel::new(b, line);
                    draw_panels(&mut canvas, rng, &style, std::slice::from_ref(&p));
                    panels.push(p);
                }
            }
        }
        "staggered-columns" => {
            let cols = split(rng, area.x, area.w, 2, g);
            let shift = rng.range(0.04, 0.2);
            for (i, &(x, w)) in cols.iter().enumerate() {
                let cut = area.h * (0.5 + if i == 0 { -shift } else { shift } / 2.0);
                for (y, h) in [(0.0, cut - g / 2.0), (cut + g / 2.0, area.h - cut - g / 2.0)] {
                    panels.push(Panel::new(place(Box2::new(x, area.y + y, w, h)), line));
                }
            }
            draw_panels(&mut canvas, rng, &style, &panels);
        }
        "insets-on-splash" => {
            panels.push(Panel::new(page, 0.0));
            for i in 0..rng.int(2, 3) {
                let b = Box2::new(60.0 + rng.range(0.0, 500.0), 80.0 + i as f32 * 560.0, 460.0, 380.0);
                panels.push(Panel { inset_border: Some(10.0), ..Panel::new(place(b), line) });
            }
            draw_panels(&mut canvas, rng, &style, &panels);
        }
        other => unreachable!("unknown kind {other}"),
    }
    if kind == "text-only" {
        panels.clear();
    }
    let direction = if rtl { ReadingDirection::Rtl } else { ReadingDirection::Ltr };
    finish(rng, canvas, Class::Irregular, kind, direction, &style, &panels, index)
}

fn split_even(from: f32, length: f32, parts: usize, gutter: f32) -> Vec<(f32, f32)> {
    let size = (length - gutter * (parts - 1) as f32) / parts as f32;
    (0..parts).map(|i| (from + i as f32 * (size + gutter), size)).collect()
}

// --- art ----------------------------------------------------------------------------------------

fn any_colour(rng: &mut Rng, style: &Style) -> Colour {
    if style.colour { std::array::from_fn(|_| rng.int(20, 240) as u8) } else { grey(rng.int(0, 235)) }
}

fn draw_panels(canvas: &mut Canvas, rng: &mut Rng, style: &Style, panels: &[Panel]) {
    for p in panels {
        if let Some(border) = p.inset_border {
            canvas.rect(p.shape.bounds().grow(border), style.paper);
        }
        draw_art(canvas, rng, style, p);
        if p.outline > 0.0 {
            // On black paper the outline itself has to be white to be seen.
            canvas.frame(&p.shape, p.outline, if style.paper == BLACK { WHITE } else { BLACK });
        }
    }
}

fn draw_art(canvas: &mut Canvas, rng: &mut Rng, style: &Style, p: &Panel) {
    let (clip, b) = (&p.shape, p.shape.bounds());
    // Panels without an outline need a background the eye can tell from paper.
    let bare = p.outline == 0.0;
    match rng.int(if bare { 2 } else { 0 }, 5) {
        0 | 1 => canvas.quad(clip, WHITE),
        2 | 3 => {
            let limit = if bare { 200 } else { 240 };
            let tone = |rng: &mut Rng| any_colour(rng, style).map(|v| v.min(limit));
            let (from, to) = (tone(rng), tone(rng));
            canvas.gradient(clip, from, to);
        }
        4 if !bare => {
            canvas.quad(clip, WHITE);
            let pitch = rng.range(6.0, 11.0);
            canvas.halftone(clip, b, pitch, pitch * rng.range(0.2, 0.36), grey(rng.int(0, 60)));
        }
        _ => canvas.quad(clip, if style.colour { [24, 28, 60] } else { grey(rng.int(0, 40)) }),
    }
    for _ in 0..rng.int(2, 6) {
        let (w, h) = (b.w * rng.range(0.1, 0.55), b.h * rng.range(0.1, 0.55));
        let at = Box2::new(b.x + rng.range(-0.1, 0.8) * b.w, b.y + rng.range(-0.1, 0.8) * b.h, w, h);
        let c = any_colour(rng, style);
        canvas.ellipse(clip, at, c, if rng.chance(0.7) { 3.0 } else { 0.0 });
    }
    for _ in 0..rng.int(2, 14) {
        let mut point = || (b.x + rng.unit() * b.w, b.y + rng.unit() * b.h);
        let (from, to) = (point(), point());
        canvas.line(clip, from, to, rng.range(1.5, 6.0), any_colour(rng, style));
    }
    if style.colour && rng.chance(0.35) && b.w > 240.0 {
        let caption = Box2::new(b.x + 8.0, b.y + 8.0, b.w * 0.5, 54.0);
        canvas.rect(caption, [250, 240, 170]);
        canvas.frame(&caption.into(), 3.0, BLACK);
        canvas.lettering(caption.grow(-12.0), 15.0, rng);
    }
    if rng.chance(0.6) && b.w > 170.0 && b.h > 170.0 {
        let (w, h) = (rng.range(110.0, 220.0).min(b.w * 0.6), rng.range(90.0, 200.0).min(b.h * 0.6));
        let x = rng.range(b.x + 20.0, b.right() - w - 20.0);
        let y = rng.range(b.y + 20.0, b.bottom() - h - 20.0);
        canvas.balloon(Box2::new(x, y, w, h), rng);
    }
}

/// A character with no frame round it.
fn figure(canvas: &mut Canvas, rng: &mut Rng, style: &Style, b: Box2) {
    let clip: Quad = b.into();
    let head = b.w.min(b.h) * 0.3;
    let cx = b.x + b.w * rng.range(0.35, 0.65);
    canvas.ellipse(&clip, Box2::new(cx - head / 2.0, b.y, head, head * 1.2), any_colour(rng, style), 4.0);
    canvas.ellipse(
        &clip,
        Box2::new(cx - head * 0.7, b.y + head * 1.1, head * 1.4, b.h - head * 1.1),
        any_colour(rng, style),
        4.0,
    );
    for side in [-1.0, 1.0] {
        let hand = (cx + side * b.w * rng.range(0.25, 0.45), b.y + b.h * rng.range(0.4, 0.9));
        canvas.line(&clip, (cx, b.y + head * 1.5), hand, 14.0, BLACK);
    }
}

// --- scanning -----------------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn finish(
    rng: &mut Rng,
    mut canvas: Canvas,
    class: Class,
    kind: &'static str,
    direction: ReadingDirection,
    style: &Style,
    panels: &[Panel],
    index: u64,
) -> LabelledPage {
    let angle = if rng.chance(0.2) { rng.range(-0.5, 0.5f32).to_radians() } else { 0.0 };
    if angle != 0.0 {
        canvas.rotate(angle, style.paper);
    }
    let ink = ink_bounds(&canvas, style.paper);
    let panels = panels.iter().map(|p| rotated_bounds(&p.shape, angle)).collect();

    if rng.chance(0.3) {
        for _ in 0..rng.int(5, 40) {
            canvas.rect(Box2::new(rng.range(0.0, W as f32), rng.range(0.0, H as f32), 1.0, 1.0), grey(110));
        }
    }
    let shadow = (class != Class::Irregular && rng.chance(0.06)).then(|| rng.range(10.0, 24.0));
    let tint: Colour = if rng.chance(0.2) { [246, 236, 208] } else { [rng.int(246, 255) as u8; 3] };
    let noise = rng.range(1.0, 5.0);
    for (x, _, px) in canvas.img.enumerate_pixels_mut() {
        let grain = (rng.unit() + rng.unit() + rng.unit() - 1.5) * 2.0 * noise;
        let shade = shadow.map_or(1.0, |width| 1.0 - 0.7 * (1.0 - x as f32 / width).max(0.0));
        // Ink is never perfectly black on paper, which also keeps the noise from clipping.
        px.0 = std::array::from_fn(|c| {
            ((12.0 + px.0[c] as f32 * 243.0 / 255.0) * tint[c] as f32 / 255.0 * shade + grain).clamp(0.0, 255.0) as u8
        });
    }

    let mut bytes = Vec::new();
    let (raw, format) = if !style.colour && tint[0] == tint[2] {
        (canvas.img.pixels().map(|p| p.0[0]).collect(), image::ExtendedColorType::L8)
    } else {
        (canvas.img.into_raw(), image::ExtendedColorType::Rgb8)
    };
    let png = index % 12 == 11;
    if png {
        PngEncoder::new(Cursor::new(&mut bytes)).write_image(&raw, W, H, format).expect("encode png");
    } else {
        let quality = rng.int(72, 92) as u8;
        JpegEncoder::new_with_quality(&mut bytes, quality).write_image(&raw, W, H, format).expect("encode jpeg");
    }
    LabelledPage {
        kind,
        direction,
        is_greyscale: !style.colour || kind == "text-only",
        panels,
        ink,
        bytes,
        extension: if png { "png" } else { "jpg" },
    }
}

fn rotated_bounds(q: &Quad, angle: f32) -> Box2 {
    let (sin, cos) = angle.sin_cos();
    let (cx, cy) = (W as f32 / 2.0, H as f32 / 2.0);
    Quad(q.0.map(|(x, y)| {
        let (dx, dy) = (x - cx, y - cy);
        (cx + dx * cos - dy * sin, cy + dx * sin + dy * cos)
    }))
    .bounds()
}

fn ink_bounds(canvas: &Canvas, paper: Colour) -> Option<Box2> {
    let (mut x0, mut y0, mut x1, mut y1) = (W, H, 0, 0);
    for (x, y, px) in canvas.img.enumerate_pixels() {
        if (0..3).any(|c| px.0[c].abs_diff(paper[c]) > 24) {
            (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x + 1), y1.max(y + 1));
        }
    }
    (x0 < x1).then(|| Box2::new(x0 as f32, y0 as f32, (x1 - x0) as f32, (y1 - y0) as f32))
}
