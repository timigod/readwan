use sqlx::SqliteConnection;

use crate::{
    Auth,
    error::{AuthError, Result},
    store::{Ceremony, SESSION_TTL, Write, take_ceremony},
    token::{digest, new_id, random_token},
    types::{Access, Client, DeviceKind, DeviceSummary, Identity, SignIn, SlotAction, Surface},
};

/// True for a device `d` that can still get in: it has a live session or a live app password.
/// Expects `?1` to be the current time.
macro_rules! has_access {
    () => {
        "(EXISTS (SELECT 1 FROM sessions s WHERE s.device_id = d.id AND s.expires_at > ?1)
          OR EXISTS (SELECT 1 FROM protocol_grants g WHERE g.device_id = d.id AND g.revoked_at IS NULL
                     AND (g.expires_at IS NULL OR g.expires_at > ?1)))"
    };
}
pub(crate) use has_access;

/// Take a device slot, or return `None` when every slot is in use. Must run in the same
/// `BEGIN IMMEDIATE` transaction that creates the session or app password.
pub(crate) async fn admit(
    write: &mut Write,
    account_id: &str,
    kind: DeviceKind,
    label: &str,
) -> Result<Option<String>> {
    let now = write.now;
    retire_idle_devices(write, account_id).await?;
    let limit = device_limit(write.db(), account_id).await?;
    let active = active_devices(write.db(), account_id).await?;
    if limit.is_some_and(|limit| active >= limit) {
        return Ok(None);
    }
    let id = new_id();
    sqlx::query(
        "INSERT INTO devices (id, account_id, label, kind, last_seen_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(account_id)
    .bind(label)
    .bind(kind)
    .bind(now)
    .execute(write.db())
    .await?;
    Ok(Some(id))
}

/// A device that can no longer get in must not hold a slot.
pub(crate) async fn retire_idle_devices(write: &mut Write, account_id: &str) -> Result<()> {
    let now = write.now;
    sqlx::query(concat!(
        "UPDATE devices AS d SET revoked_at = ?1
         WHERE d.account_id = ?2 AND d.revoked_at IS NULL AND NOT ",
        has_access!()
    ))
    .bind(now)
    .bind(account_id)
    .execute(write.db())
    .await?;
    clear_revoked_devices(write, account_id).await
}

async fn device_limit(db: &mut SqliteConnection, account_id: &str) -> Result<Option<i64>> {
    sqlx::query_scalar("SELECT device_limit FROM accounts WHERE id = ? AND revoked_at IS NULL")
        .bind(account_id)
        .fetch_optional(db)
        .await?
        .ok_or(AuthError::SignedOut)
}

pub(crate) async fn active_devices(db: &mut SqliteConnection, account_id: &str) -> Result<i64> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM devices WHERE account_id = ? AND revoked_at IS NULL",
    )
    .bind(account_id)
    .fetch_one(db)
    .await?)
}

/// Drop everything that hung off this account's revoked devices.
async fn clear_revoked_devices(write: &mut Write, account_id: &str) -> Result<()> {
    let now = write.now;
    for statement in [
        "DELETE FROM sessions WHERE ?1 = ?1 AND device_id IN
           (SELECT id FROM devices WHERE account_id = ?2 AND revoked_at IS NOT NULL)",
        "DELETE FROM push_subscriptions WHERE ?1 = ?1 AND device_id IN
           (SELECT id FROM devices WHERE account_id = ?2 AND revoked_at IS NOT NULL)",
        "UPDATE protocol_grants SET revoked_at = ?1 WHERE revoked_at IS NULL AND device_id IN
           (SELECT id FROM devices WHERE account_id = ?2 AND revoked_at IS NOT NULL)",
    ] {
        sqlx::query(statement)
            .bind(now)
            .bind(account_id)
            .execute(write.db())
            .await?;
    }
    Ok(())
}

/// Remove a device on purpose. Also cancels the account's open "add a device" links, which the
/// removed device may have made.
pub(crate) async fn revoke_device(
    write: &mut Write,
    account_id: &str,
    device_id: &str,
) -> Result<()> {
    let now = write.now;
    let changed = sqlx::query(
        "UPDATE devices SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL",
    )
    .bind(now)
    .bind(device_id)
    .bind(account_id)
    .execute(write.db())
    .await?
    .rows_affected();
    if changed == 0 {
        return Err(AuthError::NotFound);
    }
    sqlx::query(
        "UPDATE invites SET cancelled_at = ? WHERE target_account_id = ? AND kind = 'add_device'
         AND redeemed_at IS NULL AND cancelled_at IS NULL",
    )
    .bind(now)
    .bind(account_id)
    .execute(write.db())
    .await?;
    clear_revoked_devices(write, account_id).await
}

