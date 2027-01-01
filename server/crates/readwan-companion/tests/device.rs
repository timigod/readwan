use axum::{
    Json, Router,
    extract::State,
    http::HeaderMap,
    routing::{get, post},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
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
    message_efforts: Mutex<Vec<Value>>,
    polls: AtomicUsize,
    rotations: AtomicUsize,
    browser_challenge: Mutex<String>,
    origin: std::sync::OnceLock<String>,
    refreshing: tokio::sync::Notify,
    resume: tokio::sync::Notify,
}

fn jwt(payload: Value) -> String {
    format!(
        "test.{}.fixture",
        URL_SAFE_NO_PAD.encode(payload.to_string())
    )
}

fn note() -> String {
    json!({"answer":"A clue","nextScope":"through_here","citations":[],"suggestions":[],"notSettledSoFar":false}).to_string()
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
            if let Ok(refresh)=serde_json::from_str::<Value>(&body) {
                assert!(refresh["grant_type"]=="refresh_token" && refresh["refresh_token"]=="fixture-rotation");
                s.rotations.fetch_add(1,Ordering::SeqCst);
                Json(json!({"access_token":"fixture-new","refresh_token":"fixture-next","expires_in":3600}))
            }else{
                let form:std::collections::HashMap<_,_>=url::form_urlencoded::parse(body.as_bytes()).collect();
                assert!(form["code"]=="test-authorized" && form["code_verifier"]=="test-verifier");
                let expires=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()+302;
                Json(json!({"access_token":jwt(json!({"exp":expires})),"refresh_token":"fixture-rotation",
                    "id_token":jwt(json!({"https://api.openai.com/auth":{"chatgpt_account_id":"test-account"}}))}))
            }
        }))
        .route("/pkce/token",post(|State(s):State<Arc<Server>>,Json(body):Json<Value>|async move{
            if body["grant_type"]=="refresh_token" {
                assert!(body["refresh_token"]=="fixture-refresh");
                assert!(body["scope"].as_str().unwrap().contains("user:inference"));
                s.rotations.fetch_add(1, Ordering::SeqCst);
                s.refreshing.notify_one();
                s.resume.notified().await;
                return Json(json!({"access_token":"fixture-updated","refresh_token":"fixture-rotated","expires_in":3600,"scope":"user:inference user:profile"}));
            }
            let code=body["code_verifier"].as_str().unwrap();
            assert!(URL_SAFE_NO_PAD.encode(Sha256::digest(code.as_bytes()))==*s.browser_challenge.lock().unwrap());
            assert!(body["code"]=="test-return" && body["client_id"].is_string());
            Json(json!({"access_token":"fixture-browser","refresh_token":"fixture-refresh","expires_in":301,"scope":"user:inference user:profile"}))
        }))
        .route("/profile",get(|headers:HeaderMap|async move {
            assert!(headers["authorization"]=="Bearer fixture-browser" || headers["authorization"]=="Bearer fixture-updated");
            Json(json!({"account":{"uuid":"test-account"},"organization":{"uuid":"test-org"}}))
        }))
        .route("/token",post(|State(s):State<Arc<Server>>,body:String|async move {
            let form:std::collections::HashMap<_,_>=url::form_urlencoded::parse(body.as_bytes()).collect();
            if form["grant_type"]=="refresh_token" {
                assert!(form["refresh_token"]=="fixture-google-refresh");
                s.rotations.fetch_add(1,Ordering::SeqCst);
                Json(json!({"access_token":"fixture-google-new","refresh_token":"fixture-google-next","expires_in":3600}))
            } else {
                assert!(form["code"]=="test-google" && form["redirect_uri"]=="https://antigravity.google/oauth-callback");
                assert!(URL_SAFE_NO_PAD.encode(Sha256::digest(form["code_verifier"].as_bytes()))==*s.browser_challenge.lock().unwrap());
                Json(json!({"access_token":"fixture-google","refresh_token":"fixture-google-refresh","expires_in":30}))
            }
        }))
        .route("/v1internal:loadCodeAssist",post(|headers:HeaderMap|async move {
            assert!(headers["authorization"]=="Bearer fixture-google");
            Json(json!({"currentTier":{"id":"test"},"cloudaicompanionProject":"test-project"}))
        }))
        .route("/v1internal:fetchAvailableModels",post(|headers:HeaderMap,Json(input):Json<Value>|async move {
            assert!(headers["authorization"]=="Bearer fixture-google-new" && input["project"]=="test-project");
            Json(json!({"models":{"unrelated":{},"gemini-hidden":{"hidden":true},"gemini-3-flash":{"displayName":"Test model","supportsVision":true,"thinkingLevels":["LOW","MEDIUM","HIGH"]}}}))
        }))
        .route("/v1internal:streamGenerateContent",post(|headers:HeaderMap,Json(body):Json<Value>|async move {
            assert!(headers["authorization"]=="Bearer fixture-google-new" && !headers.contains_key("x-goog-api-key"));
            assert_eq!(body["project"],"test-project");
            assert_eq!(body["model"],"gemini-3-flash");
            let request=&body["request"];
            assert!(request["systemInstruction"].to_string().contains("READER CURRENT PLACE"));
            assert!(!request.to_string().contains("future-plot"));
            assert_eq!(request["generationConfig"]["thinkingConfig"]["thinkingLevel"],"MEDIUM");
            assert_eq!(request["contents"].as_array().unwrap().last().unwrap()["parts"][1]["inlineData"]["mimeType"],"image/png");
            assert_eq!(request["generationConfig"]["responseMimeType"],"application/json");
            assert_eq!(request["tools"],json!([{"google_search":{}}]));
            let data=json!({"response":{"candidates":[{"content":{"parts":[{"thought":true,"text":"private"},{"text":note()}]}}]}});
            format!("data: {data}\n\ndata: {}\n\n",json!({"response":{"candidates":[{"finishReason":"STOP"}]}}))
        }))
        .route("/v1/models",get(|headers:HeaderMap|async move {
            assert!(headers.contains_key("authorization"));
            Json(json!({"models":[{"slug":"test-model","input_modalities":["image","text"],"supported_reasoning_levels":["low","medium","high","xhigh"]}]}))
        }))
        .route("/v1/responses",post(|headers:HeaderMap,Json(body):Json<Value>|async move{
            assert!(headers["authorization"]=="Bearer fixture-new" && headers["chatgpt-account-id"]=="test-account");
            if body["text"]["format"]["name"]=="candidate_pick" {
                assert_eq!(body["text"]["format"]["schema"]["properties"]["pick"]["enum"],json!(["c01","none"]));
                assert_eq!(body["text"]["format"]["schema"]["additionalProperties"],false);
                assert!(body["tools"].is_null()&&body["prompt_cache_key"].is_null());
                assert_eq!(body["input"].as_array().unwrap().len(),1);
                let data=json!({"type":"response.output_text.delta","delta":r#"{"pick":"c01"}"#});
                return format!("data: {data}\n\ndata: {}\n\n",json!({"type":"response.completed"}));
            }
            assert_eq!(body["input"].as_array().unwrap().last().unwrap()["content"][1]["type"],"input_image");
            assert!(!body.to_string().contains("future-plot"));
            assert_eq!(body["reasoning"]["effort"],"medium");
            assert_eq!(body["store"],false);
            assert_eq!(body["text"]["format"]["strict"],true);
            assert_eq!(body["tools"],json!([{"type":"web_search"}]));
            assert_eq!(body["prompt_cache_key"],"hash");
            let data=json!({"type":"response.output_text.delta","delta":note()});
            format!("data: {data}\n\ndata: {}\n\n",json!({"type":"response.completed"}))
        }))
        .route("/v1/messages",post(|State(s):State<Arc<Server>>,headers:HeaderMap,Json(body):Json<Value>|async move{
            assert!(headers["authorization"]=="Bearer fixture-updated" && !headers.contains_key("x-api-key"));
            assert_eq!(body["stream"],true);
            assert_eq!(body["tools"],json!([{"type":"web_search_20250305","name":"web_search","max_uses":4}]));
            assert!(headers["anthropic-beta"].to_str().unwrap().contains("oauth-"));
            assert_eq!(body["messages"].as_array().unwrap().last().unwrap()["content"][1]["source"]["media_type"],"image/png");
            assert!(body["metadata"]["user_id"].is_string());
            assert!(body["system"].to_string().contains("READER CURRENT PLACE"));
            assert!(!body.to_string().contains("future-plot"));
            s.message_efforts.lock().unwrap().push(body["output_config"]["effort"].clone());
            assert_eq!(body["messages"][0]["content"][0]["cache_control"]["type"],"ephemeral");
            assert_eq!(body["output_config"]["format"]["type"],"json_schema");
            let data=json!({"type":"content_block_delta","delta":{"type":"text_delta","text":note()}});
            let stop=json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}});
            format!("data: {data}\n\ndata: {stop}\n\ndata: {}\n\n",json!({"type":"message_stop"}))
        })).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    state.origin.set(root.clone()).unwrap();
    (endpoints(root), state)
}

