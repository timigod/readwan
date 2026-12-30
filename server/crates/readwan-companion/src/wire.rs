//! Use the provider codecs with the same spoiler-filtered prompt and guarded HTTP client.
use crate::{
    Error, ProviderKind as Kind, Result,
    client_host::{GoogleHttp, headers},
    device_auth::Access,
    prompt::Prompt,
    providers::{Delta, Deltas},
    rules::ModelInfo,
};
use nanocode_backend_antigravity_client as google;
use nanocode_backend_claude_client as claude;
use nanocode_backend_codex_client::{
    ContentItem, MessageRole, ResponseItem, transport::host::HostConnectRequest,
};
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

pub(crate) struct Turn<'a> {
    model: &'a ModelInfo,
    system: &'a str,
    text: &'a str,
    image: Option<&'a str>,
    level: &'a str,
    automatic_depth: bool,
    probe: bool,
    prompt: Option<&'a Prompt>,
}

impl<'a> Turn<'a> {
    pub fn new(
        model: &'a ModelInfo,
        level: &'a str,
        automatic_depth: bool,
        prompt: Option<&'a Prompt>,
    ) -> Result<Self> {
        let image = prompt.and_then(|p| p.image.as_deref());
        if image.is_some() && !model.supports_vision {
            return Err(Error::Vision);
        }
        Ok(Self {
            model,
            system: prompt.map_or("Reply with OK.", |p| p.system.as_str()),
            text: prompt.map_or("Ready?", |p| p.text.as_str()),
            image,
            level: level.trim(),
            automatic_depth,
            probe: prompt.is_none(),
            prompt,
        })
    }

    fn prefix(&self) -> impl Iterator<Item = (bool, &str)> {
        self.prompt.into_iter().flat_map(|p| {
            std::iter::once((false, p.book.as_str())).chain(
                p.history
                    .iter()
                    .flat_map(|h| [(false, h.question.as_str()), (true, h.answer.as_str())]),
            )
        })
    }

    // Only inferred defaults need translation to a boolean or token budget.
    // A saved choice is independent of what the latest catalog advertises.
    fn native_level(&self) -> bool {
        !self.level.is_empty()
            && (!self.automatic_depth
                || (self.model.advertised_thinking_levels
                    && self.model.thinking_levels.iter().any(|v| v == self.level)))
    }

    fn thinking_off(&self) -> bool {
        self.level.is_empty()
            || matches!(
                self.level.to_ascii_lowercase().as_str(),
                "off" | "none" | "disabled"
            )
    }

    pub fn ollama(&self) -> Result<Value> {
        let mut user = json!({"role":"user","content":self.text});
        if let Some(url) = self.image {
            user["images"] = json!([url.split_once(',').ok_or(Error::Invalid)?.1]);
        }
        let mut messages = vec![
            json!({"role":"system","content":format!("{}{}",self.system, if self.probe {""} else {crate::prompt::LOCAL_FORMAT})}),
        ];
        messages.extend(self.prefix().map(|(assistant,text)|json!({"role":if assistant{"assistant"}else{"user"},"content":text})));
        messages.push(user);
        let mut body = json!({
            "model": self.model.id, "stream": true,
            "messages": messages,
            "options": {"num_predict": if self.probe { 5 } else { 1024 }}
        });
        if !self.probe && (self.native_level() || self.model.supports_thinking_depth) {
            let off = self.thinking_off();
            let budget = match self.level.to_ascii_lowercase().as_str() {
                "off" | "none" | "disabled" => 512,
                "low" | "minimal" => 512,
                "high" | "xhigh" | "max" | "ultra" => 2048,
                _ => 1024,
            };
            body["think"] = if self.native_level() {
                json!(self.level)
            } else {
                json!(!off)
            };
            body["options"]["num_predict"] = json!(budget);
        }
        Ok(body)
    }

