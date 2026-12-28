//! HTTP adapters share discovery, request limits and a cancellation-safe streaming decoder.
use crate::{Error, ProviderKind as Kind, Result, prompt::Prompt, rules::ModelInfo};
use crate::{device_auth::Access, wire::Turn};
use futures_util::{StreamExt, stream::BoxStream};
use nanocode_backend_antigravity_client as google;
use nanocode_backend_claude_client as claude;
use nanocode_backend_codex_client::responses::ServerEvent;
use reqwest::{Client, RequestBuilder, Response, redirect::Policy};
use serde_json::{Value, json};
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use url::{Host, Url};

pub(crate) type Deltas = BoxStream<'static, Result<String>>;
pub(crate) trait CompanionProvider {
    async fn models(&self) -> Result<Vec<ModelInfo>>;
    async fn stream(
        &self,
        model: &ModelInfo,
        depth: &str,
        prompt: Option<&Prompt>,
    ) -> Result<Deltas>;
}

pub(crate) struct HttpProvider {
    client: Client,
    kind: Kind,
    pub base: String,
    access: Access,
    authorization: Option<reqwest::header::HeaderValue>,
}

pub(crate) fn client() -> reqwest::ClientBuilder {
    Client::builder()
        .redirect(Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
}

fn address_ok(ip: IpAddr, local: bool, operator: bool) -> bool {
    let ip = ip.to_canonical();
    if local {
        return ip.is_loopback();
    }
    if ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    match ip {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            if a == 0
                || a >= 240
                || v.is_link_local()
                || [a, b, c] == [100, 100, 100]
                || v.octets() == [168, 63, 129, 16]
            {
                return false;
            }
            operator
                || !(v.is_private()
                    || v.is_loopback()
                    || v.is_documentation()
                    || (a == 100 && (64..=127).contains(&b))
                    || (a == 198 && (18..=19).contains(&b))
                    || [a, b, c] == [192, 0, 0])
        }
        IpAddr::V6(v) => {
            let s = v.segments();
            if v.is_unicast_link_local() || s[..2] == [0xfd00, 0xec2] {
                return false;
            }
            (operator && (v.is_loopback() || v.is_unique_local()))
                || ((0x2000..0x4000).contains(&s[0])
                    && s[0] != 0x2002
                    && s[..2] != [0x2001, 0]
                    && s[..2] != [0x2001, 0xdb8])
        }
    }
}

fn private(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => {
            ip.is_loopback()
                || ip.is_private()
                || (ip.octets()[0] == 100 && (64..=127).contains(&ip.octets()[1]))
        }
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local(),
    }
}

fn check_origin(url: &Url, local: bool, operator: bool) -> Result<()> {
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(url.scheme() == "https" || ((local || operator) && url.scheme() == "http"))
    {
        return Err(Error::Invalid);
    }
    let allowed = |ip| address_ok(ip, local, operator) && (url.scheme() == "https" || private(ip));
    let permitted = match url.host().ok_or(Error::Invalid)? {
        Host::Ipv4(ip) => allowed(ip.into()),
        Host::Ipv6(ip) => allowed(ip.into()),
        Host::Domain(host) => !local || host == "localhost",
    };
    if !permitted {
        return Err(Error::Invalid);
    }
    Ok(())
}

pub(crate) fn configured_url(base: &str, kind: Kind) -> Result<Url> {
    let url = Url::parse(base).map_err(|_| Error::Invalid)?;
    check_origin(&url, kind == Kind::Local, true)?;
    Ok(url)
}