fn endpoints(root: String) -> Endpoints {
    Endpoints {
        device_origin: root.clone(),
        responses_base: format!("{root}/v1"),
        authorize_url: format!("{root}/authorize"),
        token_url: format!("{root}/pkce/token"),
        redirect_uri: format!("{root}/callback"),
        messages_base: format!("{root}/v1"),
        pkce_client_id: None,
        profile_url: format!("{root}/profile"),
        google_base: root,
    }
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
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(2, 2)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let image = format!(
        "data:image/png;base64,{}",
        STANDARD.encode(png.into_inner())
    );
    let input = json!({"threadId":"id","editionId":"edition","editionHash":"hash","format":"epub","direction":"ltr",
        "task":"explain","horizonFraction":0.2,"horizonLabel":"Chapter 1","focus":{"kind":"word","text":"riddle","imageDataUrl":image},
        "before":[],"later":["future-plot"],"history":[],"question":"What does it mean?"});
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
    assert_eq!(
        service.poll(&reader, id, None).await.unwrap()["status"],
        "pending"
    );
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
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
    tokio::time::sleep(std::time::Duration::from_millis(2100)).await;
    let (a, b) = tokio::join!(ask(&service, &reader), ask(&service, &reader));
    for stream in [a, b] {
        assert_eq!(stream.last().unwrap()["answer"], "A clue")
    }
    assert_eq!(mock.rotations.load(Ordering::SeqCst), 1);
    assert_eq!(
        service.status(&reader).await.unwrap()["webSearchAvailable"],
        true
    );
    assert_eq!(
        service.status(&other).await.unwrap()["webSearchAvailable"],
        false
    );
    assert!(service.pick_scope(&other).await.is_err());
    let mut input:readwan_companion::pick::Input=serde_json::from_value(json!({
        "target":{"title":["tide"],"aliases":[],"creators":[],"medium":"comic","language":"en","span":{"kind":"volume","start":1,"end":1}},
        "candidates":[{"id":"c01","title":["tide"],"attribution":["juniper"],"qualifiers":["v01"],"formats":["cbz"],"bytes":2048}]
    })).unwrap();
    input.scope = service.pick_scope(&reader).await.unwrap();
    assert_eq!(
        service.pick_candidate(&reader, input).await.unwrap(),
        r#"{"pick":"c01"}"#
    );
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
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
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
    let (dir, service, reader, mock) = setup().await;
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
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    // Closing the original answer must not lose a single-use refresh token.
    let abandoned = {
        let service = service.clone();
        let reader = reader.clone();
        tokio::spawn(async move { ask(&service, &reader).await })
    };
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        mock.refreshing.notified(),
    )
    .await
    .unwrap();
    abandoned.abort();
    assert!(abandoned.await.unwrap_err().is_cancelled());
    mock.resume.notify_one();
    let (first, second) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        tokio::join!(ask(&service, &reader), ask(&service, &reader))
    })
    .await
    .unwrap();
    for events in [first, second] {
        assert_eq!(events.last().unwrap()["answer"], "A clue");
    }
    assert_eq!(mock.rotations.load(Ordering::SeqCst), 1);
    assert_eq!(*mock.message_efforts.lock().unwrap(), [json!("medium"), json!("medium")]);
    let mut service = service;
    for level in ["xhigh", "none", "short", "long", "Native.v2"] {
        let choice = json!({"audience":"personal", "modelId":"test-model", "thinkingDepth":level});
        service.choose(&reader, serde_json::from_value(choice).unwrap()).await.unwrap();
        drop(service);
        service = Companion::open(dir.path(), Presets {
            endpoints: endpoints(mock.origin.get().unwrap().clone()),
            ..Default::default()
        }).await.unwrap();
        let status = service.status(&reader).await.unwrap();
        assert_eq!(status["personal"]["thinkingDepth"], level);
        assert_eq!(status["personal"]["thinkingControl"], "levels");
        assert_eq!(ask(&service, &reader).await.last().unwrap()["answer"], "A clue");
        assert_eq!(mock.message_efforts.lock().unwrap().last().unwrap(), level);
    }
    service.disconnect(&reader).await.unwrap();
    assert_eq!(service.status(&reader).await.unwrap()["canAsk"], false);
}

