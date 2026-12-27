#![allow(dead_code)]

use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};

use readwan_auth::*;
use tempfile::TempDir;
use webauthn_authenticator_rs::{WebauthnAuthenticator, softpasskey::SoftPasskey};

pub const ORIGIN: &str = "https://books.example.com";
pub const MINUTE: i64 = 60_000;
pub const DAY: i64 = 24 * 60 * MINUTE;

pub struct Instance {
    pub auth: Auth,
    pub dir: TempDir,
    pub time: Arc<AtomicI64>,
}

impl Instance {
    pub async fn new(mode: AuthMode, origin: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let time = Arc::new(AtomicI64::new(1_800_000_000_000));
        let auth = open(&dir, mode, origin, &time).await;
        Self { auth, dir, time }
    }

    pub async fn friends() -> Self {
        Self::new(AuthMode::Friends, ORIGIN).await
    }

    /// A second server process on the same database file.
    pub async fn another_process(&self) -> Auth {
        let config = self.auth.config().clone();
        let time = self.time.clone();
        let clock = Arc::new(move || time.load(Ordering::SeqCst));
        Auth::open_with_clock(self.dir.path().join("auth.db"), config, clock)
            .await
            .unwrap()
    }

    pub fn advance(&self, ms: i64) {
        self.time.fetch_add(ms, Ordering::SeqCst);
    }

    /// Read the database directly, so a test checks what is stored and not what the API says.
    pub async fn count(&self, sql: &'static str, account: &str) -> i64 {
        let options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(self.dir.path().join("auth.db"))
            .read_only(true);
        let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
        let count = sqlx::query_scalar(sql)
            .bind(account)
            .fetch_one(&pool)
            .await
            .unwrap();
        pool.close().await;
        count
    }

    pub async fn active_devices(&self, account: &str) -> i64 {
        self.count(
            "SELECT count(*) FROM devices WHERE account_id = ? AND revoked_at IS NULL",
            account,
        )
        .await
    }

    pub async fn owner(&self) -> Member {
        let link = self.auth.owner_link().await.unwrap();
        join(&self.auth, &link, "Olu").await
    }

    pub async fn friend(&self, issuer: &Member, name: &str) -> Member {
        let request = InviteRequest::friend(name);
        let link = self
            .auth
            .invite(&issuer.me(&self.auth).await, &request)
            .await;
        join(&self.auth, &link.unwrap(), name).await
    }

    pub async fn admin(&self, owner: &Member, name: &str) -> Member {
        let admin = self.friend(owner, name).await;
        self.auth
            .set_role(&owner.me(&self.auth).await, &admin.id, Role::Admin)
            .await
            .unwrap();
        admin
    }
}

pub async fn open(dir: &TempDir, mode: AuthMode, origin: &str, time: &Arc<AtomicI64>) -> Auth {
    let config = AuthConfig::new(mode, origin, "Test Library").unwrap();
    let time = time.clone();
    let clock = Arc::new(move || time.load(Ordering::SeqCst));
    Auth::open_with_clock(dir.path().join("auth.db"), config, clock)
        .await
        .unwrap()
}

/// Someone with one phone and a live session.
pub struct Member {
    pub id: String,
    pub device: String,
    pub session: String,
    pub phone: Phone,
}

impl Member {
    pub async fn me(&self, auth: &Auth) -> Identity {
        auth.session(&self.session).await.unwrap().unwrap()
    }
}

/// A software authenticator that behaves like a discoverable, user-verifying passkey.
pub struct Phone {
    key: SoftPasskey,
    credential: Option<Vec<u8>>,
    account: Vec<u8>,
    pub origin: String,
}

impl Phone {
    pub fn new() -> Self {
        Self {
            key: SoftPasskey::new(true),
            credential: None,
            account: Vec::new(),
            origin: ORIGIN.to_owned(),
        }
    }

