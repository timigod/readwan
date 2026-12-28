use std::{path::Path, time::Duration};

use serde::{Deserialize, Serialize};
use sqlx::{
    Sqlite, SqliteConnection, SqlitePool, Transaction,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};
use webauthn_rs_core::proto::{AuthenticationState, RegistrationState};

use crate::{
    Auth, DAY, MINUTE,
    error::{AuthError, Result},
    policy::Authority,
    token::{digest, random_token},
    types::{Access, Identity, Role, Surface},
};

pub(crate) const SESSION_TTL: i64 = 30 * DAY;
const TOUCH_EVERY: i64 = 5 * MINUTE;
const CEREMONY_TTL: i64 = 5 * MINUTE;

/// One writer connection queues this process's writes in order; `BEGIN IMMEDIATE` keeps them
/// correct against any other process on the same file. Readers never wait for it.
pub(crate) async fn open(path: &Path) -> Result<(SqlitePool, SqlitePool)> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        // A revocation that was reported as done must survive a power cut.
        .synchronous(SqliteSynchronous::Full)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(10));
    let write = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options.clone())
        .await?;
    let mut tx = write.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::raw_sql(include_str!("schema.sql"))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let read = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(options.pragma("query_only", "ON"))
        .await?;
    Ok((write, read))
}

/// An open `BEGIN IMMEDIATE` transaction. Dropping it without `commit` rolls everything back.
pub(crate) struct Write {
    tx: Transaction<'static, Sqlite>,
    changes: tokio::sync::watch::Sender<()>,
    /// Read after the write lock was won, so time spent queueing never extends a deadline.
    pub now: i64,
}

impl Write {
    pub fn db(&mut self) -> &mut SqliteConnection {
        &mut self.tx
    }

    pub async fn commit(self) -> Result<()> {
        self.tx.commit().await?;
        self.changes.send_replace(());
        Ok(())
    }
}

/// A half-finished sign-in, kept server-side for five minutes and usable once.
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum Ceremony {
    Register {
        link: String,
        account_id: String,
        display_name: String,
        state: RegistrationState,
    },
    Login {
        state: AuthenticationState,
    },
    ReplaceDevice {
        account_id: String,
        auth_epoch: i64,
        label: String,
        surface: Surface,
    },
}

impl Ceremony {
    fn kind(&self) -> &'static str {
        match self {
            Self::Register { .. } => "register",
            Self::Login { .. } => "login",
            Self::ReplaceDevice { .. } => "replace_device",
        }
    }
}

#[derive(sqlx::FromRow)]
struct SessionRow {
    account_id: String,
    display_name: String,
    role: Role,
    device_limit: Option<i64>,
    auth_epoch: i64,
    device_id: String,
    surface: Surface,
    last_seen_at: i64,
}

/// The one definition of a live session: right token, not expired, account and device both
/// active, and issued in the account's current epoch.
async fn live_session(
    db: &mut SqliteConnection,
    id_digest: &str,
    now: i64,
) -> Result<Option<SessionRow>> {
    Ok(sqlx::query_as(
        "SELECT a.id AS account_id, a.display_name, a.role, a.device_limit, a.auth_epoch,
                s.device_id, s.surface, d.last_seen_at
         FROM sessions s
         JOIN accounts a ON a.id = s.account_id
         JOIN devices d ON d.id = s.device_id
         WHERE s.id_digest = ? AND s.expires_at > ? AND s.auth_epoch = a.auth_epoch
           AND a.revoked_at IS NULL AND d.revoked_at IS NULL",
    )
    .bind(id_digest)
    .bind(now)
    .fetch_optional(db)
    .await?)
}

pub(crate) async fn live_identity(
    db: &mut SqliteConnection,
    id_digest: &str,
    now: i64,
) -> Result<Option<(Identity, i64)>> {
    Ok(live_session(db, id_digest, now).await?.map(|row| {
        let identity = Identity {
            account_id: row.account_id,
            display_name: row.display_name,
            role: row.role,
            device_limit: row.device_limit,
            auth_epoch: row.auth_epoch,
            access: Access::Session {
                digest: id_digest.to_owned(),
                device_id: row.device_id,
                surface: row.surface,
            },
        };
        (identity, row.last_seen_at)
    }))
}

impl Auth {
    pub(crate) fn now(&self) -> i64 {
        (self.0.clock)()
    }

    pub(crate) async fn write(&self) -> Result<Write> {
        let tx = self.0.write_pool.begin_with("BEGIN IMMEDIATE").await?;
        Ok(Write {
            tx,
            changes: self.0.changes.clone(),
            now: self.now(),
        })
    }

