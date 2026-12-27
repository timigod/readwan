use axum::http::{HeaderMap, header::AUTHORIZATION};
use base64::{Engine, engine::general_purpose::STANDARD};
use md5::{Digest, Md5};

use crate::{
    Auth, DAY, MINUTE, clean,
    devices::{admit, retire_idle_devices, revoke_device},
    error::{AuthError, Result},
    policy,
    token::{GRANT_PREFIX, digest, hex, new_id, random_token},
    types::{DeviceKind, GrantAccess, GrantSummary, Identity, IssuedGrant, Protocol, Scope},
};

/// What a new app password may do. It never gets more than is listed here.
#[derive(Debug, Clone)]
pub struct GrantRequest {
    pub label: String,
    pub protocol: Protocol,
    pub scopes: Vec<Scope>,
    pub library_ids: Vec<String>,
    /// `None` lasts until it is revoked.
    pub expires_in_days: Option<i64>,
    /// Give this device's slot to the new one when every slot is taken.
    pub replace_device: Option<String>,
}

/// KOReader never sends its password, only the MD5 of it. The secret is 256 random bits, so
/// storing a digest of that MD5 gives nothing away.
fn sent_form(protocol: Protocol, secret: &str) -> String {
    match protocol {
        Protocol::Koreader => hex(&Md5::digest(secret.as_bytes())),
        _ => secret.to_owned(),
    }
}

/// The password or token inside an `Authorization` header. OPDS readers send Basic with any name.
fn authorization_secret(headers: &HeaderMap) -> Option<String> {
    let (scheme, value) = headers.get(AUTHORIZATION)?.to_str().ok()?.split_once(' ')?;
    if scheme.eq_ignore_ascii_case("bearer") {
        return Some(value.trim().to_owned());
    }
    if !scheme.eq_ignore_ascii_case("basic") {
        return None;
    }
    let decoded = String::from_utf8(STANDARD.decode(value.trim()).ok()?).ok()?;
    decoded.split_once(':').map(|(_, secret)| secret.to_owned())
}

/// Whether a request carries an app password at all, live or dead.
pub(crate) fn carries_grant(headers: &HeaderMap, cookie: Option<&str>) -> bool {
    headers.contains_key("x-auth-key")
        || headers.contains_key("x-auth-user")
        || cookie.is_some_and(|value| value.starts_with(GRANT_PREFIX))
        || api_secret(headers).is_some()
}

pub(crate) fn api_secret(headers: &HeaderMap) -> Option<String> {
    authorization_secret(headers).filter(|secret| secret.starts_with(GRANT_PREFIX))
}

/// Where each protocol's readers put their secret. Kobo readers only accept a server address,
/// so theirs is the path segment after `/kobo/`.
pub(crate) fn presented_secret(
    protocol: Protocol,
    headers: &HeaderMap,
    path: &str,
) -> Option<String> {
    match protocol {
        Protocol::Opds | Protocol::Api => api_secret(headers),
        Protocol::Koreader => headers
            .get("x-auth-key")?
            .to_str()
            .ok()
            .map(str::to_ascii_lowercase),
        Protocol::Kobo => path.split('/').nth(2).map(str::to_owned),
    }
}

#[derive(sqlx::FromRow)]
struct GrantRow {
    id: String,
    account_id: String,
    device_id: String,
    scopes_json: String,
    library_ids_json: String,
    last_seen_at: i64,
}