// Pin every permitted answer into this request's client. No second lookup, redirect or proxy.
async fn guarded(url: &Url, local: bool, operator: bool, private_only: bool) -> Result<Client> {
    check_origin(url, local, operator)?;
    let port = url.port_or_known_default().ok_or(Error::Invalid)?;
    let mut builder = client();
    let addresses: Vec<SocketAddr> = match url.host().ok_or(Error::Invalid)? {
        Host::Ipv4(ip) => vec![(ip, port).into()],
        Host::Ipv6(ip) => vec![(ip, port).into()],
        Host::Domain(host) => {
            let addrs = if host == "localhost" {
                vec![SocketAddr::from(([127, 0, 0, 1], port))]
            } else {
                tokio::time::timeout(
                    Duration::from_secs(8),
                    tokio::net::lookup_host((host, port)),
                )
                .await
                .map_err(|_| Error::Provider)?
                .map_err(|_| Error::Provider)?
                .collect()
            };
            builder = builder.resolve_to_addrs(host, &addrs);
            addrs
        }
    };
    if addresses.is_empty()
        || !addresses.iter().all(|addr| {
            address_ok(addr.ip(), local, operator) && (!private_only || private(addr.ip()))
        })
    {
        return Err(Error::Invalid);
    }
    Ok(builder.build()?)
}

pub(crate) async fn read_json(mut response: Response) -> Result<Value> {
    let mut body = Vec::new();
    while let Some(bytes) = response.chunk().await? {
        if body.len() + bytes.len() > 2 << 20 {
            return Err(Error::Provider);
        }
        body.extend_from_slice(&bytes);
    }
    serde_json::from_slice(&body).map_err(|_| Error::Provider)
}