    pub fn responses(
        &self,
        client: &Client,
        base: &str,
        kind: Kind,
        access: &Access,
    ) -> Result<RequestBuilder> {
        let url = format!("{base}/responses");
        let (key, account, fedramp) = match access {
            Access::Chat {
                key,
                account,
                fedramp,
            } => (key, Some(account.as_str()), *fedramp),
            Access::Key(key) => (key, None, false),
            _ => return Err(Error::Invalid),
        };
        let session = Uuid::new_v4().to_string();
        let fields = HostConnectRequest::new(&url, key, account, fedramp, &session, None)
            .without_responses_lite()
            .http_headers()
            .map_err(|_| Error::Invalid)?;
        let req = headers(client.post(&url), &fields)?;
        let mut content = vec![ContentItem::input_text(self.text)];
        if let Some(image) = self.image {
            content.push(ContentItem::input_image(image));
        }
        let mut input:Vec<_>=self.prefix().map(|(assistant,text)|json!({"role":if assistant{"assistant"}else{"user"},"content":text})).collect();
        input.push(json!(ResponseItem::message(MessageRole::User, content)));
        let mut body = json!({"model":self.model.id,"stream":true,"store":false,"instructions":self.system,"input":input});
        if let Some(prompt) = self.prompt {
            body["prompt_cache_key"] = json!(prompt.cache_key);
            body["text"] = json!({"format":{"type":"json_schema","name":"reading_note","strict":true,"schema":crate::prompt::schema()}});
        }
        if self.probe && kind != Kind::DeviceOpenai {
            body["max_output_tokens"] = json!(if kind == Kind::Local { 5 } else { 256 });
        }
        if !self.level.is_empty() {
            body["reasoning"] = json!({"effort": self.level});
        }
        Ok(req.json(&body))
    }

    pub fn messages(&self, req: RequestBuilder, access: &Access) -> Result<RequestBuilder> {
        let mut message = claude::Message::text(claude::Role::User, self.text);
        if let Some(image) = self.image {
            let data = google::InlineData::from_data_url(image).ok_or(Error::Invalid)?;
            message.content.push(claude::ContentBlock::Image {
                source: json!({"type":"base64","media_type":data.mime_type,"data":data.data}),
                extra: Default::default(),
            });
        }
        let thinking = !self.probe && !self.thinking_off();
        let effort = match self.level.to_ascii_lowercase().as_str() {
            "low" | "minimal" => claude::Effort::Low,
            "high" => claude::Effort::High,
            "xhigh" => claude::Effort::Xhigh,
            "max" | "ultra" => claude::Effort::Max,
            _ => claude::Effort::Medium,
        };
        let mut messages: Vec<_> = self
            .prefix()
            .map(|(assistant, text)| {
                claude::Message::text(
                    if assistant {
                        claude::Role::Assistant
                    } else {
                        claude::Role::User
                    },
                    text,
                )
            })
            .collect();
        if let Some(claude::ContentBlock::Text { extra, .. }) =
            messages.first_mut().and_then(|m| m.content.first_mut())
        {
            extra.insert(
                "cache_control".into(),
                json!(claude::CacheControl::ephemeral()),
            );
        }
        messages.push(message);
        let native = !self.probe && self.native_level();
        let request = claude::MessagesRequest {
            model: self.model.id.clone(),
            max_tokens: if self.probe {
                5
            } else if thinking {
                8192
            } else {
                1024
            },
            system: Some(Arc::new(json!(self.system))),
            messages,
            thinking: thinking.then(|| json!({"type":"adaptive"})),
            output_config: (!self.probe).then_some(claude::OutputConfig {
                effort: (thinking || native).then_some(effort),
                format: Some(json!({"type":"json_schema","schema":crate::prompt::schema()})),
            }),
            cache_control: None,
            speed: None,
            tool_choice: None,
            context_management: None,
            compaction: None,
            diagnostics: None,
            container: None,
            tools: Vec::new(),
            effort_updates: false,
        };
        let Access::Claude { account, .. } = access else {
            let mut body = json!(request);
            if native {
                body["output_config"]["effort"] = json!(self.level);
            }
            body["stream"] = json!(true);
            return Ok(req.header("accept", "text/event-stream").json(&body));
        };
        let identity = claude::SubscriptionIdentity {
            account_uuid: Some(account.clone()),
            ..Default::default()
        };
        let session = Uuid::new_v4().to_string();
        // Preserve the exact encoded body. Re-serializing would invalidate the billing header.
        let mut body = claude::subscription_wire::body(&request, true, &identity, &session, false)
            .map_err(|_| Error::Provider)?;
        if native && json!(effort) != self.level {
            set_native_effort(&mut body, effort, self.level)?;
        }
        let wire = claude::PreparedWire::spliced(
            body,
            claude::SplicedWire {
                agent: thinking,
                thinking,
                ..Default::default()
            },
        );
        let fields =
            claude::messages_headers(Default::default(), &wire, Some(&identity), &session, false)
                .map_err(|_| Error::Provider)?;
        Ok(headers(req, &fields)?
            .header("content-type", "application/json")
            .body(wire.body().to_owned()))
    }

