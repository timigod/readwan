mod common;

use std::sync::Mutex;

use axum::{Router, http::Request, routing::post};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use common::*;
use readwan_auth::*;
use web_push_native::p256::{
    SecretKey,
    elliptic_curve::{Generate, sec1::ToSec1Point},
};

type Failure = Box<dyn std::error::Error + Send + Sync>;

/// Records every request and answers like a push service.
#[derive(Default)]
struct Recorder {
    requests: Mutex<Vec<Request<Vec<u8>>>>,
    status: Mutex<Option<u16>>,
}

impl PushTransport for Recorder {
    async fn send(&self, request: Request<Vec<u8>>) -> std::result::Result<u16, Failure> {
        self.requests.lock().unwrap().push(request);
        Ok(self.status.lock().unwrap().unwrap_or(201))
    }
}

impl Recorder {
    fn endpoints(&self) -> Vec<String> {
        let mut requests = self.requests.lock().unwrap();
        let mut seen: Vec<_> = requests.drain(..).map(|r| r.uri().to_string()).collect();
        seen.sort();
        seen
    }
}

struct Receiver {
    key: SecretKey,
    auth: [u8; 16],
    request: SubscribeRequest,
}

fn receiver(name: &str, preference: PushPreference) -> Receiver {
    let key = SecretKey::generate();
    let auth = [7; 16];
    let request = SubscribeRequest {
        endpoint: format!("https://web.push.apple.com/{name}"),
        p256dh: URL_SAFE_NO_PAD
            .encode(key.public_key().as_affine().to_sec1_point(false).as_bytes()),
        auth: URL_SAFE_NO_PAD.encode(auth),
        preference,
    };
    Receiver { key, auth, request }
}

fn news() -> PushMessage {
    PushMessage {
        title: "New chapter".to_owned(),
        body: String::new(),
        url: "/".to_owned(),
        tag: "new".to_owned(),
    }
}

#[tokio::test]
async fn only_the_receiving_browser_can_read_an_alert() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    let phone = receiver("a", PushPreference::All);
    app.auth.subscribe(&me, &phone.request).await.unwrap();
    let service = Recorder::default();
    let report = app
        .auth
        .push(&service, PushAudience::Everyone, &news())
        .await
        .unwrap();
    assert_eq!(
        report,
        PushReport {
            sent: 1,
            gone: 0,
            failed: 0
        }
    );

    let request = service.requests.lock().unwrap().pop().unwrap();
    let signature = request.headers()["authorization"].to_str().unwrap();
    let key = app.auth.push_public_key().await.unwrap();
    assert!(signature.starts_with("vapid t=") && signature.ends_with(&format!("k={key}")));
    assert!(
        !request
            .body()
            .windows(11)
            .any(|part| part == b"New chapter")
    );
    let plain = web_push_native::decrypt(request.into_body(), &phone.key, &phone.auth).unwrap();
    let plain: serde_json::Value = serde_json::from_slice(&plain).unwrap();
    assert_eq!(plain["title"], "New chapter");
}

#[tokio::test]
async fn the_push_identity_is_made_once_and_kept() {
    let app = Instance::friends().await;
    let other = app.another_process().await;
    let (a, b, c) = tokio::join!(
        app.auth.push_public_key(),
        other.push_public_key(),
        app.auth.push_public_key()
    );
    let key = a.unwrap();
    assert_eq!((b.unwrap(), c.unwrap()), (key.clone(), key.clone()));
    let bytes = URL_SAFE_NO_PAD.decode(&key).unwrap();
    assert_eq!((bytes.len(), bytes[0]), (65, 4));
    assert_eq!(
        app.another_process().await.push_public_key().await.unwrap(),
        key
    );
}