/// Put a session for `surface` on a device, replacing the one that was there.
async fn issue_session(
    write: &mut Write,
    account_id: &str,
    device_id: &str,
    surface: Surface,
) -> Result<String> {
    let now = write.now;
    sqlx::query("DELETE FROM sessions WHERE device_id = ? AND surface = ?")
        .bind(device_id)
        .bind(surface)
        .execute(write.db())
        .await?;
    let token = random_token();
    let inserted = sqlx::query(
        "INSERT INTO sessions (id_digest, account_id, device_id, surface, auth_epoch, expires_at, created_at)
         SELECT ?, a.id, ?, ?, a.auth_epoch, ?, ? FROM accounts a WHERE a.id = ? AND a.revoked_at IS NULL",
    )
    .bind(digest(&token))
    .bind(device_id)
    .bind(surface)
    .bind(now + SESSION_TTL)
    .bind(now)
    .bind(account_id)
    .execute(write.db())
    .await?
    .rows_affected();
    if inserted == 0 {
        return Err(AuthError::SignedOut);
    }
    sqlx::query("UPDATE devices SET last_seen_at = ? WHERE id = ?")
        .bind(now)
        .bind(device_id)
        .execute(write.db())
        .await?;
    Ok(token)
}

/// End one browser session. The device goes too once nothing else is using it.
async fn end_session(write: &mut Write, session: &Identity) -> Result<()> {
    let Access::Session {
        digest, device_id, ..
    } = &session.access
    else {
        return Ok(());
    };
    sqlx::query("DELETE FROM sessions WHERE id_digest = ?")
        .bind(digest)
        .execute(write.db())
        .await?;
    // A phone's two surfaces share alerts, so signing out of either stops them.
    sqlx::query("DELETE FROM push_subscriptions WHERE device_id = ?")
        .bind(device_id)
        .execute(write.db())
        .await?;
    retire_idle_devices(write, &session.account_id).await
}

/// Devices that can still get in, most recently used first.
async fn active(
    db: &mut SqliteConnection,
    now: i64,
    account_id: &str,
    current: Option<&str>,
    surface: Option<Surface>,
) -> Result<Vec<DeviceSummary>> {
    Ok(sqlx::query_as(concat!(
        "SELECT d.id, d.label, d.kind, d.last_seen_at,
                d.id IS ?3 AS current,
                (?4 IS NOT NULL AND d.id IS NOT ?3 AND d.kind IN ('browser', 'pwa') AND NOT EXISTS
                  (SELECT 1 FROM sessions s WHERE s.device_id = d.id AND s.surface = ?4 AND s.expires_at > ?1)
                ) AS linkable
         FROM devices d
         WHERE d.account_id = ?2 AND d.revoked_at IS NULL AND ",
        has_access!(),
        " ORDER BY d.last_seen_at DESC, d.id"
    ))
    .bind(now)
    .bind(account_id)
    .bind(current)
    .bind(surface)
    .fetch_all(db)
    .await?)
}

/// Check that `device_id` is the other half of the asking phone: a browser or Home Screen app
/// of this account with no live session for `surface` yet. This is what stops one slot from
/// quietly holding any number of phones.
async fn require_linkable(
    write: &mut Write,
    account_id: &str,
    device_id: &str,
    current: Option<&str>,
    surface: Surface,
) -> Result<()> {
    let now = write.now;
    let devices = active(write.db(), now, account_id, current, Some(surface)).await?;
    match devices.iter().find(|device| device.id == device_id) {
        None => Err(AuthError::NotFound),
        Some(device) if !device.linkable => Err(AuthError::Conflict(
            "That device is already in use here. Choose another one.",
        )),
        Some(_) => Ok(()),
    }
}

impl Auth {
    /// Finish any successful sign-in. The caller has already proved who this is.
    pub(crate) async fn sign_in(
        &self,
        write: &mut Write,
        account_id: &str,
        client: &Client,
    ) -> Result<SignIn> {
        let kind = DeviceKind::from(client.surface);
        let mut device_id = None;
        if let Some(previous) = self.previous_session(write, client).await? {
            if previous.account_id == account_id {
                // This browser signing in again keeps its slot. So does a Home Screen app that
                // started out with a copy of Safari's cookie: same phone, other surface.
                device_id = previous.device_id().map(str::to_owned);
            } else {
                end_session(write, &previous).await?;
            }
        }
        if device_id.is_none() {
            device_id = admit(write, account_id, kind, &client.label).await?;
        }
        let Some(device_id) = device_id else {
            return self.offer_slot(write, account_id, client).await;
        };
        let session = issue_session(write, account_id, &device_id, client.surface).await?;
        Ok(SignIn::Complete {
            account_id: account_id.to_owned(),
            device_id,
            session,
        })
    }

    async fn previous_session(
        &self,
        write: &mut Write,
        client: &Client,
    ) -> Result<Option<Identity>> {
        let Some(token) = &client.previous_session else {
            return Ok(None);
        };
        let now = write.now;
        let found = crate::store::live_identity(write.db(), &digest(token), now).await?;
        Ok(found.map(|(identity, _)| identity))
    }

