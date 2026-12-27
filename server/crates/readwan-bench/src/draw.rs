//! Just enough drawing to make pages that behave like scanned comics.

use image::{Rgb, RgbImage};

use crate::rng::Rng;

pub type Colour = [u8; 3];
pub const WHITE: Colour = [255; 3];
pub const BLACK: Colour = [0; 3];

pub fn grey(v: i32) -> Colour {
    [v.clamp(0, 255) as u8; 3]
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Box2 {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Box2 {
    pub fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self { x, y, w, h }
    }
    pub fn right(&self) -> f32 {
        self.x + self.w
    }
    pub fn bottom(&self) -> f32 {
        self.y + self.h
    }
    pub fn grow(&self, d: f32) -> Self {
        Self::new(self.x - d, self.y - d, self.w + 2.0 * d, self.h + 2.0 * d)
    }
    pub fn corners(&self) -> [(f32, f32); 4] {
        [(self.x, self.y), (self.right(), self.y), (self.right(), self.bottom()), (self.x, self.bottom())]
    }
}

/// Convex quadrilateral, clockwise. A rectangle is the common case.
#[derive(Debug, Clone, Copy)]
pub struct Quad(pub [(f32, f32); 4]);

impl Quad {
    fn edges(&self) -> Edges {
        Edges(std::array::from_fn(|i| {
            let ((ax, ay), (bx, by)) = (self.0[i], self.0[(i + 1) % 4]);
            let (dx, dy) = (bx - ax, by - ay);
            let len = dx.hypot(dy).max(1e-6);
            (-dy / len, dx / len, (dy * ax - dx * ay) / len)
        }))
    }
    pub fn bounds(&self) -> Box2 {
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for (x, y) in self.0 {
            (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
        }
        Box2::new(x0, y0, x1 - x0, y1 - y0)
    }
}

/// Unit edge normals, worked out once per shape rather than once per pixel.
struct Edges([(f32, f32, f32); 4]);

impl Edges {
    /// Distance inside the nearest edge; negative outside.
    fn depth(&self, x: f32, y: f32) -> f32 {
        self.0.iter().map(|(nx, ny, c)| nx * x + ny * y + c).fold(f32::MAX, f32::min)
    }
}

impl From<Box2> for Quad {
    fn from(b: Box2) -> Self {
        Self(b.corners())
    }
}

pub struct Canvas {
    pub img: RgbImage,
}

impl Canvas {
    pub fn new(w: u32, h: u32, paper: Colour) -> Self {
        Self { img: RgbImage::from_pixel(w, h, Rgb(paper)) }
    }

    fn paint(&mut self, area: Box2, mut at: impl FnMut(f32, f32) -> Option<Colour>) {
        let (w, h) = self.img.dimensions();
        let clamp = |v: f32, max: u32| v.clamp(0.0, max as f32) as u32;
        for y in clamp(area.y.floor(), h)..clamp(area.bottom().ceil(), h) {
            for x in clamp(area.x.floor(), w)..clamp(area.right().ceil(), w) {
                if let Some(c) = at(x as f32 + 0.5, y as f32 + 0.5) {
                    self.img.put_pixel(x, y, Rgb(c));
                }
            }
        }
    }

    pub fn quad(&mut self, q: &Quad, c: Colour) {
        let edges = q.edges();
        self.paint(q.bounds(), |x, y| (edges.depth(x, y) >= 0.0).then_some(c));
    }

    pub fn rect(&mut self, b: Box2, c: Colour) {
        self.quad(&b.into(), c);
    }

    /// Outline drawn just inside the edge.
    pub fn frame(&mut self, q: &Quad, thickness: f32, c: Colour) {
        let edges = q.edges();
        self.paint(q.bounds(), |x, y| (0.0..thickness).contains(&edges.depth(x, y)).then_some(c));
    }

    pub fn ellipse(&mut self, clip: &Quad, b: Box2, fill: Colour, outline: f32) {
        let clip = clip.edges();
        let (rx, ry) = (b.w / 2.0, b.h / 2.0);
        let (cx, cy) = (b.x + rx, b.y + ry);
        let r = |x: f32, y: f32, o: f32| ((x - cx) / (rx - o)).powi(2) + ((y - cy) / (ry - o)).powi(2);
        self.paint(b, |x, y| {
            if clip.depth(x, y) < 0.0 || r(x, y, 0.0) > 1.0 {
                None
            } else if outline > 0.0 && r(x, y, outline) > 1.0 {
                Some(BLACK)
            } else {
                Some(fill)
            }
        });
    }

    pub fn line(&mut self, clip: &Quad, a: (f32, f32), b: (f32, f32), thickness: f32, c: Colour) {
        let clip = clip.edges();
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let len2 = (dx * dx + dy * dy).max(1e-6);
        let area = Quad([a, b, a, b]).bounds().grow(thickness);
        self.paint(area, |x, y| {
            let t = (((x - a.0) * dx + (y - a.1) * dy) / len2).clamp(0.0, 1.0);
            let (ex, ey) = (x - a.0 - t * dx, y - a.1 - t * dy);
            (ex * ex + ey * ey <= thickness * thickness / 4.0 && clip.depth(x, y) >= 0.0).then_some(c)
        });
    }

    /// Screen tone: dots on a 45-degree grid.
    pub fn halftone(&mut self, clip: &Quad, area: Box2, pitch: f32, radius: f32, c: Colour) {
        let clip = clip.edges();
        self.paint(area, |x, y| {
            let (u, v) = ((x + y) / pitch, (x - y) / pitch);
            let (u, v) = (u - u.round(), v - v.round());
            ((u * u + v * v) * pitch * pitch / 2.0 < radius * radius && clip.depth(x, y) >= 0.0).then_some(c)
        });
    }

    pub fn gradient(&mut self, clip: &Quad, from: Colour, to: Colour) {
        let b = clip.bounds();
        let clip = clip.edges();
        self.paint(b, |x, y| {
            let t = ((x - b.x) / b.w * 0.3 + (y - b.y) / b.h * 0.7).clamp(0.0, 1.0);
            let mix = |i: usize| (from[i] as f32 * (1.0 - t) + to[i] as f32 * t) as u8;
            (clip.depth(x, y) >= 0.0).then(|| [mix(0), mix(1), mix(2)])
        });
    }

    /// Rows of word-like marks.
    pub fn lettering(&mut self, area: Box2, size: f32, rng: &mut Rng) {
        let mut y = area.y;
        while y + size <= area.bottom() {
            let mut x = area.x + rng.range(0.0, area.w * 0.15);
            while x < area.right() - size {
                let word = (size * rng.range(1.0, 4.0)).min(area.right() - x);
                let mut cx = x;
                while cx + size * 0.4 <= x + word {
                    self.rect(Box2::new(cx, y, size * 0.13, size * 0.75), BLACK);
                    let bar = y + size * rng.range(0.0, 0.6);
                    self.rect(Box2::new(cx, bar, size * 0.4, size * 0.13), BLACK);
                    cx += size * 0.55;
                }
                x += word + size * 0.6;
            }
            y += size * 1.35;
        }
    }

    pub fn balloon(&mut self, b: Box2, rng: &mut Rng) {
        let everywhere: Quad = Box2::new(-1e4, -1e4, 3e4, 3e4).into();
        self.ellipse(&everywhere, b, WHITE, 3.0);
        let text = Box2::new(b.x + b.w * 0.22, b.y + b.h * 0.25, b.w * 0.56, b.h * 0.5);
        self.lettering(text, (b.h * 0.11).clamp(9.0, 22.0), rng);
    }

    /// Rotate about the centre, as a page laid slightly crooked on a scanner.
    pub fn rotate(&mut self, radians: f32, paper: Colour) {
        let (w, h) = self.img.dimensions();
        let (sin, cos) = radians.sin_cos();
        let (cx, cy) = (w as f32 / 2.0, h as f32 / 2.0);
        let src = self.img.clone();
        for (x, y, px) in self.img.enumerate_pixels_mut() {
            let (dx, dy) = (x as f32 - cx, y as f32 - cy);
            let (sx, sy) = (cx + dx * cos + dy * sin, cy - dx * sin + dy * cos);
            let (x0, y0) = (sx.floor(), sy.floor());
            let (fx, fy) = (sx - x0, sy - y0);
            let get = |ix: f32, iy: f32| {
                let inside = ix >= 0.0 && iy >= 0.0 && ix < w as f32 && iy < h as f32;
                if inside { src.get_pixel(ix as u32, iy as u32).0 } else { paper }
            };
            let [a, b, c, d] = [get(x0, y0), get(x0 + 1.0, y0), get(x0, y0 + 1.0), get(x0 + 1.0, y0 + 1.0)];
            px.0 = std::array::from_fn(|i| {
                let top = a[i] as f32 * (1.0 - fx) + b[i] as f32 * fx;
                let bottom = c[i] as f32 * (1.0 - fx) + d[i] as f32 * fx;
                (top * (1.0 - fy) + bottom * fy).round() as u8
            });
        }
    }
}
