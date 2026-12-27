use std::{future::Future, time::Duration};

use axum::http::{Request, Uri};
use serde::{Deserialize, Serialize};
use url::{Host, Url};
use web_push_native::{
    Auth as PushAuth, WebPushBuilder,
    jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair},
    p256::PublicKey,
};

use crate::{
    Auth,
    error::{AuthError, Result},
    token::{decode, encode, new_id},
    types::{Identity, PushPreference},
};

const VAPID_KEY: &str = "vapid_private_key";
const MAX_PER_ACCOUNT: i64 = 10;
const MAX_MESSAGE_BYTES: usize = 3_000;

#[derive(Debug, Clone, Deserialize)]
pub struct SubscribeRequest {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub preference: PushPreference,
}

/// What the service worker shows. Keep titles generic when a lock screen could be read by others.
#[derive(Debug, Clone, Serialize)]
pub struct PushMessage {
    pub title: String,
    pub body: String,
    /// Path to open, on this instance.
    pub url: String,
    /// Alerts sharing a tag replace each other.
    pub tag: String,
}

#[derive(Debug, Clone, Copy)]
pub enum PushAudience<'a> {
    /// Library news, for everyone who chose `all`.
    Everyone,
    /// Something this person asked for, on their devices set to `all` or `mine`.
    Account(&'a str),
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PushReport {
    pub sent: usize,
    /// The browser unsubscribed or was reset; the subscription was deleted.
    pub gone: usize,
    pub failed: usize,
}

/// Sends one prepared request and returns the push service's HTTP status.
pub trait PushTransport: Sync {
    fn send(
        &self,
        request: Request<Vec<u8>>,
    ) -> impl Future<Output = std::result::Result<u16, Box<dyn std::error::Error + Send + Sync>>> + Send;
}

pub struct HttpPushTransport(reqwest::Client);

impl HttpPushTransport {
    pub fn new() -> Result<Self> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            // A push service has no reason to send us anywhere else.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(AuthError::internal)?;
        Ok(Self(client))
    }
}

impl PushTransport for HttpPushTransport {
    async fn send(
        &self,
        request: Request<Vec<u8>>,
    ) -> std::result::Result<u16, Box<dyn std::error::Error + Send + Sync>> {
        let (parts, body) = request.into_parts();
        let response = self
            .0
            .request(parts.method, parts.uri.to_string())
            .headers(parts.headers)
            .body(body)
            .send()
            .await?;
        Ok(response.status().as_u16())
    }
}

/// The server posts to an address chosen by a browser, so only the browsers' own push services
/// are accepted. Anything else could aim the server at its own private network.
pub fn push_endpoint_allowed(endpoint: &str) -> bool {
    let Ok(url) = Url::parse(endpoint) else {
        return false;
    };
    let Some(Host::Domain(host)) = url.host() else {
        return false;
    };
    let known = matches!(host, "fcm.googleapis.com" | "jmt17.google.com")
        || [
            ".push.apple.com",
            ".push.services.mozilla.com",
            ".notify.windows.com",
        ]
        .iter()
        .any(|suffix| host.ends_with(suffix));
    known
        && url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && endpoint.len() <= 2_000
}

fn receiver_keys(p256dh: &str, auth: &str) -> Option<(PublicKey, PushAuth)> {
    let key = PublicKey::from_sec1_bytes(&decode(p256dh)?).ok()?;
    let auth = PushAuth::try_from(decode(auth)?.as_slice()).ok()?;
    Some((key, auth))
}

#[derive(sqlx::FromRow)]
struct Receiver {
    endpoint: String,
    p256dh: String,
    auth: String,
}

impl Auth {
    /// The instance's push identity. Made once, on first use, and kept: every subscription is
    /// tied to it.
    async fn vapid(&self) -> Result<ES256KeyPair> {
        let mut db = self.0.read_pool.acquire().await?;
        let mut saved = self.setting(&mut db, VAPID_KEY).await?;
        drop(db);
        if saved.is_none() {
            let mut write = self.write().await?;
            saved = self.setting(write.db(), VAPID_KEY).await?;
            if saved.is_none() {
                let fresh = encode(&ES256KeyPair::generate().to_bytes());
                self.put_setting(write.db(), VAPID_KEY, &fresh).await?;
                write.commit().await?;
                saved = Some(fresh);
            }
        }
        let bytes = saved
            .as_deref()
            .and_then(decode)
            .ok_or_else(|| AuthError::internal("stored push key is unreadable"))?;
        ES256KeyPair::from_bytes(&bytes).map_err(|error| AuthError::internal(error.to_string()))
    }

    /// Key for the browser's `applicationServerKey`.
    pub async fn push_public_key(&self) -> Result<String> {
        let pair = self.vapid().await?;
        Ok(encode(
            &pair.public_key().public_key().to_bytes_uncompressed(),
        ))
    }

    pub async fn subscribe(&self, identity: &Identity, request: &SubscribeRequest) -> Result<()> {
        if !push_endpoint_allowed(&request.endpoint)
            || receiver_keys(&request.p256dh, &request.auth).is_none()
        {
            return Err(AuthError::BadRequest("This browser cannot receive alerts."));
        }
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let Some(device_id) = person.device_id() else {
            return Err(AuthError::Conflict("Set a password first to use alerts."));
        };
        let now = write.now;
        // One browser has one endpoint, so whoever signed in there last owns it.
        sqlx::query(
            "INSERT INTO push_subscriptions (id, account_id, device_id, endpoint, p256dh, auth, preference, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(endpoint) DO UPDATE SET account_id = excluded.account_id, device_id = excluded.device_id,
               p256dh = excluded.p256dh, auth = excluded.auth, preference = excluded.preference,
               created_at = excluded.created_at",
        )
        .bind(new_id())
        .bind(&person.account_id)
        .bind(device_id)
        .bind(&request.endpoint)
        .bind(&request.p256dh)
        .bind(&request.auth)
        .bind(request.preference)
        .bind(now)
        .execute(write.db())
        .await?;
        sqlx::query(
            "DELETE FROM push_subscriptions WHERE account_id = ?1 AND id NOT IN
               (SELECT id FROM push_subscriptions WHERE account_id = ?1
                ORDER BY created_at DESC, rowid DESC LIMIT ?2)",
        )
        .bind(&person.account_id)
        .bind(MAX_PER_ACCOUNT)
        .execute(write.db())
        .await?;
        write.commit().await
    }

