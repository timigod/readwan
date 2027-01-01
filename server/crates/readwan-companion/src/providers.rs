//! HTTP adapters share discovery, request limits and a cancellation-safe streaming decoder.
use crate::{
    Error, ProviderKind as Kind, Result,
    prompt::Prompt,
    rules::{ModelInfo, ThinkingControl},
};
use crate::{device_auth::Access, wire::Turn};
use futures_util::{StreamExt, stream::BoxStream};
use nanocode_backend_antigravity_client as google;
use nanocode_backend_claude_client as claude;
use nanocode_backend_codex_client::responses::ServerEvent;
use reqwest::{Client, RequestBuilder, Response, redirect::Policy};
use serde_json::{Value, json};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Mutex,
    time::Duration,
};
use url::{Host, Url};

#[derive(Debug, PartialEq)]
pub(crate) enum Delta {
    Text(String),
    Local(String),
    Finish(String),
    Failure(&'static str, &'static str),
}
pub(crate) type Deltas = BoxStream<'static, Result<Delta>>;
pub(crate) trait CompanionProvider {
    async fn models(&self, selected: Option<&str>) -> Result<Vec<ModelInfo>>;
    async fn stream(
        &self,
        model: &ModelInfo,
        depth: &str,
        control: ThinkingControl,
        prompt: Option<&Prompt>,
    ) -> Result<Deltas>;
}

// Providers are recreated for each turn. Remember only confirmed incompatibilities,
// never credentials, errors or book data. Probes never negotiate search.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SearchKey(Kind, String, String);
static WITHOUT_SEARCH: Mutex<Vec<(SearchKey, std::time::Instant)>> = Mutex::new(Vec::new());

impl SearchKey {
    fn available(&self) -> bool {
        let mut cache = WITHOUT_SEARCH.lock().unwrap();
        cache.retain(|(_, at)| at.elapsed() < Duration::from_secs(1800));
        !cache.iter().any(|(k, _)| k == self)
    }

    pub(crate) fn unsupported(self) {
        let mut cache = WITHOUT_SEARCH.lock().unwrap();
        if !cache.iter().any(|(k, _)| k == &self) {
            if cache.len() >= 128 {
                cache.remove(0);
            }
            cache.push((self, std::time::Instant::now()));
        }
    }
}

pub(crate) fn search_available(kind: Kind, base: &str, model: &str) -> bool {
    !(kind == Kind::Local && base.ends_with("/api"))
        && SearchKey(kind, base.into(), model.into()).available()
}

pub(crate) fn search_error(body: &Value) -> bool {
    let error = &body["error"];
    let param = error["param"].as_str().unwrap_or_default();
    param == "tools"
        || param.starts_with("tools[")
        || param.starts_with("tools.")
        || ["code", "type"].iter().any(|k| {
            matches!(
                error[k].as_str(),
                Some(
                    "unsupported_tool"
                        | "unsupported_tools"
                        | "web_search_not_supported"
                        | "unsupported_web_search"
                )
            )
        })
        || error["message"].as_str().is_some_and(|m| {
            m.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|v| matches!(v, "web_search" | "web_search_20250305" | "google_search"))
        })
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

fn vision_support(info: &Value) -> Option<bool> {
    let capability = |name: &str| {
        let value = &info["capabilities"][name];
        value.as_bool().or_else(|| value["supported"].as_bool())
    };
    info["supportsVision"]
        .as_bool()
        .or(info["supports_vision"].as_bool())
        .or_else(|| capability("image_input"))
        .or_else(|| capability("vision"))
        .or_else(|| {
            info["input_modalities"]
                .as_array()
                .map(|items| items.iter().any(|v| v == "image"))
        })
        .or_else(|| {
            info["modalities"]["input"]
                .as_array()
                .map(|items| items.iter().any(|v| v == "image"))
        })
        .or_else(|| {
            info["capabilities"]
                .as_array()
                .map(|items| items.iter().any(|v| v == "vision"))
        })
}

