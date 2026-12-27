//! HTTP adapters share discovery, request limits and a cancellation-safe streaming decoder.
use crate::{Depth, Error, ProviderKind as Kind, Result, prompt::Prompt, rules::ModelInfo};
use futures_util::{StreamExt, stream::BoxStream};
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
        depth: Depth,
        prompt: Option<&Prompt>,
    ) -> Result<Deltas>;
}

pub(crate) struct HttpProvider {
    client: Client,
    kind: Kind,
    pub base: String,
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

fn check_origin(url: &Url, local: bool, operator: bool) -> Result<()> {
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(url.scheme() == "https" || ((local || operator) && url.scheme() == "http"))
    {
        return Err(Error::Invalid);
    }
    let permitted = match url.host().ok_or(Error::Invalid)? {
        Host::Ipv4(ip) => address_ok(ip.into(), local, operator),
        Host::Ipv6(ip) => address_ok(ip.into(), local, operator),
        Host::Domain(host) => {
            (!local || host == "localhost") && host.split('.').next() != Some("bo-runtime-lhr-1")
        }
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
async fn guarded(url: &Url, local: bool, operator: bool) -> Result<Client> {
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
        || !addresses
            .iter()
            .all(|addr| address_ok(addr.ip(), local, operator))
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

pub(crate) fn model_info(id: &str, kind: Kind, info: &Value) -> ModelInfo {
    let name = id.to_ascii_lowercase();
    let has = |tokens: &[&str]| tokens.iter().any(|s| name.contains(s));
    let vision = info["supportsVision"]
        .as_bool()
        .or(info["supports_vision"].as_bool())
        .or_else(|| info["capabilities"]["image_input"]["supported"].as_bool())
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
                "claude-",
            ])
        });
    let thinking = info["supportsThinkingDepth"]
        .as_bool()
        .or(info["supports_thinking_depth"].as_bool())
        .or_else(|| {
            info["supported_reasoning_levels"]
                .as_array()
                .map(|v| !v.is_empty())
        })
        .unwrap_or_else(|| !kind.messages() && has(&["gpt-5", "gpt-6", "o3", "o4"]));
    ModelInfo {
        id: id.into(),
        label: info["display_name"].as_str().unwrap_or(id).into(),
        supports_vision: vision,
        supports_thinking_depth: thinking,
        tier_note: None,
    }
}

impl HttpProvider {
    pub async fn new(kind: Kind, base: &str, key: String, operator: bool) -> Result<Self> {
        let url = Url::parse(base).map_err(|_| Error::Invalid)?;
        let client = guarded(&url, kind == Kind::Local, operator).await?;
        let authorization = if key.is_empty() {
            None
        } else {
            let value = if kind == Kind::MessagesApi {
                key
            } else {
                format!("Bearer {key}")
            };
            let mut header =
                reqwest::header::HeaderValue::from_str(&value).map_err(|_| Error::Invalid)?;
            header.set_sensitive(true);
            Some(header)
        };
        Ok(Self {
            client,
            kind,
            base: url.as_str().trim_end_matches('/').to_owned(),
            authorization,
        })
    }

    fn authorized(&self, mut req: RequestBuilder) -> RequestBuilder {
        if self.kind.messages() {
            req = req.header("anthropic-version", "2023-06-01")
        }
        if let Some(value) = &self.authorization {
            let header = if self.kind == Kind::MessagesApi {
                "x-api-key"
            } else {
                "authorization"
            };
            req = req.header(header, value);
        }
        req
    }

    async fn get(&self, path: &str) -> Result<Value> {
        let response = self
            .authorized(self.client.get(format!("{}{path}", self.base)))
            .send()
            .await?;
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

    pub async fn check(&self, model: &ModelInfo, depth: Depth) -> Result<()> {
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
        let body = self.get(path).await?;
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
            if id.is_empty()
                || id.len() > 256
                || id.chars().any(char::is_control)
                || row["visibility"] == "hide"
                || row["visibility"] == "hidden"
                || (self.kind != Kind::DeviceOpenai && row["supported_in_api"] == false)
            {
                continue;
            }
            let mut model = model_info(id, self.kind, row);
            if self.ollama() && models.len() < 32 && row["capabilities"].is_null() {
                let req = self
                    .client
                    .post(format!("{}/show", self.base))
                    .json(&json!({"model":id}));
                if let Ok(response) = self.authorized(req).send().await
                    && response.status().is_success()
                    && let Ok(details) = read_json(response).await
                {
                    model = model_info(id, self.kind, &details)
                }
            }
            models.push(model);
        }
        Ok(models)
    }

