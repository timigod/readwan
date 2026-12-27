use qrcode::{QrCode, render::svg};

use crate::{
    Auth, DAY, MINUTE, clean,
    error::{AuthError, Result},
    policy::{self, Authority},
    store::{Write, authority},
    token::{digest, random_token},
    types::{Identity, InviteKind, InviteSummary, IssuedLink, Role},
};

const ADD_DEVICE_TTL: i64 = 10 * MINUTE;
const RECOVERY_TTL: i64 = DAY;
const DEFAULT_INVITE_DAYS: i64 = 7;
const MAX_INVITE_DAYS: i64 = 30;
pub(crate) const DEFAULT_DEVICE_LIMIT: i64 = 5;

/// What an owner or admin chooses when inviting someone.
#[derive(Debug, Clone)]
pub struct InviteRequest {
    /// Private note for whoever made the link. The invited person never sees it.
    pub label: String,
    pub role: Role,
    /// `None` is Unlimited.
    pub device_limit: Option<i64>,
    pub days: i64,
}

impl InviteRequest {
    pub fn friend(label: &str) -> Self {
        Self {
            label: label.to_owned(),
            role: Role::Friend,
            device_limit: Some(DEFAULT_DEVICE_LIMIT),
            days: DEFAULT_INVITE_DAYS,
        }
    }
}

pub(crate) struct NewLink<'a> {
    pub issuer_id: Option<&'a str>,
    pub label: &'a str,
    pub role: Role,
    pub device_limit: Option<i64>,
    pub kind: InviteKind,
    pub target_account_id: Option<&'a str>,
    pub ttl: i64,
}

/// A link that can still be used.
#[derive(sqlx::FromRow)]
pub(crate) struct OpenLink {
    pub issuer_id: Option<String>,
    pub role: Role,
    pub device_limit: Option<i64>,
    pub kind: InviteKind,
    pub target_account_id: Option<String>,
}

/// Look at a link without spending it. Everything that makes a link unusable gives one answer.
pub(crate) async fn open_link(
    db: &mut sqlx::SqliteConnection,
    id_digest: &str,
    now: i64,
) -> Result<OpenLink> {
    sqlx::query_as(
        "SELECT issuer_id, role, device_limit, kind, target_account_id FROM invites
         WHERE id_digest = ? AND redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at > ?",
    )
    .bind(id_digest)
    .bind(now)
    .fetch_optional(db)
    .await?
    .ok_or(AuthError::LinkUnavailable)
}

/// Spend a link. Exactly one caller can ever get it.
pub(crate) async fn redeem(write: &mut Write, id_digest: &str) -> Result<OpenLink> {
    let now = write.now;
    sqlx::query_as(
        "UPDATE invites SET redeemed_at = ?1
         WHERE id_digest = ?2 AND redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at > ?1
         RETURNING issuer_id, role, device_limit, kind, target_account_id",
    )
    .bind(now)
    .bind(id_digest)
    .fetch_optional(write.db())
    .await?
    .ok_or(AuthError::LinkUnavailable)
}

