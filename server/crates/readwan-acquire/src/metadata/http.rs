//! The one way requests leave for a provider: paced, bounded, and with nothing secret in what
//! is reported back.

use std::{collections::HashMap, sync::Mutex, time::Duration};

use reqwest::{
    RequestBuilder, StatusCode,
    header::{HeaderMap, RETRY_AFTER},
};
use serde::de::DeserializeOwned;
use time::{OffsetDateTime, format_description::well_known::Rfc2822};

use super::{Connection, Limit, MetadataError, Pacer, Result, Secret};
use crate::types::Provider;

pub const USER_AGENT: &str = concat!(
    "Readwan/",
    env!("CARGO_PKG_VERSION"),
    " (+https://readwan.org)"
);

const TIMEOUT: Duration = Duration::from_secs(30);
/// Someone is looking at the screen. Longer than this is an answer, not a wait.
const PATIENCE: Duration = Duration::from_secs(20);
/// The first try and two more.
const TRIES: u32 = 3;
const MAX_BYTES: usize = 8 << 20;
/// No provider is believed when it says to stay away for longer.
const LONGEST_CLOSURE: Duration = Duration::from_secs(24 * 60 * 60);

pub struct Api {
    provider: Provider,
    client: reqwest::Client,
    connection: Connection,
    pacer: Pacer,
    /// Limits that apply to each resource on its own.
    per_resource: Vec<Limit>,
    resources: Mutex<HashMap<&'static str, std::sync::Arc<Pacer>>>,
}

impl std::fmt::Debug for Api {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Api")
            .field("provider", &self.provider)
            .finish_non_exhaustive()
    }
}

/// A token as a header value that `Debug` does not show either.
pub fn bearer(provider: Provider, token: &Secret) -> Result<reqwest::header::HeaderValue> {
    let mut value: reqwest::header::HeaderValue = format!("Bearer {}", token.expose())
        .parse()
        .map_err(|_| MetadataError::BadSettings(provider))?;
    value.set_sensitive(true);
    Ok(value)
}

impl Api {
    pub fn new(
        provider: Provider,
        connection: Connection,
        headers: HeaderMap,
        limits: &[Limit],
        per_resource: &[Limit],
    ) -> Result<Self> {
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .default_headers(headers)
            .timeout(TIMEOUT)
            // A redirect could carry a key to another host.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| MetadataError::BadSettings(provider))?;
        let pacer = Pacer::new(connection.clock.clone(), PATIENCE, limits);
        Ok(Self {
            provider,
            client,
            connection,
            pacer,
            per_resource: per_resource.to_vec(),
            resources: Mutex::default(),
        })
    }

    /// The address of `path` under the provider's base, one segment at a time, so an id can
    /// never climb out of its place.
    fn url(&self, path: &[&str]) -> Result<url::Url> {
        let mut url = self.connection.base.clone();
        url.path_segments_mut()
            .map_err(|()| MetadataError::BadSettings(self.provider))?
            .pop_if_empty()
            .extend(path);
        Ok(url)
    }

    pub fn get(&self, path: &[&str]) -> Result<RequestBuilder> {
        Ok(self.client.get(self.url(path)?))
    }

    pub fn post(&self, path: &[&str]) -> Result<RequestBuilder> {
        Ok(self.client.post(self.url(path)?))
    }

    async fn turn(&self, resource: &'static str) -> Result<()> {
        let own = (!self.per_resource.is_empty()).then(|| {
            let mut resources = self
                .resources
                .lock()
                .expect("nothing panics while holding this");
            let make =
                || Pacer::new(self.connection.clock.clone(), PATIENCE, &self.per_resource).into();
            resources.entry(resource).or_insert_with(make).clone()
        });
        if let Some(own) = own {
            own.turn().await.map_err(|wait| self.busy(wait))?;
        }
        self.pacer.turn().await.map_err(|wait| self.busy(wait))
    }

    fn busy(&self, retry_after: Duration) -> MetadataError {
        MetadataError::Busy {
            provider: self.provider,
            retry_after,
        }
    }

    /// Send a request that can safely be sent again, and read its JSON. A provider that is
    /// overloaded is left alone for as long as it asks and then tried again, up to three times.
    pub async fn json<T: DeserializeOwned>(
        &self,
        resource: &'static str,
        request: RequestBuilder,
    ) -> Result<T> {
        self.json_attempts(resource, request, TRIES).await
    }

    /// A continuation failure should be visible while earlier rows are still
    /// usable. Leave the next attempt to a fresh search and honor Retry-After.
    pub(super) async fn search_json<T: DeserializeOwned>(
        &self,
        resource: &'static str,
        request: RequestBuilder,
        continuation: bool,
    ) -> Result<T> {
        self.json_attempts(resource, request, if continuation { 1 } else { TRIES })
            .await
    }