pub(crate) fn model_info(id: &str, kind: Kind, base: &str, info: &Value) -> ModelInfo {
    let name = id.to_ascii_lowercase();
    let has = |tokens: &[&str]| tokens.iter().any(|s| name.contains(s));
    let capability = |key: &str| {
        let value = &info["capabilities"][key];
        value.as_bool().or_else(|| value["supported"].as_bool())
    };
    let vision = info["supportsVision"]
        .as_bool()
        .or(info["supports_vision"].as_bool())
        .or_else(|| capability("image_input").or_else(|| capability("vision")))
        .or_else(|| {
            info["input_modalities"]
                .as_array()
                .map(|a| a.iter().any(|v| v == "image"))
        })
        .or_else(|| {
            info["capabilities"]
                .as_array()
                .map(|a| a.iter().any(|v| v == "vision"))
        })
        .unwrap_or_else(|| {
            has(&[
                "vision", "llava", "-vl", "gemma3", "gpt-4o", "gpt-4.1", "gpt-5", "gpt-6",
                "claude-", "gemini-",
            ])
        });
    let mut advertised_levels = Vec::new();
    let push_level = |out: &mut Vec<String>, raw: &str| {
        if let Ok(clean) = crate::normalize_thinking_level(raw)
            && !clean.is_empty()
            && !out.iter().any(|existing| existing == &clean)
        {
            out.push(clean);
        }
    };
    for key in [
        "reasoningEfforts",
        "reasoning_efforts",
        "supported_reasoning_levels",
        "supportedReasoningLevels",
        "thinkingLevels",
        "thinking_levels",
        "effortLevels",
        "effort_levels",
    ] {
        if let Some(items) = info[key].as_array() {
            for item in items {
                if let Some(s) = item.as_str() {
                    push_level(&mut advertised_levels, s);
                } else if let Some(s) = item["effort"]
                    .as_str()
                    .or_else(|| item["id"].as_str())
                    .or_else(|| item["level"].as_str())
                {
                    push_level(&mut advertised_levels, s);
                }
            }
            if !advertised_levels.is_empty() {
                break;
            }
        }
    }
    if advertised_levels.is_empty()
        && let Some(values) = info["thinking"]["values"].as_array()
    {
        for value in values {
            if let Some(s) = value.as_str() {
                push_level(&mut advertised_levels, s);
            }
        }
    }
    let default_thinking_level = info["defaultReasoningEffort"]
        .as_str()
        .or_else(|| info["default_reasoning_effort"].as_str())
        .or_else(|| info["default_reasoning_level"].as_str())
        .or_else(|| info["defaultThinkingLevel"].as_str())
        .or_else(|| info["default_thinking_level"].as_str())
        .and_then(|s| crate::normalize_thinking_level(s).ok())
        .filter(|s| !s.is_empty());
    let thinking = if !advertised_levels.is_empty() {
        true
    } else {
        info["supportsThinkingDepth"]
            .as_bool()
            .or(info["supports_thinking_depth"].as_bool())
            .or_else(|| {
                info["thinking"]["values"].as_array().map(|values| {
                    values
                        .iter()
                        .any(|value| value == true || value.is_string())
                })
            })
            .or_else(|| capability("thinking").or_else(|| capability("reasoning")))
            .or_else(|| info["thinking"].as_bool())
            .or_else(|| info["reasoning"].as_bool())
            .or_else(|| {
                info["capabilities"].as_array().and_then(|items| {
                    items
                        .iter()
                        .any(|v| v == "thinking" || v == "reasoning")
                        .then_some(true)
                })
            })
            .unwrap_or_else(|| match kind {
                Kind::Local if base.ends_with("/api") => false,
                Kind::ResponsesApi
                    if Some(base.trim_end_matches('/'))
                        != crate::connections::default_base(kind).ok() =>
                {
                    true
                }
                Kind::DeviceGoogle | Kind::GeminiApi => has(&["gemini-2.5", "gemini-3", "gemini-4"]),
                Kind::DeviceAnthropic | Kind::MessagesApi => has(&[
                    "opus-4-6",
                    "opus-4-7",
                    "sonnet-4-6",
                    "opus-5",
                    "sonnet-5",
                    "fable-5",
                ]),
                _ => has(&["gpt-5", "gpt-6", "o3", "o4"]),
            })
    };
    let thinking_levels = if !advertised_levels.is_empty() {
        advertised_levels
    } else if thinking {
        match kind {
            Kind::Local if base.ends_with("/api") => vec!["off".into(), "on".into()],
            Kind::DeviceAnthropic | Kind::MessagesApi => vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
                "max".into(),
            ],
            Kind::DeviceGoogle | Kind::GeminiApi => {
                if name.starts_with("gemini-2") {
                    vec!["low".into(), "medium".into(), "high".into()]
                } else if name.starts_with("gemini-3-pro") {
                    vec!["LOW".into(), "HIGH".into()]
                } else {
                    vec!["LOW".into(), "MEDIUM".into(), "HIGH".into()]
                }
            }
            _ => vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
            ],
        }
    } else {
        Vec::new()
    };
    ModelInfo {
        id: id.into(),
        label: info["display_name"]
            .as_str()
            .or_else(|| info["displayName"].as_str())
            .unwrap_or(id)
            .into(),
        supports_vision: vision,
        supports_thinking_depth: !thinking_levels.is_empty(),
        thinking_levels,
        default_thinking_level,
        tier_note: None,
    }
}

impl HttpProvider {
    pub async fn new(kind: Kind, base: &str, key: String, operator: bool) -> Result<Self> {
        Self::with_access(kind, base, Access::Key(key), operator).await
    }