    pub fn gemini(&self, client: Client, base: &str, access: &Access) -> Result<Deltas> {
        let model = self
            .model
            .id
            .strip_prefix("models/")
            .unwrap_or(&self.model.id)
            .to_owned();
        if model.is_empty()
            || !model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
        {
            return Err(Error::Invalid);
        }
        let mut parts = vec![google::Part::text(self.text)];
        if let Some(image) = self.image {
            let data = google::InlineData::from_data_url(image).ok_or(Error::Invalid)?;
            parts.push(google::Part::inline_data(data.mime_type, data.data));
        }
        let mut contents:Vec<_>=self.prefix().map(|(assistant,text)|json!({"role":if assistant{"model"}else{"user"},"parts":[{"text":text}]})).collect();
        contents.push(json!(google::Content::user(parts)));
        let mut body = json!({"systemInstruction":{"parts":[{"text":self.system}]},
            "contents":contents});
        if !self.probe {
            body["generationConfig"] = json!({"responseMimeType":"application/json","responseJsonSchema":crate::prompt::schema()});
        }
        if !self.probe && self.native_level() {
            body["generationConfig"]["thinkingConfig"] = json!({"thinkingLevel": self.level});
        } else if self.model.supports_thinking_depth && !self.probe && !self.thinking_off() {
            let lower = self.level.to_ascii_lowercase();
            let config = if model.starts_with("gemini-2") {
                let budget = match lower.as_str() {
                    "low" | "minimal" => 1024,
                    "high" | "xhigh" | "max" | "ultra" => 8192,
                    _ => 4096,
                };
                json!({"thinkingBudget": budget})
            } else {
                let level = self.level.to_ascii_uppercase();
                json!({"thinkingLevel": level})
            };
            body["generationConfig"]["thinkingConfig"] = config;
        }
        let endpoint = match access {
            Access::Google(credentials) => {
                body["sessionId"] = json!(rand::random::<i64>().to_string());
                let sender = Arc::new(GoogleHttp::Generate {
                    client: client.clone(),
                    url: format!("{base}/v1internal:streamGenerateContent?alt=sse"),
                });
                let auth = google::SubscriptionAuth::new(credentials.clone(), sender);
                google::Endpoint::for_subscription(&auth, Some(base))
            }
            Access::Key(key) => google::Endpoint {
                route: google::Route::GeminiApi,
                user_agent: google::Route::GeminiApi.user_agent().into(),
                base_url: base.strip_suffix("/v1beta").ok_or(Error::Invalid)?.into(),
                auth: google::Auth::ApiKey(key.clone()),
                notice: None,
            },
            _ => return Err(Error::Invalid),
        };
        let url = format!(
            "{}{}",
            endpoint.base_url,
            endpoint.model_path(&model, "streamGenerateContent?alt=sse")
        );
        let sender = Arc::new(GoogleHttp::Generate { client, url });
        let service = google::Client::new(endpoint, sender).with_retry(google::RetryPolicy::NONE);
        let body = body.to_string();
        // Poll the request inside the output stream. Dropping it drops the network response,
        // including while waiting for the first chunk or for the terminal event.
        Ok(Box::pin(async_stream::try_stream! {
            let (tx,mut rx)=tokio::sync::mpsc::unbounded_channel();
            let mut emit=|part:&google::Part| {
                if let Some(text)=part.text.as_ref().filter(|s|!part.is_thought() && !s.is_empty()) {
                    let _=tx.send(text.clone());
                }
            };
            let mut call=std::pin::pin!(service.stream(&model,&body,&mut emit));
            let result=loop {
                tokio::select! {
                    Some(text)=rx.recv()=>yield Delta::Text(text),
                    result=&mut call=>break result,
                }
            };
            while let Ok(text)=rx.try_recv(){yield Delta::Text(text);}
            yield Delta::Finish(result.map_err(|_|Error::Provider)?.finish_reason.ok_or(Error::Provider)?);
        }))
    }
}

