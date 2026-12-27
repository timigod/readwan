use std::time::Duration;

use serde::Serialize;
use webauthn_rs_core::{
    WebauthnCore,
    proto::{
        AttestationConveyancePreference, CreationChallengeResponse, Credential,
        PublicKeyCredential, RegisterPublicKeyCredential, RequestChallengeResponse,
        UserVerificationPolicy,
    },
};

use crate::{
    Auth, AuthConfig,
    accounts::{NAME_RULE, cut_all_access, insert_account},
    clean,
    error::{AuthError, Result},
    invites::{open_link, redeem},
    store::Ceremony,
    token::{digest, encode, new_id},
    types::{Client, CredentialSummary, Identity, InviteKind, SignIn},
};

pub(crate) fn relying_party(config: &AuthConfig) -> WebauthnCore {
    // The core API is used for one reason: the friendlier wrapper hard-codes
    // `require_resident_key(false)`, and sign-in here has no username to fall back on.
    // Exact origin only: no subdomains, no other ports.
    WebauthnCore::new_unsafe_experts_only(
        &config.instance_name,
        &config.rp_id,
        vec![config.origin.clone()],
        Duration::from_secs(300),
        Some(false),
        Some(false),
    )
}

/// What the browser needs to run a passkey prompt, plus the token that finishes it.
#[derive(Debug, Clone, Serialize)]
pub struct PasskeyChallenge<Options> {
    pub ceremony: String,
    /// Pass to `navigator.credentials`.
    pub options: Options,
}

/// The browser's answer to a link's passkey prompt.
pub struct LinkFinish {
    pub ceremony: String,
    pub credential: RegisterPublicKeyCredential,
}

impl Auth {
    fn webauthn(&self) -> Result<&WebauthnCore> {
        self.0
            .webauthn
            .as_ref()
            .ok_or(AuthError::Conflict("Passkeys need an HTTPS address."))
    }

    /// Start using an invite, recovery or add-a-device link. Never spends the link, so opening
    /// it twice, or a chat app previewing it, costs nothing.
    pub async fn begin_link(
        &self,
        token: &str,
        display_name: Option<&str>,
    ) -> Result<PasskeyChallenge<CreationChallengeResponse>> {
        let webauthn = self.webauthn()?;
        let link_id = digest(token);
        let mut write = self.write().await?;
        let now = write.now;
        let link = open_link(write.db(), &link_id, now).await?;
        let (account_id, display_name) = match &link.target_account_id {
            None => (
                new_id(),
                clean(display_name.unwrap_or_default(), 50, NAME_RULE)?,
            ),
            Some(target) => {
                let name: Option<String> = sqlx::query_scalar(
                    "SELECT display_name FROM accounts WHERE id = ? AND revoked_at IS NULL",
                )
                .bind(target)
                .fetch_optional(write.db())
                .await?;
                (target.clone(), name.ok_or(AuthError::LinkUnavailable)?)
            }
        };
        // Stops a second passkey for the same account in the same password manager. Recovery
        // replaces every passkey, so there it must be allowed.
        let exclude = match link.kind {
            InviteKind::AddDevice => {
                let saved: Vec<String> =
                    sqlx::query_scalar("SELECT passkey_json FROM credentials WHERE account_id = ?")
                        .bind(&account_id)
                        .fetch_all(write.db())
                        .await?;
                let ids = saved
                    .iter()
                    .map(|json| Ok(serde_json::from_str::<Credential>(json)?.cred_id))
                    .collect::<Result<Vec<_>>>()?;
                Some(ids)
            }
            InviteKind::Invite | InviteKind::Recovery => None,
        };
        let user_id = uuid::Uuid::parse_str(&account_id).map_err(AuthError::internal)?;
        let builder = webauthn
            .new_challenge_register_builder(user_id.as_bytes(), &display_name, &display_name)
            .map_err(AuthError::internal)?
            .attestation(AttestationConveyancePreference::None)
            .require_resident_key(true)
            .user_verification_policy(UserVerificationPolicy::Required)
            .exclude_credentials(exclude);
        let (options, state) = webauthn
            .generate_challenge_register(builder)
            .map_err(AuthError::internal)?;
        let ceremony = Ceremony::Register {
            link: link_id,
            account_id,
            display_name,
            state,
        };
        let ceremony = self.begin_ceremony(write.db(), &ceremony, now).await?;
        write.commit().await?;
        Ok(PasskeyChallenge { ceremony, options })
    }

