//! Device codes and PKCE verifiers are short-lived, single-use and bound to the
//! initiating account and sign-in epoch. Only encrypted credentials survive a restart.
use crate::{
    Audience, Companion, Depth, Error, ProviderKind as Kind, Reader, Result,
    connections::{Connection, Selection},
    providers::{HttpProvider, client, read_json},
    store::now,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Client;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};
use tokio::sync::{Mutex, OwnedMutexGuard};
use url::Url;
use uuid::Uuid;

const CLIENT: &str = "app_EMoamEEZ73f0CkXaXp7hrann";

pub struct Endpoints {
    pub device_origin: String,
    pub responses_base: String,
    pub authorize_url: String,
    pub token_url: String,
    pub redirect_uri: String,
    pub messages_base: String,
    pub pkce_client_id: Option<String>,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            device_origin: "https://auth.openai.com".into(),
            responses_base: "https://chatgpt.com/backend-api/codex".into(),
            authorize_url: "https://claude.ai/oauth/authorize".into(),
            token_url: "https://platform.claude.com/v1/oauth/token".into(),
            redirect_uri: "https://platform.claude.com/oauth/code/callback".into(),
            messages_base: "https://api.anthropic.com/v1".into(),
            pkce_client_id: None,
        }
    }
}

pub(crate) struct Tokens {
    pub access: String,
    pub refresh: Option<String>,
    pub expires: Option<i64>,
}
impl Tokens {
    pub fn key(key: &str) -> Self {
        Self {
            access: key.into(),
            refresh: None,
            expires: None,
        }
    }
    fn from_json(body: &Value) -> Result<Self> {
        let access = field(body, "access_token")?.to_owned();
        let refresh = body["refresh_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from);
        let expires = now()
            + body["expires_in"]
                .as_i64()
                .unwrap_or(3600)
                .clamp(0, 31_536_000)
                * 1000;
        Ok(Self {
            access,
            refresh,
            expires: Some(expires),
        })
    }
}

struct Session {
    id: String,
    epoch: i64,
    expires: i64,
    interval: i64,
    next: i64,
    flow: Flow,
}
enum Flow {
    Device {
        device_id: String,
        user_code: String,
    },
    Browser {
        state: String,
        verifier: String,
    },
}

pub(crate) struct Devices {
    endpoints: Endpoints,
    http: Client,
    sessions: Mutex<HashMap<String, Session>>,
    locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
}

impl Devices {
    pub fn new(endpoints: Endpoints) -> Result<Self> {
        Ok(Self {
            endpoints,
            http: client().build()?,
            sessions: Mutex::default(),
            locks: Mutex::default(),
        })
    }
    // One personal connection per account. Do not serialize unrelated accounts.
    pub async fn lock(&self, account: &str) -> OwnedMutexGuard<()> {
        let lock = {
            let mut locks = self.locks.lock().await;
            locks.retain(|_, weak| weak.strong_count() > 0);
            let lock = locks
                .get(account)
                .and_then(Weak::upgrade)
                .unwrap_or_default();
            locks.insert(account.into(), Arc::downgrade(&lock));
            lock
        };
        lock.lock_owned().await
    }
    pub async fn cancel(&self, account: &str) {
        self.sessions.lock().await.remove(account);
    }

    async fn exchange(&self, kind: Kind, mut data: Value) -> Result<Tokens> {
        let req = match kind {
            Kind::DeviceOpenai => {
                data["client_id"] = json!(CLIENT);
                self.http
                    .post(format!("{}/oauth/token", self.endpoints.device_origin))
                    .form(&data)
            }
            Kind::DeviceAnthropic => {
                data["client_id"] = json!(
                    self.endpoints
                        .pkce_client_id
                        .as_ref()
                        .ok_or(Error::SignIn)?
                );
                self.http.post(&self.endpoints.token_url).json(&data)
            }
            _ => return Err(Error::Invalid),
        };
        let response = req.send().await?;
        if !response.status().is_success() {
            return Err(Error::SignIn);
        }
        Tokens::from_json(&read_json(response).await?)
    }
}

fn field<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    value[name]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(Error::SignIn)
}
fn seconds(value: &Value, default: i64) -> i64 {
    value
        .as_i64()
        .or_else(|| value.as_str()?.parse().ok())
        .unwrap_or(default)
}
fn expired() -> Value {
    json!({"status":"expired"})
}
fn pending() -> Value {
    json!({"status":"pending"})
}