    pub async fn set_push_preference(
        &self,
        identity: &Identity,
        endpoint: &str,
        preference: PushPreference,
    ) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let changed = sqlx::query(
            "UPDATE push_subscriptions SET preference = ? WHERE endpoint = ? AND account_id = ?",
        )
        .bind(preference)
        .bind(endpoint)
        .bind(&person.account_id)
        .execute(write.db())
        .await?
        .rows_affected();
        if changed == 0 {
            return Err(AuthError::NotFound);
        }
        write.commit().await
    }

    pub async fn unsubscribe(&self, identity: &Identity, endpoint: &str) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        sqlx::query("DELETE FROM push_subscriptions WHERE endpoint = ? AND account_id = ?")
            .bind(endpoint)
            .bind(&person.account_id)
            .execute(write.db())
            .await?;
        write.commit().await
    }

    /// Encrypt and send one alert to everyone in the audience. Each subscription is read again
    /// right before its send, so someone revoked halfway through gets nothing further.
    pub async fn push(
        &self,
        transport: &impl PushTransport,
        audience: PushAudience<'_>,
        message: &PushMessage,
    ) -> Result<PushReport> {
        let body = serde_json::to_vec(message)?;
        if body.len() > MAX_MESSAGE_BYTES {
            return Err(AuthError::BadRequest("This alert is too long."));
        }
        let account_id = match audience {
            PushAudience::Everyone => None,
            PushAudience::Account(id) => Some(id),
        };
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM push_subscriptions
             WHERE (?1 IS NULL AND preference = 'all')
                OR (account_id = ?1 AND preference IN ('all', 'mine'))
             ORDER BY created_at, id",
        )
        .bind(account_id)
        .fetch_all(&self.0.read_pool)
        .await?;
        if ids.is_empty() {
            return Ok(PushReport::default());
        }
        let vapid = self.vapid().await?;
        let mut report = PushReport::default();
        for id in ids {
            let receiver: Option<Receiver> = sqlx::query_as(
                "SELECT p.endpoint, p.p256dh, p.auth FROM push_subscriptions p
                 JOIN accounts a ON a.id = p.account_id JOIN devices d ON d.id = p.device_id
                 WHERE p.id = ? AND a.revoked_at IS NULL AND d.revoked_at IS NULL AND p.preference <> 'off'",
            )
            .bind(&id)
            .fetch_optional(&self.0.read_pool)
            .await?;
            let Some(receiver) = receiver else { continue };
            let request = self.push_request(&receiver, &vapid, body.clone())?;
            match transport.send(request).await {
                Ok(200..=299) => report.sent += 1,
                Ok(404 | 410) => {
                    report.gone += 1;
                    sqlx::query("DELETE FROM push_subscriptions WHERE id = ?")
                        .bind(&id)
                        .execute(&self.0.write_pool)
                        .await?;
                }
                Ok(status) => {
                    report.failed += 1;
                    tracing::warn!(status, "push service refused an alert");
                }
                Err(_) => {
                    // The error text can hold the endpoint, which is itself a secret.
                    report.failed += 1;
                    tracing::warn!("could not reach a push service");
                }
            }
        }
        Ok(report)
    }

    fn push_request(
        &self,
        receiver: &Receiver,
        vapid: &ES256KeyPair,
        body: Vec<u8>,
    ) -> Result<Request<Vec<u8>>> {
        let (key, auth) = receiver_keys(&receiver.p256dh, &receiver.auth)
            .ok_or_else(|| AuthError::internal("stored push subscription is unreadable"))?;
        let endpoint: Uri = receiver.endpoint.parse().map_err(AuthError::internal)?;
        WebPushBuilder::new(endpoint, key, auth)
            .with_vapid(vapid, &self.0.config.push_contact)
            .build(body)
            .map_err(AuthError::internal)
    }
}

#[cfg(test)]
mod tests {
    use super::push_endpoint_allowed;

    #[test]
    fn only_browser_push_services_are_reachable() {
        for good in [
            "https://fcm.googleapis.com/fcm/send/abc",
            "https://web.push.apple.com/QAbc",
            "https://updates.push.services.mozilla.com/wpush/v2/abc",
            "https://wns2-par02p.notify.windows.com/w/?token=abc",
        ] {
            assert!(push_endpoint_allowed(good), "{good}");
        }
        for bad in [
            "http://fcm.googleapis.com/fcm/send/abc",
            "https://fcm.googleapis.com:8443/x",
            "https://user@fcm.googleapis.com/x",
            "https://:pass@fcm.googleapis.com/x",
            "https://fcm.googleapis.com.evil.example/x",
            "https://evilpush.apple.com/x",
            "https://127.0.0.1/x",
            "https://[::1]/x",
            "https://localhost/x",
            "not a url",
        ] {
            assert!(!push_endpoint_allowed(bad), "{bad}");
        }
        let long = format!("https://fcm.googleapis.com/{}", "a".repeat(2_000));
        assert!(!push_endpoint_allowed(&long));
    }
}
