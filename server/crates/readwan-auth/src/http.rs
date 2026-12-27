//! JSON routes added by [`Auth::guard`]. The guard has already decided who may reach them;
//! every change is checked again inside its own transaction.

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, FromRequest, FromRequestParts, Path, Request, State},
    http::{
        HeaderValue, StatusCode,
        header::{CONTENT_TYPE, SET_COOKIE, USER_AGENT},
        request::Parts,
    },
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::json;

use crate::{
    Auth, AuthMode, DAY, GrantRequest, InviteRequest, LinkFinish, Person, PublicKeyCredential,
    RegisterPublicKeyCredential, SubscribeRequest, clean,
    error::{AuthError, Result},
    guard::{client_ip, cookie_name, session_cookie},
    invites::DEFAULT_DEVICE_LIMIT,
    types::{Client, Protocol, PushPreference, Role, Scope, SignIn, SlotAction, Surface},
};

pub(crate) fn routes(auth: Auth) -> Router {
    Router::new()
        .route("/api/auth/capabilities", get(capabilities))
        .route("/api/auth/login/begin", post(begin_sign_in))
        .route("/api/auth/login/finish", post(finish_sign_in))
        .route("/api/auth/link/begin", post(begin_link))
        .route("/api/auth/link/finish", post(finish_link))
        .route("/api/auth/slot", post(use_slot))
        .route("/api/auth/password", post(password_sign_in))
        .route("/api/account", get(me))
        .route("/api/account/name", post(rename))
        .route("/api/account/logout", post(sign_out))
        .route("/api/account/password", post(change_password))
        .route("/api/account/add-device", post(add_device))
        .route("/api/account/devices", get(devices))
        .route("/api/account/devices/{id}", delete(remove_device))
        .route("/api/account/devices/{id}/link", post(link_device))
        .route("/api/account/passkeys", get(passkeys))
        .route("/api/account/passkeys/{id}", delete(remove_passkey))
        .route("/api/account/grants", get(grants).post(create_grant))
        .route("/api/account/grants/{id}", delete(revoke_grant))
        .route(
            "/api/account/push",
            get(push_key)
                .post(subscribe)
                .patch(set_push_preference)
                .delete(unsubscribe),
        )
        .route("/api/owner/accounts", get(accounts))
        .route("/api/owner/accounts/{id}/limit", post(set_limit))
        .route("/api/owner/accounts/{id}/role", post(set_role))
        .route("/api/owner/accounts/{id}/revoke", post(revoke_account))
        .route("/api/owner/accounts/{id}/recovery", post(recovery))
        .route("/api/owner/accounts/{id}/devices", get(account_devices))
        .route(
            "/api/owner/accounts/{id}/devices/{device}",
            delete(remove_account_device),
        )
        .route("/api/owner/invites", get(open_invites).post(invite))
        .route("/api/owner/invites/{id}", delete(cancel_invite))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(auth)
}

/// A JSON body. Requiring the JSON content type also keeps plain cross-site forms out.
struct Body<T>(T);

impl<T: DeserializeOwned, S: Send + Sync> FromRequest<S> for Body<T> {
    type Rejection = AuthError;

    async fn from_request(request: Request, state: &S) -> Result<Self> {
        const BAD: AuthError = AuthError::BadRequest("That request was not understood.");
        let json = request
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));
        if !json {
            return Err(BAD);
        }
        let bytes = Bytes::from_request(request, state).await.map_err(|_| BAD)?;
        serde_json::from_slice(&bytes).map(Self).map_err(|_| BAD)
    }
}

/// The browser asking, counted against its attempt limit.
struct Visitor {
    agent: String,
    session: Option<String>,
}

impl FromRequestParts<Auth> for Visitor {
    type Rejection = AuthError;

    async fn from_request_parts(parts: &mut Parts, auth: &Auth) -> Result<Self> {
        auth.0.attempts.hit(client_ip(auth, parts), auth.now())?;
        Ok(Self {
            agent: parts
                .headers
                .get(USER_AGENT)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned(),
            session: session_cookie(auth, &parts.headers),
        })
    }
}

/// How the page describes the browser it runs in.
#[derive(Deserialize)]
struct Place {
    surface: Surface,
    #[serde(default)]
    label: Option<String>,
}

impl Visitor {
    fn client(self, place: Place) -> Result<Client> {
        let label = match place.label {
            Some(label) => clean(&label, 50, "Give this device a name of 1 to 50 characters.")?,
            None => device_label(&self.agent, place.surface),
        };
        Ok(Client {
            label,
            surface: place.surface,
            previous_session: self.session,
        })
    }
}