impl Auth {
    pub(crate) async fn create_link(
        &self,
        write: &mut Write,
        link: NewLink<'_>,
    ) -> Result<IssuedLink> {
        let token = random_token();
        let id = digest(&token);
        let expires_at = write.now + link.ttl;
        sqlx::query(
            "INSERT INTO invites (id_digest, issuer_id, label, role, device_limit, kind, target_account_id, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(link.issuer_id)
        .bind(link.label)
        .bind(link.role)
        .bind(link.device_limit)
        .bind(link.kind)
        .bind(link.target_account_id)
        .bind(expires_at)
        .execute(write.db())
        .await?;
        let url = self.0.config.link(&token);
        let qr_svg = QrCode::new(&url)
            .map_err(|error| AuthError::internal(error.to_string()))?
            .render::<svg::Color>()
            .build();
        Ok(IssuedLink {
            id,
            url,
            qr_svg,
            expires_at,
        })
    }

    pub async fn invite(&self, identity: &Identity, request: &InviteRequest) -> Result<IssuedLink> {
        self.require_friends_mode()?;
        let label = clean(
            &request.label,
            50,
            "Give this invite a name of 1 to 50 characters.",
        )?;
        if !(1..=MAX_INVITE_DAYS).contains(&request.days) {
            return Err(AuthError::BadRequest("Choose between 1 and 30 days."));
        }
        if !policy::valid_limit(request.device_limit) {
            return Err(AuthError::BadRequest(
                "Choose 1 to 5 devices, or Unlimited.",
            ));
        }
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        if !policy::may_invite(authority(&person), request.role, request.device_limit) {
            return Err(AuthError::Forbidden);
        }
        let link = self
            .create_link(
                &mut write,
                NewLink {
                    issuer_id: Some(&person.account_id),
                    label: &label,
                    role: request.role,
                    device_limit: request.device_limit,
                    kind: InviteKind::Invite,
                    target_account_id: None,
                    ttl: request.days * DAY,
                },
            )
            .await?;
        write.commit().await?;
        Ok(link)
    }

    /// A ten-minute link (and QR code) that puts another passkey on the signed-in account.
    pub async fn add_device_link(&self, identity: &Identity) -> Result<IssuedLink> {
        self.require_friends_mode()?;
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let link = self
            .create_link(
                &mut write,
                NewLink {
                    issuer_id: Some(&person.account_id),
                    label: "Add a device",
                    role: person.role,
                    device_limit: person.device_limit,
                    kind: InviteKind::AddDevice,
                    target_account_id: Some(&person.account_id),
                    ttl: ADD_DEVICE_TTL,
                },
            )
            .await?;
        write.commit().await?;
        Ok(link)
    }

    /// A one-day link that lets someone who lost their devices back into the same account.
    /// Using it signs every old device, passkey and app password out.
    pub async fn recovery_link(&self, identity: &Identity, account_id: &str) -> Result<IssuedLink> {
        self.require_friends_mode()?;
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        let link = self
            .recovery_for(&mut write, authority(&person), account_id)
            .await?;
        write.commit().await?;
        Ok(link)
    }

    async fn recovery_for(
        &self,
        write: &mut Write,
        authority: Authority<'_>,
        account_id: &str,
    ) -> Result<IssuedLink> {
        let target = self.target(write, authority, account_id).await?;
        if !policy::may_recover(authority, target.policy()) {
            return Err(AuthError::Forbidden);
        }
        self.create_link(
            write,
            NewLink {
                issuer_id: match authority {
                    Authority::Host => None,
                    Authority::Person { id, .. } => Some(id),
                },
                label: "Recovery",
                role: target.role,
                device_limit: target.device_limit,
                kind: InviteKind::Recovery,
                target_account_id: Some(account_id),
                ttl: RECOVERY_TTL,
            },
        )
        .await
    }

    /// For the server's command line only: the link that gives the owner their first passkey, or
    /// lets a locked-out owner back in. Reuses the existing owner account when there is one, so
    /// moving from local to friends mode keeps reading progress.
    pub async fn owner_link(&self) -> Result<IssuedLink> {
        self.require_friends_mode()?;
        let mut write = self.write().await?;
        let now = write.now;
        // Only the newest printed link works.
        sqlx::query(
            "UPDATE invites SET cancelled_at = ? WHERE issuer_id IS NULL AND role = 'owner'
             AND redeemed_at IS NULL AND cancelled_at IS NULL",
        )
        .bind(now)
        .execute(write.db())
        .await?;
        let link = match self.first_owner(write.db()).await? {
            Some(owner) => {
                self.recovery_for(&mut write, Authority::Host, &owner.account_id)
                    .await?
            }
            None => {
                self.create_link(
                    &mut write,
                    NewLink {
                        issuer_id: None,
                        label: "Owner",
                        role: Role::Owner,
                        device_limit: None,
                        kind: InviteKind::Invite,
                        target_account_id: None,
                        ttl: DAY,
                    },
                )
                .await?
            }
        };
        write.commit().await?;
        Ok(link)
    }

    /// Open invites. Owners see all of them, admins see their own.
    pub async fn open_invites(&self, identity: &Identity) -> Result<Vec<InviteSummary>> {
        let own_only = match identity.role {
            Role::Owner => None,
            Role::Admin => Some(&identity.account_id),
            Role::Friend => return Err(AuthError::Forbidden),
        };
        Ok(sqlx::query_as(
            "SELECT id_digest AS id, issuer_id, label, role, device_limit, kind, target_account_id, expires_at
             FROM invites
             WHERE redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at > ?1
               AND kind <> 'add_device' AND (?2 IS NULL OR issuer_id = ?2)
             ORDER BY expires_at, id_digest",
        )
        .bind(self.now())
        .bind(own_only)
        .fetch_all(&self.0.read_pool)
        .await?)
    }

    pub async fn cancel_invite(&self, identity: &Identity, id: &str) -> Result<()> {
        let mut write = self.write().await?;
        let person = self.person(&mut write, identity).await?;
        if !policy::may_manage_anyone(authority(&person)) {
            return Err(AuthError::Forbidden);
        }
        let now = write.now;
        let own_only = (person.role != Role::Owner).then_some(&person.account_id);
        let changed = sqlx::query(
            "UPDATE invites SET cancelled_at = ?1
             WHERE id_digest = ?2 AND redeemed_at IS NULL AND cancelled_at IS NULL
               AND kind <> 'add_device' AND (?3 IS NULL OR issuer_id = ?3)",
        )
        .bind(now)
        .bind(id)
        .bind(own_only)
        .execute(write.db())
        .await?
        .rows_affected();
        if changed == 0 {
            // An admin is told the same thing for someone else's link and for no link at all.
            return Err(match person.role {
                Role::Owner => AuthError::NotFound,
                _ => AuthError::Forbidden,
            });
        }
        write.commit().await
    }
}
