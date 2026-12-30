//! Device codes and PKCE verifiers are short-lived, single-use and bound to the
//! initiating account and sign-in epoch. Only encrypted credentials survive a restart.
use crate::{
    Audience, Companion, Error, ProviderKind as Kind, Reader, Result,
    client_host::{self, GoogleHttp, Poll, SessionHost},
    connections::{Connection, Selection},
    default_thinking_level,
    providers::{HttpProvider, read_json},
    store::now,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use nanocode_backend_antigravity_client as google;
use nanocode_backend_claude_client::{
    ClaudeAuthProvider,
    subscription::{
        ClaudeLoginMode, ClaudeSubscription, ClaudeSubscriptionConfig, ClaudeSubscriptionStatus,
    },
};
use nanocode_backend_codex_client::auth::{
    ChatGptLoginStatus, ChatGptSubscription, OpenAiAuthMode,
};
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

const ENVELOPE: &str = "subscription-v1:";
const NOTE: &str = "This server uses your own account under your service's subscription terms, and you can also use a secret key or local model.";

pub(crate) enum Access {
    Key(String),
    Chat {
        key: String,
        account: String,
        fedramp: bool,
    },
    Claude {
        key: String,
        account: String,
    },
    Google(google::SubscriptionCredentials),
}

pub struct Endpoints {
    pub google_base: String,
    pub profile_url: String,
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
        let config = ClaudeSubscriptionConfig::default();
        Self {
            google_base: google::SUBSCRIPTION_BASE_URL.into(),
            profile_url: config.profile_url,
            device_origin: "https://auth.openai.com".into(),
            responses_base: OpenAiAuthMode::ChatGpt.default_api_base_url().into(),
            authorize_url: config.authorize_url,
            token_url: config.token_url,
            redirect_uri: config.manual_redirect_uri,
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
    Chat(SessionHost, ChatGptSubscription),
    Claude(SessionHost, ClaudeSubscription),
    Google(google::SubscriptionLogin),
    Browser { state: String, verifier: String },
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
            http: client_host::initialize()?,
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

    fn base(&self, kind: Kind) -> Result<&str> {
        Ok(match kind {
            Kind::DeviceOpenai => &self.endpoints.responses_base,
            Kind::DeviceAnthropic => &self.endpoints.messages_base,
            Kind::DeviceGoogle => &self.endpoints.google_base,
            _ => return Err(Error::Invalid),
        })
    }

    async fn chat(&self, host: SessionHost) -> Result<ChatGptSubscription> {
        ChatGptSubscription::open_with_issuer(
            host,
            "personal",
            None,
            self.endpoints.device_origin.clone(),
        )
        .await
        .map_err(|_| Error::SignIn)
    }

    fn claude(&self, host: SessionHost) -> Result<ClaudeSubscription> {
        let e = &self.endpoints;
        let mut config = ClaudeSubscriptionConfig {
            authorize_url: e.authorize_url.clone(),
            token_url: e.token_url.clone(),
            manual_redirect_uri: e.redirect_uri.clone(),
            profile_url: e.profile_url.clone(),
            allow_loopback_http: true,
            ..Default::default()
        };
        if let Some(id) = &e.pkce_client_id {
            config.client_id = id.clone();
        }
        ClaudeSubscription::new(Arc::new(host), "personal", config).map_err(|_| Error::SignIn)
    }

    fn google(&self) -> Arc<dyn google::Sender> {
        Arc::new(GoogleHttp::Grant {
            client: self.http.clone(),
            base: self.endpoints.google_base.clone(),
        })
    }

    async fn resolve(&self, kind: Kind, host: &SessionHost) -> Result<(Access, Option<i64>)> {
        match kind {
            Kind::DeviceOpenai => {
                let auth = self.chat(host.clone()).await?;
                let credential = auth.credential().await.map_err(|_| Error::SignIn)?;
                let Ok(ChatGptLoginStatus::Authenticated { expires_at, .. }) = auth.status().await
                else {
                    return Err(Error::SignIn);
                };
                if expires_at.is_some_and(|expiry| expiry <= now()) {
                    return Err(Error::SignIn);
                }
                Ok((
                    Access::Chat {
                        key: credential.access_token().into(),
                        account: credential.account_id().into(),
                        fedramp: credential.is_fedramp(),
                    },
                    expires_at,
                ))
            }
            Kind::DeviceAnthropic => {
                let auth = self.claude(host.clone())?;
                let headers = auth.headers().await.map_err(|_| Error::SignIn)?;
                let key = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.strip_prefix("Bearer "))
                    .ok_or(Error::SignIn)?
                    .to_owned();
                let Ok(ClaudeSubscriptionStatus::Authenticated {
                    account_id,
                    expires_at,
                    ..
                }) = auth.status().await
                else {
                    return Err(Error::SignIn);
                };
                Ok((
                    Access::Claude {
                        key,
                        account: account_id,
                    },
                    Some(expires_at as i64),
                ))
            }
            Kind::DeviceGoogle => {
                let store = google::SubscriptionStore::new(Default::default())
                    .with_storage(Arc::new(host.clone()));
                let auth = store
                    .load_auth(self.google())
                    .await
                    .map_err(|_| Error::SignIn)?;
                auth.token().await.map_err(|_| Error::SignIn)?;
                let credentials = store.load().await.map_err(|_| Error::SignIn)?;
                let expires = i64::try_from(credentials.expires_at)
                    .ok()
                    .and_then(|v| v.checked_mul(1000))
                    .ok_or(Error::SignIn)?;
                Ok((Access::Google(credentials), Some(expires)))
            }
            _ => Err(Error::Invalid),
        }
    }

    // Existing connections and explicitly configured loopback runtimes use split tokens.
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
fn expired() -> Value {
    json!({"status":"expired"})
}
fn pending() -> Value {
    json!({"status":"pending"})
}

impl Companion {
    pub async fn start(&self, reader: &Reader, provider: Kind) -> Result<Value> {
        let _guard = self.devices.lock(&reader.id).await;
        self.store.begin(reader, false).await?.commit().await?;
        let endpoints = &self.devices.endpoints;
        let id = Uuid::new_v4().to_string();
        let (url, code, ttl, interval, note, flow) = match provider {
            Kind::DeviceOpenai => {
                let host = SessionHost::new(&self.devices.http, None);
                let auth = self.devices.chat(host.clone()).await?;
                let ChatGptLoginStatus::Pending {
                    verification_url,
                    user_code,
                    poll_after_ms,
                    ..
                } = auth.start_login().await.map_err(|_| Error::SignIn)?
                else {
                    return Err(Error::SignIn);
                };
                (
                    verification_url,
                    user_code,
                    host.ttl().await,
                    (poll_after_ms + 999) / 1000,
                    "In ChatGPT, open Settings, then Security. Turn on Device code authentication, open the verification page and enter the code. Readwan checks for approval automatically.",
                    Flow::Chat(host, auth),
                )
            }
            Kind::DeviceGoogle => {
                let login =
                    google::SubscriptionLogin::new(google::SUBSCRIPTION_REDIRECT_URI.into())
                        .map_err(|_| Error::SignIn)?;
                (
                    login.authorization_url().map_err(|_| Error::SignIn)?,
                    String::new(),
                    600,
                    5,
                    "Google prohibits third-party Antigravity sign-ins and may suspend your account. To continue, sign in with Google, approve access and paste the one-time code or full callback URL here.",
                    Flow::Google(login),
                )
            }
            Kind::DeviceAnthropic
                if endpoints.pkce_client_id.is_none()
                    || endpoints.messages_base == Endpoints::default().messages_base =>
            {
                let host = SessionHost::new(&self.devices.http, None);
                let auth = self.devices.claude(host.clone())?;
                let login = auth
                    .begin_login(ClaudeLoginMode::Manual)
                    .await
                    .map_err(|_| Error::SignIn)?;
                (
                    login.authorization_url,
                    String::new(),
                    600,
                    5,
                    "Sign in with Claude, approve access and paste the entire one-time code here, including the part after #.",
                    Flow::Claude(host, auth),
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
                    "Open the sign-in page, approve access, then paste the one-time code here.",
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
            "intervalSeconds":interval,"prerequisiteNote":format!("{note} {NOTE}")}),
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
            if s.next > now() || (!matches!(s.flow, Flow::Chat(..)) && code.is_none()) {
                return Ok(pending());
            }
            sessions.remove(&reader.id).ok_or(Error::SignIn)?
        };
        // A revoked reader must not exchange a code left over from a previous session.
        self.store.begin(reader, false).await?.commit().await?;
        let endpoints = &self.devices.endpoints;
        let (provider, host) = match &session.flow {
            Flow::Chat(host, auth) => {
                let result = auth.status().await;
                match host.poll().await {
                    Some(Poll::Expired) => return Ok(expired()),
                    Some(Poll::Denied) => return Ok(json!({"status":"denied"})),
                    Some(Poll::Slow) => session.interval += 5,
                    None => (),
                }
                match result.map_err(|_| Error::SignIn)? {
                    ChatGptLoginStatus::Pending { poll_after_ms, .. } => {
                        session.next = now()
                            + if session.interval > 5 {
                                session.interval * 1000
                            } else {
                                poll_after_ms
                            };
                        self.devices
                            .sessions
                            .lock()
                            .await
                            .insert(reader.id.clone(), session);
                        return Ok(pending());
                    }
                    ChatGptLoginStatus::Authenticated { .. } => (Kind::DeviceOpenai, host.clone()),
                    _ => return Ok(expired()),
                }
            }
            Flow::Claude(host, auth) => {
                auth.complete_login(code.ok_or(Error::SignIn)?.trim())
                    .await
                    .map_err(|_| Error::SignIn)?;
                (Kind::DeviceAnthropic, host.clone())
            }
            Flow::Google(login) => {
                let code = code.filter(|s| s.len() <= 16384).ok_or(Error::SignIn)?;
                let credentials = login
                    .exchange(code, self.devices.google())
                    .await
                    .map_err(|_| Error::SignIn)?;
                let data = serde_json::to_string(&credentials).map_err(|_| Error::SignIn)?;
                (
                    Kind::DeviceGoogle,
                    SessionHost::new(&self.devices.http, Some(data)),
                )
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
                return self
                    .approve(
                        reader,
                        Kind::DeviceAnthropic,
                        Access::Key(tokens.access.clone()),
                        tokens,
                    )
                    .await;
            }
        };
        let (access, expires) = self.devices.resolve(provider, &host).await?;
        let tokens = Tokens {
            access: format!("{ENVELOPE}{}", host.payload().await?),
            refresh: None,
            expires,
        };
        self.approve(reader, provider, access, tokens).await
    }

    async fn approve(
        &self,
        reader: &Reader,
        provider: Kind,
        access: Access,
        tokens: Tokens,
    ) -> Result<Value> {
        let base = self.devices.base(provider)?;
        let mut http = HttpProvider::with_access(provider, base, access, true).await?;
        let models = http.discover().await?;
        let chosen = models.first().ok_or(Error::SignIn)?;
        let depth = default_thinking_level(chosen, false);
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
                depth: &depth,
                control: chosen.thinking_control,
                automatic_depth: true,
                audience: Audience::Personal,
                preset: None,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(json!({"status":"approved","models":models}))
    }

    pub(crate) async fn access_token(
        self: &Arc<Self>,
        reader: &Reader,
        connection: &Connection,
    ) -> Result<Access> {
        if !connection.provider_kind.device() {
            return self
                .store
                .unseal(
                    &connection.context("key"),
                    &connection.secret_ciphertext_or_blob,
                )
                .map(Access::Key);
        }
        if connection.base_url
            != self
                .devices
                .base(connection.provider_kind)?
                .trim_end_matches('/')
        {
            return Err(Error::SignIn);
        }
        let guard = self.devices.lock(&reader.id).await;
        let service = self.clone();
        let reader = reader.clone();
        let id = connection.id.clone();
        // Finish rotating the pair even if the reader closes the stream mid-refresh.
        tokio::spawn(async move {
            let _guard = guard;
            service.resolve_locked(&reader, &id).await
        })
        .await
        .map_err(|_| Error::SignIn)?
    }

    async fn resolve_locked(&self, reader: &Reader, id: &str) -> Result<Access> {
        // The previous waiter may already have replaced the rotating pair.
        let mut tx = self.store.begin(reader, false).await?;
        let current:Connection=sqlx::query_as("SELECT * FROM companion_connections WHERE id=? AND account_id=? AND audience='personal'")
            .bind(id).bind(&reader.id).fetch_optional(&mut *tx).await?.ok_or(Error::Disconnected)?;
        tx.commit().await?;
        let saved = self
            .store
            .unseal(&current.context("key"), &current.secret_ciphertext_or_blob)?;
        if let Some(payload) = saved.strip_prefix(ENVELOPE) {
            let host = SessionHost::new(&self.devices.http, Some(payload.into()));
            let result = self.devices.resolve(current.provider_kind, &host).await;
            let updated = host.payload().await?;
            // Profile validation can fail after a successful rotation. Preserve the
            // client's resumable state, including the new refresh token, in that case.
            if updated != payload {
                let sealed = self
                    .store
                    .seal(&current.context("key"), &format!("{ENVELOPE}{updated}"))?;
                let expires = result.as_ref().ok().and_then(|(_, expiry)| *expiry);
                let mut tx = self.store.begin(reader, true).await?;
                let changed=sqlx::query("UPDATE companion_connections SET secret_ciphertext_or_blob=?,token_expires_at=?,updated_at=? WHERE id=? AND account_id=? AND audience='personal' AND secret_ciphertext_or_blob=?")
                    .bind(sealed).bind(expires).bind(now()).bind(id).bind(&reader.id).bind(&current.secret_ciphertext_or_blob).execute(&mut *tx).await?;
                if changed.rows_affected() != 1 {
                    return Err(Error::Disconnected);
                }
                tx.commit().await?;
            }
            return result.map(|(access, _)| access);
        }
        if current.token_expires_at.is_some_and(|t| t > now() + 30_000) {
            return Ok(Access::Key(saved));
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
        Ok(Access::Key(rotated.access))
    }
}
