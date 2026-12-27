mod common;

use std::net::SocketAddr;

use axum::{
    Router,
    body::Body,
    extract::ConnectInfo,
    http::{HeaderMap, Request, StatusCode},
    routing::get,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use common::*;
use http_body_util::BodyExt;
use readwan_auth::*;
use serde_json::{Value, json};
use tower::ServiceExt;

const LOCAL: &str = "http://localhost:8080";

/// A stand-in for the rest of the server.
fn server(auth: &Auth) -> Router {
    let who = |principal: Principal| async move { principal.account_id().to_owned() };
    auth.guard(
        Router::new()
            .route("/", get(who))
            .route("/admin", get(who))
            .route("/admin/{*rest}", get(who))
            .route("/series/one-piece", get(who))
            .route("/api/library", get(who).post(who))
            .route("/opds/{*rest}", get(who))
            .route("/koreader/{*rest}", get(who))
            .route("/kobo/{*rest}", get(who)),
    )
}

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }

    fn cookie(&self) -> String {
        let cookie = self.headers["set-cookie"].to_str().unwrap();
        cookie.split(';').next().unwrap().to_owned()
    }
}

async fn send(app: &Router, request: Request<Body>) -> Reply {
    let response = app.clone().oneshot(request).await.unwrap();
    let (parts, body) = response.into_parts();
    Reply {
        status: parts.status,
        headers: parts.headers,
        body: body.collect().await.unwrap().to_bytes().to_vec(),
    }
}

async fn fetch(app: &Router, method: &str, path: &str, headers: &[(&str, &str)]) -> Reply {
    let mut request = Request::builder().method(method).uri(path);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    send(app, request.body(Body::empty()).unwrap()).await
}

async fn post(app: &Router, path: &str, cookie: &str, body: Value) -> Reply {
    let request = Request::post(path)
        .header("origin", ORIGIN)
        .header("content-type", "application/json")
        .header("cookie", cookie)
        .body(Body::from(body.to_string()))
        .unwrap();
    send(app, request).await
}

fn cookie_for(session: &str) -> String {
    format!("theme=dark; __Host-readwan={session}")
}

#[tokio::test]
async fn signed_out_answers_are_identical_and_say_nothing() {
    let app = Instance::friends().await;
    let web = server(&app.auth);
    let empty = fetch(&web, "GET", "/series/one-piece", &[]).await;
    let empty_api = fetch(&web, "GET", "/api/library", &[]).await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    let boss = owner.me(&app.auth).await;
    app.auth.revoke_account(&boss, &ada.id).await.unwrap();

    let revoked = cookie_for(&ada.session);
    for path in [
        "/",
        "/series/one-piece",
        "/series/does-not-exist",
        "/admin",
        "/admin/people",
        "/x",
    ] {
        for cookie in ["", "__Host-readwan=made-up", revoked.as_str()] {
            let reply = fetch(&web, "GET", path, &[("cookie", cookie)]).await;
            assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "{path}");
            assert_eq!(
                (&reply.headers, &reply.body),
                (&empty.headers, &empty.body),
                "{path}"
            );
        }
    }
    for path in [
        "/api/library",
        "/api/nothing",
        "/api/owner/accounts",
        "/api/account",
        "/api/account/x",
    ] {
        let reply = fetch(&web, "GET", path, &[("cookie", revoked.as_str())]).await;
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(
            (&reply.headers, &reply.body),
            (&empty_api.headers, &empty_api.body),
            "{path}"
        );
    }
    // The method must not give a route away either.
    for method in ["HEAD", "OPTIONS", "POST", "PUT", "DELETE"] {
        let from_here = [("origin", ORIGIN)];
        for (known, unknown) in [
            ("/series/one-piece", "/series/nothing"),
            ("/api/library", "/api/nothing"),
            ("/api/owner/accounts", "/api/owner/nothing"),
            ("/opds/v1.2/catalog", "/opds"),
        ] {
            let (a, b) = (
                fetch(&web, method, known, &from_here).await,
                fetch(&web, method, unknown, &from_here).await,
            );
            assert_eq!(a.status, StatusCode::UNAUTHORIZED, "{method} {known}");
            assert_eq!(
                (a.status, &a.headers, &a.body),
                (b.status, &b.headers, &b.body),
                "{method} {known}"
            );
        }
    }
    let opds = fetch(&web, "GET", "/opds/v1.2/catalog", &[]).await;
    let missing = fetch(&web, "GET", "/opds/nothing", &[]).await;
    assert_eq!(
        (opds.status, &opds.headers, &opds.body),
        (missing.status, &missing.headers, &missing.body)
    );
    assert!(
        opds.headers["www-authenticate"]
            .to_str()
            .unwrap()
            .starts_with("Basic")
    );

    for reply in [&empty, &empty_api, &opds] {
        assert_eq!(reply.headers["x-robots-tag"], "noindex, nofollow");
        assert_eq!(reply.headers["cache-control"], "no-store");
        assert_eq!(reply.headers["referrer-policy"], "no-referrer");
        let text = String::from_utf8_lossy(&reply.body).to_lowercase();
        for leak in ["test library", "one-piece", "olu", "ada"] {
            assert!(!text.contains(leak), "{leak}");
        }
    }
    let public = fetch(&web, "GET", "/api/auth/capabilities", &[]).await;
    assert_eq!(
        public.json(),
        json!({ "mode": "friends", "passkeys": true, "password": false, "https_required_for_passkeys": false })
    );
}