    async fn stream(
        &self,
        model: &ModelInfo,
        depth: Depth,
        prompt: Option<&Prompt>,
    ) -> Result<Deltas> {
        let system = prompt.map_or("Reply with OK.", |p| p.system.as_str());
        let text = prompt.map_or("Ready?", |p| p.text.as_str());
        let image = prompt.and_then(|p| p.image.as_deref());
        if image.is_some() && !model.supports_vision {
            return Err(Error::Vision);
        }
        let effort = match depth {
            Depth::Short => "low",
            Depth::Medium => "medium",
            Depth::Long => "high",
        };
        let (path, body) = if self.ollama() {
            let mut user = json!({"role":"user","content":text});
            if let Some(url) = image {
                user["images"] = json!([url.split_once(',').ok_or(Error::Invalid)?.1])
            }
            (
                "/chat",
                json!({"model":model.id,"stream":true,"messages":[{"role":"system","content":system},user],
                "options":{"num_predict":if prompt.is_some(){1024}else{5}}}),
            )
        } else if self.kind.messages() {
            let mut content = vec![json!({"type":"text","text":text})];
            if let Some(url) = image {
                let (mime, data) = url.split_once(";base64,").ok_or(Error::Invalid)?;
                content.push(json!({"type":"image","source":{"type":"base64","media_type":mime.trim_start_matches("data:"),"data":data}}));
            }
            let mut body = json!({"model":model.id,"stream":true,"system":system,"messages":[{"role":"user","content":content}],
                "max_tokens":if prompt.is_some(){1024}else{5}});
            if model.supports_thinking_depth && prompt.is_some() {
                body["output_config"] = json!({"effort":effort})
            }
            ("/messages", body)
        } else {
            let mut content = vec![json!({"type":"input_text","text":text})];
            if let Some(url) = image {
                content.push(json!({"type":"input_image","image_url":url}))
            }
            let mut body = json!({"model":model.id,"stream":true,"store":false,"instructions":system,
                "input":[{"role":"user","content":content}]});
            if prompt.is_none() {
                body["max_output_tokens"] = json!(5)
            }
            if model.supports_thinking_depth {
                body["reasoning"] = json!({"effort":effort})
            }
            ("/responses", body)
        };
        let response = self
            .authorized(self.client.post(format!("{}{path}", self.base)))
            .json(&body)
            .send()
            .await?
            .error_for_status()?;
        Ok(decode(response, self.ollama(), prompt.is_none()))
    }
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
                let delta=if ollama {
                    done=event["done"]==true;
                    event["message"]["content"].as_str()
                } else {
                    match event["type"].as_str() {
                        Some("response.output_text.delta")=>event["delta"].as_str(),
                        Some("content_block_delta") if event["delta"]["type"]=="text_delta" || event["delta"]["type"].is_null()=>event["delta"]["text"].as_str(),
                        Some("response.completed"|"message_stop")=>{done=true;None}
                        Some("response.incomplete") if probe=>{done=true;None}
                        Some("error"|"response.failed"|"response.incomplete")=>Err(Error::Provider)?,
                        _=>None
                    }
                };
                if let Some(text)=delta && !text.is_empty() { yield text.to_owned() }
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
                if body["max_output_tokens"]!=5 {
                    assert_eq!(body["input"][0]["content"][1]["image_url"],"data:image/png;base64,AA==");
                    assert_eq!(body["reasoning"]["effort"],"high");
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
            service.check(model, Depth::Short).await.unwrap();
            let deltas = service
                .stream(model, Depth::Long, Some(&prompt))
                .await
                .unwrap();
            assert_eq!(deltas.try_collect::<Vec<_>>().await.unwrap(), ["text"]);
            if kind != Kind::Local {
                let broken =
                    HttpProvider::new(kind, &format!("{origin}/broken"), "fixture".into(), true)
                        .await
                        .unwrap();
                assert!(broken.check(model, Depth::Medium).await.is_err());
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
        let model = model_info("m", Kind::Local, &Value::Null);
        let mut response = http.stream(&model, Depth::Medium, None).await.unwrap();
        assert_eq!(response.next().await.unwrap().unwrap(), "first");
        drop(response);
        tokio::time::timeout(Duration::from_secs(5), closed.notified())
            .await
            .unwrap();
    }
}
