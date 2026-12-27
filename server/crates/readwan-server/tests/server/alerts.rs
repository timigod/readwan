use std::{sync::Arc, time::Duration};

use axum::http::{Request, StatusCode};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use readwan_auth::{PushTransport, Role};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc};
use web_push_native::{
    Auth as PushAuth,
    p256::{
        SecretKey,
        elliptic_curve::{Generate, sec1::ToSec1Point},
    },
};

use crate::{common::*, fixtures::*};

/// Stands in for the browsers' push services and keeps what it is sent.
struct Service(mpsc::UnboundedSender<Request<Vec<u8>>>);

impl PushTransport for Service {
    async fn send(&self, request: Request<Vec<u8>>) -> Result<u16, Box<dyn std::error::Error + Send + Sync>> {
        self.0.send(request)?;
        Ok(201)
    }
}

/// Every browser that turned notifications on, by the last part of its address.
pub(super) struct Phones {
    inbox: Mutex<mpsc::UnboundedReceiver<Request<Vec<u8>>>>,
    keys: std::sync::Mutex<Vec<(String, SecretKey)>>,
}

const SECRET: [u8; 16] = [7; 16];

pub(super) async fn instance(extra: &[&str]) -> (Instance, Arc<Phones>) {
    let (sender, inbox) = mpsc::unbounded_channel();
    let app = Instance::alerting(Service(sender), extra).await;
    (app, Arc::new(Phones { inbox: Mutex::new(inbox), keys: Default::default() }))
}

impl Phones {
    /// What the web app does when someone turns on notifications.
    pub(super) async fn turn_on(&self, app: &Instance, who: &Member, name: &str, preference: &str) {
        let key = SecretKey::generate();
        let subscription = json!({
            "endpoint": format!("https://web.push.apple.com/{name}"),
            "p256dh": URL_SAFE_NO_PAD.encode(key.public_key().as_affine().to_sec1_point(false).as_bytes()),
            "auth": URL_SAFE_NO_PAD.encode(SECRET),
            "preference": preference,
        });
        let reply = app.send("POST", "/api/account/push", &who.who(), Some(subscription)).await;
        assert!(reply.status.is_success(), "{}", reply.text());
        self.keys.lock().unwrap().push((name.to_owned(), key));
    }

    /// The next alert: whose phone it reaches, and what that phone can read in it.
    pub(super) async fn next(&self) -> (String, Value) {
        let next = tokio::time::timeout(Duration::from_secs(60), async { self.inbox.lock().await.recv().await });
        let request = next.await.expect("an alert was sent").unwrap();
        assert!(request.headers()["authorization"].to_str().unwrap().starts_with("vapid t="));
        let name = request.uri().path().trim_start_matches('/').to_owned();
        let keys = self.keys.lock().unwrap();
        let (_, key) = keys.iter().find(|(known, _)| *known == name).unwrap();
        let plain = web_push_native::decrypt(request.into_body(), key, &PushAuth::from(SECRET)).unwrap();
        (name, serde_json::from_slice(&plain).unwrap())
    }

    async fn is_quiet(&self) -> bool {
        self.inbox.lock().await.try_recv().is_err()
    }
}

fn says(alert: &Value) -> (&str, &str) {
    (alert["title"].as_str().unwrap(), alert["body"].as_str().unwrap())
}