#[tokio::test]
async fn the_invite_page_is_the_same_page_for_everyone() {
    let app = Instance::friends().await;
    let web = server(&app.auth);
    let before = fetch(&web, "GET", "/invite", &[]).await;
    let owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    let link = app
        .auth
        .invite(&me, &InviteRequest::friend("Ada"))
        .await
        .unwrap();
    // Everything after # stays in the browser, so the server and its logs never see the token.
    assert!(link.url.starts_with("https://books.example.com/invite#"));
    let after = fetch(&web, "GET", "/invite", &[]).await;
    assert_eq!(after.status, StatusCode::OK);
    assert_eq!(
        (&before.headers, &before.body),
        (&after.headers, &after.body)
    );

    let mut answers = Vec::new();
    app.auth.cancel_invite(&me, &link.id).await.unwrap();
    for token in [token(&link), "made-up"] {
        let body = json!({ "token": token, "display_name": "Ada" });
        let reply = post(&web, "/api/auth/link/begin", "", body).await;
        assert_eq!(reply.status, StatusCode::GONE);
        answers.push((reply.headers, reply.body));
    }
    assert_eq!(answers[0], answers[1]);
}

#[tokio::test]
async fn a_friend_goes_from_invite_to_library_over_http() {
    let app = Instance::friends().await;
    let web = server(&app.auth);
    let owner = app.owner().await;
    let boss = cookie_for(&owner.session);
    let made = post(&web, "/api/owner/invites", &boss, json!({ "label": "Ada" })).await;
    assert_eq!(made.status, StatusCode::CREATED);
    let url = made.json()["url"].as_str().unwrap().to_owned();
    let token = url.split_once('#').unwrap().1;

    let begun = post(
        &web,
        "/api/auth/link/begin",
        "",
        json!({ "token": token, "display_name": "Ada" }),
    )
    .await;
    let mut phone = Phone::new();
    let options = serde_json::from_value(begun.json()["options"].clone()).unwrap();
    let finish = json!({
        "ceremony": begun.json()["ceremony"],
        "credential": phone.create(options),
        "surface": "browser",
    });
    let joined = post(&web, "/api/auth/link/finish", "", finish).await;
    assert_eq!(
        joined.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&joined.body)
    );
    let full = joined.headers["set-cookie"].to_str().unwrap();
    for part in [
        "__Host-readwan=",
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
        "Secure",
    ] {
        assert!(full.contains(part), "{full}");
    }
    let ada = joined.cookie();
    let account = fetch(&web, "GET", "/api/account", &[("cookie", &ada)]).await;
    assert_eq!(account.json()["auth_epoch"], 1);
    let library = fetch(&web, "GET", "/api/library", &[("cookie", &ada)]).await;
    assert_eq!(library.status, StatusCode::OK);
    assert_eq!(
        library.body,
        joined.json()["account_id"].as_str().unwrap().as_bytes()
    );

    let begun = post(&web, "/api/auth/login/begin", "", json!({})).await;
    let options = serde_json::from_value(begun.json()["options"].clone()).unwrap();
    let finish = json!({
        "ceremony": begun.json()["ceremony"],
        "credential": phone.answer(options),
        "surface": "pwa",
    });
    let again = post(&web, "/api/auth/login/finish", "", finish).await;
    assert_eq!(again.status, StatusCode::OK);
    let out = post(&web, "/api/account/logout", &again.cookie(), json!({})).await;
    assert_eq!(out.status, StatusCode::NO_CONTENT);
    let gone = fetch(&web, "GET", "/api/account", &[("cookie", &again.cookie())]).await;
    assert_eq!(gone.status, StatusCode::UNAUTHORIZED);

    for path in ["/admin", "/api/owner/accounts", "/api/owner/invites"] {
        let reply = fetch(&web, "GET", path, &[("cookie", &ada)]).await;
        assert_eq!(reply.status, StatusCode::FORBIDDEN, "{path}");
    }
}