impl Auth {
    /// Create an app password. The secret is in the answer and nowhere else.
    pub async fn create_grant(
        &self,
        identity: &Identity,
        request: &GrantRequest,
    ) -> Result<IssuedGrant> {
        let label = clean(
            &request.label,
            50,
            "Give this device a name of 1 to 50 characters.",
        )?;
        let allowed = |scope: &Scope| policy::protocol_allows(request.protocol, *scope);
        if request.scopes.is_empty() || !request.scopes.iter().all(allowed) {
            return Err(AuthError::BadRequest("Choose what this device may do."));
        }
        let library_ok = |id: &String| !id.is_empty() && id.len() <= 100;
        if request.library_ids.is_empty()
            || request.library_ids.len() > 100
            || !request.library_ids.iter().all(library_ok)
        {
            return Err(AuthError::BadRequest("Choose at least one library."));
        }
        if request
            .expires_in_days
            .is_some_and(|days| !(1..=3650).contains(&days))
        {
            return Err(AuthError::BadRequest("Choose between 1 and 3650 days."));
        }

        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let account_id = &person.account_id;
        if let Some(replaced) = &request.replace_device {
            if person.device_id() == Some(replaced) {
                return Err(AuthError::Conflict("You are using that device right now."));
            }
            revoke_device(&mut write, account_id, replaced).await?;
        }
        let kind = match request.protocol {
            Protocol::Opds => Some(DeviceKind::Opds),
            Protocol::Koreader => Some(DeviceKind::Koreader),
            Protocol::Kobo => Some(DeviceKind::Kobo),
            // A script is not a device. It belongs to the browser that made it.
            Protocol::Api => None,
        };
        let device_id =
            match (kind, person.device_id()) {
                (None, Some(current)) => current.to_owned(),
                (kind, _) => {
                    let kind = kind.unwrap_or(DeviceKind::Browser);
                    admit(&mut write, account_id, kind, &label).await?.ok_or(
                        AuthError::Conflict("Every device slot is in use. Remove a device first."),
                    )?
                }
            };
        let id = new_id();
        let secret = format!("{GRANT_PREFIX}{}", random_token());
        let expires_at = request.expires_in_days.map(|days| write.now + days * DAY);
        sqlx::query(
            "INSERT INTO protocol_grants
               (id, account_id, device_id, secret_digest, protocol, scopes_json, library_ids_json, auth_epoch, expires_at)
             SELECT ?, a.id, ?, ?, ?, ?, ?, a.auth_epoch, ? FROM accounts a WHERE a.id = ?",
        )
        .bind(&id)
        .bind(&device_id)
        .bind(digest(&sent_form(request.protocol, &secret)))
        .bind(request.protocol)
        .bind(serde_json::to_string(&request.scopes)?)
        .bind(serde_json::to_string(&request.library_ids)?)
        .bind(expires_at)
        .bind(account_id)
        .execute(write.db())
        .await?;
        write.commit().await?;
        Ok(IssuedGrant {
            id,
            device_id,
            secret,
        })
    }

    /// Who an app password belongs to right now. `presented` is what the reader sent. A secret
    /// made for one protocol does nothing on another.
    pub async fn grant(&self, protocol: Protocol, presented: &str) -> Result<Option<GrantAccess>> {
        let now = self.now();
        let row: Option<GrantRow> = sqlx::query_as(
            "SELECT g.id, g.account_id, g.device_id, g.scopes_json, g.library_ids_json, d.last_seen_at
             FROM protocol_grants g
             JOIN accounts a ON a.id = g.account_id
             JOIN devices d ON d.id = g.device_id
             WHERE g.secret_digest = ? AND g.protocol = ? AND g.revoked_at IS NULL
               AND (g.expires_at IS NULL OR g.expires_at > ?) AND g.auth_epoch = a.auth_epoch
               AND a.revoked_at IS NULL AND d.revoked_at IS NULL",
        )
        .bind(digest(presented))
        .bind(protocol)
        .bind(now)
        .fetch_optional(&self.0.read_pool)
        .await?;
        let Some(row) = row else { return Ok(None) };
        if now - row.last_seen_at >= 5 * MINUTE {
            let touched = sqlx::query(
                "UPDATE devices SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL",
            )
            .bind(now)
            .bind(&row.device_id)
            .execute(&self.0.write_pool)
            .await;
            if let Err(error) = touched {
                tracing::warn!(%error, "could not record device activity");
            }
        }
        Ok(Some(GrantAccess {
            grant_id: row.id,
            account_id: row.account_id,
            device_id: row.device_id,
            protocol,
            scopes: serde_json::from_str(&row.scopes_json)?,
            library_ids: serde_json::from_str(&row.library_ids_json)?,
        }))
    }

    pub async fn grants(&self, identity: &Identity) -> Result<Vec<GrantSummary>> {
        type Row = (
            String,
            String,
            String,
            Protocol,
            String,
            String,
            Option<i64>,
            i64,
        );
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT g.id, g.device_id, d.label, g.protocol, g.scopes_json, g.library_ids_json,
                    g.expires_at, d.last_seen_at
             FROM protocol_grants g JOIN devices d ON d.id = g.device_id
             WHERE g.account_id = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > ?)
             ORDER BY d.last_seen_at DESC, g.id",
        )
        .bind(&identity.account_id)
        .bind(self.now())
        .fetch_all(&self.0.read_pool)
        .await?;
        rows.into_iter()
            .map(
                |(id, device_id, label, protocol, scopes, libraries, expires_at, last_seen_at)| {
                    Ok(GrantSummary {
                        id,
                        device_id,
                        label,
                        protocol,
                        scopes: serde_json::from_str(&scopes)?,
                        library_ids: serde_json::from_str(&libraries)?,
                        expires_at,
                        last_seen_at,
                    })
                },
            )
            .collect()
    }

    pub async fn revoke_grant(&self, identity: &Identity, id: &str) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let now = write.now;
        let changed = sqlx::query(
            "UPDATE protocol_grants SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL",
        )
        .bind(now)
        .bind(id)
        .bind(&person.account_id)
        .execute(write.db())
        .await?
        .rows_affected();
        if changed == 0 {
            return Err(AuthError::NotFound);
        }
        retire_idle_devices(&mut write, &person.account_id).await?;
        write.commit().await
    }
}