pub(crate) fn model_info(id: &str, kind: Kind, base: &str, info: &Value) -> ModelInfo {
    let capability = |key: &str| {
        let value = &info["capabilities"][key];
        value.as_bool().or_else(|| value["supported"].as_bool())
    };
    let default_vision = matches!(
        kind,
        Kind::MessagesApi
            | Kind::DeviceAnthropic
            | Kind::GeminiApi
            | Kind::DeviceGoogle
            | Kind::DeviceOpenai
    );
    let vision = vision_support(info).unwrap_or(default_vision);
    let mut advertised_levels = Vec::new();
    let push_level = |out: &mut Vec<String>, raw: &str| {
        if let Ok(clean) = crate::validate_thinking_level(raw)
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
        .and_then(|s| crate::validate_thinking_level(s).ok())
        .filter(|s| !s.is_empty());
    let thinking_control = if !advertised_levels.is_empty() {
        ThinkingControl::Levels
    } else if kind == Kind::Local
        && base.ends_with("/api")
        && info["thinking"]["values"]
            .as_array()
            .map(|items| items.iter().any(|value| value == true))
            .or_else(|| info["supportsThinkingDepth"].as_bool())
            .or_else(|| info["supports_thinking_depth"].as_bool())
            .or_else(|| capability("thinking").or_else(|| capability("reasoning")))
            .or_else(|| info["thinking"].as_bool())
            .or_else(|| info["reasoning"].as_bool())
            .or_else(|| {
                info["capabilities"]
                    .as_array()
                    .map(|items| items.iter().any(|v| v == "thinking" || v == "reasoning"))
            })
            .unwrap_or(false)
    {
        ThinkingControl::Boolean
    } else {
        ThinkingControl::None
    };
    // Keep the two switch labels for older clients. They are never native string levels.
    let thinking_levels = match thinking_control {
        ThinkingControl::Boolean => vec!["off".into(), "on".into()],
        _ => advertised_levels,
    };
    ModelInfo {
        id: id.into(),
        label: info["display_name"]
            .as_str()
            .or_else(|| info["displayName"].as_str())
            .unwrap_or(id)
            .into(),
        supports_vision: vision,
        supports_thinking_depth: thinking_control != ThinkingControl::None,
        thinking_control,
        advertised_thinking_levels: thinking_control == ThinkingControl::Levels,
        default_thinking_level: default_thinking_level
            .filter(|level| thinking_levels.contains(level)),
        thinking_levels,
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
        self.discover_selected(None).await
    }

    pub async fn discover_selected(&mut self, selected: Option<&str>) -> Result<Vec<ModelInfo>> {
        if self.kind == Kind::Local && !self.base.ends_with("/v1") && !self.ollama() {
            let root = self.base.clone();
            self.base = format!("{root}/api");
            if let Ok(models) = self.catalog(selected).await {
                return Ok(models);
            }
            self.base = format!("{root}/v1");
        }
        self.catalog(selected).await
    }

    // Cache only public capabilities for local installations. The digest changes on model replacement.
    async fn detail(&self, id: &str, digest: &str) -> Option<ModelInfo> {
        use std::{collections::HashMap, sync::LazyLock, time::Instant};
        type Details = HashMap<(String, String, String), (Instant, ModelInfo)>;
        static CACHE: LazyLock<std::sync::Mutex<Details>> = LazyLock::new(Default::default);
        let key = (self.base.clone(), id.into(), digest.into());
        let cacheable = self.authorization.is_none();
        if cacheable
            && let Some((at, model)) = CACHE.lock().ok()?.get(&key)
            && at.elapsed() < Duration::from_secs(120)
        {
            return Some(model.clone());
        }
        let req = self
            .client
            .post(format!("{}/show", self.base))
            .json(&json!({"model":id}));
        let response = self
            .authorized(req)
            .timeout(Duration::from_millis(600))
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?;
        let body = read_json(response).await.ok()?;
        let model = model_info(id, self.kind, &self.base, &body);
        if cacheable {
            let mut cache = CACHE.lock().ok()?;
            if cache.len() >= 128 {
                cache.clear()
            }
            cache.insert(key, (Instant::now(), model.clone()));
        }
        Some(model)
    }

    pub async fn catalog(&self, selected: Option<&str>) -> Result<Vec<ModelInfo>> {
        let mut models = self.models(selected).await?;
        if self.ollama()
            && let Some(id) = selected
            && !models.iter().any(|m| m.id == id)
            && let Some(model) = self.detail(id, "").await
        {
            models.push(model)
        }
        Ok(models)
    }

    pub async fn check(&self, model: &ModelInfo, depth: &str) -> Result<()> {
        let mut stream = self
            .stream(model, depth, model.thinking_control.selection(depth), None)
            .await?;
        let mut received = false;
        while let Some(chunk) = stream.next().await {
            match chunk? {
                Delta::Text(s) | Delta::Local(s) => received |= !s.is_empty(),
                Delta::Finish(_) => {
                    return if received {
                        Ok(())
                    } else {
                        Err(Error::Provider)
                    };
                }
                Delta::Failure(..) => return Err(Error::Provider),
            }
        }
        Err(Error::Provider)
    }
}

impl CompanionProvider for HttpProvider {
    async fn models(&self, selected: Option<&str>) -> Result<Vec<ModelInfo>> {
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
        let mut details = Vec::new();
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
            let model = model_info(id, self.kind, &self.base, row);
            if self.ollama()
                && (vision_support(row).is_none()
                    || model.thinking_control != ThinkingControl::Levels)
            {
                details.push((
                    models.len(),
                    vision_support(row),
                    id.to_owned(),
                    row["digest"].as_str().unwrap_or_default().to_owned(),
                ));
            }
            models.push(model);
        }
        details.sort_by_key(|(_, _, id, _)| Some(id.as_str()) != selected);
        details.truncate(32);
        let mut lookups =
            futures_util::stream::iter(details)
                .map(|(i, vision, id, digest)| async move {
                    (i, vision, self.detail(&id, &digest).await)
                })
                .buffer_unordered(4);
        let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
        while let Ok(Some((i, vision, detail))) =
            tokio::time::timeout_at(deadline, lookups.next()).await
        {
            if let Some(detail) = detail {
                let model = &mut models[i];
                model.supports_vision = vision.unwrap_or(detail.supports_vision);
                if model.thinking_control == ThinkingControl::None
                    || (model.thinking_control == ThinkingControl::Boolean
                        && detail.thinking_control == ThinkingControl::Levels)
                {
                    model.thinking_control = detail.thinking_control;
                    model.supports_thinking_depth = detail.supports_thinking_depth;
                    model.advertised_thinking_levels = detail.advertised_thinking_levels;
                    model.thinking_levels = detail.thinking_levels;
                    model.default_thinking_level = detail.default_thinking_level;
                }
            }
        }
        Ok(models)
    }

    async fn stream(
        &self,
        model: &ModelInfo,
        depth: &str,
        control: ThinkingControl,
        prompt: Option<&Prompt>,
    ) -> Result<Deltas> {
        let turn = Turn::new(model, depth, control, prompt)?;
        self.send_turn(turn, model, prompt.is_some()).await
    }
}

