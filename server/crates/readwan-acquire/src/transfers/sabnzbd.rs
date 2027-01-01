//! SABnzbd JSON API. The configured completion directory must be a shared
//! incoming spool. Only one regular book file is accepted from a completed job.
use super::{
    Priority,
    sab_policy::{reserve, valid_id},
};
use crate::rules::{
    pack::{select_members, supported},
    scoring::Wanted,
};
use crate::{Error, Result, metadata::Secret, transport, verifier::Stage};
use reqwest::multipart::{Form, Part};
use serde::Deserialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use url::Url;

pub use super::sab_policy::DEFAULT_FLOOR;
pub enum Nzb<'a> {
    Url(&'a Url),
    Bytes(Vec<u8>),
}

pub struct Client {
    url: Url,
    http: reqwest::Client,
    key: Secret,
    pub min_free_bytes: u64,
}

#[derive(Deserialize)]
struct Added {
    status: bool,
    #[serde(default)]
    nzo_ids: Vec<String>,
}

impl Client {
    /// URL of the API endpoint, including its /api path.
    pub fn new(url: Url, key: Secret) -> Result<Self> {
        transport::endpoint(&url, &[])?;
        Ok(Self {
            url,
            key,
            http: transport::client()?,
            min_free_bytes: DEFAULT_FLOOR,
        })
    }

    fn request(&self, mode: &str) -> reqwest::RequestBuilder {
        self.http.get(self.url.clone()).query(&[
            ("mode", mode),
            ("output", "json"),
            ("apikey", self.key.expose()),
        ])
    }

    pub async fn submit(
        &self,
        nzb: Nzb<'_>,
        priority: Priority,
        expected_bytes: u64,
    ) -> Result<String> {
        let queue: Value = transport::json(self.request("queue").query(&[("limit", "1")])).await?;
        reserve(&queue["queue"], expected_bytes, self.min_free_bytes)?;
        let priority = (priority as i8).to_string();
        let request = match nzb {
            Nzb::Url(url) if matches!(url.scheme(), "http" | "https") => self
                .request("addurl")
                .query(&[("name", url.as_str()), ("priority", &priority)]),
            Nzb::Url(_) => return Err(Error::Address),
            Nzb::Bytes(data) => self.http.post(self.url.clone()).multipart(
                Form::new()
                    .text("mode", "addfile")
                    .text("output", "json")
                    .text("priority", priority)
                    .text("apikey", self.key.expose().to_owned())
                    .part("nzbfile", Part::bytes(data).file_name("book.nzb")),
            ),
        };
        let result: Added = transport::json(request).await?;
        if !result.status {
            return Err(Error::Failed);
        }
        let id = result.nzo_ids.into_iter().next().ok_or(Error::Response)?;
        valid_id(&id)?;
        Ok(id)
    }

    /// None while waiting. Only a confirmed failure can remove the requested job.
    pub async fn poll(&self, id: &str) -> Result<Option<PathBuf>> {
        match self.poll_status(id).await? {
            super::Poll::Complete(v) => Ok(Some(v)),
            super::Poll::Failed(e) => Err(e),
            _ => Ok(None),
        }
    }
    pub async fn poll_status(&self, id: &str) -> Result<super::Poll<PathBuf>> {
        valid_id(id)?;
        for mode in ["queue", "history"] {
            let result: Value =
                transport::json(self.request(mode).query(&[("nzo_ids", id)])).await?;
            let slots = result[mode]["slots"].as_array().ok_or(Error::Response)?;
            let Some(job) = slots.iter().find(|s| s["nzo_id"] == id) else {
                continue;
            };
            let status = job["status"]
                .as_str()
                .ok_or(Error::Response)?
                .to_ascii_lowercase();
            if mode == "history" && status == "completed" {
                return Ok(super::Poll::Complete(PathBuf::from(
                    job["storage"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or(Error::Response)?,
                )));
            }
            if status == "failed" {
                // Report a terminal failure even if the downloader omitted its
                // failure field. Without that evidence leave the files alone.
                if job["fail_message"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty())
                {
                    let removed: Added = transport::json(self.request(mode).query(&[
                        ("name", "delete"),
                        ("value", id),
                        ("del_files", "1"),
                    ]))
                    .await?;
                    if !removed.status {
                        return Err(Error::Failed);
                    }
                }
                return Ok(super::Poll::Failed(Error::Failed));
            }
            return Ok(super::Poll::Pending(super::ProgressSnapshot::sab(
                job, &status,
            )));
        }
        Ok(super::Poll::Missing)
    }

    pub async fn collect(&self, storage: &Path, spool: &Path, stage: &Stage) -> Result<PathBuf> {
        self.collect_for(storage, spool, stage, None).await
    }
    pub async fn collect_for(
        &self,
        storage: &Path,
        spool: &Path,
        stage: &Stage,
        wanted: Option<&Wanted>,
    ) -> Result<PathBuf> {
        self.collect_categorized(storage, spool, stage, wanted, &[])
            .await
    }
    pub(crate) async fn collect_categorized(
        &self,
        storage: &Path,
        spool: &Path,
        stage: &Stage,
        wanted: Option<&Wanted>,
        categories: &[u32],
    ) -> Result<PathBuf> {
        let (storage, spool) = (storage.to_owned(), spool.to_owned());
        let (root, files) = tokio::task::spawn_blocking(move || completed_files(&storage, &spool))
            .await
            .map_err(|_| Error::Storage)??;
        let names = files
            .iter()
            .map(|p| {
                p.strip_prefix(&root)
                    .ok()
                    .and_then(Path::to_str)
                    .ok_or(Error::UnsafePath)
            })
            .collect::<Result<Vec<_>>>()?;
        let file = match names.as_slice() {
            [] => return Err(Error::Failed),
            [one] if !stage.pack && wanted.is_some_and(|w| stage.conflicts(w, one)) => {
                return Err(Error::AmbiguousPack);
            }
            [_] if !stage.pack => &files[0],
            _ => {
                let wanted = wanted.ok_or(Error::Failed)?;
                let members = select_members(wanted, &names, categories);
                let [(_, index)] = members.as_slice() else {
                    return Err(Error::AmbiguousPack);
                };
                let index = *index;
                stage.single_unit().await?;
                &files[index]
            }
        };
        stage.copy_from(file).await
    }
}

fn completed_files(storage: &Path, spool: &Path) -> Result<(PathBuf, Vec<PathBuf>)> {
    let root = spool.canonicalize()?;
    if storage.symlink_metadata()?.is_symlink() {
        return Err(Error::UnsafePath);
    }
    let path = storage.canonicalize()?;
    if !path.starts_with(&root) || path == root {
        return Err(Error::UnsafePath);
    }
    if !path.is_dir() {
        return Ok((root, vec![path]));
    }
    let mut book = Vec::new();
    collect_files(&path, &root, 4, &mut book)?;
    Ok((root, book))
}

// Refuse the entire job if a subtree cannot be checked for a second book.
fn collect_files(dir: &Path, root: &Path, remaining: u8, book: &mut Vec<PathBuf>) -> Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        let metadata = path.symlink_metadata()?;
        if metadata.is_symlink() {
            return Err(Error::UnsafePath);
        }
        let path = path.canonicalize()?;
        if !path.starts_with(root) {
            return Err(Error::UnsafePath);
        }
        if metadata.is_dir() {
            collect_files(
                &path,
                root,
                remaining.checked_sub(1).ok_or(Error::Failed)?,
                book,
            )?;
        } else if metadata.is_file() && supported(path.to_str().ok_or(Error::UnsafePath)?) {
            book.push(path);
        }
    }
    Ok(())
}
