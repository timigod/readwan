use axum::{
    Json, Router,
    extract::State,
    http::HeaderMap,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::StreamExt;
use readwan_companion::{Companion, Presets, ProviderKind, Reader, device_auth::Endpoints};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

#[derive(Default)]
struct Server {
    reply: Mutex<String>,
    polls: AtomicUsize,
    rotations: AtomicUsize,
    browser_challenge: Mutex<String>,
}

async fn mock() -> (Endpoints, Arc<Server>) {
    let state = Arc::new(Server::default());
    let router=Router::new()
        .route("/api/accounts/deviceauth/usercode",post(|Json(input):Json<Value>|async move{
            assert!(input["client_id"].is_string());
            Json(json!({"device_auth_id":"fixture-id","user_code":"fixture-code","interval":"1","expires_in":90}))
        }))
        .route("/api/accounts/deviceauth/token",post(|State(s):State<Arc<Server>>,Json(input):Json<Value>|async move{
            s.polls.fetch_add(1,Ordering::SeqCst);
            assert!(input["device_auth_id"]=="fixture-id" && input["user_code"]=="fixture-code");
            let reply=s.reply.lock().unwrap();
            Json(if reply.is_empty() {json!({"authorization_code":"test-authorized","code_verifier":"test-verifier"})}
                else {json!({"error":reply.as_str()})})
        }))
        .route("/oauth/token",post(|State(s):State<Arc<Server>>,body:String|async move{
            let form:std::collections::HashMap<_,_>=url::form_urlencoded::parse(body.as_bytes()).collect();
            if form["grant_type"]=="refresh_token" {
                assert!(form["refresh_token"]=="fixture-rotation");
                s.rotations.fetch_add(1,Ordering::SeqCst);
                Json(json!({"access_token":"fixture-new","refresh_token":"fixture-next","expires_in":3600}))
            }else{
                assert!(form["code"]=="test-authorized" && form["code_verifier"]=="test-verifier");
                Json(json!({"access_token":"fixture-old","refresh_token":"fixture-rotation","expires_in":1}))
            }
        }))
        .route("/pkce/token",post(|State(s):State<Arc<Server>>,Json(body):Json<Value>|async move{
            let code=body["code_verifier"].as_str().unwrap();
            assert!(URL_SAFE_NO_PAD.encode(Sha256::digest(code.as_bytes()))==*s.browser_challenge.lock().unwrap());
            assert!(body["code"]=="test-return" && body["client_id"]=="test-client");
            Json(json!({"access_token":"fixture-browser","refresh_token":"fixture-refresh","expires_in":3600}))
        }))
        .route("/v1/models",get(|headers:HeaderMap|async move {
            assert!(headers.contains_key("authorization"));
            Json(json!({"models":[{"slug":"test-model","input_modalities":["image","text"],"supported_reasoning_levels":["short"]}]}))
        }))
        .route("/v1/responses",post(|headers:HeaderMap,Json(body):Json<Value>|async move{
            assert!(headers["authorization"]=="Bearer fixture-new");
            assert_eq!(body["reasoning"]["effort"],"medium");
            assert_eq!(body["store"],false);
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"A clue\"}\n\ndata: {\"type\":\"response.completed\"}\n\n"
        }))
        .route("/v1/messages",post(|headers:HeaderMap,Json(body):Json<Value>|async move{
            assert!(headers["authorization"]=="Bearer fixture-browser" && !headers.contains_key("x-api-key"));
            assert_eq!(body["stream"],true);
            "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"A clue\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n"
        })).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (
        Endpoints {
            device_origin: root.clone(),
            responses_base: format!("{root}/v1"),
            authorize_url: format!("{root}/authorize"),
            token_url: format!("{root}/pkce/token"),
            redirect_uri: format!("{root}/callback"),
            messages_base: format!("{root}/v1"),
            pkce_client_id: Some("test-client".into()),
        },
        state,
    )
}

async fn setup() -> (tempfile::TempDir, Arc<Companion>, Reader, Arc<Server>) {
    let dir = tempfile::tempdir().unwrap();
    let db = SqlitePoolOptions::new()
        .connect_with(
            SqliteConnectOptions::new()
                .filename(dir.path().join("auth.db"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::raw_sql(include_str!("../../readwan-auth/src/schema.sql"))
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO accounts(id,display_name,role,created_at) VALUES ('me','Test','owner',1),('other','Test reader','friend',2)").execute(&db).await.unwrap();
    db.close().await;
    let (endpoints, mock) = mock().await;
    let service = Companion::open(
        dir.path(),
        Presets {
            endpoints,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    (
        dir,
        service,
        Reader {
            id: "me".into(),
            epoch: 1,
            owner: true,
        },
        mock,
    )
}

async fn ask(service: &Arc<Companion>, reader: &Reader) -> Vec<Value> {
    let input = json!({"threadId":"id","editionId":"edition","editionHash":"hash","format":"epub","direction":"ltr",
        "task":"explain","horizonFraction":0.2,"horizonLabel":"Chapter 1","focus":{"kind":"word","text":"riddle"},
        "before":[],"history":[],"question":"What does it mean?"});
    service
        .clone()
        .ask(reader.clone(), serde_json::from_value(input).unwrap())
        .unwrap()
        .collect()
        .await
}

#[tokio::test]
async fn account_bound_session_serialized_rotation_and_disconnect() {
    let (_dir, service, reader, mock) = setup().await;
    let sign_in = service
        .start(&reader, ProviderKind::DeviceOpenai)
        .await
        .unwrap();
    assert_eq!(sign_in["expiresInSeconds"], 90);
    assert_eq!(sign_in["intervalSeconds"], 1);
    assert!(
        sign_in["prerequisiteNote"]
            .as_str()
            .unwrap()
            .contains("Device code authentication")
    );
    let id = sign_in["sessionId"].as_str().unwrap();
    let other = Reader {
        id: "other".into(),
        epoch: 1,
        owner: false,
    };
    assert_eq!(
        service.poll(&other, id, None).await.unwrap()["status"],
        "expired"
    );
    let approved = service.poll(&reader, id, None).await.unwrap();
    assert_eq!(approved["status"], "approved");
    assert_eq!(approved["models"][0]["supportsVision"], true);
    assert!(!approved.to_string().contains("fixture-"));
    assert_eq!(
        service.poll(&reader, id, None).await.unwrap()["status"],
        "expired"
    );
    service.sharing(&reader, Some("other"), true).await.unwrap();
    assert_eq!(service.status(&other).await.unwrap()["canAsk"], false);
    let (a, b) = tokio::join!(ask(&service, &reader), ask(&service, &reader));
    for stream in [a, b] {
        assert_eq!(stream.last().unwrap()["answer"], "A clue")
    }
    assert_eq!(mock.rotations.load(Ordering::SeqCst), 1);
    assert!(
        !service
            .status(&reader)
            .await
            .unwrap()
            .to_string()
            .contains("fixture-")
    );
    let sign_in = service
        .start(&reader, ProviderKind::DeviceOpenai)
        .await
        .unwrap();
    service.disconnect(&reader).await.unwrap();
    assert_eq!(
        service
            .poll(&reader, sign_in["sessionId"].as_str().unwrap(), None)
            .await
            .unwrap()["status"],
        "expired"
    );
    assert_eq!(service.status(&reader).await.unwrap()["source"], "none");
}

#[tokio::test]
async fn pending_slow_down_expiry_and_denial_do_not_connect() {
    let (_dir, service, reader, mock) = setup().await;
    for (i, (response, expected)) in [
        ("authorization_pending", "pending"),
        ("slow_down", "pending"),
        ("expired_token", "expired"),
        ("access_denied", "denied"),
    ]
    .iter()
    .enumerate()
    {
        *mock.reply.lock().unwrap() = response.to_string();
        let start = service
            .start(&reader, ProviderKind::DeviceOpenai)
            .await
            .unwrap();
        let id = start["sessionId"].as_str().unwrap();
        assert_eq!(
            service.poll(&reader, id, None).await.unwrap()["status"],
            *expected
        );
        let _ = service.poll(&reader, id, None).await.unwrap();
        assert_eq!(mock.polls.load(Ordering::SeqCst), i + 1);
        assert_eq!(service.status(&reader).await.unwrap()["source"], "none");
    }
}

#[tokio::test]
async fn browser_code_checks_state_and_proves_possession_before_messages() {
    let (_dir, service, reader, mock) = setup().await;
    let start = service
        .start(&reader, ProviderKind::DeviceAnthropic)
        .await
        .unwrap();
    assert!(
        service
            .poll(
                &reader,
                start["sessionId"].as_str().unwrap(),
                Some("test-return#wrong")
            )
            .await
            .is_err()
    );
    let start = service
        .start(&reader, ProviderKind::DeviceAnthropic)
        .await
        .unwrap();
    let url = url::Url::parse(start["verificationUrl"].as_str().unwrap()).unwrap();
    let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(params["code_challenge_method"], "S256");
    *mock.browser_challenge.lock().unwrap() = params["code_challenge"].to_string();
    let id = start["sessionId"].as_str().unwrap();
    assert_eq!(
        service.poll(&reader, id, None).await.unwrap()["status"],
        "pending"
    );
    let result = service
        .poll(
            &reader,
            id,
            Some(&format!("test-return#{}", params["state"])),
        )
        .await
        .unwrap();
    assert_eq!(result["status"], "approved");
    assert_eq!(
        ask(&service, &reader).await.last().unwrap()["answer"],
        "A clue"
    );
    service.disconnect(&reader).await.unwrap();
    assert_eq!(service.status(&reader).await.unwrap()["canAsk"], false);
}