impl HttpProvider {
    pub(crate) async fn pick(
        &self,
        model: &ModelInfo,
        text: &str,
        schema: &Value,
    ) -> Result<String> {
        let mut stream = self
            .send_turn(Turn::pick(model, text, schema), model, false)
            .await?;
        let mut answer = String::new();
        while let Some(delta) = stream.next().await {
            match delta? {
                Delta::Text(s) | Delta::Local(s) if answer.len() + s.len() <= 128 => {
                    answer.push_str(&s)
                }
                Delta::Finish(reason)
                    if matches!(reason.as_str(), "completed" | "end_turn" | "stop" | "STOP") =>
                {
                    return Ok(answer);
                }
                _ => return Err(Error::Provider),
            }
        }
        Err(Error::Provider)
    }

    async fn send_turn(
        &self,
        turn: Turn<'_>,
        model: &ModelInfo,
        allow_search: bool,
    ) -> Result<Deltas> {
        let post = |path: &str| self.authorized(self.client.post(format!("{}{path}", self.base)));
        let key = SearchKey(self.kind, self.base.clone(), model.id.clone());
        let search = allow_search && !self.ollama() && key.available();
        if matches!(self.kind, Kind::DeviceGoogle | Kind::GeminiApi) {
            return turn.gemini(
                self.client.clone(),
                &self.base,
                &self.access,
                search.then_some(key),
            );
        }
        let request = |search| match self.kind {
            Kind::Local if self.ollama() => Ok(post("/chat")
                .header("accept", "application/x-ndjson")
                .json(&turn.ollama()?)),
            Kind::MessagesApi | Kind::DeviceAnthropic => {
                let path = if matches!(self.access, Access::Claude { .. }) {
                    "/messages?beta=true"
                } else {
                    "/messages"
                };
                turn.messages(post(path), &self.access, search)
            }
            _ => turn.responses(&self.client, &self.base, self.kind, &self.access, search),
        };
        let failure = |code, message| -> Deltas {
            Box::pin(futures_util::stream::once(async move {
                Ok(Delta::Failure(code, message))
            }))
        };
        let mut retry = false;
        let mut unsupported = false;
        let response = loop {
            let response = match request(search && !retry)?.send().await {
                Ok(r) => r,
                Err(e) if e.is_timeout() => {
                    return Ok(failure("timeout", "The service took too long. Try again."));
                }
                Err(_) => return Err(Error::Provider),
            };
            match response.status().as_u16() {
                401 | 403 => return Err(Error::SignIn),
                429 => {
                    return Ok(failure(
                        "rate_limit",
                        "Too many questions. Try again in a moment.",
                    ));
                }
                413 => {
                    return Ok(failure(
                        "context_length",
                        "Too much text. Try a shorter passage.",
                    ));
                }
                400 => {
                    let data = read_json(response).await.unwrap_or_default();
                    if matches!(
                        data["error"]["code"].as_str(),
                        Some("context_length_exceeded" | "context_window_exceeded")
                    ) {
                        return Ok(failure(
                            "context_length",
                            "Too much text. Try a shorter passage.",
                        ));
                    }
                    // Compatible endpoints may send a plain 400 without a structured
                    // parameter name. Change only tools, once, before any output.
                    if search && !retry {
                        unsupported = search_error(&data);
                        retry = true;
                        continue;
                    }
                    return Err(Error::Provider);
                }
                _ => break response.error_for_status()?,
            }
        };
        if unsupported {
            key.unsupported();
        }
        Ok(decode(response, self.ollama()))
    }
}

