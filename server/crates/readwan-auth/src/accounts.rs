use sqlx::SqliteConnection;

use crate::{
    Auth, AuthMode, clean,
    devices::{active_devices, has_access, retire_idle_devices, revoke_device},
    error::{AuthError, Result},
    policy::{self, Authority, Target},
    store::{Write, authority},
    token::new_id,
    types::{Access, AccountSummary, DeviceSummary, Identity, Role},
};

#[derive(sqlx::FromRow)]
pub(crate) struct AccountRow {
    pub role: Role,
    pub invited_by: Option<String>,
    pub device_limit: Option<i64>,
}

impl AccountRow {
    pub fn policy(&self) -> Target<'_> {
        Target {
            role: self.role,
            invited_by: self.invited_by.as_deref(),
            device_limit: self.device_limit,
        }
    }
}

pub(crate) const NAME_RULE: &str = "Choose a name of 1 to 50 characters.";

/// Cancel every unused link this account made or that opens this account.
pub(crate) async fn cancel_links(write: &mut Write, account_id: &str) -> Result<()> {
    let now = write.now;
    sqlx::query(
        "UPDATE invites SET cancelled_at = ?1 WHERE (issuer_id = ?2 OR target_account_id = ?2)
         AND redeemed_at IS NULL AND cancelled_at IS NULL",
    )
    .bind(now)
    .bind(account_id)
    .execute(write.db())
    .await?;
    Ok(())
}

/// Move the account to a new epoch and end everything currently signed in: sessions, devices, app
/// passwords, alerts and open links.
pub(crate) async fn sign_out_everywhere(write: &mut Write, account_id: &str) -> Result<()> {
    let now = write.now;
    for statement in [
        "UPDATE accounts SET auth_epoch = auth_epoch + 1 WHERE ?1 = ?1 AND id = ?2",
        "DELETE FROM sessions WHERE ?1 = ?1 AND account_id = ?2",
        "DELETE FROM push_subscriptions WHERE ?1 = ?1 AND account_id = ?2",
        "UPDATE protocol_grants SET revoked_at = ?1 WHERE account_id = ?2 AND revoked_at IS NULL",
        "UPDATE devices SET revoked_at = ?1 WHERE account_id = ?2 AND revoked_at IS NULL",
    ] {
        sqlx::query(statement)
            .bind(now)
            .bind(account_id)
            .execute(write.db())
            .await?;
    }
    cancel_links(write, account_id).await
}

/// Also remove the passkeys, so nothing the person held can sign in again. Shared by revocation
/// and recovery, which differ only in whether the account itself survives.
pub(crate) async fn cut_all_access(write: &mut Write, account_id: &str) -> Result<()> {
    sqlx::query("DELETE FROM credentials WHERE account_id = ?")
        .bind(account_id)
        .execute(write.db())
        .await?;
    sign_out_everywhere(write, account_id).await
}

impl Auth {
    pub(crate) fn require_friends_mode(&self) -> Result<()> {
        match self.0.config.mode {
            AuthMode::Friends => Ok(()),
            AuthMode::Local => Err(AuthError::Conflict(
                "Turn on friends mode with an HTTPS address first.",
            )),
        }
    }

    /// The earliest active owner, as the implicit person of a local instance.
    pub(crate) async fn first_owner(&self, db: &mut SqliteConnection) -> Result<Option<Identity>> {
        let row: Option<(String, String, Option<i64>, i64)> = sqlx::query_as(
            "SELECT id, display_name, device_limit, auth_epoch FROM accounts
             WHERE role = 'owner' AND revoked_at IS NULL ORDER BY created_at, id LIMIT 1",
        )
        .fetch_optional(db)
        .await?;
        Ok(
            row.map(|(account_id, display_name, device_limit, auth_epoch)| Identity {
                account_id,
                display_name,
                role: Role::Owner,
                device_limit,
                auth_epoch,
                access: Access::LocalOwner,
            }),
        )
    }

    /// The implicit owner exists only in local mode and only until a password is set.
    pub(crate) async fn implicit_owner(
        &self,
        db: &mut SqliteConnection,
    ) -> Result<Option<Identity>> {
        if self.0.config.mode != AuthMode::Local || self.password_hash(db).await?.is_some() {
            return Ok(None);
        }
        self.first_owner(db).await
    }

    pub(crate) async fn ensure_local_owner(&self) -> Result<()> {
        let mut write = self.write().await?;
        if self.first_owner(write.db()).await?.is_none() {
            insert_account(&mut write, &new_id(), "Owner", Role::Owner, None, None).await?;
        }
        write.commit().await
    }

    /// Load the account an owner or admin wants to act on. Admins are refused in the same way
    /// for accounts that do not exist and accounts that are not theirs.
    pub(crate) async fn target(
        &self,
        write: &mut Write,
        authority: Authority<'_>,
        account_id: &str,
    ) -> Result<AccountRow> {
        let row: Option<AccountRow> = sqlx::query_as(
            "SELECT role, invited_by, device_limit FROM accounts WHERE id = ? AND revoked_at IS NULL",
        )
        .bind(account_id)
        .fetch_optional(write.db())
        .await?;
        row.ok_or(match authority {
            Authority::Host
            | Authority::Person {
                role: Role::Owner, ..
            } => AuthError::NotFound,
            Authority::Person { .. } => AuthError::Forbidden,
        })
    }

    async fn managed(
        &self,
        write: &mut Write,
        authority: Authority<'_>,
        account_id: &str,
    ) -> Result<AccountRow> {
        let target = self.target(write, authority, account_id).await?;
        if !policy::may_manage(authority, target.policy()) {
            return Err(AuthError::Forbidden);
        }
        Ok(target)
    }