#[tokio::test]
async fn a_full_account_gets_a_replacement_slot_over_http() {
    let app = Instance::friends().await;
    let web = server(&app.auth);
    let owner = app.owner().await;
    let mut ada = app.friend(&owner, "Ada").await;
    let boss = cookie_for(&owner.session);
    let path = format!("/api/owner/accounts/{}/limit", ada.id);
    // Leaving the limit out must never mean Unlimited.
    assert_eq!(
        post(&web, &path, &boss, json!({})).await.status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        post(&web, &path, &boss, json!({ "limit": 1 })).await.status,
        StatusCode::NO_CONTENT
    );

    let begun = app.auth.begin_sign_in().await.unwrap();
    let finish = json!({
        "ceremony": begun.ceremony,
        "credential": ada.phone.answer(begun.options),
        "surface": "browser",
        "label": "Laptop",
    });
    let full = post(&web, "/api/auth/login/finish", "", finish).await;
    assert_eq!(full.status, StatusCode::CONFLICT);
    assert!(!full.headers.contains_key("set-cookie"));
    let body = full.json();
    assert_eq!(
        (&body["status"], &body["limit"]),
        (&json!("device_limit"), &json!(1))
    );
    let choice =
        json!({ "slot": body["slot"], "action": "replace", "device_id": body["devices"][0]["id"] });
    let inside = post(&web, "/api/auth/slot", "", choice).await;
    assert_eq!(inside.status, StatusCode::OK);
    let me = fetch(
        &web,
        "GET",
        "/api/account/devices",
        &[("cookie", &inside.cookie())],
    )
    .await;
    assert_eq!(me.json()["devices"][0]["label"], "Laptop");
}

#[tokio::test]
async fn app_passwords_never_open_owner_or_account_routes() {
    let app = Instance::friends().await;
    let web = server(&app.auth);
    let owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    let session = cookie_for(&owner.session);
    let basic = |secret: &str| format!("Basic {}", STANDARD.encode(format!("reader:{secret}")));

    for protocol in [
        Protocol::Opds,
        Protocol::Koreader,
        Protocol::Kobo,
        Protocol::Api,
    ] {
        let made = app.auth.create_grant(&me, &reader(protocol)).await.unwrap();
        let (basic, bearer) = (basic(&made.secret), format!("Bearer {}", made.secret));
        let key = sent(protocol, &made.secret);
        let as_cookie = cookie_for(&made.secret);
        let ways: [&[(&str, &str)]; 4] = [
            &[("authorization", &basic)],
            &[("authorization", &bearer)],
            &[("x-auth-user", "olu"), ("x-auth-key", &key)],
            &[("cookie", &as_cookie)],
        ];
        for way in ways {
            for path in [
                "/admin",
                "/admin/people",
                "//admin",
                "/%61dmin",
                "/api/owner/accounts",
                "/api/owner/invites",
                "/api/owner/nothing",
                "/api/account",
                "/api/account/grants",
            ] {
                let alone = fetch(&web, "GET", path, way).await;
                assert_eq!(alone.status, StatusCode::FORBIDDEN, "{protocol:?} {path}");
                // Not even next to the owner's own session.
                if way[0].0 != "cookie" {
                    let mut both = way.to_vec();
                    both.push(("cookie", &session));
                    let both = fetch(&web, "GET", path, &both).await;
                    assert_eq!(both.status, StatusCode::FORBIDDEN, "{protocol:?} {path}");
                }
            }
            let mut change = way.to_vec();
            change.push(("origin", ORIGIN));
            let path = format!("/api/owner/accounts/{}/revoke", owner.id);
            assert_eq!(
                fetch(&web, "POST", &path, &change).await.status,
                StatusCode::FORBIDDEN
            );
        }
    }
    let allowed = fetch(&web, "GET", "/api/owner/accounts", &[("cookie", &session)]).await;
    assert_eq!(allowed.status, StatusCode::OK);
}