#[derive(Default)]
struct Decoder {
    stop: Option<String>,
}

impl Decoder {
    fn event(&mut self, event: Value, local: bool) -> Result<(Option<Delta>, Option<String>)> {
        if local {
            return Ok((
                event["message"]["content"]
                    .as_str()
                    .map(|s| Delta::Local(s.into())),
                (event["done"] == true)
                    .then(|| event["done_reason"].as_str().unwrap_or("unknown").into()),
            ));
        }
        let text = match event["type"].as_str() {
            Some("response.output_text.delta") => {
                match serde_json::from_value(event).map_err(|_| Error::Provider)? {
                    ServerEvent::OutputTextDelta { delta, .. } => Some(delta),
                    _ => return Err(Error::Provider),
                }
            }
            // Only answer text belongs to the note. Tool arguments, citations,
            // search results and output_item snapshots are not answer deltas.
            Some("content_block_delta") if event["delta"]["type"] == "text_delta" => {
                match serde_json::from_value(event["delta"].clone()).map_err(|_| Error::Provider)? {
                    claude::ContentDelta::TextDelta { text } => Some(text),
                    _ => None,
                }
            }
            Some("message_delta") => {
                if let Some(reason) = event["delta"]["stop_reason"].as_str() {
                    self.stop = Some(reason.into())
                }
                None
            }
            Some("message_stop") => {
                return Ok((
                    None,
                    Some(self.stop.take().unwrap_or_else(|| "unknown".into())),
                ));
            }
            Some("response.completed" | "response.incomplete") => {
                let response = &event["response"];
                let reason = response["incomplete_details"]["reason"]
                    .as_str()
                    .or(response["status"].as_str())
                    .unwrap_or(if event["type"] == "response.completed" {
                        "completed"
                    } else {
                        "incomplete"
                    });
                return Ok((None, Some(reason.into())));
            }
            Some("error" | "response.failed") => return Err(Error::Provider),
            _ => None,
        };
        Ok((text.map(Delta::Text), None))
    }
}

