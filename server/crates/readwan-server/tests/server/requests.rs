use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU16, Ordering},
};

use axum::{
    Router,
    body::Bytes,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

use crate::common::*;

/// A receiver on this machine that remembers what it was sent.
#[derive(Clone)]
struct Receiver {
    url: String,
    answer: Arc<AtomicU16>,
    received: Arc<Mutex<Vec<(HeaderMap, Bytes)>>>,
}

impl Receiver {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/hook?key=in-the-address", listener.local_addr().unwrap());
        let this = Self { url, answer: Arc::new(AtomicU16::new(200)), received: Arc::default() };
        let state = this.clone();
        let hook = move |headers: HeaderMap, body: Bytes| async move {
            state.received.lock().unwrap().push((headers, body));
            StatusCode::from_u16(state.answer.load(Ordering::SeqCst)).unwrap()
        };
        tokio::spawn(async move { axum::serve(listener, Router::new().route("/hook", post(hook))).await });
        this
    }

    fn take(&self) -> Vec<(HeaderMap, Bytes)> {
        std::mem::take(&mut self.received.lock().unwrap())
    }
}

#[tokio::test]
async fn requests_do_not_exist_without_a_receiver() {
    let app = Instance::local(&[]).await;
    assert_eq!(app.json("/api/capabilities", &[]).await["requestsEnabled"], false);
    let unknown = app.get("/api/nothing", &[]).await;
    for (method, path) in [("GET", "/api/requests"), ("POST", "/api/requests"), ("PATCH", "/api/requests/x")] {
        let reply = app.send(method, path, &[], Some(json!({ "title": "A" }))).await;
        assert_eq!((reply.status, &reply.body), (StatusCode::NOT_FOUND, &unknown.body), "{method} {path}");
    }
}

#[tokio::test]
async fn a_request_reaches_the_receiver_signed() {
    let receiver = Receiver::start().await;
    let args = ["--request-webhook-url", &receiver.url, "--request-webhook-secret", "s3cret", "--instance-name", "Home"];
    let app = Instance::friends(&args).await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    let bola = app.friend(&owner, "Bola").await;
    assert_eq!(app.json("/api/capabilities", &ada.who()).await["requestsEnabled"], true);

    let wish = json!({ "title": "  Harbour \n 3 ", "creator": "Olu", "format": "manga" });
    let made = app.send("POST", "/api/requests", &ada.who(), Some(wish)).await;
    assert_eq!(made.status, StatusCode::CREATED);
    let made = made.json();
    assert_eq!((&made["title"], &made["status"], &made["requestedBy"]), (&json!("Harbour 3"), &json!("pending"), &json!("Ada")));
    assert_eq!(app.server.deliver_requests_once().await.unwrap(), 1);
    assert_eq!(app.server.deliver_requests_once().await.unwrap(), 0, "sent once");

    let sent = receiver.take();
    assert_eq!(sent.len(), 1);
    let (headers, body) = &sent[0];
    let mut mac = Hmac::<Sha256>::new_from_slice(b"s3cret").unwrap();
    mac.update(body);
    let expected: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(headers["x-readwan-signature-256"], format!("sha256={expected}"));
    let payload: Value = serde_json::from_slice(body).unwrap();
    assert_eq!(payload["event"], "request.created");
    assert_eq!(payload["instanceName"], "Home");
    assert_eq!(payload["request"], made);
    assert_eq!(headers["x-readwan-delivery"], payload["deliveryId"].as_str().unwrap());

    // People see their own. Owners see all and decide.
    let count = async |who: &Member| app.json("/api/requests", &who.who()).await["requests"].as_array().unwrap().len();
    assert_eq!((count(&ada).await, count(&bola).await, count(&owner).await), (1, 0, 1));
    let one = format!("/api/requests/{}", made["id"].as_str().unwrap());
    let approve = json!({ "status": "approved" });
    assert_eq!(app.send("PATCH", &one, &ada.who(), Some(approve.clone())).await.status, StatusCode::FORBIDDEN);
    assert_eq!(app.send("PATCH", &one, &owner.who(), Some(approve)).await.json()["status"], "approved");
    assert_eq!(app.send("PATCH", &one, &owner.who(), Some(json!({ "status": "?" }))).await.status, StatusCode::BAD_REQUEST);
    app.server.deliver_requests_once().await.unwrap();
    let update: Value = serde_json::from_slice(&receiver.take()[0].1).unwrap();
    assert_eq!((&update["event"], &update["request"]["status"]), (&json!("request.updated"), &json!("approved")));
}

#[tokio::test]
async fn a_failed_delivery_is_kept_and_sent_again_unchanged() {
    let receiver = Receiver::start().await;
    receiver.answer.store(503, Ordering::SeqCst);
    let args = ["--request-webhook-url", &receiver.url];
    let app = Instance::local(&args).await;
    let made = app.send("POST", "/api/requests", &[], Some(json!({ "title": "A" }))).await;
    assert_eq!(made.status, StatusCode::CREATED, "the person never waits for the receiver");
    assert_eq!(app.server.deliver_requests_once().await.unwrap(), 0);
    let first = receiver.take();
    assert!(!first[0].0.contains_key("x-readwan-signature-256"), "unsigned without a secret");
    assert_eq!(app.server.deliver_requests_once().await.unwrap(), 0);
    assert!(receiver.take().is_empty(), "waits before trying again");

    // A restart, once the wait is over.
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap();
    let error: String = sqlx::query_scalar("SELECT last_error FROM server_deliveries").fetch_one(&db).await.unwrap();
    assert!(error.contains("503") && !error.contains("in-the-address"), "{error}");
    sqlx::query("UPDATE server_deliveries SET next_attempt_at = 0").execute(&db).await.unwrap();
    receiver.answer.store(204, Ordering::SeqCst);
    let app = Instance::new(app.dir, &args).await;
    assert_eq!(app.server.deliver_requests_once().await.unwrap(), 1);
    let second = receiver.take();
    assert_eq!(second[0].1, first[0].1);
    assert_eq!(second[0].0["x-readwan-delivery"], first[0].0["x-readwan-delivery"]);
}
