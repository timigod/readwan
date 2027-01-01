use super::{BookDetails, Failure, Format, inspect::inspect_as};
use crate::{
    Error, Result,
    rules::{pack, scoring::Wanted},
    types::FormatFamily,
};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const MAX_FILE: u64 = 8 << 30;

/// Root is an operator-selected directory on a single filesystem. The provider
/// can write its own ready directory, never the library or private staging area.
#[derive(Clone, Debug)]
pub struct Stage {
    root: PathBuf,
    job: String,
    dir: PathBuf,
    pub(crate) pack: bool,
    pub(crate) resolved: Option<String>,
    progress: Option<(sqlx::SqlitePool, String)>,
}

#[derive(Debug)]
pub enum Outcome {
    Imported(PathBuf),
    Quarantined { path: PathBuf, reason: Failure },
}

fn directory(parent: &Path, name: &str) -> Result<PathBuf> {
    let path = parent.join(name);
    match fs::create_dir(&path) {
        Ok(()) => (),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e.into()),
    }
    if !path.symlink_metadata()?.is_dir() {
        return Err(Error::UnsafePath);
    }
    Ok(path)
}

/// Tie a verdict to the same regular file across the asynchronous database fence.
pub(crate) struct Checked {
    pub(crate) path: PathBuf,
    stamp: Stamp,
    pub(crate) verdict: std::result::Result<(Format, BookDetails), Failure>,
}

#[derive(PartialEq, Eq)]
struct Stamp {
    len: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

fn regular(path: &Path) -> Result<Stamp> {
    stamp(path.symlink_metadata()?)
}

fn stamp(metadata: fs::Metadata) -> Result<Stamp> {
    if !metadata.is_file() {
        return Err(Error::UnsafePath);
    }
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::nlink(&metadata) != 1 {
        return Err(Error::UnsafePath);
    }
    if metadata.len() > MAX_FILE {
        return Err(Error::Oversize);
    }
    Ok(Stamp {
        len: metadata.len(),
        modified: metadata.modified()?,
        #[cfg(unix)]
        identity: {
            use std::os::unix::fs::MetadataExt;
            (
                metadata.dev(),
                metadata.ino(),
                metadata.ctime(),
                metadata.ctime_nsec(),
            )
        },
    })
}

fn component(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\', ':', '\0'])
}

fn move_once(from: &Path, to: &Path) -> Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE).map_err(|_| Error::Storage)?;
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        if from.is_dir() {
            if to.try_exists()? {
                return Err(Error::Storage);
            }
            fs::rename(from, to)?;
        } else {
            fs::hard_link(from, to)?;
            fs::remove_file(from)?;
        }
    }
    Ok(())
}

// Check every supplied name, including a fallback beside an extended
// filename. Semicolons inside a quoted parameter are part of its value.
fn disposition_conflicts(stage: &Stage, wanted: &Wanted, header: &str) -> bool {
    let mut quoted = false;
    let mut escaped = false;
    header
        .split(|c| {
            if escaped {
                escaped = false;
            } else if quoted && c == '\\' {
                escaped = true;
            } else if c == '"' {
                quoted = !quoted;
            }
            c == ';' && !quoted
        })
        .any(|part| {
            let Some((key, value)) = part.split_once('=') else {
                return false;
            };
            let value = value.trim().trim_matches('"');
            if key.trim().eq_ignore_ascii_case("filename") {
                return stage.conflicts(wanted, value);
            }
            if key.trim().eq_ignore_ascii_case("filename*")
                && let Some((charset, rest)) = value.split_once('\'')
                && charset.eq_ignore_ascii_case("utf-8")
                && let Some((_, encoded)) = rest.split_once('\'')
            {
                let name = percent_encoding::percent_decode_str(encoded).decode_utf8_lossy();
                return stage.conflicts(wanted, &name);
            }
            false
        })
}