    /// Who holds this session token right now, if anyone.
    pub async fn session(&self, token: &str) -> Result<Option<Identity>> {
        let id_digest = digest(token);
        let mut db = self.0.read_pool.acquire().await?;
        let now = self.now();
        let Some((identity, last_seen)) = live_identity(&mut db, &id_digest, now).await? else {
            return Ok(None);
        };
        drop(db);
        if now - last_seen >= TOUCH_EVERY {
            // Losing a "last seen" update is harmless; failing the request over it is not.
            if let Err(error) = self.touch_session(&id_digest).await {
                tracing::warn!(%error, "could not record device activity");
            }
        }
        Ok(Some(identity))
    }

    async fn touch_session(&self, id_digest: &str) -> Result<()> {
        let mut write = self.write().await?;
        let now = write.now;
        // Only a session that is still live is renewed.
        if let Some((identity, _)) = live_identity(write.db(), id_digest, now).await? {
            sqlx::query("UPDATE sessions SET expires_at = ? WHERE id_digest = ?")
                .bind(now + SESSION_TTL)
                .bind(id_digest)
                .execute(write.db())
                .await?;
            sqlx::query("UPDATE devices SET last_seen_at = ? WHERE id = ?")
                .bind(now)
                .bind(identity.device_id())
                .execute(write.db())
                .await?;
        }
        write.commit().await
    }

    /// Re-check a person inside the transaction that is about to act for them.
    pub(crate) async fn person(&self, write: &mut Write, identity: &Identity) -> Result<Identity> {
        let now = write.now;
        match &identity.access {
            Access::Session { digest, .. } => live_identity(write.db(), digest, now)
                .await?
                .map(|(identity, _)| identity)
                .ok_or(AuthError::SignedOut),
            Access::LocalOwner => self
                .implicit_owner(write.db())
                .await?
                .filter(|owner| owner.account_id == identity.account_id)
                .ok_or(AuthError::SignedOut),
        }
    }

    pub(crate) async fn begin_ceremony(
        &self,
        db: &mut SqliteConnection,
        ceremony: &Ceremony,
        now: i64,
    ) -> Result<String> {
        let token = random_token();
        sqlx::query("DELETE FROM ceremonies WHERE expires_at <= ?")
            .bind(now)
            .execute(&mut *db)
            .await?;
        sqlx::query("INSERT INTO ceremonies (id_digest, kind, payload_json, expires_at) VALUES (?, ?, ?, ?)")
            .bind(digest(&token))
            .bind(ceremony.kind())
            .bind(serde_json::to_string(ceremony)?)
            .bind(now + CEREMONY_TTL)
            .execute(db)
            .await?;
        Ok(token)
    }

    /// Spend a passkey challenge before checking the answer, so a wrong answer spends it too.
    pub(crate) async fn spend_challenge(&self, token: &str) -> Result<Ceremony> {
        let mut write = self.write().await?;
        let now = write.now;
        let ceremony = take_ceremony(write.db(), token, now).await?;
        write.commit().await?;
        ceremony.ok_or(AuthError::PasskeyRejected)
    }

    pub(crate) async fn setting(
        &self,
        db: &mut SqliteConnection,
        key: &str,
    ) -> Result<Option<String>> {
        Ok(sqlx::query_scalar("SELECT value FROM meta WHERE key = ?")
            .bind(key)
            .fetch_optional(db)
            .await?)
    }

    pub(crate) async fn put_setting(
        &self,
        db: &mut SqliteConnection,
        key: &str,
        value: &str,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO meta (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .bind(key)
        .bind(value)
        .execute(db)
        .await?;
        Ok(())
    }
}

/// Remove a ceremony and return it if it had not expired. Whoever deletes the row has it alone.
pub(crate) async fn take_ceremony(
    db: &mut SqliteConnection,
    token: &str,
    now: i64,
) -> Result<Option<Ceremony>> {
    let row: Option<(String, i64)> = sqlx::query_as(
        "DELETE FROM ceremonies WHERE id_digest = ? RETURNING payload_json, expires_at",
    )
    .bind(digest(token))
    .fetch_optional(db)
    .await?;
    match row {
        Some((payload, expires_at)) if expires_at > now => {
            Ok(Some(serde_json::from_str(&payload)?))
        }
        _ => Ok(None),
    }
}

pub(crate) fn authority(identity: &Identity) -> Authority<'_> {
    Authority::Person {
        id: &identity.account_id,
        role: identity.role,
    }
}

impl Auth {
    /// Wake long-lived responses after a commit. Each response rechecks its own identity.
    pub fn changes(&self) -> tokio::sync::watch::Receiver<()> {
        self.0.changes.subscribe()
    }

    /// A long-lived response must stop when its original authority changes.
    pub async fn still_authorized(&self, identity: &Identity) -> Result<bool> {
        let mut db = self.0.read_pool.acquire().await?;
        let live = match &identity.access {
            Access::Session { digest, .. } => live_identity(&mut db, digest, self.now()).await?.map(|(i, _)| i),
            Access::LocalOwner => self.implicit_owner(&mut db).await?,
        };
        Ok(live.is_some_and(|i| {
            i.account_id == identity.account_id && i.role == identity.role && i.auth_epoch == identity.auth_epoch
        }))
    }
}
