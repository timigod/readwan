use argon2::{Argon2, PasswordHasher, PasswordVerifier, password_hash::phc::PasswordHash};
use sqlx::SqliteConnection;

use crate::{
    Auth, AuthMode,
    error::{AuthError, Result},
    store::Write,
    types::{Client, Identity, SignIn},
};

const KEY: &str = "local_password";

impl Auth {
    pub(crate) async fn password_hash(&self, db: &mut SqliteConnection) -> Result<Option<String>> {
        self.setting(db, KEY).await
    }

    pub async fn has_password(&self) -> Result<bool> {
        let mut db = self.0.read_pool.acquire().await?;
        Ok(self.password_hash(&mut db).await?.is_some())
    }

    /// Set the local password from the server itself (environment or command line). Setting the
    /// same password again, as every restart does, changes nothing and signs nobody out.
    pub async fn set_password_from_host(&self, password: &str) -> Result<()> {
        let mut db = self.0.read_pool.acquire().await?;
        let existing = self.password_hash(&mut db).await?;
        drop(db);
        if let Some(existing) = existing
            && self.check_password(password, &existing).await.is_ok()
        {
            return Ok(());
        }
        let hash = self.new_hash(password).await?;
        let mut write = self.write().await?;
        self.store_password(&mut write, &hash).await?;
        write.commit().await
    }

    /// Set or change the local password from a signed-in browser. Signs everything else out.
    pub async fn change_password(
        &self,
        identity: &Identity,
        current: Option<&str>,
        new: &str,
        client: &Client,
    ) -> Result<SignIn> {
        let mut db = self.0.read_pool.acquire().await?;
        let existing = self.password_hash(&mut db).await?;
        drop(db);
        if let Some(existing) = &existing {
            self.check_password(current.unwrap_or_default(), existing)
                .await?;
        }
        let hash = self.new_hash(new).await?;
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        if self.password_hash(write.db()).await? != existing {
            return Err(AuthError::Conflict(
                "The password was just changed. Try again.",
            ));
        }
        self.store_password(&mut write, &hash).await?;
        let signed_in = self.sign_in(&mut write, &person.account_id, client).await?;
        write.commit().await?;
        Ok(signed_in)
    }

    pub async fn password_sign_in(&self, password: &str, client: &Client) -> Result<SignIn> {
        let mut db = self.0.read_pool.acquire().await?;
        let hash = match self.0.config.mode {
            AuthMode::Local => self.password_hash(&mut db).await?,
            AuthMode::Friends => None,
        }
        .ok_or(AuthError::Conflict("Password sign-in is not set up."))?;
        drop(db);
        self.check_password(password, &hash).await?;
        let mut write = self.write().await?;
        // A password changed while this one was being checked wins.
        if self.password_hash(write.db()).await?.as_deref() != Some(hash.as_str()) {
            return Err(AuthError::WrongPassword);
        }
        let owner = self
            .first_owner(write.db())
            .await?
            .ok_or(AuthError::SignedOut)?;
        let signed_in = self.sign_in(&mut write, &owner.account_id, client).await?;
        write.commit().await?;
        Ok(signed_in)
    }

    async fn store_password(&self, write: &mut Write, hash: &str) -> Result<()> {
        if self.0.config.mode != AuthMode::Local {
            return Err(AuthError::Conflict("Friends mode uses passkeys."));
        }
        self.put_setting(write.db(), KEY, hash).await?;
        let owner = self
            .first_owner(write.db())
            .await?
            .ok_or(AuthError::SignedOut)?;
        crate::accounts::sign_out_everywhere(write, &owner.account_id).await
    }

    async fn new_hash(&self, password: &str) -> Result<String> {
        if !(8..=200).contains(&password.chars().count()) {
            return Err(AuthError::BadRequest(
                "Choose a password of 8 to 200 characters.",
            ));
        }
        let password = password.to_owned();
        self.hashing(move || {
            Argon2::default()
                .hash_password(password.as_bytes())
                .map(|hash| hash.to_string())
                .map_err(|error| AuthError::internal(error.to_string()))
        })
        .await
    }

    async fn check_password(&self, password: &str, hash: &str) -> Result<()> {
        if password.chars().count() > 200 {
            return Err(AuthError::WrongPassword);
        }
        let (password, hash) = (password.to_owned(), hash.to_owned());
        self.hashing(move || {
            let hash =
                PasswordHash::new(&hash).map_err(|error| AuthError::internal(error.to_string()))?;
            Argon2::default()
                .verify_password(password.as_bytes(), &hash)
                .map_err(|_| AuthError::WrongPassword)
        })
        .await
    }

    /// Argon2 is slow on purpose. Run it off the async threads, two at a time.
    async fn hashing<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let _permit = self
            .0
            .password_hashing
            .acquire()
            .await
            .map_err(AuthError::internal)?;
        tokio::task::spawn_blocking(work)
            .await
            .map_err(AuthError::internal)?
    }
}