impl Stage {
    pub fn new(root: &Path, job: &str) -> Result<Self> {
        if !component(job)
            || job.len() > 80
            || !job
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err(Error::UnsafePath);
        }
        fs::create_dir_all(root)?;
        let root = fs::canonicalize(root)?;
        let incoming = directory(&root, "incoming")?;
        let dir = directory(&directory(&incoming, "temporary")?, job)?;
        Ok(Self {
            root,
            job: job.to_owned(),
            progress: None,
            pack: false,
            resolved: None,
            dir,
        })
    }

    pub(crate) fn conflicts(&self, wanted: &Wanted, path: &str) -> bool {
        // An identity decision follows only the exact same basename. Never
        // propagate it to a different member or bypass embedded metadata.
        if !path.contains(['/', '\\'])
            && self
                .resolved
                .as_ref()
                .is_some_and(|digest| *digest == crate::selector::digest(path))
        {
            return false;
        }
        pack::member_conflicts(wanted, path)
    }

    pub(crate) fn tracked(mut self, store: &crate::Store, intent: &str) -> Self {
        self.progress = Some((store.pool.clone(), intent.into()));
        self
    }
    pub(crate) async fn record(&self, s: &crate::transfers::ProgressSnapshot) -> Result<()> {
        if let Some((pool, intent)) = &self.progress {
            sqlx::query("INSERT INTO transfer_progress(intent_id,job_id,sequence,sample,sampled_at,advanced_at)
        SELECT ?1,?2,1,?3,?4,?4 FROM acquisition_jobs WHERE id=?2 AND intent_id=?1 AND finished_at IS NULL
        ON CONFLICT(intent_id,job_id) DO UPDATE SET sequence=sequence+1,
        advanced_at=CASE WHEN json_extract(sample,'$.bytesDone') IS NOT json_extract(excluded.sample,'$.bytesDone') OR json_extract(sample,'$.percent') IS NOT json_extract(excluded.sample,'$.percent') OR json_extract(sample,'$.phase')!=json_extract(excluded.sample,'$.phase') THEN excluded.sampled_at ELSE advanced_at END,
        sample=excluded.sample,sampled_at=excluded.sampled_at").bind(intent).bind(&self.job).bind(serde_json::to_string(s)?).bind((std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()) as i64).execute(pool).await?;
        }
        Ok(())
    }
    pub fn job_id(&self) -> &str {
        &self.job
    }
    pub fn directory(&self) -> &Path {
        &self.dir
    }
    // Narrow the recorded pack span before exposing the selected file to restart recovery.
    pub(crate) async fn single_unit(&self) -> Result<()> {
        tokio::fs::write(self.dir.join("single-unit"), []).await?;
        Ok(())
    }

    pub fn file(&self) -> PathBuf {
        self.dir.join("download")
    }

    /// A producer writes a unique partial file. Only a completed transfer gets
    /// the stable name that a restarted worker can verify.
    async fn write(&self, mut input: Input<'_>) -> Result<PathBuf> {
        let tmp = self.dir.join(format!(".{}.part", crate::db::new_id()));
        let mut dest = tokio::fs::File::create_new(&tmp).await?;
        let result = async {
            let total = match &input {
                Input::File(f) => Some(f.metadata().await?.len()),
                Input::Http(r) => r.content_length(),
            };
            let mut buf = vec![0; 65536];
            let mut size = 0;
            let mut last = None;
            let start = std::time::Instant::now();
            loop {
                let chunk = match &mut input {
                    Input::File(f) => {
                        let n = f.read(&mut buf).await?;
                        if n == 0 {
                            break;
                        }
                        buf[..n].to_vec()
                    }
                    Input::Http(r) => match r.chunk().await.map_err(|_| Error::Transport)? {
                        Some(b) => b.to_vec(),
                        None => break,
                    },
                };
                size += chunk.len() as u64;
                if size > MAX_FILE {
                    return Err(Error::Oversize);
                }
                dest.write_all(&chunk).await?;
                if last.is_none_or(|at: std::time::Instant| at.elapsed().as_millis() >= 250)
                    || Some(size) == total
                {
                    let mut sample =
                        crate::transfers::ProgressSnapshot::new("saving", Some(size), total, None);
                    if start.elapsed().as_millis() >= 250 {
                        let rate = (size as f64 / start.elapsed().as_secs_f64()) as u64;
                        sample.rate_bps = Some(rate);
                        sample.eta_seconds =
                            total.and_then(|n| n.checked_sub(size)?.checked_div(rate));
                    }
                    self.record(&sample).await?;
                    last = Some(std::time::Instant::now());
                }
            }
            if total.is_some_and(|n| n != size) {
                return Err(Error::Transport);
            }
            if size > MAX_FILE {
                return Err(Error::Oversize);
            }
            dest.flush().await?;
            dest.sync_all().await?;
            move_once(&tmp, &self.file())?;
            Ok(self.file())
        }
        .await;
        if result.is_err() {
            let _ = tokio::fs::remove_file(&tmp).await;
        }
        result
    }

    pub(crate) async fn stream(
        &self,
        mut response: reqwest::Response,
        wanted: Option<&Wanted>,
        selected_from_pack: bool,
    ) -> Result<PathBuf> {
        if response.status() != reqwest::StatusCode::OK {
            return Err(Error::Failed);
        }
        if let Some(wanted) = wanted
            && response
                .headers()
                .get_all(reqwest::header::CONTENT_DISPOSITION)
                .iter()
                .any(|header| {
                    disposition_conflicts(self, wanted, &String::from_utf8_lossy(header.as_bytes()))
                })
        {
            return Err(Error::AmbiguousPack);
        }
        if selected_from_pack {
            self.single_unit().await?;
        }
        self.write(Input::Http(&mut response)).await
    }

    /// Only a single filename under incoming/ready/<this job> is accepted.
    pub async fn ready(&self, name: &str) -> Result<PathBuf> {
        if !component(name) {
            return Err(Error::UnsafePath);
        }
        let incoming = directory(&self.root, "incoming")?;
        let job = directory(&directory(&incoming, "ready")?, &self.job)?;
        self.copy_from(&job.join(name)).await
    }

    pub(crate) async fn copy_from(&self, path: &Path) -> Result<PathBuf> {
        let expected = regular(path)?;
        let mut options = tokio::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
        let mut file = options.open(path).await?;
        if stamp(file.metadata().await?)? != expected {
            return Err(Error::UnsafePath);
        }
        self.write(Input::File(&mut file)).await
    }

    pub fn verify(
        &self,
        family: FormatFamily,
        claim: Option<Format>,
    ) -> Result<std::result::Result<Format, Failure>> {
        Ok(self
            .check(self.file(), family, claim)?
            .verdict
            .map(|(format, _)| format))
    }

    pub(crate) fn check(
        &self,
        path: PathBuf,
        family: FormatFamily,
        claim: Option<Format>,
    ) -> Result<Checked> {
        let mut stamp = regular(&path)?;
        if family != FormatFamily::Book && super::cbr::is_rar_file(&path) {
            let converted = self.dir.join(format!(".{}.cbz", crate::db::new_id()));
            let repacked = super::cbr::repack_to_cbz(&path, &converted);
            match repacked {
                Ok(()) => {
                    fs::rename(&converted, &path)?;
                    stamp = regular(&path)?;
                }
                Err(failure) => {
                    let _ = fs::remove_file(&converted);
                    return Ok(Checked {
                        path,
                        stamp,
                        verdict: Err(failure),
                    });
                }
            }
        }
        // Neither the staging name nor a publication UUID is a book title.
        let verdict = inspect_as(&path, family, claim, "");
        Ok(Checked {
            path,
            stamp,
            verdict,
        })
    }

    pub fn finish(
        &self,
        title: &str,
        family: FormatFamily,
        claim: Option<Format>,
    ) -> Result<Outcome> {
        let checked = self.check(self.file(), family, claim)?;
        self.commit(title, &checked)
    }

    fn library_path(&self, title: &str, format: Format) -> Result<PathBuf> {
        let safe: String = title
            .chars()
            .filter(|c| c.is_alphanumeric() || " _-".contains(*c))
            .take(36)
            .collect();
        let name = format!("{}-{}.{}", safe.trim(), self.job, format.extension());
        Ok(directory(&self.root, "library")?.join(name))
    }

    fn quarantine_dir(&self) -> Result<PathBuf> {
        let incoming = directory(&self.root, "incoming")?;
        Ok(directory(&incoming, "quarantine")?.join(&self.job))
    }

    // Only consulted on restart after an interrupted verification. A rename
    // may have succeeded on either side before the database transaction did.
    pub(crate) fn published(&self, title: &str) -> Result<Option<PathBuf>> {
        for format in [Format::Pdf, Format::Epub, Format::Cbz] {
            let path = self.library_path(title, format)?;
            if path.try_exists()? {
                return Ok(Some(path));
            }
        }
        let dir = self.quarantine_dir()?;
        if dir.try_exists()? && !dir.symlink_metadata()?.is_dir() {
            return Err(Error::UnsafePath);
        }
        let file = dir.join("download");
        Ok(file.try_exists()?.then_some(file))
    }

    pub(crate) fn commit(&self, title: &str, checked: &Checked) -> Result<Outcome> {
        if regular(&checked.path)? != checked.stamp {
            return Err(Error::Storage);
        }
        match &checked.verdict {
            Ok((format, _)) => {
                let path = self.library_path(title, *format)?;
                if checked.path == path {
                    return Ok(Outcome::Imported(path));
                }
                if checked.path != self.file() {
                    return Err(Error::Storage);
                }
                move_once(&self.file(), &path)?;
                Ok(Outcome::Imported(path))
            }
            Err(reason) => {
                let reason = *reason;
                let path = self.quarantine_dir()?;
                if checked.path == path.join("download") {
                    return Ok(Outcome::Quarantined {
                        path: checked.path.clone(),
                        reason,
                    });
                }
                if checked.path != self.file() {
                    return Err(Error::Storage);
                }
                // Publish the file and its explanation together.
                let note_path = self.dir.join("download.error.txt");
                // The previous run may have stopped between writing the note and renaming.
                if note_path.try_exists()? {
                    regular(&note_path)?;
                    fs::remove_file(&note_path)?;
                }
                let mut note = fs::File::create_new(note_path)?;
                std::io::Write::write_all(&mut note, reason.to_string().as_bytes())?;
                note.sync_all()?;
                move_once(&self.dir, &path)?;
                Ok(Outcome::Quarantined {
                    path: path.join("download"),
                    reason,
                })
            }
        }
    }
}

enum Input<'a> {
    Http(&'a mut reqwest::Response),
    File(&'a mut tokio::fs::File),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_replaced_file_cannot_inherit_the_verdict() {
        let root = tempfile::tempdir().unwrap();
        let stage = Stage::new(root.path(), "replacement").unwrap();
        fs::write(stage.file(), b"original").unwrap();
        let checked = stage
            .check(stage.file(), FormatFamily::Comic, None)
            .unwrap();
        fs::write(stage.file(), b"replaced after the check").unwrap();
        assert!(matches!(
            stage.commit("Title", &checked),
            Err(Error::Storage)
        ));
        assert!(!root.path().join("library").exists());
        assert!(!root.path().join("incoming/quarantine").exists());
    }
}