impl Companion {
    pub async fn start(&self, reader: &Reader, provider: Kind) -> Result<Value> {
        let _guard = self.devices.lock(&reader.id).await;
        let endpoints = &self.devices.endpoints;
        let id = Uuid::new_v4().to_string();
        let (url, code, ttl, interval, note, flow) = match provider {
            Kind::DeviceOpenai => {
                let response = self
                    .devices
                    .http
                    .post(format!(
                        "{}/api/accounts/deviceauth/usercode",
                        endpoints.device_origin
                    ))
                    .json(&json!({"client_id":CLIENT}))
                    .send()
                    .await?
                    .error_for_status()?;
                let body = read_json(response).await?;
                let user_code = field(&body, "user_code")
                    .or_else(|_| field(&body, "usercode"))?
                    .to_owned();
                let device_id = field(&body, "device_auth_id")?.to_owned();
                (
                    format!("{}/codex/device", endpoints.device_origin),
                    user_code.clone(),
                    seconds(&body["expires_in"], 900).clamp(1, 900),
                    seconds(&body["interval"], 5).clamp(1, 60),
                    "In ChatGPT, open Settings, then Security. Turn on Device code authentication before entering this code.",
                    Flow::Device {
                        device_id,
                        user_code,
                    },
                )
            }
            Kind::DeviceAnthropic => {
                let client = endpoints
                    .pkce_client_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .ok_or(Error::SignIn)?;
                let verifier = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
                let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
                let state = Uuid::new_v4().to_string();
                let mut url = Url::parse(&endpoints.authorize_url).map_err(|_| Error::SignIn)?;
                url.query_pairs_mut().extend_pairs([
                    ("response_type", "code"),
                    ("client_id", client),
                    ("redirect_uri", &endpoints.redirect_uri),
                    ("scope", "user:inference user:profile"),
                    ("state", &state),
                    ("code_challenge", &challenge),
                    ("code_challenge_method", "S256"),
                ]);
                (
                    url.into(),
                    String::new(),
                    600,
                    5,
                    "Open the sign-in page, approve access, then paste the one-time code here. You can also connect with a secret key.",
                    Flow::Browser { state, verifier },
                )
            }
            _ => return Err(Error::Invalid),
        };
        let mut sessions = self.devices.sessions.lock().await;
        sessions.retain(|_, s| s.expires > now());
        sessions.insert(
            reader.id.clone(),
            Session {
                id: id.clone(),
                epoch: reader.epoch,
                expires: now() + ttl * 1000,
                interval,
                next: 0,
                flow,
            },
        );
        Ok(
            json!({"sessionId":id,"provider":provider,"verificationUrl":url,"userCode":code,"expiresInSeconds":ttl,
            "intervalSeconds":interval,"prerequisiteNote":note}),
        )
    }

