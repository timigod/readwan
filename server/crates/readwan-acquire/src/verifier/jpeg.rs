//! JPEG decoders can fill missing blocks with grey, even when a scan ends
//! early at a real EOI. Count the encoded blocks before accepting the pixels.
//! See ITU-T T.81, annexes B (markers), F and G (Huffman scans).
use super::Failure;

pub(super) fn check(data: &[u8], width: u64, height: u64) -> Result<(), Failure> {
    let size = (
        u16::try_from(width).map_err(|_| Failure::Pdf)?,
        u16::try_from(height).map_err(|_| Failure::Pdf)?,
    );
    complete(data, size).ok_or(Failure::Pdf)?;
    let mut reader =
        image::ImageReader::with_format(std::io::Cursor::new(data), image::ImageFormat::Jpeg);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(u32::from(size.0));
    limits.max_image_height = Some(u32::from(size.1));
    limits.max_alloc = Some(readwan_archive::page_image::MAX_ANALYSED_PIXELS * 4);
    reader.limits(limits);
    reader.decode().map_err(|_| Failure::Pdf)?;
    Ok(())
}

fn word(bytes: &mut &[u8]) -> Option<u16> {
    Some(u16::from_be_bytes(bytes.split_off(..2)?.try_into().ok()?))
}

fn marker(bytes: &mut &[u8]) -> Option<u8> {
    if *bytes.split_off_first()? != 0xff {
        return None;
    }
    while bytes.first() == Some(&0xff) {
        bytes.split_off_first()?;
    }
    bytes.split_off_first().copied()
}

#[derive(Default)]
struct Table<'a> {
    counts: &'a [u8],
    symbols: &'a [u8],
}

#[derive(Default)]
struct Bits {
    buffer: usize,
    left: u8,
}

impl Bits {
    fn take(&mut self, data: &mut &[u8], n: u8) -> Option<usize> {
        while self.left < n {
            let byte = *data.split_off_first()?;
            if byte == 0xff && *data.split_off_first()? != 0 {
                return None;
            }
            self.buffer = (self.buffer << 8) | usize::from(byte);
            self.left += 8;
        }
        self.left -= n;
        Some((self.buffer >> self.left) & ((1 << n) - 1))
    }

    fn symbol(&mut self, data: &mut &[u8], table: &Table<'_>) -> Option<u8> {
        let (mut code, mut offset) = (0, 0);
        for &count in table.counts {
            code = code * 2 + self.take(data, 1)?;
            if code < usize::from(count) {
                return table.symbols.get(offset + code).copied();
            }
            code -= usize::from(count);
            offset += usize::from(count);
        }
        None
    }

    fn align(&mut self) -> Option<()> {
        let mask = (1 << self.left) - 1;
        self.left = 0;
        (self.buffer & mask == mask).then_some(())
    }
}

struct Component {
    id: u8,
    h: usize,
    v: usize,
    dc_seen: bool,
    // Progressive refinement consumes a bit for each nonzero coefficient.
    nonzero: Vec<u64>,
}