    pub async fn with_access(
        kind: Kind,
        base: &str,
        access: Access,
        operator: bool,
    ) -> Result<Self> {
        let url = Url::parse(base).map_err(|_| Error::Invalid)?;
        let key = match &access {
            Access::Chat { key, .. } | Access::Claude { key, .. } | Access::Key(key) => key,
            Access::Google(credentials) => &credentials.access_token,
        };
        let private_only = url.scheme() == "http" || (kind == Kind::ResponsesApi && key.is_empty());
        let client = guarded(&url, kind == Kind::Local, operator, private_only).await?;
        let authorization = if key.is_empty() {
            None
        } else {
            let value = if matches!(kind, Kind::MessagesApi | Kind::GeminiApi) {
                key.clone()
            } else {
                format!("Bearer {key}")
            };
            let mut header =
                reqwest::header::HeaderValue::from_str(&value).map_err(|_| Error::Invalid)?;
            header.set_sensitive(true);
            Some(header)
        };
        let mut base = url.as_str().trim_end_matches('/').to_owned();
        let suffix = match kind {
            Kind::ResponsesApi => Some("/responses"),
            Kind::MessagesApi => Some("/messages"),
            _ => None,
        };
        if let Some(suffix) = suffix
            && url.path().trim_end_matches('/').ends_with(suffix)
        {
            base.truncate(base.len() - suffix.len());
        }
        if kind == Kind::GeminiApi && !url.path().trim_end_matches('/').ends_with("/v1beta") {
            base.push_str("/v1beta");
        }
        Ok(Self {
            client,
            kind,
            base,
            authorization,
            access,
        })
    }

    fn authorized(&self, mut req: RequestBuilder) -> RequestBuilder {
        if self.kind.messages() {
            req = req.header("anthropic-version", claude::ANTHROPIC_VERSION)
        }
        if let Access::Chat {
            account, fedramp, ..
        } = &self.access
        {
            req = req.header("chatgpt-account-id", account);
            if *fedramp {
                req = req.header("x-openai-fedramp", "true");
            }
        }
        if let Some(value) = &self.authorization {
            let header = match self.kind {
                Kind::MessagesApi => "x-api-key",
                Kind::GeminiApi => "x-goog-api-key",
                _ => "authorization",
            };
            req = req.header(header, value);
        }
        req
    }

    async fn get(&self, path: &str) -> Result<Value> {
        let mut req = self.authorized(self.client.get(format!("{}{path}", self.base)));
        if matches!(self.access, Access::Claude { .. }) {
            req = req.header("anthropic-beta", claude::subscription::CLAUDE_OAUTH_BETA);
        }
        let response = req.send().await?;
        read_json(response.error_for_status()?).await
    }

    fn ollama(&self) -> bool {
        self.kind == Kind::Local && self.base.ends_with("/api")
    }

    // Save the discovered protocol in the URL so asking never probes a second service.
    pub async fn discover(&mut self) -> Result<Vec<ModelInfo>> {
        if self.kind == Kind::Local && !self.base.ends_with("/v1") && !self.ollama() {
            let root = self.base.clone();
            self.base = format!("{root}/api");
            if let Ok(models) = self.models().await {
                return Ok(models);
            }
            self.base = format!("{root}/v1");
        }
        self.models().await
    }

    pub async fn check(&self, model: &ModelInfo, depth: &str) -> Result<()> {
        let mut stream = self.stream(model, depth, None).await?;
        let mut received = false;
        while let Some(chunk) = stream.next().await {
            received |= !chunk?.is_empty()
        }
        if !received {
            return Err(Error::Provider);
        }
        Ok(())
    }
}

