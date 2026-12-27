//! SABnzbd JSON API. The configured completion directory must be a shared
//! incoming spool. Only one regular book file is accepted from a completed job.
use super::{
    Priority,
    sab_policy::{failure, reserve, valid_id},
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

    /// None while waiting. A failed job is removed from the collection it was found in.
    pub async fn poll(&self, id: &str) -> Result<Option<PathBuf>> {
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
            if let Some(reason) = failure(&status, job) {
                let removed: Added = transport::json(self.request(mode).query(&[
                    ("name", "delete"),
                    ("value", id),
                    ("del_files", "1"),
                ]))
                .await?;
                if !removed.status {
                    return Err(Error::Failed);
                }
                return Err(reason);
            }
            if mode == "history" && status == "completed" {
                return Ok(Some(PathBuf::from(
                    job["storage"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or(Error::Response)?,
                )));
            }
            return Ok(None);
        }
        Ok(None)
    }

    pub async fn collect(&self, storage: &Path, spool: &Path, stage: &Stage) -> Result<PathBuf> {
        let root = spool.canonicalize()?;
        let path = storage.canonicalize()?;
        if !path.starts_with(&root) || path == root {
            return Err(Error::UnsafePath);
        }
        let file = if path.is_dir() {
            let mut books = vec![];
            for entry in std::fs::read_dir(path)? {
                let entry = entry?;
                if entry.file_type()?.is_file()
                    && entry.path().extension().is_some_and(|s| {
                        matches!(
                            s.to_ascii_lowercase().to_str(),
                            Some("epub" | "zip" | "cbz" | "pdf")
                        )
                    })
                {
                    books.push(entry.path());
                }
            }
            if books.len() != 1 {
                return Err(Error::Failed);
            }
            books.remove(0)
        } else {
            path
        };
        stage.copy_from(&file).await
    }
}
