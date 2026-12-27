//! Companion routes accept only a person admitted by Auth::guard.
use std::{convert::Infallible, sync::Arc};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{StatusCode, header::CACHE_CONTROL},
    middleware::{self, Next},
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::{delete, get, post, put},
};
use futures_util::StreamExt;
use readwan_auth::{Identity, Person, Role};
use readwan_companion::{Companion, Error, ModelChoice, ProviderKind, Reader};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    App,
    error::{ApiError, Result, from_json},
};

type Service = State<Arc<Companion>>;
type Reply = Result<Json<Value>>;

pub(crate) fn routes(service: Arc<Companion>) -> Router<App> {
    Router::new()
        .route("/api/account/companion/status", get(status))
        .route("/api/account/companion/connect", post(connect))
        .route("/api/account/companion/device/start", post(start))
        .route("/api/account/companion/device/poll/{session_id}", get(poll))
        .route("/api/account/companion/device/complete", post(complete))
        .route("/api/account/companion/model", put(choose))
        .route("/api/account/companion/connection", delete(disconnect))
        .route("/api/owner/companion/friends", get(friends))
        .route("/api/owner/companion/friends/{account_id}", put(grant))
        .route("/api/owner/companion/sharing", put(sharing))
        .route(
            "/api/companion/ask",
            post(ask).layer(DefaultBodyLimit::max(2 << 20)),
        )
        .route("/api/companion/state", get(state))
        .route("/api/companion/ops", post(ops))
        .route_layer(middleware::from_fn_with_state(service.clone(), authorize))
        .with_state(service)
}

// Ordinary content routes interpret an app password as an API grant and can answer
// 401 before Person runs. Refuse any protocol credentials, even beside a browser cookie.
pub(crate) async fn reject_app_passwords(req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if [
        "/api/companion/",
        "/api/account/companion/",
        "/api/owner/companion/",
    ]
    .iter()
    .any(|p| path.starts_with(p))
    {
        let headers = req.headers();
        if ["authorization", "x-auth-user", "x-auth-key"]
            .iter()
            .any(|h| headers.contains_key(*h))
            || headers
                .get_all("cookie")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(';'))
                .any(|s| s.trim().starts_with("readwan=rwg_") || s.trim().starts_with("__Host-readwan=rwg_"))
        {
            return ([(CACHE_CONTROL, "no-store")], ApiError::FORBIDDEN).into_response();
        }
    }
    next.run(req).await
}

async fn authorize(
    State(service): Service,
    Person(person): Person,
    req: Request,
    next: Next,
) -> Result<Response> {
    if req.uri().path().starts_with("/api/owner/") && person.role != Role::Owner {
        return Err(ApiError::FORBIDDEN);
    }
    service.initialize().await?;
    let mut response = next.run(req).await;
    response
        .headers_mut()
        .insert(CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
    Ok(response)
}

impl From<Error> for ApiError {
    fn from(error: Error) -> Self {
        let (status, message) = match error {
            Error::Forbidden => return Self::FORBIDDEN,
            Error::Conflict => (
                StatusCode::CONFLICT,
                "Your note changed on another device. Open the latest copy first.",
            ),
            Error::Provider => (StatusCode::BAD_GATEWAY, "Check the service and model in Account."),
            Error::SignIn => (
                StatusCode::BAD_REQUEST,
                "Sign-in is unavailable. Try again or use a secret key.",
            ),
            Error::Storage => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not open private reading data.",
            ),
            Error::Disconnected => (StatusCode::CONFLICT, "Connect a service in Account first."),
            Error::Invalid | Error::Vision => (StatusCode::BAD_REQUEST, "Check the details and try again."),
        };
        Self::Refused(status, message)
    }
}

fn reader(p: Identity) -> Reader {
    Reader {
        id: p.account_id,
        owner: p.role == Role::Owner,
        epoch: p.auth_epoch,
    }
}

async fn status(State(s): Service, Person(p): Person) -> Reply {
    Ok(Json(s.status(&reader(p)).await?))
}
async fn connect(State(s): Service, Person(p): Person, body: Bytes) -> Reply {
    Ok(Json(s.connect(&reader(p), from_json(&body)?).await?))
}
async fn disconnect(State(s): Service, Person(p): Person) -> Reply {
    let r = reader(p);
    s.disconnect(&r).await?;
    Ok(Json(s.status(&r).await?))
}
async fn choose(State(s): Service, Person(p): Person, body: Bytes) -> Reply {
    let r = reader(p);
    s.choose(&r, from_json::<ModelChoice>(&body)?).await?;
    Ok(Json(s.status(&r).await?))
}
#[derive(Deserialize)]
struct Start {
    provider: ProviderKind,
}
async fn start(State(s): Service, Person(p): Person, body: Bytes) -> Reply {
    Ok(Json(
        s.start(&reader(p), from_json::<Start>(&body)?.provider).await?,
    ))
}
fn poll_result(result: readwan_companion::Result<Value>) -> Reply {
    match result {
        Ok(v) => Ok(Json(v)),
        Err(Error::Provider | Error::SignIn) => Ok(Json(
            json!({"status":"error","message":"Sign-in failed. Try again or use a secret key."}),
        )),
        Err(e) => Err(e.into()),
    }
}
async fn poll(State(s): Service, Person(p): Person, Path(id): Path<String>) -> Reply {
    poll_result(s.poll(&reader(p), &id, None).await)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Complete {
    session_id: String,
    #[serde(alias = "authorizationCode")]
    code: String,
}
async fn complete(State(s): Service, Person(p): Person, body: Bytes) -> Reply {
    let input: Complete = from_json(&body)?;
    poll_result(s.poll(&reader(p), &input.session_id, Some(&input.code)).await)
}

async fn friends(State(s): Service, Person(p): Person) -> Reply {
    Ok(Json(s.friends(&reader(p)).await?))
}
#[derive(Deserialize)]
struct Switch {
    enabled: bool,
}
async fn grant(State(s): Service, Person(p): Person, Path(id): Path<String>, body: Bytes) -> Reply {
    let r = reader(p);
    s.sharing(&r, Some(&id), from_json::<Switch>(&body)?.enabled)
        .await?;
    Ok(Json(s.friends(&r).await?))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sharing {
    share_with_new_friends: bool,
}
async fn sharing(State(s): Service, Person(p): Person, body: Bytes) -> Reply {
    let r = reader(p);
    s.sharing(&r, None, from_json::<Sharing>(&body)?.share_with_new_friends)
        .await?;
    Ok(Json(s.status(&r).await?))
}

async fn ask(State(s): Service, Person(p): Person, body: Bytes) -> Result<Response> {
    let input = from_json(&body)?;
    let stream = s
        .ask(reader(p), input)?
        .map(|v| Ok::<_, Infallible>(Event::default().data(v.to_string())));
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()).into_response())
}
#[derive(Deserialize)]
struct Changes {
    #[serde(default)]
    since_revision: i64,
}
async fn state(State(s): Service, Person(p): Person, Query(query): Query<Changes>) -> Reply {
    Ok(Json(s.state(&reader(p), query.since_revision).await?))
}
async fn ops(State(s): Service, Person(p): Person, body: Bytes) -> Reply {
    Ok(Json(s.apply(&reader(p), from_json(&body)?).await?))
}
