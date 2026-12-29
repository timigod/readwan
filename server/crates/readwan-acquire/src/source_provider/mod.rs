//! Signed external source contract, version 1.
//!
//! POST the UTF-8 JSON encoding of [`Search`] to `/v1/search` for a best-first
//! array of [`Descriptor`]s. POST [`Fetch`] to `/v1/fetch` for either binary
//! bytes or an `application/json` [`Ready`] response. A ready file is a single
//! basename under `incoming/ready/<job_id>/`, atomically placed by the adapter.
//! Readwan copies it into its private staging area and checks it before import.
//!
//! Both requests carry `X-Readwan-Timestamp` (decimal Unix seconds) and
//! `X-Readwan-Signature-256` (the [`sign`] result, `sha256=<hex>`). Verify the
//! exact received bytes with [`verify`] before decoding. Receivers also need a
//! freshness window and should deduplicate fetches by job ID. Use HTTPS or a
//! trusted local endpoint since a signature does not encrypt the request.

mod signature;
pub use signature::{sign, verify};

use crate::{
    Clock, Error, Result, SystemClock,
    metadata::Secret,
    rules::containment::Span,
    transport,
    types::{EditionKind, FormatFamily},
    verifier::{Format, Stage},
};
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Arc};
use url::Url;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Search {
    pub work_id: String,
    pub title: String,
    pub edition: Span,
    pub format: FormatFamily,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding: Option<EditionKind>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Descriptor {
    pub id: String,
    pub name: String,
    pub bytes: Option<u64>,
    pub format_hint: Option<Format>,
    #[serde(default)]
    pub quality_hints: Vec<String>,
    pub token: String,
}

#[derive(Serialize, Deserialize)]
pub struct Fetch {
    pub job_id: String,
    pub token: String,
}

#[derive(Serialize, Deserialize)]
pub struct Ready {
    /// Filename relative to incoming/ready/<job_id>.
    pub ready_path: String,
}

pub struct Provider {
    base: Url,
    key: Secret,
    http: reqwest::Client,
    clock: Arc<dyn Clock>,
}

impl Provider {
    pub fn new(base: Url, key: Secret) -> Result<Self> {
        transport::endpoint(&base, &[])?;
        if key.expose().is_empty() {
            return Err(Error::Address);
        }
        Ok(Self {
            base,
            key,
            http: transport::client()?,
            clock: Arc::new(SystemClock::default()),
        })
    }

    fn post(&self, method: &str, request: &impl Serialize) -> Result<reqwest::RequestBuilder> {
        let body = serde_json::to_vec(request).map_err(|_| Error::Response)?;
        let timestamp = self.clock.now() / 1000;
        let signature = sign(self.key.expose().as_bytes(), timestamp, &body);
        Ok(self
            .http
            .post(transport::endpoint(&self.base, &["v1", method])?)
            .header("Content-Type", "application/json")
            .header("X-Readwan-Timestamp", timestamp)
            .header("X-Readwan-Signature-256", signature)
            .body(body))
    }

    /// Providers return a JSON array in best-first order.
    pub async fn search(&self, query: &Search) -> Result<Vec<Descriptor>> {
        transport::json(self.post("search", query)?).await
    }

    /// JSON signals ready-path handoff. A binary response streams directly to staging.
    /// Both paths require independent verification before import.
    pub async fn fetch(&self, descriptor: &Descriptor, stage: &Stage) -> Result<PathBuf> {
        self.fetch_for(descriptor, stage, None).await
    }

    pub(crate) async fn fetch_for(
        &self,
        descriptor: &Descriptor,
        stage: &Stage,
        wanted: Option<&crate::rules::scoring::Wanted>,
    ) -> Result<PathBuf> {
        let request = Fetch {
            job_id: stage.job_id().into(),
            token: descriptor.token.clone(),
        };
        let response = transport::send(self.post("fetch", &request)?).await?;
        if response
            .headers()
            .get("Content-Type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| {
                s.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
        {
            let ready: Ready = transport::decode(response).await?;
            // Staging deliberately discards the original name. Check the
            // exact selected member before a restart can see any bytes.
            if wanted.is_some_and(|w| crate::rules::pack::member_conflicts(w, &ready.ready_path)) {
                return Err(Error::AmbiguousPack);
            }
            stage.ready(&ready.ready_path).await
        } else {
            stage.stream(response, wanted, false).await
        }
    }
}