    pub fn create(
        &mut self,
        mut options: CreationChallengeResponse,
    ) -> RegisterPublicKeyCredential {
        // The test authenticator cannot store resident keys, so this phone remembers the account
        // itself. What the server asked for is asserted in `asks_for_discoverable_passkeys`.
        let selection = options.public_key.authenticator_selection.as_mut().unwrap();
        selection.require_resident_key = false;
        self.account = options.public_key.user.id.clone();
        let origin = self.origin.parse().unwrap();
        let made = self.key.do_registration(origin, options).unwrap();
        self.credential = Some(made.raw_id.clone());
        made
    }

    pub fn answer(&mut self, mut options: RequestChallengeResponse) -> PublicKeyCredential {
        let id = self.credential.clone().unwrap();
        options.public_key.allow_credentials = vec![webauthn_rs_core::proto::AllowCredentials {
            type_: "public-key".to_owned(),
            id,
            transports: None,
        }];
        let origin = self.origin.parse().unwrap();
        let mut answer = self.key.do_authentication(origin, options).unwrap();
        answer.response.user_handle = Some(self.account.clone());
        answer
    }

    pub async fn sign_in(&mut self, auth: &Auth, client: &Client) -> Result<SignIn> {
        let challenge = auth.begin_sign_in().await?;
        let answer = self.answer(challenge.options);
        auth.finish_sign_in(&challenge.ceremony, &answer, client)
            .await
    }
}

pub fn browser(label: &str) -> Client {
    Client {
        label: label.to_owned(),
        surface: Surface::Browser,
        previous_session: None,
    }
}

pub fn pwa(label: &str) -> Client {
    Client {
        surface: Surface::Pwa,
        ..browser(label)
    }
}

pub fn token(link: &IssuedLink) -> &str {
    link.url.split_once('#').unwrap().1
}

pub async fn use_link(
    auth: &Auth,
    link: &IssuedLink,
    name: Option<&str>,
    phone: &mut Phone,
) -> Result<SignIn> {
    let challenge = auth.begin_link(token(link), name).await?;
    let finish = LinkFinish {
        ceremony: challenge.ceremony,
        credential: phone.create(challenge.options),
    };
    auth.finish_link(&finish, &browser("Phone")).await
}

pub async fn join(auth: &Auth, link: &IssuedLink, name: &str) -> Member {
    let mut phone = Phone::new();
    let outcome = use_link(auth, link, Some(name), &mut phone).await.unwrap();
    let (id, device, session) = complete(outcome);
    Member {
        id,
        device,
        session,
        phone,
    }
}

/// Account, device and session token.
pub fn complete(outcome: SignIn) -> (String, String, String) {
    match outcome {
        SignIn::Complete {
            account_id,
            device_id,
            session,
        } => (account_id, device_id, session),
        SignIn::DeviceLimit { .. } => panic!("expected to be signed in, hit the device limit"),
    }
}

pub fn slot(outcome: SignIn) -> (String, Vec<DeviceSummary>) {
    match outcome {
        SignIn::DeviceLimit { slot, devices, .. } => (slot, devices),
        SignIn::Complete { .. } => panic!("expected the device limit, got signed in"),
    }
}

pub fn status<T>(result: Result<T>) -> u16 {
    match result {
        Ok(_) => 200,
        Err(error) => error.status().as_u16(),
    }
}

pub fn reader(protocol: Protocol) -> GrantRequest {
    GrantRequest {
        label: "Reader".to_owned(),
        protocol,
        scopes: match protocol {
            Protocol::Koreader => vec![Scope::Progress],
            _ => vec![Scope::Browse, Scope::Download],
        },
        library_ids: vec!["manga".to_owned()],
        expires_in_days: None,
        replace_device: None,
    }
}

/// What the reading app sends for a secret typed into it.
pub fn sent(protocol: Protocol, secret: &str) -> String {
    use md5::{Digest, Md5};
    match protocol {
        Protocol::Koreader => Md5::digest(secret.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
        _ => secret.to_owned(),
    }
}
