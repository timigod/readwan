//! Lossless conversion of RAR4/RAR5 comic archives (.cbr) into stored ZIP archives (.cbz).
//! Uses safe, dependency-free Rust (`rar-reader`) with strict memory, size, entry and ratio limits.

use super::Failure;
use rar_reader::{Archive, EntryKind, Error as RarError, Limits, Unsupported};
use std::{
    fs::File,
    io::{BufWriter, Read, Write},
    path::Path,
};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const MAX_ENTRIES: u32 = 10_000;
const MAX_ENTRY_BYTES: u64 = 64 << 20;
const MAX_TOTAL_BYTES: u64 = 2 << 30;
const MAX_RATIO: u64 = 200;
const MAX_MEMORY: u64 = 256 << 20;

/// Returns true when the opening bytes match a RAR 1.5-4.x or RAR 5 signature.
pub fn is_rar(head: &[u8]) -> bool {
    head.starts_with(b"Rar!\x1a\x07\x00") || head.starts_with(b"Rar!\x1a\x07\x01\x00")
}

/// Returns true when the file at `path` starts with a RAR signature.
pub fn is_rar_file(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut head = [0u8; 8];
    let Ok(n) = file.read(&mut head) else {
        return false;
    };
    is_rar(&head[..n])
}

fn map_error(error: RarError) -> Failure {
    match error {
        RarError::Unsupported(Unsupported::EncryptedData | Unsupported::EncryptedHeaders) => {
            Failure::Protected
        }
        RarError::Limit(_) => Failure::Bomb,
        _ => Failure::Archive,
    }
}

fn bad_extension(name: &str) -> Option<Failure> {
    let ext = name.rsplit('.').next()?.to_ascii_lowercase();
    if matches!(
        ext.as_str(),
        "exe"
            | "dll"
            | "msi"
            | "com"
            | "bat"
            | "scr"
            | "cmd"
            | "vbs"
            | "ps1"
            | "apk"
            | "jar"
            | "lnk"
            | "sh"
            | "dmg"
            | "iso"
    ) {
        return Some(Failure::Executable);
    }
    if matches!(
        ext.as_str(),
        "zip" | "cbz" | "epub" | "rar" | "cbr" | "7z" | "tar" | "gz"
    ) {
        return Some(Failure::Nested);
    }
    None
}

fn bad_magic(bytes: &[u8]) -> Option<Failure> {
    if bytes.starts_with(b"MZ")
        || bytes.starts_with(b"\x7fELF")
        || bytes.starts_with(b"#!")
        || bytes.starts_with(&[0xcf, 0xfa, 0xed, 0xfe])
        || bytes.starts_with(&[0xfe, 0xed, 0xfa, 0xcf])
        || bytes.starts_with(&[0xce, 0xfa, 0xed, 0xfe])
        || bytes.starts_with(&[0xfe, 0xed, 0xfa, 0xce])
        || bytes.starts_with(&[0xca, 0xfe, 0xba, 0xbe])
    {
        return Some(Failure::Executable);
    }
    if bytes.starts_with(b"PK\x03\x04")
        || bytes.starts_with(b"Rar!")
        || bytes.starts_with(b"7z\xbc\xaf")
    {
        return Some(Failure::Nested);
    }
    None
}

/// Repack a RAR4/RAR5 comic archive into a lossless stored ZIP (.cbz) at `dst`.
/// Call on a blocking thread.
pub fn repack_to_cbz(src: &Path, dst: &Path) -> Result<(), Failure> {
    let mut limits = Limits::default();
    limits.max_entries = MAX_ENTRIES;
    limits.max_entry_size = MAX_ENTRY_BYTES;
    limits.max_total_size = MAX_TOTAL_BYTES;
    limits.max_ratio = MAX_RATIO;
    limits.max_memory = MAX_MEMORY;
    limits.max_volumes = 1;

    let mut archive = Archive::open_path(src, limits).map_err(map_error)?;
    let out = File::create(dst).map_err(|_| Failure::Archive)?;
    let mut writer = ZipWriter::new(BufWriter::new(out));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

    let count = archive.entries().len();
    if count > MAX_ENTRIES as usize {
        return Err(Failure::Bomb);
    }
    let mut total_written: u64 = 0;
    let mut files = 0usize;

    for index in 0..count {
        let (size, safe_path) = {
            let entry = &archive.entries()[index];
            match entry.kind {
                EntryKind::Directory => continue,
                EntryKind::File => {}
                _ => return Err(Failure::Unsafe),
            }
            if entry.encrypted {
                return Err(Failure::Protected);
            }
            if entry.size > MAX_ENTRY_BYTES {
                return Err(Failure::Bomb);
            }
            let safe = entry.sanitized_path().map_err(|_| Failure::Unsafe)?;
            (entry.size, safe)
        };
        if let Some(failure) = bad_extension(&safe_path) {
            return Err(failure);
        }
        total_written = total_written
            .checked_add(size)
            .filter(|n| *n <= MAX_TOTAL_BYTES)
            .ok_or(Failure::Bomb)?;

        let mut buf = Vec::with_capacity((size as usize).min(4 << 20));
        archive.extract(index, &mut buf).map_err(map_error)?;
        if buf.len() as u64 > MAX_ENTRY_BYTES {
            return Err(Failure::Bomb);
        }
        if let Some(failure) = bad_magic(&buf) {
            return Err(failure);
        }
        writer
            .start_file(&safe_path, options)
            .map_err(|_| Failure::Archive)?;
        writer.write_all(&buf).map_err(|_| Failure::Archive)?;
        files += 1;
    }

    if files == 0 {
        return Err(Failure::NoPages);
    }
    let mut inner = writer.finish().map_err(|_| Failure::Archive)?;
    inner.flush().map_err(|_| Failure::Archive)?;
    let file = inner.into_inner().map_err(|_| Failure::Archive)?;
    file.sync_all().map_err(|_| Failure::Archive)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_rar4_and_rar5_signatures() {
        assert!(is_rar(b"Rar!\x1a\x07\x00rest"));
        assert!(is_rar(b"Rar!\x1a\x07\x01\x00rest"));
        assert!(!is_rar(b"PK\x03\x04rest"));
        assert!(!is_rar(b"%PDF-1.7"));
        assert!(!is_rar(b"Rar!"));
    }

    #[test]
    fn refuses_non_rar_and_truncated_input() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("bad.cbr");
        let dst = dir.path().join("out.cbz");
        std::fs::write(&src, b"not a rar archive").unwrap();
        assert_eq!(repack_to_cbz(&src, &dst), Err(Failure::Archive));
        std::fs::write(&src, b"Rar!\x1a\x07\x01\x00").unwrap();
        assert!(matches!(
            repack_to_cbz(&src, &dst),
            Err(Failure::Archive | Failure::NoPages)
        ));
    }

    #[test]
    fn bad_extension_and_magic_reject_executables_and_nested_archives() {
        assert_eq!(bad_extension("a/run.exe"), Some(Failure::Executable));
        assert_eq!(bad_extension("a/inner.cbz"), Some(Failure::Nested));
        assert_eq!(bad_extension("a/page001.jpg"), None);
        assert_eq!(bad_magic(b"\x7fELF..."), Some(Failure::Executable));
        assert_eq!(bad_magic(b"PK\x03\x04..."), Some(Failure::Nested));
        assert_eq!(bad_magic(b"\xff\xd8\xff\xe0"), None);
    }
}