#[tokio::test]
async fn a_new_book_reaches_everyone_who_wants_library_news() {
    let (app, phones) = instance(&["--vapid-public-key", "auto"]).await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    phones.turn_on(&app, &owner, "owner", "all").await;
    phones.turn_on(&app, &ada, "ada", "all").await;
    phones.turn_on(&app, &ada, "ada-requests-only", "mine").await;

    // The owner's "import now".
    app.put("Moby-Dick.epub", &epub("Moby-Dick", "en", "ltr"));
    let report = app.send("POST", "/api/owner/import-now", &owner.who(), None).await;
    assert_eq!(report.json()["imported"].as_array().unwrap().len(), 1, "{}", report.text());
    for name in ["owner", "ada"] {
        let (to, alert) = phones.next().await;
        assert_eq!((&*to, says(&alert)), (name, ("New in the library", "Moby-Dick")));
        assert_eq!((&alert["url"], &alert["tag"]), (&json!("/"), &json!("library")));
    }

    // The same bytes again are no news. Several books at once are one alert.
    app.put("Again.epub", &epub("Moby-Dick", "en", "ltr"));
    assert_eq!(app.server.import_incoming_once().await.unwrap().already_known.len(), 1);
    for title in ["Dune", "Emma", "Ivanhoe", "Persuasion"] {
        app.put(&format!("{title}.epub"), &epub(title, "en", "ltr"));
    }
    app.server.import_incoming_once().await.unwrap();
    for name in ["owner", "ada"] {
        let (to, alert) = phones.next().await;
        assert_eq!((&*to, says(&alert)), (name, ("4 new books in the library", "Dune, Emma, Ivanhoe and 1 more")));
    }

    // A file put straight into the library folder counts too, once.
    std::fs::write(app.library().join("Kim.epub"), epub("Kim", "en", "ltr")).unwrap();
    app.server.app.scan_library().await.unwrap();
    app.server.app.scan_library().await.unwrap();
    for name in ["owner", "ada"] {
        let (to, alert) = phones.next().await;
        assert_eq!((&*to, says(&alert)), (name, ("New in the library", "Kim")));
    }
    assert!(phones.is_quiet().await);
}

#[tokio::test]
async fn the_watched_folder_sends_alerts_by_itself() {
    let (app, phones) = instance(&["--vapid-public-key", "auto"]).await;
    let owner = app.owner().await;
    phones.turn_on(&app, &owner, "owner", "all").await;
    app.put("Moby-Dick.epub", &epub("Moby-Dick", "en", "ltr"));
    let background = app.server.start_background();
    assert_eq!(says(&phones.next().await.1), ("New in the library", "Moby-Dick"));
    background.iter().for_each(|task| task.abort());
}

#[tokio::test]
async fn requests_alert_the_people_they_concern() {
    let hook = "http://127.0.0.1:9/hook";
    let (app, phones) = instance(&["--vapid-public-key", "auto", "--request-webhook-url", hook]).await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    let bola = app.friend(&owner, "Bola").await;
    let chidi = app.friend(&owner, "Chidi").await;
    let me = app.identity(&owner).await;
    app.server.auth.set_role(&me, &bola.id, Role::Admin).await.unwrap();
    for (who, name) in [(&owner, "owner"), (&ada, "ada"), (&bola, "bola"), (&chidi, "chidi")] {
        phones.turn_on(&app, who, name, "mine").await;
    }

    let ask = async |who: &Member, title: &str| {
        let made = app.send("POST", "/api/requests", &who.who(), Some(json!({ "title": title }))).await;
        assert_eq!(made.status, StatusCode::CREATED);
        made.json()["id"].as_str().unwrap().to_owned()
    };
    let set = async |id: &str, status: &str| {
        let change = Some(json!({ "status": status }));
        let reply = app.send("PATCH", &format!("/api/requests/{id}"), &owner.who(), change).await;
        assert_eq!(reply.status, StatusCode::OK);
    };
    let id = ask(&ada, "Harbour 3").await;
    for name in ["owner", "bola"] {
        let (to, alert) = phones.next().await;
        assert_eq!((&*to, says(&alert)), (name, ("Ada asked for a book", "Harbour 3")));
        assert_eq!(alert["tag"], format!("request-{id}"));
    }

    // Only the answer that means there is something to read, and only once.
    for status in ["approved", "fulfilled", "fulfilled"] {
        set(&id, status).await;
    }
    let (to, alert) = phones.next().await;
    assert_eq!((&*to, says(&alert)), ("ada", ("A book you asked for is ready", "Harbour 3")));

    // Nobody hears about what they did themselves.
    let own = ask(&owner, "Kim").await;
    let (to, alert) = phones.next().await;
    assert_eq!((&*to, says(&alert)), ("bola", ("Olu asked for a book", "Kim")));
    set(&own, "fulfilled").await;
    ask(&bola, "Emma").await;
    let (to, alert) = phones.next().await;
    assert_eq!((&*to, says(&alert)), ("owner", ("Bola asked for a book", "Emma")));
    assert!(phones.is_quiet().await);
}

#[tokio::test]
async fn nothing_is_sent_while_notifications_are_off() {
    let (app, phones) = instance(&[]).await;
    let owner = app.owner().await;
    phones.turn_on(&app, &owner, "owner", "all").await;
    app.add("Moby-Dick.epub", &epub("Moby-Dick", "en", "ltr")).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(phones.is_quiet().await);
}