// Only replace the encoded value. The rest of the subscription body is order-sensitive.
fn set_native_effort(body: &mut String, placeholder: claude::Effort, level: &str) -> Result<()> {
    const FIELD: &str = r#""output_config":{"effort":"#;
    let start = body.find(FIELD).ok_or(Error::Provider)? + FIELD.len();
    let old = json!(placeholder).to_string();
    if !body[start..].starts_with(&old) {
        return Err(Error::Provider);
    }
    body.replace_range(start..start + old.len(), &json!(level).to_string());

    // Scope the checksum to the first system block. Book text may contain the same marker.
    const HEADER: &str = r#""system":[{"type":"text","text":"x-anthropic-billing-header:"#;
    let header = body.find(HEADER).ok_or(Error::Provider)? + HEADER.len();
    let billing = body[header..].split_once('"').ok_or(Error::Provider)?.0;
    let pos = header + billing.find("cch=").ok_or(Error::Provider)? + 4;
    let digits = pos..pos + 5;
    if !body
        .get(digits.clone())
        .is_some_and(|v| v.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(Error::Provider);
    }
    body.replace_range(digits.clone(), "00000");
    let checksum = billing_checksum(body.as_bytes());
    body.replace_range(digits, &checksum);
    Ok(())
}

// The subscription wire uses the low 20 bits of seeded XXH64.
fn billing_checksum(bytes: &[u8]) -> String {
    use std::num::Wrapping as W;
    const SEED: W<u64> = W(0x4d65_9218_e32a_3268);
    const P1: W<u64> = W(0x9e37_79b1_85eb_ca87);
    const P2: W<u64> = W(0xc2b2_ae3d_27d4_eb4f);
    const P3: W<u64> = W(0x1656_67b1_9e37_79f9);
    const P4: W<u64> = W(0x85eb_ca77_c2b2_ae63);
    const P5: W<u64> = W(0x27d4_eb2f_1656_67c5);
    let rotate = |n: W<u64>, bits| W(n.0.rotate_left(bits));
    let mix = |acc, n| rotate(acc + n * P2, 31) * P1;
    let (blocks, tail) = bytes.as_chunks::<32>();
    let mut h = if blocks.is_empty() {
        SEED + P5
    } else {
        let mut sums = [SEED + P1 + P2, SEED + P2, SEED, SEED - P1];
        for block in blocks {
            for (sum, word) in sums.iter_mut().zip(block.as_chunks::<8>().0) {
                *sum = mix(*sum, W(u64::from_le_bytes(*word)));
            }
        }
        let combined = sums
            .into_iter()
            .zip([1, 7, 12, 18])
            .map(|(sum, shift)| rotate(sum, shift))
            .sum::<W<u64>>();
        sums.into_iter()
            .fold(combined, |acc, sum| (acc ^ mix(W(0), sum)) * P1 + P4)
    };
    h += W(bytes.len() as u64);
    let (words, mut rest) = tail.as_chunks::<8>();
    for word in words {
        h = rotate(h ^ mix(W(0), W(u64::from_le_bytes(*word))), 27) * P1 + P4;
    }
    if let Some((word, end)) = rest.split_first_chunk::<4>() {
        h = rotate(h ^ (W(u64::from(u32::from_le_bytes(*word))) * P1), 23) * P2 + P3;
        rest = end;
    }
    for &byte in rest {
        h = rotate(h ^ (W(u64::from(byte)) * P5), 11) * P1;
    }
    h = (h ^ (h >> 33)) * P2;
    h = (h ^ (h >> 29)) * P3;
    format!("{:05x}", (h ^ (h >> 32)).0 & 0xfffff)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::ModelInfo;

    #[tokio::test]
    async fn subscription_dispatch_preserves_explicit_levels_and_exact_wire_bytes() {
        use crate::providers::{CompanionProvider, HttpProvider};
        use axum::{
            Json, Router,
            routing::{get, post},
        };
        use futures_util::TryStreamExt;

        crate::client_host::initialize().unwrap();
        let (send, mut received) = tokio::sync::mpsc::unbounded_channel();
        let router = Router::new()
            .route("/models", get(|| async {
                Json(json!({"data":[{"id":"listed","thinkingLevels":["none","short","long","deliberate","low","medium","high","max"]}]}))
            }))
            .route("/messages", post(move |body: String| async move {
                send.send(body).unwrap();
                "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n"
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let account = Uuid::new_v4().to_string();
        let mut service = HttpProvider::with_access(
            Kind::DeviceAnthropic,
            &url,
            Access::Claude {
                key: "fixture".into(),
                account: account.clone(),
            },
            true,
        )
        .await
        .unwrap();
        let listed = service.discover().await.unwrap().remove(0);
        let custom =
            crate::providers::model_info("custom", Kind::DeviceAnthropic, &url, &Value::Null);
        let prompt = Prompt {
            scope: crate::rules::SpoilerScope::ThroughHere,
            system: "rules".into(),
            text: "what does this mean?".into(),
            book: r#"cch=abcde; "output_config":{"effort":"medium"}"#.into(),
            cache_key: "edition".into(),
            history: vec![],
            current: None,
            selection: None,
            sources: vec![],
            reflow: false,
            image: None,
        };
        let client = Client::new();
        for model in [&listed, &custom] {
            for level in [
                "none",
                "short",
                "long",
                "deliberate",
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
                "",
                "Native.v2",
            ] {
                let parts = service
                    .stream(model, level, false, Some(&prompt))
                    .await
                    .unwrap()
                    .try_collect::<Vec<_>>()
                    .await
                    .unwrap();
                assert!(matches!(parts.last(), Some(Delta::Finish(_))));
                let raw = received.recv().await.unwrap();
                let body: Value = serde_json::from_str(&raw).unwrap();
                assert_eq!(body["model"], model.id);
                assert_eq!(body["messages"][0]["content"][0]["text"], prompt.book);
                assert_eq!(
                    body["output_config"]["effort"].as_str(),
                    (!level.is_empty()).then_some(level)
                );
                let reference = Turn::new(model, level, false, Some(&prompt))
                    .unwrap()
                    .messages(client.post(&url), &Access::Key("fixture".into()))
                    .unwrap()
                    .build()
                    .unwrap();
                let api: Value =
                    serde_json::from_slice(reference.body().unwrap().as_bytes().unwrap()).unwrap();
                for field in ["output_config", "thinking", "max_tokens"] {
                    assert_eq!(body[field], api[field], "{field} at {level}");
                }
                let billing = body["system"][0]["text"].as_str().unwrap();
                let digits = billing
                    .split_once("cch=")
                    .unwrap()
                    .1
                    .strip_suffix(';')
                    .unwrap();
                let unsigned = raw.replace(billing, &billing.replace(digits, "00000"));
                assert_eq!(digits, billing_checksum(unsigned.as_bytes()));
                if level.is_empty()
                    || serde_json::from_value::<claude::Effort>(json!(level)).is_ok()
                {
                    let metadata: Value =
                        serde_json::from_str(body["metadata"]["user_id"].as_str().unwrap())
                            .unwrap();
                    let session = metadata["session_id"].as_str().unwrap();
                    let identity = claude::SubscriptionIdentity {
                        account_uuid: Some(account.clone()),
                        ..Default::default()
                    };
                    let request = serde_json::from_value(api).unwrap();
                    let expected =
                        claude::subscription_wire::body(&request, true, &identity, session, false)
                            .unwrap();
                    assert_eq!(raw, expected);
                }
            }
        }
    }

    #[test]
    fn native_string_levels_override_boolean_and_enum_defaults() {
        let levels = ["none", "short", "long", "deliberate"];
        let model = crate::providers::model_info(
            "reader",
            Kind::Local,
            "http://localhost/api",
            &json!({"thinking":{"values":levels}}),
        );
        let client = Client::new();
        for level in levels {
            let turn = Turn {
                model: &model,
                system: "sys",
                text: "hi",
                image: None,
                level,
                automatic_depth: false,
                probe: false,
                prompt: None,
            };
            assert_eq!(turn.ollama().unwrap()["think"], level);
            let request = turn
                .messages(
                    client.post("http://localhost/messages"),
                    &Access::Key("fixture".into()),
                )
                .unwrap()
                .build()
                .unwrap();
            let body: Value =
                serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
            assert_eq!(body["output_config"]["effort"], level);
        }
    }

    #[test]
    fn ollama_passes_advertised_string_thinking_level_and_keeps_bool_for_boolean_models() {
        let string_model = ModelInfo {
            id: "qwen3:latest".into(),
            label: "qwen3".into(),
            tier_note: None,
            supports_vision: false,
            supports_thinking_depth: true,
            advertised_thinking_levels: true,
            thinking_levels: vec!["low".into(), "medium".into(), "high".into()],
            default_thinking_level: Some("medium".into()),
        };
        let make = |model: &ModelInfo, level: &str| {
            Turn {
                model,
                system: "sys",
                text: "hi",
                image: None,
                level,
                automatic_depth: true,
                probe: false,
                prompt: None,
            }
            .ollama()
            .unwrap()
        };
        assert_eq!(make(&string_model, "low")["think"], json!("low"));
        assert_eq!(make(&string_model, "high")["think"], json!("high"));
        assert_eq!(make(&string_model, "off")["think"], json!(false));
        assert_eq!(make(&string_model, "")["think"], json!(false));

        let bool_model = ModelInfo {
            id: "deepseek-r1:latest".into(),
            label: "deepseek-r1".into(),
            tier_note: None,
            supports_vision: false,
            supports_thinking_depth: true,
            advertised_thinking_levels: false,
            thinking_levels: vec![],
            default_thinking_level: None,
        };
        assert_eq!(make(&bool_model, "high")["think"], json!(true));
        assert_eq!(make(&bool_model, "off")["think"], json!(false));

        let capability_model = ModelInfo {
            id: "qwen3:8b".into(),
            label: "qwen3:8b".into(),
            tier_note: None,
            supports_vision: false,
            supports_thinking_depth: true,
            advertised_thinking_levels: false,
            thinking_levels: vec!["off".into(), "on".into()],
            default_thinking_level: Some("off".into()),
        };
        assert_eq!(make(&capability_model, "on")["think"], json!(true));
        assert_eq!(make(&capability_model, "off")["think"], json!(false));
    }
}