#[tokio::test]
async fn each_reader_gets_in_its_own_way_until_revoked() {
    let app = Instance::friends().await;
    let web = server(&app.auth);
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let ada = app.friend(&owner, "Ada").await;
    let me = ada.me(&app.auth).await;
    let mut requests: Vec<(String, Vec<(&str, String)>)> = Vec::new();
    for protocol in [
        Protocol::Opds,
        Protocol::Koreader,
        Protocol::Kobo,
        Protocol::Api,
    ] {
        let secret = app
            .auth
            .create_grant(&me, &reader(protocol))
            .await
            .unwrap()
            .secret;
        let basic = format!("Basic {}", STANDARD.encode(format!("any:{secret}")));
        requests.push(match protocol {
            Protocol::Opds => (
                "/opds/v1.2/catalog".to_owned(),
                vec![("authorization", basic)],
            ),
            Protocol::Koreader => (
                "/koreader/syncs/progress".to_owned(),
                vec![
                    ("x-auth-user", "ada".to_owned()),
                    ("x-auth-key", sent(protocol, &secret)),
                ],
            ),
            Protocol::Kobo => (format!("/kobo/{secret}/v1/library/sync"), vec![]),
            Protocol::Api => (
                "/api/library".to_owned(),
                vec![("authorization", format!("Bearer {secret}"))],
            ),
        });
    }
    let ask = async |(path, headers): &(String, Vec<(&str, String)>)| {
        let headers: Vec<_> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
        fetch(&web, "GET", path, &headers).await
    };
    for request in &requests {
        let reply = ask(request).await;
        assert_eq!(reply.status, StatusCode::OK, "{}", request.0);
        assert_eq!(reply.body, ada.id.as_bytes());
    }
    // The secret for one protocol is nothing on another.
    let crossed = (requests[3].0.clone(), requests[0].1.clone());
    assert_eq!(ask(&crossed).await.status, StatusCode::UNAUTHORIZED);
    // A browser session is not a reader.
    let session = cookie_for(&ada.session);
    let browser = fetch(&web, "GET", "/opds/v1.2/catalog", &[("cookie", &session)]).await;
    assert_eq!(browser.status, StatusCode::UNAUTHORIZED);

    app.auth.revoke_account(&boss, &ada.id).await.unwrap();
    for request in &requests {
        assert_eq!(
            ask(request).await.status,
            StatusCode::UNAUTHORIZED,
            "{}",
            request.0
        );
    }
}

#[tokio::test]
async fn changes_must_come_from_this_site() {
    let app = Instance::friends().await;
    let web = server(&app.auth);
    let owner = app.owner().await;
    let session = cookie_for(&owner.session);
    for origin in [
        None,
        Some("https://evil.example"),
        Some("null"),
        Some("http://books.example.com"),
    ] {
        for path in [
            "/api/account/logout",
            "/api/library",
            "/api/auth/login/begin",
        ] {
            let mut headers = vec![("cookie", session.as_str())];
            headers.extend(origin.map(|origin| ("origin", origin)));
            let reply = fetch(&web, "POST", path, &headers).await;
            assert_eq!(reply.status, StatusCode::FORBIDDEN, "{origin:?} {path}");
        }
    }
    assert!(app.auth.session(&owner.session).await.unwrap().is_some());
}

#[tokio::test]
async fn sign_in_attempts_are_limited_per_address() {
    let app = Instance::friends().await;
    let web = server(&app.auth);
    for n in 0..31 {
        let reply = post(&web, "/api/auth/login/begin", "", json!({})).await;
        let expected = if n < 30 {
            StatusCode::OK
        } else {
            StatusCode::TOO_MANY_REQUESTS
        };
        assert_eq!(reply.status, expected);
    }
    app.advance(MINUTE);
    assert_eq!(
        post(&web, "/api/auth/login/begin", "", json!({}))
            .await
            .status,
        StatusCode::OK
    );
}

async fn from(
    web: &Router,
    peer: &str,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Value,
) -> Reply {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()));
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    send(web, request.body(Body::from(body.to_string())).unwrap()).await
}