    /// Observe Retry-After for subsequent calls without spending another request now.
    pub fn json_once<T: DeserializeOwned>(
        &self,
        resource: &'static str,
        request: RequestBuilder,
    ) -> impl Future<Output = Result<T>> {
        self.json_attempts(resource, request, 1)
    }

    async fn json_attempts<T: DeserializeOwned>(
        &self,
        resource: &'static str,
        request: RequestBuilder,
        attempts: u32,
    ) -> Result<T> {
        let provider = self.provider;
        let mut tried = 0;
        loop {
            self.turn(resource).await?;
            tried += 1;
            let request = request
                .try_clone()
                .ok_or(MetadataError::BadSettings(provider))?;
            // What went wrong may name the address, and the address may hold a key.
            let response = request
                .send()
                .await
                .map_err(|_| MetadataError::Unreachable(provider))?;
            let status = response.status();
            self.heed(response.headers());
            if provider == Provider::Gcd && status == StatusCode::FORBIDDEN {
                let wait = retry_after(response.headers(), self.connection.clock.now())
                    .unwrap_or(Duration::from_secs(300));
                self.pacer.close_for(wait.min(LONGEST_CLOSURE));
            }
            // 420 is what Comic Vine sends to those who are too fast.
            let too_fast = status == StatusCode::TOO_MANY_REQUESTS || status.as_u16() == 420;
            if too_fast || matches!(status.as_u16(), 502..=504) {
                let asked = retry_after(response.headers(), self.connection.clock.now());
                let wait = asked
                    .unwrap_or(Duration::from_secs(1 << tried))
                    .min(LONGEST_CLOSURE);
                self.pacer.close_for(wait);
                tracing::debug!(
                    provider = provider.as_str(),
                    status = status.as_u16(),
                    ?wait,
                    "asked to wait"
                );
                if tried < attempts && wait <= self.pacer.patience() {
                    continue;
                }
                return Err(self.busy(wait));
            }
            return match status.as_u16() {
                200 => self.read(response).await,
                401 | 403 => Err(MetadataError::Refused(provider)),
                404 => Err(MetadataError::NotFound(provider)),
                status => Err(MetadataError::Status { provider, status }),
            };
        }
    }

    async fn read<T: DeserializeOwned>(&self, mut response: reqwest::Response) -> Result<T> {
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| MetadataError::Unreachable(self.provider))?
        {
            if body.len() + chunk.len() > MAX_BYTES {
                return Err(MetadataError::Malformed(self.provider));
            }
            body.extend_from_slice(&chunk);
        }
        // serde's message can quote the body, so it stays here.
        serde_json::from_slice(&body).map_err(|_| MetadataError::Malformed(self.provider))
    }

    /// Metron says when an allowance is used up. Waiting then is better than being told to.
    fn heed(&self, headers: &HeaderMap) {
        let number = |name: String| headers.get(name)?.to_str().ok()?.parse::<i64>().ok();
        for scope in ["burst", "sustained"] {
            let remaining = number(format!("x-ratelimit-{scope}-remaining"));
            let reset = number(format!("x-ratelimit-{scope}-reset"));
            if let (Some(..=0), Some(reset)) = (remaining, reset) {
                let wait = reset
                    .saturating_mul(1000)
                    .saturating_sub(self.connection.clock.now())
                    .max(0);
                self.pacer
                    .close_for(Duration::from_millis(wait as u64).min(LONGEST_CLOSURE));
            }
        }
    }

    /// The provider said it is overloaded in the body of a normal answer.
    pub fn close_for(&self, time: Duration) -> MetadataError {
        self.pacer.close_for(time);
        self.busy(time)
    }
}

/// `Retry-After`, in seconds or as a date.
pub(crate) fn retry_after(headers: &HeaderMap, now_ms: i64) -> Option<Duration> {
    let value = headers.get(RETRY_AFTER)?.to_str().ok()?.trim();
    if let Ok(seconds) = value.parse() {
        return Some(Duration::from_secs(seconds));
    }
    let date = OffsetDateTime::parse(value, &Rfc2822).ok()?;
    let wait = date
        .unix_timestamp()
        .saturating_mul(1000)
        .saturating_sub(now_ms);
    Some(Duration::from_millis(wait.max(0) as u64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_after_is_seconds_or_a_date() {
        let parse = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(RETRY_AFTER, value.parse().unwrap());
            retry_after(&headers, 784_111_770_000)
        };
        assert_eq!(parse("120"), Some(Duration::from_secs(120)));
        assert_eq!(
            parse("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(Duration::from_secs(7))
        );
        assert_eq!(parse("Sun, 06 Nov 1994 08:00:00 GMT"), Some(Duration::ZERO));
        assert_eq!(parse("soon"), None);
        assert_eq!(parse("-5"), None);
        assert_eq!(retry_after(&HeaderMap::new(), 0), None);
    }
}
