use std::{
    io::{Cursor, Write},
    path::{Path, PathBuf},
};

use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

/// A file in its own temporary directory, removed when this is dropped.
pub struct TempFile {
    path: PathBuf,
    _dir: tempfile::TempDir,
}

impl std::ops::Deref for TempFile {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.path
    }
}

impl AsRef<Path> for TempFile {
    fn as_ref(&self) -> &Path {
        &self.path
    }
}

pub fn temp_path(name: &str) -> TempFile {
    let dir = tempfile::tempdir().unwrap();
    TempFile { path: dir.path().join(name), _dir: dir }
}

pub struct ZipBuilder(ZipWriter<Cursor<Vec<u8>>>);

impl ZipBuilder {
    pub fn new() -> Self {
        Self(ZipWriter::new(Cursor::new(Vec::new())))
    }
    fn add(mut self, name: &str, data: &[u8], method: CompressionMethod) -> Self {
        self.0.start_file(name, SimpleFileOptions::default().compression_method(method)).unwrap();
        self.0.write_all(data).unwrap();
        self
    }
    pub fn stored(self, name: &str, data: &[u8]) -> Self {
        self.add(name, data, CompressionMethod::Stored)
    }
    pub fn deflated(self, name: &str, data: &[u8]) -> Self {
        self.add(name, data, CompressionMethod::Deflated)
    }
    pub fn write(self) -> TempFile {
        let path = temp_path("book.cbz");
        std::fs::write(&path, self.0.finish().unwrap().into_inner()).unwrap();
        path
    }
}

pub fn encode_png(image: image::DynamicImage) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, image::ImageFormat::Png).unwrap();
    out.into_inner()
}

pub fn png_page(w: u32, h: u32) -> Vec<u8> {
    encode_png(image::GrayImage::from_fn(w, h, |x, y| image::Luma([(x * 7 + y * 3) as u8])).into())
}
