/// Luminance of one opaque pixel, shared by ingest and PDF previews.
pub fn luma_of(r: u8, g: u8, b: u8) -> u8 {
    ((r as u32 * 54 + g as u32 * 183 + b as u32 * 19 + 128) >> 8) as u8
}

/// 8-bit luminance image, row-major with no padding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LumaImage {
    width: u32,
    height: u32,
    data: Vec<u8>,
}

impl LumaImage {
    /// `None` when the buffer does not match the dimensions or the image is empty.
    pub fn new(width: u32, height: u32, data: Vec<u8>) -> Option<Self> {
        let expected = (width as usize).checked_mul(height as usize)?;
        (expected > 0 && data.len() == expected).then_some(Self { width, height, data })
    }

    pub fn width(&self) -> u32 {
        self.width
    }
    pub fn height(&self) -> u32 {
        self.height
    }
    pub fn data(&self) -> &[u8] {
        &self.data
    }
    pub fn row(&self, y: usize) -> &[u8] {
        let w = self.width as usize;
        &self.data[y * w..(y + 1) * w]
    }

    /// Area-average so the longest edge is at most `long_edge`. Never enlarges.
    pub fn shrink_to(&self, long_edge: u32) -> LumaImage {
        let longest = self.width.max(self.height);
        if longest <= long_edge {
            return self.clone();
        }
        let scale = |v: u32| ((v as u64 * long_edge as u64 / longest as u64) as u32).max(1);
        let (nw, nh) = (scale(self.width), scale(self.height));
        // Each source column and row belongs to exactly one output cell.
        let edges = |cells: u32, size: u32| -> Vec<usize> {
            (0..=cells as u64).map(|c| (c * size as u64).div_ceil(cells as u64) as usize).collect()
        };
        let (columns, rows) = (edges(nw, self.width), edges(nh, self.height));
        let mut out = Vec::with_capacity(nw as usize * nh as usize);
        let mut sums = vec![0u32; self.width as usize];
        for band in rows.windows(2) {
            sums.fill(0);
            for y in band[0]..band[1] {
                sums.iter_mut().zip(self.row(y)).for_each(|(s, &v)| *s += v as u32);
            }
            let lines = band[1] - band[0];
            out.extend(columns.windows(2).map(|c| {
                (sums[c[0]..c[1]].iter().sum::<u32>() / ((c[1] - c[0]) * lines) as u32) as u8
            }));
        }
        LumaImage { width: nw, height: nh, data: out }
    }
}