#[tokio::test]
async fn alerts_follow_each_persons_choice() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    let me = owner.me(&app.auth).await;
    let ada_me = ada.me(&app.auth).await;
    for (who, name, preference) in [
        (&me, "owner-all", PushPreference::All),
        (&ada_me, "ada-all", PushPreference::All),
        (&ada_me, "ada-mine", PushPreference::Mine),
        (&ada_me, "ada-off", PushPreference::Off),
    ] {
        app.auth
            .subscribe(who, &receiver(name, preference).request)
            .await
            .unwrap();
    }
    let at = |name: &str| format!("https://web.push.apple.com/{name}");
    let service = Recorder::default();
    app.auth
        .push(&service, PushAudience::Everyone, &news())
        .await
        .unwrap();
    assert_eq!(service.endpoints(), [at("ada-all"), at("owner-all")]);
    app.auth
        .push(&service, PushAudience::Account(&ada.id), &news())
        .await
        .unwrap();
    assert_eq!(service.endpoints(), [at("ada-all"), at("ada-mine")]);

    // Nobody can touch someone else's subscription.
    let theirs = app
        .auth
        .set_push_preference(&me, &at("ada-all"), PushPreference::Off)
        .await;
    assert_eq!(status(theirs), 404);
    app.auth.unsubscribe(&me, &at("ada-all")).await.unwrap();
    app.auth
        .set_push_preference(&ada_me, &at("ada-mine"), PushPreference::Off)
        .await
        .unwrap();
    app.auth
        .push(&service, PushAudience::Account(&ada.id), &news())
        .await
        .unwrap();
    assert_eq!(service.endpoints(), [at("ada-all")]);

    // Signing out ends this phone's alerts. Being revoked ends all of them.
    app.auth.sign_out(&me).await.unwrap();
    app.auth
        .push(&service, PushAudience::Everyone, &news())
        .await
        .unwrap();
    assert_eq!(service.endpoints(), [at("ada-all")]);
}

#[tokio::test]
async fn revoked_people_and_dead_browsers_get_nothing() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let ada = app.friend(&owner, "Ada").await;
    let subscription = receiver("a", PushPreference::All).request;
    app.auth
        .subscribe(&ada.me(&app.auth).await, &subscription)
        .await
        .unwrap();
    app.auth.revoke_account(&boss, &ada.id).await.unwrap();
    let service = Recorder::default();
    app.auth
        .push(&service, PushAudience::Everyone, &news())
        .await
        .unwrap();
    assert!(service.endpoints().is_empty());

    app.auth
        .subscribe(&boss, &receiver("b", PushPreference::All).request)
        .await
        .unwrap();
    *service.status.lock().unwrap() = Some(500);
    let report = app
        .auth
        .push(&service, PushAudience::Everyone, &news())
        .await
        .unwrap();
    assert_eq!(
        report,
        PushReport {
            sent: 0,
            gone: 0,
            failed: 1
        }
    );
    *service.status.lock().unwrap() = Some(410);
    let report = app
        .auth
        .push(&service, PushAudience::Everyone, &news())
        .await
        .unwrap();
    assert_eq!(
        report,
        PushReport {
            sent: 0,
            gone: 1,
            failed: 0
        }
    );
    let report = app
        .auth
        .push(&service, PushAudience::Everyone, &news())
        .await
        .unwrap();
    assert_eq!(report, PushReport::default());
}

#[tokio::test]
async fn bad_subscriptions_are_refused_and_old_ones_age_out() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    let good = receiver("a", PushPreference::All).request;
    for bad in [
        SubscribeRequest {
            endpoint: "https://10.0.0.1/x".to_owned(),
            ..good.clone()
        },
        SubscribeRequest {
            p256dh: "AAAA".to_owned(),
            ..good.clone()
        },
        SubscribeRequest {
            auth: "AAAA".to_owned(),
            ..good.clone()
        },
    ] {
        assert_eq!(status(app.auth.subscribe(&me, &bad).await), 400);
    }
    for n in 0..12 {
        let request = receiver(&format!("{n:02}"), PushPreference::All).request;
        app.auth.subscribe(&me, &request).await.unwrap();
        app.advance(1);
    }
    let service = Recorder::default();
    app.auth
        .push(&service, PushAudience::Everyone, &news())
        .await
        .unwrap();
    let kept = service.endpoints();
    assert_eq!(kept.len(), 10);
    assert!(kept[0].ends_with("/02"));
}

#[tokio::test]
async fn the_real_transport_delivers_and_never_follows_redirects() {
    let service = Router::new()
        .route(
            "/ok",
            post(|body: String| async move { (axum::http::StatusCode::CREATED, body) }),
        )
        .route(
            "/away",
            post(|| async { axum::response::Redirect::temporary("/ok") }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, service).await });
    let transport = HttpPushTransport::new().unwrap();
    for (path, expected) in [("ok", 201), ("away", 307)] {
        let request = Request::post(format!("http://{address}/{path}"))
            .body(b"x".to_vec())
            .unwrap();
        assert_eq!(transport.send(request).await.unwrap(), expected);
    }
}