    /// Finish a link. Only here, with a verified passkey in hand, is the link spent, in the same
    /// transaction that creates the account or credential and admits the device.
    pub async fn finish_link(&self, finish: &LinkFinish, client: &Client) -> Result<SignIn> {
        let webauthn = self.webauthn()?;
        let Ceremony::Register {
            link: link_id,
            account_id,
            display_name,
            state,
        } = self.spend_challenge(&finish.ceremony).await?
        else {
            return Err(AuthError::PasskeyRejected);
        };
        let credential = webauthn
            .register_credential(&finish.credential, &state, None)
            .map_err(|_| AuthError::PasskeyRejected)?;
        if !credential.user_verified {
            return Err(AuthError::PasskeyRejected);
        }

        let mut write = self.write().await?;
        let link = redeem(&mut write, &link_id).await?;
        // Privilege and capacity come from the link alone, never from the browser.
        match link.kind {
            InviteKind::Invite => {
                insert_account(
                    &mut write,
                    &account_id,
                    &display_name,
                    link.role,
                    link.device_limit,
                    link.issuer_id.as_deref(),
                )
                .await?;
            }
            InviteKind::Recovery => cut_all_access(&mut write, &account_id).await?,
            InviteKind::AddDevice => {}
        }
        let now = write.now;
        sqlx::query(
            "INSERT INTO credentials (id, account_id, credential_id, passkey_json, label, created_at, last_used_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        )
        .bind(new_id())
        .bind(&account_id)
        .bind(encode(credential.cred_id.as_slice()))
        .bind(serde_json::to_string(&credential)?)
        .bind(&client.label)
        .bind(now)
        .execute(write.db())
        .await
        .map_err(|error| match error.as_database_error() {
            Some(database) if database.is_unique_violation() => AuthError::PasskeyRejected,
            _ => error.into(),
        })?;
        let signed_in = self.sign_in(&mut write, &account_id, client).await?;
        write.commit().await?;
        Ok(signed_in)
    }

    /// Start a sign-in with no username: the browser offers whichever passkeys it holds.
    pub async fn begin_sign_in(&self) -> Result<PasskeyChallenge<RequestChallengeResponse>> {
        let webauthn = self.webauthn()?;
        let builder = webauthn
            .new_challenge_authenticate_builder(Vec::new(), Some(UserVerificationPolicy::Required))
            .map_err(AuthError::internal)?
            // Phones turn an existing passkey into a synced one during system updates.
            .allow_backup_eligible_upgrade(true);
        let (options, state) = webauthn
            .generate_challenge_authenticate(builder)
            .map_err(AuthError::internal)?;
        let mut write = self.write().await?;
        let now = write.now;
        let ceremony = self
            .begin_ceremony(write.db(), &Ceremony::Login { state }, now)
            .await?;
        write.commit().await?;
        Ok(PasskeyChallenge { ceremony, options })
    }

    pub async fn finish_sign_in(
        &self,
        ceremony: &str,
        response: &PublicKeyCredential,
        client: &Client,
    ) -> Result<SignIn> {
        let webauthn = self.webauthn()?;
        let Ceremony::Login { state } = self.spend_challenge(ceremony).await? else {
            return Err(AuthError::PasskeyRejected);
        };
        // The passkey must name its own account, and the stored credential must agree.
        let account_id = response
            .get_user_unique_id()
            .and_then(|bytes| uuid::Uuid::from_slice(bytes).ok())
            .ok_or(AuthError::PasskeyRejected)?
            .to_string();
        let saved: Option<(String, String)> = sqlx::query_as(
            "SELECT c.id, c.passkey_json FROM credentials c JOIN accounts a ON a.id = c.account_id
             WHERE c.credential_id = ? AND c.account_id = ? AND a.revoked_at IS NULL",
        )
        .bind(encode(response.get_credential_id()))
        .bind(&account_id)
        .fetch_optional(&self.0.read_pool)
        .await?;
        let (id, saved) = saved.ok_or(AuthError::PasskeyRejected)?;
        let mut credential: Credential = serde_json::from_str(&saved)?;
        let result = webauthn
            .authenticate_single_credential(response, &state, &credential)
            .map_err(|_| AuthError::PasskeyRejected)?;
        if !result.user_verified() {
            return Err(AuthError::PasskeyRejected);
        }
        credential.counter = result.counter();
        credential.backup_state = result.backup_state();
        credential.backup_eligible = result.backup_eligible();

        let mut write = self.write().await?;
        let now = write.now;
        // Matching the exact credential that was checked refuses a passkey removed in the
        // meantime, and the second of two answers racing on one signature counter.
        let updated = sqlx::query(
            "UPDATE credentials SET passkey_json = ?, last_used_at = ? WHERE id = ? AND passkey_json = ?",
        )
        .bind(serde_json::to_string(&credential)?)
        .bind(now)
        .bind(id)
        .bind(saved)
        .execute(write.db())
        .await?
        .rows_affected();
        if updated == 0 {
            return Err(AuthError::PasskeyRejected);
        }
        let signed_in = self.sign_in(&mut write, &account_id, client).await?;
        write.commit().await?;
        Ok(signed_in)
    }

    pub async fn credentials(&self, identity: &Identity) -> Result<Vec<CredentialSummary>> {
        Ok(sqlx::query_as(
            "SELECT id, label, created_at, last_used_at FROM credentials
             WHERE account_id = ? ORDER BY created_at, rowid",
        )
        .bind(&identity.account_id)
        .fetch_all(&self.0.read_pool)
        .await?)
    }

    /// Remove one passkey. The last one stays, because removing it would lock the person out.
    pub async fn remove_credential(&self, identity: &Identity, id: &str) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let removed = sqlx::query("DELETE FROM credentials WHERE id = ? AND account_id = ?")
            .bind(id)
            .bind(&person.account_id)
            .execute(write.db())
            .await?
            .rows_affected();
        if removed == 0 {
            return Err(AuthError::NotFound);
        }
        let left: i64 = sqlx::query_scalar("SELECT count(*) FROM credentials WHERE account_id = ?")
            .bind(&person.account_id)
            .fetch_one(write.db())
            .await?;
        if left == 0 {
            return Err(AuthError::Conflict(
                "This is your only passkey. Add another device first.",
            ));
        }
        write.commit().await
    }
}
