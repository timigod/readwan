use crate::{Error, Result};
use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, Generate, KeyInit, Payload},
};
use sqlx::{
    Sqlite, SqlitePool, Transaction,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};
use std::{
    fs::OpenOptions,
    io::Write,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub(crate) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Clone)]
pub struct Reader {
    pub id: String,
    pub epoch: i64,
    pub owner: bool,
}

pub(crate) struct Store {
    pub db: SqlitePool,
    cipher: Aes256Gcm,
}

fn load_key(path: &Path) -> std::io::Result<Vec<u8>> {
    let mut open = OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
    match open.open(path) {
        Ok(mut file) => {
            let key = rand::random::<[u8; 32]>();
            file.write_all(&key)?;
            file.sync_all()?;
            Ok(key.to_vec())
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => std::fs::read(path),
        Err(err) => Err(err),
    }
}

impl Store {
    pub async fn open(dir: &Path) -> Result<Self> {
        let options = SqliteConnectOptions::new()
            .filename(dir.join("auth.db"))
            .journal_mode(SqliteJournalMode::Wal)
            .foreign_keys(true)
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(Duration::from_secs(10));
        let db = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(options)
            .await?;
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::raw_sql(include_str!("schema.sql"))
            .execute(&mut *tx)
            .await?;
        crate::connections::upgrade_thinking_levels(&mut tx).await?;
        let path = dir.join("companion.key");
        if !path.exists() && sqlx::query_scalar::<_,bool>("SELECT EXISTS (SELECT 1 FROM companion_connections UNION ALL SELECT 1 FROM companion_threads)").fetch_one(&mut *tx).await? {
            return Err(Error::Storage);
        }
        let key = load_key(&path).map_err(|_| Error::Storage)?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| Error::Storage)?;
        tx.commit().await?;
        Ok(Self { db, cipher })
    }

    pub async fn begin(
        &self,
        reader: &Reader,
        write: bool,
    ) -> Result<Transaction<'static, Sqlite>> {
        let mut tx = if write {
            self.db.begin_with("BEGIN IMMEDIATE").await?
        } else {
            self.db.begin().await?
        };
        let active:bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE id=? AND auth_epoch=? AND revoked_at IS NULL AND (role='owner')=?)")
            .bind(&reader.id).bind(reader.epoch).bind(reader.owner).fetch_one(&mut *tx).await?;
        if !active {
            return Err(Error::Forbidden);
        }
        Ok(tx)
    }

    // Bind each ciphertext to its account, record and field.
    pub fn seal(&self, context: &[&str], value: &str) -> Result<Vec<u8>> {
        let nonce = Nonce::generate();
        let aad = serde_json::to_vec(context).map_err(|_| Error::Storage)?;
        let body = self
            .cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: value.as_bytes(),
                    aad: &aad,
                },
            )
            .map_err(|_| Error::Storage)?;
        Ok([nonce.as_slice(), &body].concat())
    }

    pub fn unseal(&self, context: &[&str], value: &[u8]) -> Result<String> {
        let (nonce, msg) = value.split_at_checked(12).ok_or(Error::Storage)?;
        let aad = serde_json::to_vec(context).map_err(|_| Error::Storage)?;
        let plain = self
            .cipher
            .decrypt(
                &Nonce::try_from(nonce).map_err(|_| Error::Storage)?,
                Payload { msg, aad: &aad },
            )
            .map_err(|_| Error::Storage)?;
        String::from_utf8(plain).map_err(|_| Error::Storage)
    }
}
