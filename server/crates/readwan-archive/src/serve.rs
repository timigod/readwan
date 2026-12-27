//! Reads one page out of an archive without touching the rest of it.

use std::{
    fs::File,
    io::{self, BufReader, Read, Seek, SeekFrom, Take},
    path::Path,
};

use flate2::read::DeflateDecoder;

use crate::{
    ArchiveError,
    zip_index::{CompressionMethod, FileStamp},
};

/// Where a page's bytes are and what they must decode to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PageLocation {
    pub data_offset: u64,
    pub compressed_length: u64,
    pub decoded_length: u64,
    pub method: CompressionMethod,
    pub crc32: u32,
}

enum Source {
    Stored(Take<File>),
    Deflated(DeflateDecoder<BufReader<Take<File>>>),
}

/// Yields exactly the promised number of bytes, or an error. Whole pages are checksummed.
pub struct PageReader {
    source: Source,
    remaining: u64,
    checksum: Option<(crc32fast::Hasher, u32)>,
}

impl PageReader {
    pub fn open(path: &Path, stamp: FileStamp, at: &PageLocation) -> Result<Self, ArchiveError> {
        let input = open_at(path, stamp, at.data_offset, at.compressed_length)?;
        let source = match at.method {
            CompressionMethod::Stored => Source::Stored(input),
            CompressionMethod::Deflated => {
                Source::Deflated(DeflateDecoder::new(BufReader::with_capacity(32 << 10, input)))
            }
        };
        let checksum = Some((crc32fast::Hasher::new(), at.crc32));
        Ok(Self { source, remaining: at.decoded_length, checksum })
    }

    /// Part of a stored page. `None` for deflated pages, which have no byte-addressable form,
    /// and for ranges outside the page.
    pub fn open_range(
        path: &Path,
        stamp: FileStamp,
        at: &PageLocation,
        start: u64,
        length: u64,
    ) -> Result<Option<Self>, ArchiveError> {
        let inside = start.checked_add(length).is_some_and(|end| end <= at.decoded_length);
        if at.method != CompressionMethod::Stored || !inside {
            return Ok(None);
        }
        let input = open_at(path, stamp, at.data_offset + start, length)?;
        Ok(Some(Self { source: Source::Stored(input), remaining: length, checksum: None }))
    }

    /// Bytes still to come.
    pub fn remaining(&self) -> u64 {
        self.remaining
    }
}

fn open_at(path: &Path, stamp: FileStamp, offset: u64, length: u64) -> Result<Take<File>, ArchiveError> {
    let mut file = File::open(path)?;
    if FileStamp::of(&file)? != stamp {
        return Err(ArchiveError::FileChanged);
    }
    file.seek(SeekFrom::Start(offset))?;
    Ok(file.take(length))
}

impl Read for PageReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.remaining == 0 || buf.is_empty() {
            return Ok(0);
        }
        // Never ask the decoder for more than was promised, whatever the stream contains.
        let want = buf.len().min(usize::try_from(self.remaining).unwrap_or(usize::MAX));
        let buf = &mut buf[..want];
        let n = match &mut self.source {
            Source::Stored(r) => r.read(buf)?,
            Source::Deflated(r) => r.read(buf)?,
        };
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "page ended early"));
        }
        self.remaining -= n as u64;
        if let Some((hasher, expected)) = &mut self.checksum {
            hasher.update(&buf[..n]);
            if self.remaining == 0 && hasher.clone().finalize() != *expected {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "page checksum mismatch"));
            }
        }
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{index_zip, test_support::ZipBuilder};

    fn body() -> Vec<u8> {
        (0..200_000u32).map(|i| (i / 7 % 251) as u8).collect()
    }

    #[test]
    fn both_methods_return_the_original_bytes() {
        let body = body();
        let path = ZipBuilder::new().stored("1.png", &body).deflated("2.png", &body).write();
        let index = index_zip(&path, &Default::default()).unwrap();
        for page in &index.pages {
            let mut out = Vec::new();
            PageReader::open(&path, index.stamp, &page.location).unwrap().read_to_end(&mut out).unwrap();
            assert!(out == body, "{}", page.name);
        }
        let mut out = Vec::new();
        let [stored, deflated] = [index.pages[0].location, index.pages[1].location];
        let range = |at, start, len| PageReader::open_range(&path, index.stamp, at, start, len).unwrap();
        range(&stored, 1000, 50).unwrap().read_to_end(&mut out).unwrap();
        assert_eq!(out, body[1000..1050]);
        assert!(range(&stored, 199_999, 2).is_none());
        assert!(range(&stored, u64::MAX, 2).is_none());
        assert!(range(&deflated, 0, 10).is_none());
    }

    #[test]
    fn lying_entries_fail_instead_of_running_on() {
        let body = body();
        let path = ZipBuilder::new().deflated("1.png", &body).write();
        let index = index_zip(&path, &Default::default()).unwrap();
        let at = index.pages[0].location;
        let read = |at: PageLocation| {
            let mut out = Vec::new();
            let result = PageReader::open(&path, index.stamp, &at).unwrap().read_to_end(&mut out);
            (result.map_err(|e| e.kind()), out.len())
        };
        // More data than declared: stops at the declared length and fails the checksum.
        let (result, len) = read(PageLocation { decoded_length: 1000, ..at });
        assert_eq!(result, Err(io::ErrorKind::InvalidData));
        assert!(len <= 1000);
        // Less data than declared.
        let (result, _) = read(PageLocation { decoded_length: 200_001, ..at });
        assert_eq!(result, Err(io::ErrorKind::UnexpectedEof));
        let (result, _) = read(PageLocation { crc32: at.crc32 ^ 1, ..at });
        assert_eq!(result, Err(io::ErrorKind::InvalidData));
    }

    #[test]
    fn a_replaced_file_is_not_served() {
        let path = ZipBuilder::new().stored("1.png", &body()).write();
        let index = index_zip(&path, &Default::default()).unwrap();
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.push(0);
        std::fs::write(&path, bytes).unwrap();
        let result = PageReader::open(&path, index.stamp, &index.pages[0].location);
        assert!(matches!(result, Err(ArchiveError::FileChanged)));
    }
}