impl CompanionProvider for HttpProvider {
    async fn models(&self) -> Result<Vec<ModelInfo>> {
        let path = match self.kind {
            Kind::DeviceOpenai => "/models?client_version=0.106.0",
            _ if self.ollama() => "/tags",
            _ => "/models",
        };
        let body = if let Access::Google(credentials) = &self.access {
            let mut data = json!({});
            if !credentials.project.is_empty() {
                data["project"] = json!(credentials.project);
            }
            let req = self
                .client
                .post(format!("{}/v1internal:fetchAvailableModels", self.base))
                .header("user-agent", google::USER_AGENT_SUBSCRIPTION)
                .json(&data);
            read_json(self.authorized(req).send().await?.error_for_status()?).await?
        } else {
            self.get(path).await?
        };
        if self.kind == Kind::DeviceGoogle
            && let Some(models) = body["models"].as_object()
        {
            return Ok(models
                .iter()
                .filter(|(id, m)| {
                    id.starts_with("gemini-")
                        && id.len() <= 256
                        && m["hidden"] != true
                        && m["disabled"] != true
                })
                .take(512)
                .map(|(id, row)| model_info(id, self.kind, &self.base, row))
                .collect());
        }
        let rows = body["data"]
            .as_array()
            .or_else(|| body["models"].as_array())
            .ok_or(Error::Provider)?;
        let mut models = Vec::new();
        for row in rows.iter().take(512) {
            let Some(id) = row["id"]
                .as_str()
                .or(row["slug"].as_str())
                .or(row["name"].as_str())
                .or(row.as_str())
            else {
                continue;
            };
            let id = if matches!(self.kind, Kind::GeminiApi | Kind::DeviceGoogle) {
                if row["supportedGenerationMethods"]
                    .as_array()
                    .is_some_and(|methods| {
                        !methods
                            .iter()
                            .any(|m| m == "generateContent" || m == "streamGenerateContent")
                    })
                {
                    continue;
                }
                id.strip_prefix("models/").unwrap_or(id)
            } else {
                id
            };
            if id.is_empty()
                || id.len() > 256
                || id.chars().any(char::is_control)
                || row["visibility"] == "hide"
                || row["visibility"] == "hidden"
                || (self.kind != Kind::DeviceOpenai && row["supported_in_api"] == false)
            {
                continue;
            }
            let mut model = model_info(id, self.kind, &self.base, row);
            if self.ollama() && models.len() < 32 && row["capabilities"].is_null() {
                let req = self
                    .client
                    .post(format!("{}/show", self.base))
                    .json(&json!({"model":id}));
                if let Ok(response) = self.authorized(req).send().await
                    && response.status().is_success()
                    && let Ok(details) = read_json(response).await
                {
                    model = model_info(id, self.kind, &self.base, &details)
                }
            }
            models.push(model);
        }
        Ok(models)
    }

    async fn stream(
        &self,
        model: &ModelInfo,
        depth: &str,
        prompt: Option<&Prompt>,
    ) -> Result<Deltas> {
        let turn = Turn::new(model, depth, prompt)?;
        let post = |path: &str| self.authorized(self.client.post(format!("{}{path}", self.base)));
        let request = match self.kind {
            Kind::DeviceGoogle | Kind::GeminiApi => {
                return turn.gemini(self.client.clone(), &self.base, &self.access);
            }
            Kind::Local if self.ollama() => post("/chat")
                .header("accept", "application/x-ndjson")
                .json(&turn.ollama()?),
            Kind::MessagesApi | Kind::DeviceAnthropic => {
                let path = if matches!(self.access, Access::Claude { .. }) {
                    "/messages?beta=true"
                } else {
                    "/messages"
                };
                turn.messages(post(path), &self.access)?
            }
            _ => turn.responses(&self.client, &self.base, self.kind, &self.access)?,
        };
        let response = request.send().await?.error_for_status()?;
        Ok(decode(response, self.ollama(), prompt.is_none()))
    }
}

fn decode_event(event: Value, ollama: bool, probe: bool) -> Result<(Option<String>, bool)> {
    if ollama {
        return Ok((
            event["message"]["content"].as_str().map(str::to_owned),
            event["done"] == true,
        ));
    }
    let text = match event["type"].as_str() {
        Some("response.output_text.delta") => {
            match serde_json::from_value(event).map_err(|_| Error::Provider)? {
                ServerEvent::OutputTextDelta { delta, .. } => Some(delta),
                _ => return Err(Error::Provider),
            }
        }
        Some("content_block_delta") if event["delta"]["type"].is_null() => {
            event["delta"]["text"].as_str().map(str::to_owned)
        }
        Some("content_block_delta") => {
            match serde_json::from_value(event["delta"].clone()).map_err(|_| Error::Provider)? {
                claude::ContentDelta::TextDelta { text } => Some(text),
                _ => None,
            }
        }
        Some("response.completed" | "message_stop") => return Ok((None, true)),
        Some("response.incomplete") if probe => return Ok((None, true)),
        Some("error" | "response.failed" | "response.incomplete") => return Err(Error::Provider),
        _ => None,
    };
    Ok((text, false))
}

