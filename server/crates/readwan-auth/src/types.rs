use serde::{Deserialize, Serialize};

/// A text enum stored in SQLite and sent as JSON under the same lowercase names.
macro_rules! text_enum {
    ($(#[$meta:meta])* $name:ident { $($(#[$variant_meta:meta])* $variant:ident),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
        #[serde(rename_all = "snake_case")]
        #[sqlx(rename_all = "snake_case")]
        pub enum $name { $($(#[$variant_meta])* $variant),+ }
    };
}

text_enum!(Role {
    Owner,
    Admin,
    Friend
});
text_enum!(DeviceKind {
    Pwa,
    Browser,
    Opds,
    Koreader,
    Kobo
});
text_enum!(
    /// Where a session lives. One phone can hold one of each on a single device slot.
    Surface { Browser, Pwa }
);
text_enum!(Protocol {
    Opds,
    Koreader,
    Kobo,
    Api
});
text_enum!(Scope {
    Browse,
    Download,
    Progress
});
text_enum!(InviteKind {
    Invite,
    Recovery,
    AddDevice
});
text_enum!(PushPreference { All, Mine, Off });

impl From<Surface> for DeviceKind {
    fn from(surface: Surface) -> Self {
        match surface {
            Surface::Browser => Self::Browser,
            Surface::Pwa => Self::Pwa,
        }
    }
}

/// How a signed-in person proved who they are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Access {
    Session {
        digest: String,
        device_id: String,
        surface: Surface,
    },
    /// The implicit owner of a local instance without a password.
    LocalOwner,
}

/// A signed-in person. Every change re-checks this inside its own write transaction, so an
/// `Identity` that outlives its session or role grants nothing.
#[derive(Debug, Clone)]
pub struct Identity {
    pub account_id: String,
    pub display_name: String,
    pub role: Role,
    pub device_limit: Option<i64>,
    /// Goes up each time everything signed in to this account is cut off.
    pub auth_epoch: i64,
    pub(crate) access: Access,
}

impl Identity {
    pub fn device_id(&self) -> Option<&str> {
        match &self.access {
            Access::Session { device_id, .. } => Some(device_id),
            Access::LocalOwner => None,
        }
    }
}

/// An e-reader or script using an app password. Carries no role, so it can never manage anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantAccess {
    pub grant_id: String,
    pub account_id: String,
    pub device_id: String,
    pub protocol: Protocol,
    pub scopes: Vec<Scope>,
    pub library_ids: Vec<String>,
}

impl GrantAccess {
    pub fn may(&self, scope: Scope, library_id: &str) -> bool {
        self.scopes.contains(&scope) && self.library_ids.iter().any(|id| id == library_id)
    }
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct AccountSummary {
    pub id: String,
    pub display_name: String,
    pub role: Role,
    pub device_limit: Option<i64>,
    pub invited_by: Option<String>,
    pub created_at: i64,
    pub active_devices: i64,
    pub last_seen_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct DeviceSummary {
    pub id: String,
    pub label: String,
    pub kind: DeviceKind,
    pub last_seen_at: i64,
    /// The device making this request.
    pub current: bool,
    /// The other half of one phone: this device can share its slot with the asking browser or
    /// Home Screen app.
    pub linkable: bool,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct CredentialSummary {
    pub id: String,
    pub label: String,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct InviteSummary {
    /// Digest of the link's token. Enough to cancel the link, useless for opening it.
    pub id: String,
    pub issuer_id: Option<String>,
    pub label: String,
    pub role: Role,
    pub device_limit: Option<i64>,
    pub kind: InviteKind,
    pub target_account_id: Option<String>,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct GrantSummary {
    pub id: String,
    pub device_id: String,
    pub label: String,
    pub protocol: Protocol,
    pub scopes: Vec<Scope>,
    pub library_ids: Vec<String>,
    pub expires_at: Option<i64>,
    pub last_seen_at: i64,
}

/// A link that was just created. The token inside `url` is never stored and cannot be shown again.
#[derive(Debug, Clone, Serialize)]
pub struct IssuedLink {
    pub id: String,
    pub url: String,
    pub qr_svg: String,
    pub expires_at: i64,
}

/// An app password that was just created. `secret` is never stored and cannot be shown again.
#[derive(Debug, Clone, Serialize)]
pub struct IssuedGrant {
    pub id: String,
    pub device_id: String,
    pub secret: String,
}

#[derive(Debug, Clone)]
pub enum SignIn {
    Complete {
        account_id: String,
        device_id: String,
        /// Raw session token for the cookie. Only its digest is stored.
        session: String,
    },
    /// The passkey was right, but every device slot is taken. `slot` lets this browser take over
    /// or share one device's place within five minutes.
    DeviceLimit {
        slot: String,
        limit: i64,
        devices: Vec<DeviceSummary>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotAction {
    Replace,
    Link,
}

/// The browser that is signing in.
#[derive(Debug, Clone)]
pub struct Client {
    pub label: String,
    pub surface: Surface,
    /// Session token this browser already holds, if any.
    pub previous_session: Option<String>,
}
