//! A host lives for one sign-in or refresh. Its opaque credential envelope is sealed by
//! Companion before releasing the account lock. No home directory or native login store.
use crate::{Error, Result, providers::client};
use nanocode_backend_antigravity_client as google;
use nanocode_backend_claude_client::subscription as claude;
use nanocode_backend_codex_client::auth as codex;
use nanocode_http::{StatusCode, header::HeaderMap, layer};
use nanocode_platform::{Host, HostFuture};
use rand::TryRng;
use reqwest::{Client, RequestBuilder};
use serde_json::Value;
use std::{
    path::Path,
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::Mutex;

struct Runtime;
impl Host for Runtime {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn system_time(&self) -> SystemTime {
        SystemTime::now()
    }
    fn sleep(&self, duration: Duration) -> HostFuture {
        Box::pin(tokio::time::sleep(duration))
    }
    fn spawn(&self, future: HostFuture) {
        tokio::spawn(future);
    }
    fn fill_random(&self, bytes: &mut [u8]) -> std::io::Result<()> {
        rand::rngs::SysRng
            .try_fill_bytes(bytes)
            .map_err(std::io::Error::other)
    }
}

pub(crate) fn initialize() -> Result<Client> {
    // Install only runtime services. The host has no accounts or credentials.
    static INSTALLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    if !INSTALLED.get_or_init(|| nanocode_platform::install(&Runtime).is_ok()) {
        return Err(Error::Provider);
    }
    Ok(client().build()?)
}

#[derive(Default)]
struct State {
    revision: u64,
    payload: Option<String>,
    ttl: Option<i64>,
    poll: Option<Poll>,
}

#[derive(Clone, Copy)]
pub(crate) enum Poll {
    Expired,
    Denied,
    Slow,
}

#[derive(Clone)]
pub(crate) struct SessionHost {
    http: Client,
    state: Arc<Mutex<State>>,
}

impl SessionHost {
    pub fn new(http: &Client, payload: Option<String>) -> Self {
        Self {
            http: http.clone(),
            state: Arc::new(Mutex::new(State {
                payload,
                ..State::default()
            })),
        }
    }

    pub async fn payload(&self) -> Result<String> {
        self.state.lock().await.payload.clone().ok_or(Error::SignIn)
    }

    pub async fn ttl(&self) -> i64 {
        self.state.lock().await.ttl.unwrap_or(900).clamp(1, 900)
    }

    pub async fn poll(&self) -> Option<Poll> {
        self.state.lock().await.poll.take()
    }

    async fn save(&self, revision: u64, payload: &str) -> std::result::Result<u64, u64> {
        let mut state = self.state.lock().await;
        if state.revision != revision {
            return Err(state.revision);
        }
        state.payload = Some(payload.into());
        state.revision += 1;
        Ok(state.revision)
    }
}

async fn bounded(request: RequestBuilder, limit: usize) -> Result<(u16, String)> {
    let mut response = request.send().await?;
    let mut data = Vec::new();
    while let Some(bytes) = response.chunk().await? {
        if data.len() + bytes.len() > limit {
            return Err(Error::Provider);
        }
        data.extend_from_slice(&bytes);
    }
    Ok((
        response.status().as_u16(),
        String::from_utf8(data).map_err(|_| Error::Provider)?,
    ))
}

pub(crate) fn headers(mut request: RequestBuilder, fields: &HeaderMap) -> Result<RequestBuilder> {
    for (name, value) in fields {
        // Leave content decoding and HTTP version negotiation to the guarded transport.
        if matches!(name.as_str(), "accept-encoding" | "connection") {
            continue;
        }
        let mut header = reqwest::header::HeaderValue::from_bytes(value.as_bytes())
            .map_err(|_| Error::Provider)?;
        header.set_sensitive(matches!(
            name.as_str(),
            "authorization" | "x-goog-api-key" | "x-api-key"
        ));
        request = request.header(name.as_str(), header);
    }
    Ok(request)
}

impl codex::ChatGptSubscriptionHost for SessionHost {
    fn load<'a>(
        &'a self,
        _: &'a str,
    ) -> layer::BoxFuture<
        'a,
        std::result::Result<codex::SubscriptionStoreValue, codex::SubscriptionHostError>,
    > {
        Box::pin(async {
            let s = self.state.lock().await;
            Ok(codex::SubscriptionStoreValue {
                revision: s.revision,
                payload: s.payload.clone(),
            })
        })
    }

    fn compare_and_swap<'a>(
        &'a self,
        _: &'a str,
        revision: u64,
        payload: &'a str,
    ) -> layer::BoxFuture<
        'a,
        std::result::Result<codex::SubscriptionCommit, codex::SubscriptionHostError>,
    > {
        Box::pin(async move {
            Ok(match self.save(revision, payload).await {
                Ok(n) => codex::SubscriptionCommit::Committed(n),
                Err(n) => codex::SubscriptionCommit::Conflict(n),
            })
        })
    }

    fn request(
        &self,
        r: codex::SubscriptionHttpRequest,
    ) -> layer::BoxFuture<
        '_,
        std::result::Result<codex::SubscriptionHttpResponse, codex::SubscriptionHostError>,
    > {
        Box::pin(async move {
            let req = self
                .http
                .post(r.url())
                .header("content-type", r.content_type())
                .body(r.body().to_owned());
            let (mut status, body) = bounded(req, r.max_response_bytes())
                .await
                .map_err(|_| codex::SubscriptionHostError::new("Sign-in unavailable"))?;
            if r.url().ends_with("/deviceauth/usercode") {
                let value: Value = serde_json::from_str(&body).unwrap_or_default();
                self.state.lock().await.ttl = value["expires_in"]
                    .as_i64()
                    .or_else(|| value["expires_in"].as_str()?.parse().ok());
            }
            if r.url().ends_with("/deviceauth/token") {
                // The client recognizes pending HTTP statuses. Preserve explicit OAuth outcomes too.
                let value: Value = serde_json::from_str(&body).unwrap_or_default();
                match value["error"].as_str().or(value["error"]["code"].as_str()) {
                    Some("expired_token") => self.state.lock().await.poll = Some(Poll::Expired),
                    Some("access_denied") => self.state.lock().await.poll = Some(Poll::Denied),
                    Some("authorization_pending") => status = 403,
                    Some("slow_down") => {
                        status = 403;
                        self.state.lock().await.poll = Some(Poll::Slow);
                    }
                    _ if status == 429 => {
                        status = 403;
                        self.state.lock().await.poll = Some(Poll::Slow);
                    }
                    _ => (),
                }
            }
            Ok(codex::SubscriptionHttpResponse { status, body })
        })
    }
}