/// "Safari · iPhone", from a user agent. Order matters: most browsers also claim to be others.
fn device_label(agent: &str, surface: Surface) -> String {
    let first = |choices: &[(&str, &'static str)]| {
        choices
            .iter()
            .find(|(needle, _)| agent.contains(needle))
            .map(|(_, name)| *name)
    };
    let browser = match surface {
        Surface::Pwa => "App",
        Surface::Browser => first(&[
            ("Edg", "Edge"),
            ("Firefox", "Firefox"),
            ("FxiOS", "Firefox"),
            ("Chrome", "Chrome"),
            ("CriOS", "Chrome"),
            ("Safari", "Safari"),
        ])
        .unwrap_or("Browser"),
    };
    let system = first(&[
        ("iPhone", "iPhone"),
        ("iPad", "iPad"),
        ("Android", "Android"),
        ("Windows", "Windows"),
        ("Macintosh", "Mac"),
        ("Linux", "Linux"),
    ]);
    match system {
        Some(system) => format!("{browser} · {system}"),
        None => browser.to_owned(),
    }
}

fn set_cookie(auth: &Auth, value: &str, max_age_seconds: i64) -> Result<HeaderValue> {
    let secure = if auth.0.config.is_https() {
        "; Secure"
    } else {
        ""
    };
    HeaderValue::from_str(&format!(
        "{}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age_seconds}{secure}",
        cookie_name(auth)
    ))
    .map_err(AuthError::internal)
}

fn signed_in(auth: &Auth, outcome: SignIn) -> Result<Response> {
    Ok(match outcome {
        SignIn::Complete {
            account_id,
            device_id,
            session,
        } => {
            // The server decides when a session ends. The cookie just has to outlast it.
            let cookie = set_cookie(auth, &session, 400 * DAY / 1000)?;
            let body =
                json!({ "status": "signed_in", "account_id": account_id, "device_id": device_id });
            ([(SET_COOKIE, cookie)], Json(body)).into_response()
        }
        SignIn::DeviceLimit {
            slot,
            limit,
            devices,
        } => {
            let body = json!({ "status": "device_limit", "slot": slot, "limit": limit, "devices": devices });
            (StatusCode::CONFLICT, Json(body)).into_response()
        }
    })
}

const DONE: StatusCode = StatusCode::NO_CONTENT;

async fn capabilities(State(auth): State<Auth>) -> Result<impl IntoResponse> {
    let friends = auth.0.config.mode == AuthMode::Friends;
    Ok(Json(json!({
        "mode": auth.0.config.mode,
        "passkeys": friends,
        "password": !friends && auth.has_password().await?,
        "https_required_for_passkeys": !auth.0.config.is_https(),
    })))
}

async fn begin_sign_in(State(auth): State<Auth>, _: Visitor) -> Result<impl IntoResponse> {
    Ok(Json(auth.begin_sign_in().await?))
}

#[derive(Deserialize)]
struct FinishSignIn {
    ceremony: String,
    credential: PublicKeyCredential,
    #[serde(flatten)]
    place: Place,
}

async fn finish_sign_in(
    State(auth): State<Auth>,
    visitor: Visitor,
    Body(body): Body<FinishSignIn>,
) -> Result<Response> {
    let client = visitor.client(body.place)?;
    let outcome = auth
        .finish_sign_in(&body.ceremony, &body.credential, &client)
        .await?;
    signed_in(&auth, outcome)
}

#[derive(Deserialize)]
struct BeginLink {
    token: String,
    #[serde(default)]
    display_name: Option<String>,
}

async fn begin_link(
    State(auth): State<Auth>,
    _: Visitor,
    Body(body): Body<BeginLink>,
) -> Result<impl IntoResponse> {
    Ok(Json(
        auth.begin_link(&body.token, body.display_name.as_deref())
            .await?,
    ))
}

#[derive(Deserialize)]
struct FinishLink {
    ceremony: String,
    credential: RegisterPublicKeyCredential,
    #[serde(flatten)]
    place: Place,
}

async fn finish_link(
    State(auth): State<Auth>,
    visitor: Visitor,
    Body(body): Body<FinishLink>,
) -> Result<Response> {
    let client = visitor.client(body.place)?;
    let finish = LinkFinish {
        ceremony: body.ceremony,
        credential: body.credential,
    };
    signed_in(&auth, auth.finish_link(&finish, &client).await?)
}

#[derive(Deserialize)]
struct UseSlot {
    slot: String,
    action: SlotAction,
    device_id: String,
}

async fn use_slot(
    State(auth): State<Auth>,
    _: Visitor,
    Body(body): Body<UseSlot>,
) -> Result<Response> {
    let outcome = auth
        .use_slot(&body.slot, body.action, &body.device_id)
        .await?;
    signed_in(&auth, outcome)
}

/// Counted against the tighter password limit as well.
struct PasswordAttempt;

impl FromRequestParts<Auth> for PasswordAttempt {
    type Rejection = AuthError;

    async fn from_request_parts(parts: &mut Parts, auth: &Auth) -> Result<Self> {
        auth.0
            .password_attempts
            .hit(client_ip(auth, parts), auth.now())?;
        Ok(Self)
    }
}

#[derive(Deserialize)]
struct PasswordSignIn {
    password: String,
    #[serde(flatten)]
    place: Place,
}

async fn password_sign_in(
    State(auth): State<Auth>,
    visitor: Visitor,
    _: PasswordAttempt,
    Body(body): Body<PasswordSignIn>,
) -> Result<Response> {
    let client = visitor.client(body.place)?;
    signed_in(&auth, auth.password_sign_in(&body.password, &client).await?)
}

async fn me(State(auth): State<Auth>, Person(me): Person) -> Result<impl IntoResponse> {
    Ok(Json(json!({
        "account_id": me.account_id,
        "display_name": me.display_name,
        "role": me.role,
        "device_limit": me.device_limit,
        "auth_epoch": me.auth_epoch,
        "device_id": me.device_id(),
        "instance_name": auth.0.config.instance_name,
    })))
}

#[derive(Deserialize)]
struct Rename {
    display_name: String,
}

async fn rename(
    State(auth): State<Auth>,
    Person(me): Person,
    Body(body): Body<Rename>,
) -> Result<StatusCode> {
    auth.rename(&me, &body.display_name).await?;
    Ok(DONE)
}

async fn sign_out(State(auth): State<Auth>, Person(me): Person) -> Result<impl IntoResponse> {
    auth.sign_out(&me).await?;
    Ok((DONE, [(SET_COOKIE, set_cookie(&auth, "", 0)?)]))
}

#[derive(Deserialize)]
struct ChangePassword {
    #[serde(default)]
    current: Option<String>,
    new: String,
    #[serde(flatten)]
    place: Place,
}

async fn change_password(
    State(auth): State<Auth>,
    Person(me): Person,
    visitor: Visitor,
    _: PasswordAttempt,
    Body(body): Body<ChangePassword>,
) -> Result<Response> {
    let client = visitor.client(body.place)?;
    let outcome = auth
        .change_password(&me, body.current.as_deref(), &body.new, &client)
        .await?;
    signed_in(&auth, outcome)
}

async fn add_device(State(auth): State<Auth>, Person(me): Person) -> Result<impl IntoResponse> {
    Ok((StatusCode::CREATED, Json(auth.add_device_link(&me).await?)))
}

async fn devices(State(auth): State<Auth>, Person(me): Person) -> Result<impl IntoResponse> {
    Ok(Json(
        json!({ "limit": me.device_limit, "devices": auth.devices(&me).await? }),
    ))
}

async fn remove_device(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    auth.remove_device(&me, &id).await?;
    Ok(DONE)
}

async fn link_device(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    auth.link_device(&me, &id).await?;
    Ok(DONE)
}

async fn passkeys(State(auth): State<Auth>, Person(me): Person) -> Result<impl IntoResponse> {
    Ok(Json(auth.credentials(&me).await?))
}

async fn remove_passkey(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    auth.remove_credential(&me, &id).await?;
    Ok(DONE)
}

async fn grants(State(auth): State<Auth>, Person(me): Person) -> Result<impl IntoResponse> {
    Ok(Json(auth.grants(&me).await?))
}

#[derive(Deserialize)]
struct NewGrant {
    label: String,
    protocol: Protocol,
    scopes: Vec<Scope>,
    library_ids: Vec<String>,
    #[serde(default)]
    expires_in_days: Option<i64>,
    #[serde(default)]
    replace_device: Option<String>,
}

async fn create_grant(
    State(auth): State<Auth>,
    Person(me): Person,
    Body(body): Body<NewGrant>,
) -> Result<impl IntoResponse> {
    let request = GrantRequest {
        label: body.label,
        protocol: body.protocol,
        scopes: body.scopes,
        library_ids: body.library_ids,
        expires_in_days: body.expires_in_days,
        replace_device: body.replace_device,
    };
    Ok((
        StatusCode::CREATED,
        Json(auth.create_grant(&me, &request).await?),
    ))
}

async fn revoke_grant(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    auth.revoke_grant(&me, &id).await?;
    Ok(DONE)
}

async fn push_key(State(auth): State<Auth>, _: Person) -> Result<impl IntoResponse> {
    Ok(Json(json!({ "public_key": auth.push_public_key().await? })))
}

async fn subscribe(
    State(auth): State<Auth>,
    Person(me): Person,
    Body(body): Body<SubscribeRequest>,
) -> Result<StatusCode> {
    auth.subscribe(&me, &body).await?;
    Ok(DONE)
}

#[derive(Deserialize)]
struct Preference {
    endpoint: String,
    preference: PushPreference,
}

async fn set_push_preference(
    State(auth): State<Auth>,
    Person(me): Person,
    Body(body): Body<Preference>,
) -> Result<StatusCode> {
    auth.set_push_preference(&me, &body.endpoint, body.preference)
        .await?;
    Ok(DONE)
}

#[derive(Deserialize)]
struct Endpoint {
    endpoint: String,
}

async fn unsubscribe(
    State(auth): State<Auth>,
    Person(me): Person,
    Body(body): Body<Endpoint>,
) -> Result<StatusCode> {
    auth.unsubscribe(&me, &body.endpoint).await?;
    Ok(DONE)
}

async fn accounts(State(auth): State<Auth>, Person(me): Person) -> Result<impl IntoResponse> {
    Ok(Json(auth.accounts(&me).await?))
}

/// `null` must be spelled out: leaving the limit off never means Unlimited.
#[derive(Deserialize)]
struct Limit {
    #[serde(deserialize_with = "Option::deserialize")]
    limit: Option<i64>,
}

async fn set_limit(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
    Body(body): Body<Limit>,
) -> Result<StatusCode> {
    auth.set_device_limit(&me, &id, body.limit).await?;
    Ok(DONE)
}

#[derive(Deserialize)]
struct NewRole {
    role: Role,
}

async fn set_role(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
    Body(body): Body<NewRole>,
) -> Result<StatusCode> {
    auth.set_role(&me, &id, body.role).await?;
    Ok(DONE)
}

async fn revoke_account(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    auth.revoke_account(&me, &id).await?;
    Ok(DONE)
}

async fn recovery(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
) -> Result<impl IntoResponse> {
    Ok((
        StatusCode::CREATED,
        Json(auth.recovery_link(&me, &id).await?),
    ))
}

async fn account_devices(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
) -> Result<impl IntoResponse> {
    Ok(Json(auth.account_devices(&me, &id).await?))
}

async fn remove_account_device(
    State(auth): State<Auth>,
    Person(me): Person,
    Path((id, device)): Path<(String, String)>,
) -> Result<StatusCode> {
    auth.remove_account_device(&me, &id, &device).await?;
    Ok(DONE)
}

async fn open_invites(State(auth): State<Auth>, Person(me): Person) -> Result<impl IntoResponse> {
    Ok(Json(auth.open_invites(&me).await?))
}

/// Omitted fields mean the safest ordinary invite: a friend, five devices, seven days.
#[derive(Deserialize)]
struct NewInvite {
    label: String,
    #[serde(default)]
    role: Option<Role>,
    #[serde(default)]
    device_limit: Option<i64>,
    #[serde(default)]
    unlimited: bool,
    #[serde(default)]
    days: Option<i64>,
}

async fn invite(
    State(auth): State<Auth>,
    Person(me): Person,
    Body(body): Body<NewInvite>,
) -> Result<impl IntoResponse> {
    let defaults = InviteRequest::friend(&body.label);
    let request = InviteRequest {
        role: body.role.unwrap_or(defaults.role),
        device_limit: if body.unlimited {
            None
        } else {
            Some(body.device_limit.unwrap_or(DEFAULT_DEVICE_LIMIT))
        },
        days: body.days.unwrap_or(defaults.days),
        label: defaults.label,
    };
    Ok((StatusCode::CREATED, Json(auth.invite(&me, &request).await?)))
}

async fn cancel_invite(
    State(auth): State<Auth>,
    Person(me): Person,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    auth.cancel_invite(&me, &id).await?;
    Ok(DONE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_name_the_browser_and_the_device() {
        let iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1";
        let android =
            "Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36";
        assert_eq!(device_label(iphone, Surface::Browser), "Safari · iPhone");
        assert_eq!(device_label(iphone, Surface::Pwa), "App · iPhone");
        assert_eq!(device_label(android, Surface::Browser), "Chrome · Android");
        assert_eq!(device_label("", Surface::Browser), "Browser");
    }
}