// Chunk boundaries can split UTF-8, lines or an entire event. Require the provider's
// terminal event so interrupted answers never become a completed note.
fn decode(mut response: Response, ollama: bool) -> Deltas {
    Box::pin(async_stream::try_stream! {
        let mut pending=Vec::new();
        let mut total=0;
        let mut decoder=Decoder::default();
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
                if data=="[DONE]" {Err(Error::Provider)?}
                let event:Value=serde_json::from_str(data).map_err(|_|Error::Provider)?;
                if !event["error"].is_null() || !event["response"]["error"].is_null() {Err(Error::Provider)?}
                let (text,terminal) = decoder.event(event,ollama)?;
                if let Some(text)=text {yield text;}
                if let Some(reason)=terminal {yield Delta::Finish(reason);return}
            }
            pending.drain(..start);
        }
        Err(Error::Provider)?;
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

    #[tokio::test]
    async fn search_fallback_preserves_schema_and_is_cached_per_endpoint_and_model() {
        use axum::http::StatusCode;
        crate::client_host::initialize().unwrap();
        for kind in [Kind::ResponsesApi, Kind::MessagesApi, Kind::GeminiApi] {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let router = Router::new().fallback(post(move |Json(body): Json<Value>| async move {
                let tools = &body["tools"];
                let search = !tools.is_null();
                let (schema, reply) = match kind {
                    Kind::ResponsesApi => {
                        if search { assert_eq!(tools, &json!([{"type":"web_search"}])); }
                        (&body["text"]["format"]["schema"], "data: {\"type\":\"response.completed\"}\n\n")
                    }
                    Kind::MessagesApi => {
                        if search { assert_eq!(tools[0]["name"], "web_search"); }
                        (&body["output_config"]["format"]["schema"], "data: {\"type\":\"message_stop\"}\n\n")
                    }
                    _ => {
                        if search { assert_eq!(tools, &json!([{"google_search":{}}])); }
                        (&body["generationConfig"]["responseJsonSchema"], "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}\n\n")
                    }
                };
                assert_eq!(schema, &crate::prompt::schema());
                tx.send(search).unwrap();
                if search && body["model"]=="transient" {
                    (StatusCode::BAD_REQUEST, r#"{"error":{"param":"input","type":"invalid_request_error"}}"#)
                } else if search {
                    (StatusCode::BAD_REQUEST, r#"{"error":{"param":"tools"}}"#)
                } else {
                    (StatusCode::OK, reply)
                }
            }));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let prompt = serde_json::from_value::<crate::prompt::Ask>(json!({
                "threadId":"id","editionId":"ed","editionHash":"hash","format":"comic",
                "direction":"ltr","focus":{"kind":"page"},"before":[],"horizonLabel":"page 7",
                "currentPage":7,"horizonFraction":0.05,"question":"Who?","history":[]
            }))
            .unwrap()
            .build()
            .unwrap();
            for (path, id, first) in [
                ("", "one", true),
                ("", "one", false),
                ("", "two", true),
                ("/other", "one", true),
                ("", "transient", true),
                ("", "transient", true),
            ] {
                if id == "transient" && kind == Kind::GeminiApi {
                    continue;
                }
                let service =
                    HttpProvider::new(kind, &format!("{base}{path}"), "fixture".into(), true)
                        .await
                        .unwrap();
                let model = model_info(id, kind, &base, &Value::Null);
                let parts = service
                    .stream(&model, "", ThinkingControl::None, Some(&prompt))
                    .await
                    .unwrap()
                    .try_collect::<Vec<_>>()
                    .await
                    .unwrap();
                assert!(matches!(parts.last(), Some(Delta::Finish(_))));
                if first {
                    assert!(rx.try_recv().unwrap());
                }
                assert!(!rx.try_recv().unwrap());
                assert!(rx.try_recv().is_err());
            }
        }
    }

    #[test]
    fn search_events_never_become_prose_or_finish_the_answer() {
        let mut decoder = Decoder::default();
        for event in [
            json!({"type":"response.web_search_call.searching"}),
            json!({"type":"response.web_search_call.completed"}),
            json!({"type":"response.output_item.added","item":{"type":"web_search_call"}}),
            json!({"type":"response.output_item.done","item":{"type":"message","text":"duplicate"}}),
            json!({"type":"content_block_start","content_block":{"type":"web_search_tool_result"}}),
            json!({"type":"content_block_delta","delta":{"type":"citations_delta","citation":{}}}),
            json!({"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"query"}}),
        ] {
            assert_eq!(decoder.event(event, false).unwrap(), (None, None));
        }
        assert!(
            decoder
                .event(json!({"type":"response.failed"}), false)
                .is_err()
        );
    }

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
    async fn local_details_prioritize_the_selection_and_reuse_recent_results() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let requests = Arc::new(AtomicUsize::new(0));
        let observed = requests.clone();
        let router = Router::new()
            .route(
                "/api/tags",
                get(|| async {
                    let mut rows = vec![json!({"name":"explicit","supportsVision":false})];
                    rows.extend(
                        (0..36).map(|i| json!({"name":format!("book-{i}"),"digest":"one"})),
                    );
                    Json(json!({"models":rows}))
                }),
            )
            .route(
                "/api/show",
                post(move || async move {
                    observed.fetch_add(1, Ordering::Relaxed);
                    Json(json!({"capabilities":["vision"]}))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/api", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let service = HttpProvider::new(Kind::Local, &base, String::new(), true)
            .await
            .unwrap();
        for _ in 0..2 {
            let models = service.catalog(Some("book-35")).await.unwrap();
            assert!(!models[0].supports_vision);
            assert!(models[36].supports_vision);
            assert_eq!(requests.load(Ordering::Relaxed), 32);
        }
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
                assert_eq!(body["tools"].is_null(), !body["max_output_tokens"].is_null());
                if body["max_output_tokens"].is_null() {
                    assert_eq!(body["input"].as_array().unwrap().last().unwrap()["content"][1]["image_url"],"data:image/png;base64,AA==");
                    assert_eq!(body["reasoning"]["effort"],"xhigh");
                }
                "event: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"text\"}\r\n\r\ndata: {\"type\":\"response.completed\"}\r\n\r\n"
            }))
            .route("/v1/messages",post(|headers:HeaderMap,Json(body):Json<Value>|async move{
                assert!(headers["x-api-key"]=="fixture" && !headers.contains_key("authorization"));
                assert_eq!(headers["anthropic-version"],"2023-06-01");
                assert_eq!(body["stream"],true);
                assert_eq!(body["tools"].is_null(), body["max_tokens"]==5);
                if body["max_tokens"]!=5 {
                    assert_eq!(body["system"],"rules");
                    let img=&body["messages"].as_array().unwrap().last().unwrap()["content"][1];
                    assert_eq!(img["source"],json!({"media_type":"image/png","type":"base64","data":"AA=="}));
                }
                "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"text\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n"
            }))
            .route("/api/tags",get(||async{Json(json!({"models":[{"name":"installed"}]}))}))
            .route("/api/show",post(||async{Json(json!({"capabilities":["vision"]}))}))
            .route("/api/chat",post(|Json(body):Json<Value>|async move{
                if body["options"]["num_predict"]!=5 {assert_eq!(body["messages"][2]["images"][0],"AA==")}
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
            book: "source".into(),
            cache_key: "edition".into(),
            history: vec![],
            current: None,
            selection: None,
            sources: vec![],
            reflow: false,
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
                .stream(model, "xhigh", ThinkingControl::Levels, Some(&prompt))
                .await
                .unwrap();
            let parts = deltas.try_collect::<Vec<_>>().await.unwrap();
            assert!(matches!(&parts[0],Delta::Text(t)|Delta::Local(t) if t=="text"));
            assert!(matches!(&parts[1], Delta::Finish(_)));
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
        assert!(service.models(None).await.is_err());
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
        assert!(models[0].supports_vision && !models[0].supports_thinking_depth);
        let mut response = http
            .stream(&models[0], "MEDIUM", ThinkingControl::Levels, None)
            .await
            .unwrap();
        let timeout = Duration::from_secs(5);
        assert_eq!(
            tokio::time::timeout(timeout, response.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            Delta::Text("first".into())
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
                http.stream(&invalid, "LOW", ThinkingControl::Levels, None)
                    .await,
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
        let mut response = http
            .stream(&model, "medium", ThinkingControl::Levels, None)
            .await
            .unwrap();
        assert_eq!(
            response.next().await.unwrap().unwrap(),
            Delta::Text("first".into())
        );
        drop(response);
        tokio::time::timeout(Duration::from_secs(5), closed.notified())
            .await
            .unwrap();
    }
}

#[cfg(test)]
mod protocol_tests {
    use super::*;
    #[test]
    fn capability_metadata_beats_the_name() {
        assert!(!model_info("revision-2", Kind::Local, "", &Value::Null).supports_vision);
        assert!(
            model_info(
                "unknown",
                Kind::Local,
                "",
                &json!({"capabilities":["vision"]})
            )
            .supports_vision
        );
        assert!(
            !model_info(
                "vision",
                Kind::Local,
                "",
                &json!({"supportsVision":false,"capabilities":["vision"]})
            )
            .supports_vision
        );
        assert!(
            model_info(
                "gpt-6.3-astra",
                Kind::ResponsesApi,
                "",
                &json!({"modalities":{"input":["text","image"],"output":["text"]}})
            )
            .supports_vision
        );
        assert!(
            !model_info(
                "gemini-text-only",
                Kind::GeminiApi,
                "",
                &json!({"supportsVision":false})
            )
            .supports_vision
        );
    }
    #[test]
    fn final_text_and_real_stop_reason_are_preserved() {
        let mut decoder = Decoder::default();
        decoder
            .event(
                json!({"type":"message_delta","delta":{"stop_reason":"max_tokens"}}),
                false,
            )
            .unwrap();
        assert_eq!(
            decoder
                .event(json!({"type":"message_stop"}), false)
                .unwrap()
                .1
                .as_deref(),
            Some("max_tokens")
        );
        assert_eq!(
            decoder
                .event(
                    json!({"message":{"content":"half"},"done":true,"done_reason":"length"}),
                    true
                )
                .unwrap(),
            (Some(Delta::Local("half".into())), Some("length".into()))
        );
        assert_eq!(decoder.event(json!({"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}),false).unwrap().1.as_deref(),Some("max_output_tokens"));
    }
}

#[cfg(test)]
mod capability_tests {
    use super::*;

    #[test]
    fn unrelated_errors_are_not_capability_evidence_and_expired_entries_are_retried() {
        for e in [
            json!({"error":{"type":"invalid_request_error","param":"input"}}),
            json!({"error":{"code":"context_length_exceeded"}}),
            json!(null),
        ] {
            assert!(!search_error(&e));
        }
        assert!(search_error(&json!({"error":{"param":"tools[0].type"}})));
        let key = SearchKey(Kind::MessagesApi, "endpoint".into(), "choice".into());
        key.clone().unsupported();
        assert!(!key.available());
        WITHOUT_SEARCH
            .lock()
            .unwrap()
            .iter_mut()
            .find(|(k, _)| *k == key)
            .unwrap()
            .1 -= Duration::from_secs(1801);
        assert!(key.available());
        assert!(!search_available(
            Kind::Local,
            "http://localhost/api",
            "one"
        ));
    }
}