impl claude::ClaudeSubscriptionHost for SessionHost {
    fn load<'a>(
        &'a self,
        _: &'a str,
    ) -> layer::BoxFuture<
        'a,
        std::result::Result<
            claude::ClaudeSubscriptionStoreValue,
            claude::ClaudeSubscriptionHostError,
        >,
    > {
        Box::pin(async {
            let s = self.state.lock().await;
            Ok(claude::ClaudeSubscriptionStoreValue {
                revision: s.revision,
                payload: s.payload.clone(),
            })
        })
    }

    fn compare_and_swap<'a>(
        &'a self,
        _: &'a str,
        revision: u64,
        payload: &'a str,
    ) -> layer::BoxFuture<
        'a,
        std::result::Result<claude::ClaudeSubscriptionCommit, claude::ClaudeSubscriptionHostError>,
    > {
        Box::pin(async move {
            Ok(match self.save(revision, payload).await {
                Ok(n) => claude::ClaudeSubscriptionCommit::Committed(n),
                Err(n) => claude::ClaudeSubscriptionCommit::Conflict(n),
            })
        })
    }

    fn request(
        &self,
        r: claude::ClaudeSubscriptionHttpRequest,
    ) -> layer::BoxFuture<
        '_,
        std::result::Result<
            claude::ClaudeSubscriptionHttpResponse,
            claude::ClaudeSubscriptionHostError,
        >,
    > {
        Box::pin(async move {
            let request = match r.method() {
                "GET" => self.http.get(r.url()),
                "POST" => self.http.post(r.url()).body(r.body().to_owned()),
                _ => return Err(claude::ClaudeSubscriptionHostError),
            };
            let request = headers(request, r.headers())
                .map_err(|_| claude::ClaudeSubscriptionHostError)?
                .timeout(Duration::from_millis(r.timeout_millis()));
            let (status, body) = bounded(request, r.max_response_bytes())
                .await
                .map_err(|_| claude::ClaudeSubscriptionHostError)?;
            Ok(claude::ClaudeSubscriptionHttpResponse { status, body })
        })
    }
}