#[derive(Default)]
struct Frame<'a> {
    components: Vec<Component>,
    dc: [Table<'a>; 4],
    ac: [Table<'a>; 4],
    progressive: bool,
    restart: usize,
}

fn complete(mut data: &[u8], size: (u16, u16)) -> Option<()> {
    if word(&mut data)? != 0xffd8 {
        return None;
    }
    let mut frame = Frame::default();
    let mut scans = 0;
    loop {
        let tag = marker(&mut data)?;
        if tag == 0xd9 {
            return (scans > 0
                && frame.components.iter().all(|c| c.dc_seen)
                && data.iter().all(|b| b.is_ascii_whitespace() || *b == 0))
            .then_some(());
        }
        let length = usize::from(word(&mut data)?).checked_sub(2)?;
        let mut part = data.split_off(..length)?;
        match tag {
            0xc0..=0xc2 if frame.components.is_empty() => {
                frame.progressive = tag == 0xc2;
                if *part.split_off_first()? != 8
                    || word(&mut part)? != size.1
                    || word(&mut part)? != size.0
                {
                    return None;
                }
                let count = *part.split_off_first()?;
                if !(1..=4).contains(&count) || part.len() != 3 * usize::from(count) {
                    return None;
                }
                for &[id, sampling, _] in part.as_chunks::<3>().0 {
                    let (h, v) = (usize::from(sampling >> 4), usize::from(sampling & 15));
                    if !(1..=4).contains(&h)
                        || !(1..=4).contains(&v)
                        || frame.components.iter().any(|c| c.id == id)
                    {
                        return None;
                    }
                    frame.components.push(Component {
                        id,
                        h,
                        v,
                        dc_seen: false,
                        nonzero: vec![],
                    });
                }
            }
            0xc4 => {
                while !part.is_empty() {
                    let id = *part.split_off_first()?;
                    let tables = match id >> 4 {
                        0 => &mut frame.dc,
                        1 => &mut frame.ac,
                        _ => return None,
                    };
                    let counts = part.split_off(..16)?;
                    let n = counts.iter().map(|&x| usize::from(x)).sum::<usize>();
                    if !(1..=256).contains(&n) {
                        return None;
                    }
                    *tables.get_mut(usize::from(id & 15))? = Table {
                        counts,
                        symbols: part.split_off(..n)?,
                    };
                }
            }
            0xdd if length == 2 => frame.restart = usize::from(word(&mut part)?),
            0xda if scans < 100 => {
                frame.scan(part, &mut data, size)?;
                scans += 1;
            }
            0xdb | 0xe0..=0xef | 0xfe => (),
            _ => return None,
        }
    }
}

impl Frame<'_> {
    fn scan(&mut self, mut header: &[u8], data: &mut &[u8], size: (u16, u16)) -> Option<()> {
        let count = usize::from(*header.split_off_first()?);
        if count == 0 || count > self.components.len() || header.len() != count * 2 + 3 {
            return None;
        }
        let selectors = header.split_off(..count * 2)?;
        let [start, end, approx] = *header.first_chunk::<3>()?;
        let refine = approx >> 4 != 0;
        if start > end
            || end > 63
            || (!self.progressive && [start, end, approx] != [0, 63, 0])
            || (self.progressive && if start == 0 { end != 0 } else { count != 1 })
        {
            return None;
        }
        let mut x = usize::from(size.0);
        let mut y = usize::from(size.1);
        let mut blocks = vec![];
        for &[id, tables] in selectors.as_chunks::<2>().0 {
            let i = self.components.iter().position(|c| c.id == id)?;
            let c = &mut self.components[i];
            if (start != 0 || refine) && !c.dc_seen {
                return None;
            }
            c.dc_seen = true;
            let repeats = if count == 1 {
                x *= c.h;
                y *= c.v;
                1
            } else {
                c.h * c.v
            };
            let dc = self.dc.get(usize::from(tables >> 4))?;
            let ac = self.ac.get(usize::from(tables & 15))?;
            blocks.extend(std::iter::repeat_n((i, dc, ac), repeats));
        }
        let units = x.div_ceil(8 * self.components.iter().map(|c| c.h).max()?)
            * y.div_ceil(8 * self.components.iter().map(|c| c.v).max()?);
        let mut bits = Bits::default();
        let mut run = 0;
        for unit in 0..units {
            if unit != 0 && self.restart != 0 && unit.is_multiple_of(self.restart) {
                bits.align()?;
                if run != 0 || marker(data)? != 0xd0 + ((unit / self.restart - 1) % 8) as u8 {
                    return None;
                }
            }
            for &(i, dc, ac) in &blocks {
                if start == 0 {
                    let n = if refine { 1 } else { bits.symbol(data, dc)? };
                    if n > 11 {
                        return None;
                    }
                    bits.take(data, n)?;
                }
                if end == 0 {
                    continue;
                }
                let mut scratch = 0;
                let nonzero = if self.progressive {
                    let map = &mut self.components[i].nonzero;
                    if map.is_empty() {
                        map.resize(units, 0);
                    }
                    map.get_mut(unit)?
                } else {
                    &mut scratch
                };
                let band = start.max(1)..=end;
                read_ac(&mut bits, data, ac, band, refine, nonzero, &mut run)?;
                if !self.progressive && run != 0 {
                    return None;
                }
            }
        }
        bits.align()?;
        (run == 0).then_some(())
    }
}

// F.2.2.2 and G.1.2.2. The high nibble counts skipped zero coefficients,
// the low nibble counts magnitude bits. A progressive end-of-band run may
// cover several blocks, each still carrying correction bits.
fn read_ac(
    bits: &mut Bits,
    data: &mut &[u8],
    table: &Table<'_>,
    band: std::ops::RangeInclusive<u8>,
    refine: bool,
    nonzero: &mut u64,
    run: &mut usize,
) -> Option<()> {
    let mut positions = band.peekable();
    while positions.peek().is_some() && *run == 0 {
        let symbol = bits.symbol(data, table)?;
        let mut zeros = symbol >> 4;
        let n = symbol & 15;
        if n == 0 && zeros < 15 {
            *run = (1 << zeros) + bits.take(data, zeros)?;
            break;
        }
        if n > 10 || (refine && n > 1) {
            return None;
        }
        bits.take(data, n)?;
        // A zero size with run length 15 skips sixteen zeros.
        loop {
            let mask = 1 << positions.next()?;
            if refine && *nonzero & mask != 0 {
                bits.take(data, 1)?;
            } else if zeros > 0 {
                zeros -= 1;
            } else {
                if n != 0 {
                    *nonzero |= mask;
                }
                break;
            }
        }
    }
    if *run > 0 {
        *run -= 1;
        if refine {
            for k in positions {
                if *nonzero & (1 << k) != 0 {
                    bits.take(data, 1)?;
                }
            }
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn end_markers_in_metadata_or_after_partial_blocks_do_not_finish_a_scan() {
        let mut jpeg = vec![];
        image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
            .encode_image(&image::GrayImage::from_fn(51, 37, |x, y| {
                image::Luma([(x * y) as u8])
            }))
            .unwrap();
        jpeg.splice(2..2, [0xff, 0xfe, 0, 4, 0xff, 0xd9]);
        assert!(check(&jpeg, 51, 37).is_ok());
        assert!(check(&jpeg, 51, 38).is_err());
        assert!(check(&jpeg[..jpeg.len() - 2], 51, 37).is_err());
        for cut in 2..jpeg.len() - 2 {
            let mut short = jpeg[..cut].to_vec();
            short.extend([0xff, 0xd9]);
            assert!(complete(&short, (51, 37)).is_none(), "cut at {cut}");
        }
    }
}