    pub async fn poll(&self, reader: &Reader, id: &str, code: Option<&str>) -> Result<Value> {
        let _guard = self.devices.lock(&reader.id).await;
        let mut session = {
            let mut sessions = self.devices.sessions.lock().await;
            let Some(s) = sessions.get(&reader.id) else {
                return Ok(expired());
            };
            if s.id != id || s.epoch != reader.epoch {
                return Ok(expired());
            }
            if s.expires <= now() {
                sessions.remove(&reader.id);
                return Ok(expired());
            }
            if s.next > now() || (matches!(s.flow, Flow::Browser { .. }) && code.is_none()) {
                return Ok(pending());
            }
            sessions.remove(&reader.id).ok_or(Error::SignIn)?
        };
        let endpoints = &self.devices.endpoints;
        let (provider, base, tokens) = match &session.flow {
            Flow::Device {
                device_id,
                user_code,
            } => {
                let response = self
                    .devices
                    .http
                    .post(format!(
                        "{}/api/accounts/deviceauth/token",
                        endpoints.device_origin
                    ))
                    .json(&json!({"device_auth_id":device_id,"user_code":user_code}))
                    .send()
                    .await?;
                let status = response.status();
                let body = read_json(response).await.unwrap_or_default();
                let error = body["error"].as_str().or(body["error"]["code"].as_str());
                match error {
                    Some("expired_token") => return Ok(expired()),
                    Some("access_denied") => return Ok(json!({"status":"denied"})),
                    Some("authorization_pending" | "slow_down") | None
                        if error.is_some() || matches!(status.as_u16(), 403 | 404 | 429) =>
                    {
                        if error == Some("slow_down") || status.as_u16() == 429 {
                            session.interval += 5
                        }
                        session.next = now() + session.interval * 1000;
                        self.devices
                            .sessions
                            .lock()
                            .await
                            .insert(reader.id.clone(), session);
                        return Ok(pending());
                    }
                    None if status.is_success() => (),
                    _ => return Err(Error::SignIn),
                }
                let tokens=self.devices.exchange(Kind::DeviceOpenai,json!({"grant_type":"authorization_code",
                    "code":field(&body,"authorization_code")?,"code_verifier":field(&body,"code_verifier")?,
                    "redirect_uri":format!("{}/deviceauth/callback",endpoints.device_origin)})).await?;
                (Kind::DeviceOpenai, &endpoints.responses_base, tokens)
            }
            Flow::Browser { state, verifier } => {
                let raw = code.ok_or(Error::SignIn)?.trim();
                let code = match raw.split_once('#') {
                    Some((code, returned)) if returned == state => code,
                    Some(_) => return Err(Error::SignIn),
                    None => raw,
                };
                if code.is_empty() {
                    return Err(Error::SignIn);
                }
                let tokens = self
                    .devices
                    .exchange(
                        Kind::DeviceAnthropic,
                        json!({"grant_type":"authorization_code","code":code,
                    "state":state,"code_verifier":verifier,"redirect_uri":endpoints.redirect_uri}),
                    )
                    .await?;
                (Kind::DeviceAnthropic, &endpoints.messages_base, tokens)
            }
        };
        let mut http = HttpProvider::new(provider, base, tokens.access.clone(), true).await?;
        let models = http.discover().await?;
        let chosen = models.first().ok_or(Error::SignIn)?;
        let mut tx = self.store.begin(reader, true).await?;
        self.save(
            &mut tx,
            &reader.id,
            Selection {
                kind: provider,
                base: &http.base,
                tokens,
                models: &models,
                chosen,
                depth: Depth::Medium,
                audience: Audience::Personal,
                managed: false,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(json!({"status":"approved","models":models}))
    }

    pub(crate) async fn access_token(
        &self,
        reader: &Reader,
        connection: &Connection,
    ) -> Result<String> {
        if !connection.provider_kind.device() {
            return self.store.unseal(
                &connection.context("key"),
                &connection.secret_ciphertext_or_blob,
            );
        }
        // Changing the configured runtime must never forward an old rotating credential.
        let base = match connection.provider_kind {
            Kind::DeviceOpenai => &self.devices.endpoints.responses_base,
            Kind::DeviceAnthropic => &self.devices.endpoints.messages_base,
            _ => return Err(Error::Invalid),
        };
        if connection.base_url != base.trim_end_matches('/') {
            return Err(Error::SignIn);
        }
        let _guard = self.devices.lock(&reader.id).await;
        // The previous waiter may already have replaced the rotating pair.
        let mut tx = self.store.begin(reader, false).await?;
        let current:Connection=sqlx::query_as("SELECT * FROM companion_connections WHERE id=? AND account_id=? AND audience='personal'")
            .bind(&connection.id).bind(&reader.id).fetch_optional(&mut *tx).await?.ok_or(Error::Disconnected)?;
        tx.commit().await?;
        if current.token_expires_at.is_some_and(|t| t > now() + 30_000) {
            return self
                .store
                .unseal(&current.context("key"), &current.secret_ciphertext_or_blob);
        }
        let blob = current.refresh_token_blob.as_ref().ok_or(Error::SignIn)?;
        let refresh = self.store.unseal(&current.context("refresh"), blob)?;
        let rotated = self
            .devices
            .exchange(
                current.provider_kind,
                json!({"grant_type":"refresh_token","refresh_token":refresh}),
            )
            .await?;
        let key = self.store.seal(&current.context("key"), &rotated.access)?;
        let next = self.store.seal(
            &current.context("refresh"),
            rotated.refresh.as_deref().unwrap_or(&refresh),
        )?;
        let mut tx = self.store.begin(reader, true).await?;
        let updated=sqlx::query("UPDATE companion_connections SET secret_ciphertext_or_blob=?,refresh_token_blob=?,token_expires_at=?,updated_at=? WHERE id=? AND refresh_token_blob=?")
            .bind(key).bind(next).bind(rotated.expires).bind(now()).bind(&current.id).bind(blob).execute(&mut *tx).await?;
        if updated.rows_affected() != 1 {
            return Err(Error::SignIn);
        }
        tx.commit().await?;
        Ok(rotated.access)
    }
}