#[tokio::test]
async fn google_consent_is_bound_to_one_reader_and_revoked_with_the_account() {
    let (dir, service, owner, mock) = setup().await;
    let reader = Reader {
        id: "other".into(),
        owner: false,
        epoch: 1,
    };
    let start = service
        .start(&reader, ProviderKind::DeviceGoogle)
        .await
        .unwrap();
    let id = start["sessionId"].as_str().unwrap();
    let bad = "https://antigravity.google/oauth-callback?code=test-google&state=wrong";
    assert!(service.poll(&reader, id, Some(bad)).await.is_err());
    assert_eq!(
        service.poll(&reader, id, None).await.unwrap()["status"],
        "expired"
    );
    let start = service
        .start(&reader, ProviderKind::DeviceGoogle)
        .await
        .unwrap();
    let url = url::Url::parse(start["verificationUrl"].as_str().unwrap()).unwrap();
    assert_eq!(url.host_str(), Some("accounts.google.com"));
    let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(params["code_challenge_method"], "S256");
    assert_eq!(params["access_type"], "offline");
    *mock.browser_challenge.lock().unwrap() = params["code_challenge"].to_string();
    let id = start["sessionId"].as_str().unwrap();
    let code = format!(
        "{}?code=test-google&state={}",
        params["redirect_uri"], params["state"]
    );
    assert_eq!(
        service.poll(&owner, id, Some(&code)).await.unwrap()["status"],
        "expired"
    );
    assert_eq!(
        service.poll(&reader, id, None).await.unwrap()["status"],
        "pending"
    );
    let approved = service.poll(&reader, id, Some(&code)).await.unwrap();
    assert_eq!(approved["status"], "approved");
    assert_eq!(approved["models"].as_array().unwrap().len(), 1);
    assert_eq!(approved["models"][0]["supportsVision"], true);
    assert!(!approved.to_string().contains("fixture"));
    assert_eq!(
        service.poll(&reader, id, Some(&code)).await.unwrap()["status"],
        "expired"
    );
    drop(service);
    let service = Companion::open(
        dir.path(),
        Presets {
            endpoints: endpoints(mock.origin.get().unwrap().clone()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let events = ask(&service, &reader).await;
    assert_eq!(events.last().unwrap()["answer"], "A clue");
    assert!(!json!(events).to_string().contains("private"));
    assert_eq!(mock.rotations.load(Ordering::SeqCst), 1);
    let db = SqlitePoolOptions::new()
        .connect_with(SqliteConnectOptions::new().filename(dir.path().join("auth.db")))
        .await
        .unwrap();
    let bytes: Vec<u8> = sqlx::query_scalar(
        "SELECT secret_ciphertext_or_blob FROM companion_connections WHERE account_id='other'",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("fixture"));
    for kind in ["device_openai", "device_anthropic", "device_google"] {
        assert!(
            sqlx::query("UPDATE companion_connections SET provider_kind=?,audience='friends'")
                .bind(kind)
                .execute(&db)
                .await
                .is_err()
        );
        assert!(sqlx::query("INSERT INTO companion_connections SELECT 'invalid',account_id,'friends',?,base_url,secret_ciphertext_or_blob,NULL,NULL,model_id,thinking_depth,supports_vision,supports_thinking_depth,catalog_json,managed,updated_at,preset_json,model_chosen,thinking_control,automatic_depth FROM companion_connections").bind(kind).execute(&db).await.is_err());
    }
    let pending = service
        .start(&reader, ProviderKind::DeviceGoogle)
        .await
        .unwrap();
    let mut tx = db.begin().await.unwrap();
    sqlx::query("UPDATE accounts SET revoked_at=2 WHERE id='other'")
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM companion_connections")
            .fetch_one(&mut *tx)
            .await
            .unwrap(),
        0
    );
    tx.commit().await.unwrap();
    assert!(service.status(&reader).await.is_err());
    assert!(matches!(
        service
            .poll(
                &reader,
                pending["sessionId"].as_str().unwrap(),
                Some("test-google")
            )
            .await,
        Err(readwan_companion::Error::Forbidden)
    ));
    assert!(
        service
            .start(&reader, ProviderKind::DeviceGoogle)
            .await
            .is_err()
    );
}