impl google::SubscriptionStorage for SessionHost {
    fn read<'a>(
        &'a self,
        _: &'a Path,
    ) -> layer::BoxFuture<'a, std::result::Result<Vec<u8>, String>> {
        Box::pin(async {
            self.payload()
                .await
                .map(String::into_bytes)
                .map_err(|e| e.to_string())
        })
    }
    fn write<'a>(
        &'a self,
        _: &'a Path,
        data: Vec<u8>,
    ) -> layer::BoxFuture<'a, std::result::Result<(), String>> {
        Box::pin(async move {
            self.state.lock().await.payload =
                Some(String::from_utf8(data).map_err(|_| "Invalid credential")?);
            Ok(())
        })
    }
    fn compare_and_swap<'a>(
        &'a self,
        _: &'a Path,
        old: google::SubscriptionCredentials,
        data: Vec<u8>,
    ) -> layer::BoxFuture<'a, std::result::Result<bool, String>> {
        Box::pin(async move {
            let mut s = self.state.lock().await;
            if s.payload
                .as_deref()
                .and_then(|p| serde_json::from_str(p).ok())
                .as_ref()
                != Some(&old)
            {
                return Ok(false);
            }
            s.payload = Some(String::from_utf8(data).map_err(|_| "Invalid credential")?);
            Ok(true)
        })
    }
}

// The grant transport is bound to the provider. The generation transport accepts just
// the prevalidated URL and cannot rotate credentials outside the account lock.
pub(crate) enum GoogleHttp {
    Grant { client: Client, base: String },
    Generate { client: Client, url: String },
}

impl layer::Sender for GoogleHttp {
    fn send(
        &self,
        r: layer::Request,
    ) -> layer::BoxFuture<'_, std::result::Result<layer::Response, layer::Error>> {
        Box::pin(async move {
            let invalid = || layer::Error::new("Service unavailable");
            let (http, url, limit) = match self {
                Self::Grant { client, base } => {
                    let url = if r.url == "https://oauth2.googleapis.com/token" {
                        if base == google::SUBSCRIPTION_BASE_URL {
                            r.url
                        } else {
                            format!("{base}/token")
                        }
                    } else {
                        let suffix = r
                            .url
                            .strip_prefix(google::SUBSCRIPTION_BASE_URL)
                            .filter(|p| p.starts_with('/'))
                            .ok_or_else(invalid)?;
                        format!("{base}{suffix}")
                    };
                    (client, url, 2 << 20)
                }
                Self::Generate { client, url } if *url == r.url => (client, r.url, 8 << 20),
                _ => return Err(invalid()),
            };
            let method =
                reqwest::Method::from_bytes(r.method.as_str().as_bytes()).map_err(|_| invalid())?;
            let req = headers(http.request(method, url), &r.headers)
                .map_err(|_| invalid())?
                .body(r.body.collect().await?.to_vec());
            let response = req.send().await.map_err(|_| invalid())?;
            let status = StatusCode::from_u16(response.status().as_u16()).map_err(|_| invalid())?;
            let stream = nanocode_sync::stream::unfold(
                (response, 0),
                move |(mut response, total)| async move {
                    let chunk = match response.chunk().await {
                        Ok(Some(bytes)) if total + bytes.len() <= limit => Ok(bytes.to_vec()),
                        Ok(None) => return None,
                        _ => Err(layer::Error::new("Invalid response")),
                    };
                    let total = total + chunk.as_ref().map_or(0, Vec::len);
                    Some((chunk, (response, total)))
                },
            );
            Ok(layer::Response::new(
                status,
                HeaderMap::new(),
                Box::pin(stream),
            ))
        })
    }
}