    async fn offer_slot(
        &self,
        write: &mut Write,
        account_id: &str,
        client: &Client,
    ) -> Result<SignIn> {
        let now = write.now;
        let (limit, auth_epoch): (Option<i64>, i64) =
            sqlx::query_as("SELECT device_limit, auth_epoch FROM accounts WHERE id = ?")
                .bind(account_id)
                .fetch_one(write.db())
                .await?;
        let ceremony = Ceremony::ReplaceDevice {
            account_id: account_id.to_owned(),
            auth_epoch,
            label: client.label.clone(),
            surface: client.surface,
        };
        let slot = self.begin_ceremony(write.db(), &ceremony, now).await?;
        let devices = active(write.db(), now, account_id, None, Some(client.surface)).await?;
        Ok(SignIn::DeviceLimit {
            slot,
            limit: limit.unwrap_or_default(),
            devices,
        })
    }

    /// Use the five-minute slot from [`SignIn::DeviceLimit`]: take a device's place, or share it
    /// when it is the same phone's other half. A refused choice leaves the slot usable.
    pub async fn use_slot(
        &self,
        slot: &str,
        action: SlotAction,
        device_id: &str,
    ) -> Result<SignIn> {
        let mut write = self.write().await?;
        let now = write.now;
        let Some(Ceremony::ReplaceDevice {
            account_id,
            auth_epoch,
            label,
            surface,
        }) = take_ceremony(write.db(), slot, now).await?
        else {
            return Err(AuthError::SignedOut);
        };
        // Revocation and recovery both move the epoch, which kills slots offered before them.
        let current: Option<i64> = sqlx::query_scalar(
            "SELECT auth_epoch FROM accounts WHERE id = ? AND revoked_at IS NULL",
        )
        .bind(&account_id)
        .fetch_optional(write.db())
        .await?;
        if current != Some(auth_epoch) {
            return Err(AuthError::SignedOut);
        }
        let device_id = match action {
            SlotAction::Link => {
                require_linkable(&mut write, &account_id, device_id, None, surface).await?;
                device_id.to_owned()
            }
            SlotAction::Replace => {
                revoke_device(&mut write, &account_id, device_id).await?;
                admit(&mut write, &account_id, surface.into(), &label)
                    .await?
                    .ok_or(AuthError::Conflict(
                        "Every device slot is still in use. Remove another device.",
                    ))?
            }
        };
        let session = issue_session(&mut write, &account_id, &device_id, surface).await?;
        write.commit().await?;
        Ok(SignIn::Complete {
            account_id,
            device_id,
            session,
        })
    }

    pub async fn devices(&self, identity: &Identity) -> Result<Vec<DeviceSummary>> {
        let surface = match identity.access {
            Access::Session { surface, .. } => Some(surface),
            Access::LocalOwner => None,
        };
        self.devices_of(&identity.account_id, identity.device_id(), surface)
            .await
    }

    pub(crate) async fn devices_of(
        &self,
        account_id: &str,
        current: Option<&str>,
        surface: Option<Surface>,
    ) -> Result<Vec<DeviceSummary>> {
        let mut db = self.0.read_pool.acquire().await?;
        active(&mut db, self.now(), account_id, current, surface).await
    }

    /// Merge this browser (or Home Screen app) into the same phone's other entry, freeing a slot.
    pub async fn link_device(&self, identity: &Identity, device_id: &str) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let Access::Session {
            device_id: from,
            surface,
            ..
        } = person.access
        else {
            return Err(AuthError::Conflict(
                "This browser does not use a device slot.",
            ));
        };
        let account = &person.account_id;
        require_linkable(&mut write, account, device_id, Some(&from), surface).await?;
        let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM sessions WHERE device_id = ?")
            .bind(&from)
            .fetch_one(write.db())
            .await?;
        if sessions > 1 {
            return Err(AuthError::Conflict("This phone is already linked."));
        }
        // An expired session may still sit on the other device's place for this surface.
        sqlx::query("DELETE FROM sessions WHERE device_id = ? AND surface = ?")
            .bind(device_id)
            .bind(surface)
            .execute(write.db())
            .await?;
        for statement in [
            "UPDATE sessions SET device_id = ? WHERE device_id = ?",
            "UPDATE protocol_grants SET device_id = ? WHERE device_id = ?",
            "UPDATE push_subscriptions SET device_id = ? WHERE device_id = ?",
        ] {
            sqlx::query(statement)
                .bind(device_id)
                .bind(&from)
                .execute(write.db())
                .await?;
        }
        let now = write.now;
        sqlx::query("UPDATE devices SET revoked_at = ? WHERE id = ?")
            .bind(now)
            .bind(&from)
            .execute(write.db())
            .await?;
        write.commit().await
    }

    pub async fn remove_device(&self, identity: &Identity, device_id: &str) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        revoke_device(&mut write, &person.account_id, device_id).await?;
        write.commit().await
    }

    pub async fn sign_out(&self, identity: &Identity) -> Result<()> {
        let mut write = self.write().await?;
        // Already signed out is the outcome that was asked for.
        if let Ok(person) = self.person(&mut write, identity).await {
            end_session(&mut write, &person).await?;
        }
        write.commit().await
    }
}