#[tokio::test]
async fn local_mode_trusts_only_this_machine_until_a_password_is_set() {
    let app = Instance::new(AuthMode::Local, LOCAL).await;
    let web = server(&app.auth);
    let here = "127.0.0.1:5000";
    let lan = "192.168.1.20:5000";
    let host = ("host", "localhost:8080");
    let lan_host = ("host", "192.168.1.5:8080");
    let get = async |peer, headers: &[(&str, &str)]| {
        from(&web, peer, "GET", "/admin", headers, json!(null))
            .await
            .status
    };
    assert_eq!(get(here, &[host]).await, StatusCode::OK);
    assert_eq!(
        get("[::1]:5000", &[("host", "[::1]:8080")]).await,
        StatusCode::OK
    );
    assert_eq!(get(lan, &[lan_host]).await, StatusCode::UNAUTHORIZED);
    // A page on another site that points its own name at this machine.
    assert_eq!(
        get(here, &[("host", "evil.example:8080")]).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(get(here, &[]).await, StatusCode::FORBIDDEN);
    // A proxy on this machine passing on someone from outside.
    assert_eq!(
        get(here, &[host, ("x-forwarded-for", "203.0.113.9")]).await,
        StatusCode::UNAUTHORIZED
    );
    // Without a known peer address, nobody is trusted.
    assert_eq!(
        fetch(&web, "GET", "/admin", &[host]).await.status,
        StatusCode::UNAUTHORIZED
    );

    let caps = from(
        &web,
        lan,
        "GET",
        "/api/auth/capabilities",
        &[lan_host],
        json!(null),
    )
    .await;
    assert_eq!(
        caps.json(),
        json!({ "mode": "local", "passkeys": false, "password": false, "https_required_for_passkeys": true })
    );
    let passkey = from(
        &web,
        here,
        "POST",
        "/api/auth/login/begin",
        &[host, ("origin", LOCAL)],
        json!({}),
    )
    .await;
    assert_eq!(passkey.status, StatusCode::CONFLICT);

    let set = json!({ "new": "correct horse battery", "surface": "browser" });
    let set = from(
        &web,
        here,
        "POST",
        "/api/account/password",
        &[host, ("origin", LOCAL)],
        set,
    )
    .await;
    assert_eq!(
        set.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&set.body)
    );
    let cookie = set.cookie();
    assert!(cookie.starts_with("readwan="));
    assert!(
        !set.headers["set-cookie"]
            .to_str()
            .unwrap()
            .contains("Secure")
    );
    assert_eq!(get(here, &[host]).await, StatusCode::UNAUTHORIZED);
    assert_eq!(
        get(here, &[host, ("cookie", &cookie)]).await,
        StatusCode::OK
    );

    let sign_in = async |password: &str| {
        let headers = [lan_host, ("origin", "http://192.168.1.5:8080")];
        let body = json!({ "password": password, "surface": "browser" });
        from(&web, lan, "POST", "/api/auth/password", &headers, body).await
    };
    assert_eq!(
        sign_in("wrong password").await.status,
        StatusCode::UNAUTHORIZED
    );
    let inside = sign_in("correct horse battery").await;
    assert_eq!(inside.status, StatusCode::OK);
    let lan_cookie = inside.cookie();
    assert_eq!(
        get(lan, &[lan_host, ("cookie", &lan_cookie)]).await,
        StatusCode::OK
    );

    // A restart with the same configured password signs nobody out. A new password does.
    app.auth
        .set_password_from_host("correct horse battery")
        .await
        .unwrap();
    assert_eq!(
        get(lan, &[lan_host, ("cookie", &lan_cookie)]).await,
        StatusCode::OK
    );
    app.auth
        .set_password_from_host("a different password")
        .await
        .unwrap();
    assert_eq!(
        get(lan, &[lan_host, ("cookie", &lan_cookie)]).await,
        StatusCode::UNAUTHORIZED
    );
    for _ in 0..8 {
        // Too long to be right, so refused without the slow hash, but still counted.
        sign_in(&"x".repeat(201)).await;
    }
    assert_eq!(
        sign_in("a different password").await.status,
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[test]
fn settings_that_cannot_work_are_refused() {
    let bad = [
        (AuthMode::Friends, "http://books.example.com"),
        (AuthMode::Friends, "https://192.168.1.5"),
        (AuthMode::Friends, "https://books.example.com/path"),
        (AuthMode::Local, "ftp://localhost"),
        (AuthMode::Local, "nonsense"),
    ];
    for (mode, origin) in bad {
        assert!(AuthConfig::new(mode, origin, "Books").is_err(), "{origin}");
    }
    let config = AuthConfig::new(AuthMode::Friends, ORIGIN, "Books").unwrap();
    assert!(config.clone().with_rp_id("example.com").is_ok());
    for rp_id in ["com", "ample.com", "evil.example", ""] {
        assert!(config.clone().with_rp_id(rp_id).is_err(), "{rp_id}");
    }
    assert!(AuthConfig::new(AuthMode::Local, LOCAL, " ").is_err());
}