// Chunk boundaries can split UTF-8, lines or an entire event. Require the provider's
// terminal event so interrupted answers never become a completed note.
fn decode(mut response: Response, ollama: bool, probe: bool) -> Deltas {
    Box::pin(async_stream::try_stream! {
        let mut pending=Vec::new();
        let mut total=0;
        let mut done=false;
        while let Some(bytes)=response.chunk().await? {
            total+=bytes.len();
            if total>8<<20 {Err(Error::Provider)?}
            pending.extend_from_slice(&bytes);
            let mut start=0;
            for (i,b) in pending.iter().enumerate() {
                if *b!=b'\n' {continue}
                let line=std::str::from_utf8(&pending[start..i]).map_err(|_|Error::Provider)?.trim();
                start=i+1;
                if line.is_empty() {continue}
                let data=if ollama {line} else if let Some(data)=line.strip_prefix("data:") {data.trim()} else {continue};
                if data=="[DONE]" {done=true;break}
                let event:Value=serde_json::from_str(data).map_err(|_|Error::Provider)?;
                if !event["error"].is_null() || !event["response"]["error"].is_null() {Err(Error::Provider)?}
                let (text,terminal) = decode_event(event,ollama,probe)?;
                if let Some(text)=text.filter(|s|!s.is_empty()) {yield text;}
                done=terminal;
                if done {break}
            }
            if done {break}
            pending.drain(..start);
        }
        if !done {Err(Error::Provider)?}
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::SpoilerScope;
    use axum::{
        Json, Router,
        http::HeaderMap,
        routing::{get, post},
    };
    use futures_util::TryStreamExt;

    #[test]
    fn local_depth_requires_an_advertised_control() {
        let supported = |details| {
            model_info("reader", Kind::Local, "http://localhost/api", &details)
                .supports_thinking_depth
        };
        assert!(!supported(json!({})));
        assert!(!supported(json!({"capabilities":["completion"]})));
        assert!(!supported(
            json!({"capabilities":["thinking"], "thinking":{"values":[false]}})
        ));
        assert!(supported(json!({"thinking":{"values":[true,false]}})));
        assert!(supported(
            json!({"thinking":{"values":["low","medium","high"]}})
        ));
        assert!(supported(json!({"capabilities":["thinking"]})));
    }

    #[tokio::test]
    async fn reject_mixed_origins_and_nonlocal_local_servers() {
        for url in [
            "http://example.com",
            "https://localhost",
            "https://127.0.0.1",
            "https://[::1]",
            "https://[::ffff:127.0.0.1]",
            "https://10.0.0.1",
            "https://192.168.0.1",
            "https://100.64.0.1",
            "https://169.254.169.254",
            "https://[fd00:ec2::254]",
            "https://[fe80::1]",
            "https://user:pass@example.com",
            "https://example.com?secret=1",
            "https://example.com#evil",
            "https://168.63.129.16",
            "file:///tmp/a",
        ] {
            assert!(
                HttpProvider::new(Kind::ResponsesApi, url, String::new(), false)
                    .await
                    .is_err()
            );
        }
        for url in [
            "http://169.254.169.254",
            "http://100.100.100.200",
            "http://[::ffff:169.254.169.254]",
        ] {
            assert!(
                HttpProvider::new(Kind::ResponsesApi, url, String::new(), true)
                    .await
                    .is_err()
            );
        }
        for url in [
            "https://example.com",
            "http://192.168.1.1",
            "http://169.254.169.254",
            "http://8.8.8.8",
        ] {
            assert!(
                HttpProvider::new(Kind::Local, url, String::new(), false)
                    .await
                    .is_err()
            );
        }
        assert!(
            HttpProvider::new(Kind::Local, "http://localhost:11434", String::new(), false)
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn api_keys_and_installed_models_use_the_correct_protocol() {
        let router=Router::new()
            .route("/v1/models",get(|headers:HeaderMap|async move {
                assert!(headers.contains_key("authorization") || headers.contains_key("x-api-key"));
                Json(json!({"data":[{"id":"model","supportsVision":true,"supportsThinkingDepth":true}]}))
            }))
            .route("/v1/responses",post(|headers:HeaderMap,Json(body):Json<Value>|async move{
                assert!(headers["authorization"]=="Bearer fixture");
                assert_eq!(body["store"],false);
                assert_eq!(body["stream"],true);
                if body["max_output_tokens"].is_null() {
                    assert_eq!(body["input"][0]["content"][1]["image_url"],"data:image/png;base64,AA==");
                    assert_eq!(body["reasoning"]["effort"],"xhigh");
                }
                "event: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"text\"}\r\n\r\ndata: [DONE]\r\n\r\n"
            }))
            .route("/v1/messages",post(|headers:HeaderMap,Json(body):Json<Value>|async move{
                assert!(headers["x-api-key"]=="fixture" && !headers.contains_key("authorization"));
                assert_eq!(headers["anthropic-version"],"2023-06-01");
                assert_eq!(body["stream"],true);
                if body["max_tokens"]!=5 {
                    assert_eq!(body["system"],"rules");
                    let img=&body["messages"][0]["content"][1];
                    assert_eq!(img["source"],json!({"media_type":"image/png","type":"base64","data":"AA=="}));
                }
                "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"text\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n"
            }))
            .route("/api/tags",get(||async{Json(json!({"models":[{"name":"installed"}]}))}))
            .route("/api/show",post(||async{Json(json!({"capabilities":["vision"]}))}))
            .route("/api/chat",post(|Json(body):Json<Value>|async move{
                if body["options"]["num_predict"]!=5 {assert_eq!(body["messages"][1]["images"][0],"AA==")}
                "{\"message\":{\"content\":\"text\"},\"done\":false}\n{\"done\":true}\n"
            }))
            .route("/redirect/models",get(||async{axum::response::Redirect::temporary("/v1/models")}))
            .route("/broken/messages",post(||async{"data: {\"type\":\"error\",\"error\":{\"message\":\"private\"}}\n\n"}))
            .route("/broken/responses",post(||async{"data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n"}));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let prompt = Prompt {
            scope: SpoilerScope::ThroughHere,
            system: "rules".into(),
            text: "text".into(),
            current_page: 1,
            image: Some("data:image/png;base64,AA==".into()),
        };
        for kind in [Kind::MessagesApi, Kind::ResponsesApi, Kind::Local] {
            let url = if kind == Kind::Local {
                origin.clone()
            } else {
                format!("{origin}/v1")
            };
            let mut service = HttpProvider::new(kind, &url, "fixture".into(), true)
                .await
                .unwrap();
            let models = service.discover().await.unwrap();
            let model = &models[0];
            assert!(model.supports_vision);
            service.check(model, "low").await.unwrap();
            let deltas = service
                .stream(model, "xhigh", Some(&prompt))
                .await
                .unwrap();
            assert_eq!(deltas.try_collect::<Vec<_>>().await.unwrap(), ["text"]);
            if kind != Kind::Local {
                let broken =
                    HttpProvider::new(kind, &format!("{origin}/broken"), "fixture".into(), true)
                        .await
                        .unwrap();
                assert!(broken.check(model, "medium").await.is_err());
            }
        }
        let service = HttpProvider::new(
            Kind::ResponsesApi,
            &format!("{origin}/redirect"),
            "fixture".into(),
            true,
        )
        .await
        .unwrap();
        assert!(service.models().await.is_err());
    }
}

#[cfg(test)]
mod cancellation {
    use super::*;
    use axum::{
        Router,
        body::{Body, Bytes},
        routing::post,
    };
    use std::{convert::Infallible, sync::Arc};
    use tokio::sync::Notify;

    struct Closed(Arc<Notify>);
    impl Drop for Closed {
        fn drop(&mut self) {
            self.0.notify_one()
        }
    }

    #[tokio::test]
    async fn gemini_discovery_cancellation_and_interrupted_answers() {
        use axum::{Json, http::HeaderMap, routing::get};
        crate::client_host::initialize().unwrap();
        let closed = Arc::new(Notify::new());
        let signal = closed.clone();
        const FIRST: &str =
            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"first\"}]}}]}\n\n";
        let router = Router::new()
            .route("/v1beta/models",get(|headers:HeaderMap|async move {
                assert!(headers["x-goog-api-key"]=="fixture" && !headers.contains_key("authorization"));
                Json(json!({"models":[
                    {"name":"models/embedding","supportedGenerationMethods":["embedContent"]},
                    {"name":"models/gemini-3-flash","displayName":"Flash","supportedGenerationMethods":["generateContent"]}
                ]}))
            }))
            .route("/v1beta/models/gemini-3-flash:streamGenerateContent",post(move |headers:HeaderMap|async move {
                assert!(headers["x-goog-api-key"]=="fixture" && !headers.contains_key("authorization"));
                let guard=Closed(signal);
                Body::from_stream(async_stream::stream!{
                    let _guard=guard;
                    yield Ok::<_, Infallible>(Bytes::from_static(FIRST.as_bytes()));
                    std::future::pending::<()>().await;
                })
            }))
            .route("/v1beta/models/truncated:streamGenerateContent",post(||async { FIRST }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let mut http = HttpProvider::new(Kind::GeminiApi, &origin, "fixture".into(), true)
            .await
            .unwrap();
        let models = http.discover().await.unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gemini-3-flash");
        assert_eq!(models[0].label, "Flash");
        assert!(models[0].supports_vision && models[0].supports_thinking_depth);
        let mut response = http.stream(&models[0], "MEDIUM", None).await.unwrap();
        let timeout = Duration::from_secs(5);
        assert_eq!(
            tokio::time::timeout(timeout, response.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            "first"
        );
        drop(response);
        tokio::time::timeout(timeout, closed.notified())
            .await
            .unwrap();
        let truncated = model_info("truncated", http.kind, &http.base, &Value::Null);
        assert!(http.check(&truncated, "LOW").await.is_err());
        for id in [
            "../token",
            "bad?key=redirect",
            "model:otherMethod",
            "%2e%2e",
        ] {
            let invalid = model_info(id, http.kind, &http.base, &Value::Null);
            assert!(matches!(
                http.stream(&invalid, "LOW", None).await,
                Err(Error::Invalid)
            ));
        }
    }

    #[tokio::test]
    async fn dropping_the_answer_closes_the_upstream_stream() {
        let closed = Arc::new(Notify::new());
        let signal = closed.clone();
        let router=Router::new().route("/v1/responses",post(move||async move{
            let guard=Closed(signal);
            Body::from_stream(async_stream::stream!{
                let _guard=guard;
                yield Ok::<_,Infallible>(Bytes::from_static(b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"first\"}\n\n"));
                std::future::pending::<()>().await;
            })
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}/v1", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let http = HttpProvider::new(Kind::Local, &origin, String::new(), false)
            .await
            .unwrap();
        let model = model_info("m", http.kind, &http.base, &Value::Null);
        let mut response = http.stream(&model, "medium", None).await.unwrap();
        assert_eq!(response.next().await.unwrap().unwrap(), "first");
        drop(response);
        tokio::time::timeout(Duration::from_secs(5), closed.notified())
            .await
            .unwrap();
    }
}