    /// Background requests use the reader's current role and stop on revocation.
    pub async fn active_role(&self, account_id: &str) -> Result<Option<Role>> {
        Ok(sqlx::query_scalar("SELECT role FROM accounts WHERE id = ? AND revoked_at IS NULL")
            .bind(account_id)
            .fetch_optional(&self.0.read_pool)
            .await?)
    }

    /// Account ids of every owner and admin, for alerts about things they decide.
    pub async fn managers(&self) -> Result<Vec<String>> {
        Ok(sqlx::query_scalar(
            "SELECT id FROM accounts WHERE role IN ('owner', 'admin') AND revoked_at IS NULL ORDER BY created_at, id",
        )
        .fetch_all(&self.0.read_pool)
        .await?)
    }

    /// Everyone an owner can see, or the friends an admin invited.
    pub async fn accounts(&self, identity: &Identity) -> Result<Vec<AccountSummary>> {
        let invited_by = match identity.role {
            Role::Owner => None,
            Role::Admin => Some(&identity.account_id),
            Role::Friend => return Err(AuthError::Forbidden),
        };
        Ok(sqlx::query_as(concat!(
            "SELECT a.id, a.display_name, a.role, a.device_limit, a.invited_by, a.created_at,
                    (SELECT count(*) FROM devices d WHERE d.account_id = a.id AND d.revoked_at IS NULL AND ",
            has_access!(),
            ") AS active_devices,
                    (SELECT max(d.last_seen_at) FROM devices d WHERE d.account_id = a.id) AS last_seen_at
             FROM accounts a
             WHERE a.revoked_at IS NULL AND (?2 IS NULL OR (a.invited_by = ?2 AND a.role = 'friend'))
             ORDER BY a.created_at, a.id"
        ))
        .bind(self.now())
        .bind(invited_by)
        .fetch_all(&self.0.read_pool)
        .await?)
    }

    pub async fn account_devices(
        &self,
        identity: &Identity,
        account_id: &str,
    ) -> Result<Vec<DeviceSummary>> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        self.managed(&mut write, authority(&person), account_id)
            .await?;
        drop(write);
        self.devices_of(account_id, None, None).await
    }

    pub async fn remove_account_device(
        &self,
        identity: &Identity,
        account_id: &str,
        device_id: &str,
    ) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        self.managed(&mut write, authority(&person), account_id)
            .await?;
        revoke_device(&mut write, account_id, device_id).await?;
        write.commit().await
    }

    /// Change how many devices someone may use. `None` is Unlimited.
    pub async fn set_device_limit(
        &self,
        identity: &Identity,
        account_id: &str,
        limit: Option<i64>,
    ) -> Result<()> {
        if !policy::valid_limit(limit) {
            return Err(AuthError::BadRequest(
                "Choose 1 to 5 devices, or Unlimited.",
            ));
        }
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let who = authority(&person);
        let target = self.target(&mut write, who, account_id).await?;
        if !policy::may_set_limit(who, target.policy(), limit) {
            return Err(AuthError::Forbidden);
        }
        // Expired devices are not listed, so nobody could be asked to remove them.
        retire_idle_devices(&mut write, account_id).await?;
        let active = active_devices(write.db(), account_id).await?;
        if limit.is_some_and(|limit| active > limit) {
            return Err(AuthError::Conflict(
                "Remove devices before lowering this limit.",
            ));
        }
        sqlx::query("UPDATE accounts SET device_limit = ? WHERE id = ?")
            .bind(limit)
            .bind(account_id)
            .execute(write.db())
            .await?;
        write.commit().await
    }

    /// Promote a friend to admin or demote an admin to friend. Demotion cancels their open links.
    pub async fn set_role(&self, identity: &Identity, account_id: &str, role: Role) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let who = authority(&person);
        let target = self.target(&mut write, who, account_id).await?;
        if !policy::may_set_role(who, target.policy(), role) {
            return Err(AuthError::Forbidden);
        }
        sqlx::query("UPDATE accounts SET role = ? WHERE id = ?")
            .bind(role)
            .bind(account_id)
            .execute(write.db())
            .await?;
        if role == Role::Friend {
            cancel_links(&mut write, account_id).await?;
        }
        write.commit().await
    }

    /// Remove someone for good. When this returns, nothing they held works any more: one
    /// transaction ends their sessions, passkeys, devices, app passwords, alerts and open links.
    pub async fn revoke_account(&self, identity: &Identity, account_id: &str) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        self.managed(&mut write, authority(&person), account_id)
            .await?;
        let now = write.now;
        cut_all_access(&mut write, account_id).await?;
        sqlx::query("UPDATE accounts SET revoked_at = ? WHERE id = ?")
            .bind(now)
            .bind(account_id)
            .execute(write.db())
            .await?;
        write.commit().await
    }

    pub async fn rename(&self, identity: &Identity, name: &str) -> Result<()> {
        let name = clean(name, 50, NAME_RULE)?;
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        sqlx::query("UPDATE accounts SET display_name = ? WHERE id = ?")
            .bind(name)
            .bind(&person.account_id)
            .execute(write.db())
            .await?;
        write.commit().await
    }
}

pub(crate) async fn insert_account(
    write: &mut Write,
    id: &str,
    display_name: &str,
    role: Role,
    device_limit: Option<i64>,
    invited_by: Option<&str>,
) -> Result<()> {
    let now = write.now;
    sqlx::query(
        "INSERT INTO accounts (id, display_name, role, device_limit, invited_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(display_name)
    .bind(role)
    .bind(device_limit)
    .bind(invited_by)
    .bind(now)
    .execute(write.db())
    .await?;
    Ok(())
}
