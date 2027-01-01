use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::Query,
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use readwan_acquire::{
    Store, SystemClock,
    db::NewWork,
    rules::containment::Span,
    source_provider,
    state::{Admission, Move, NewIntent},
    types::{FormatFamily, State},
};
use readwan_auth::{Protocol, Role, Scope};
use serde_json::{Value, json};
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};

use crate::{alerts, common::*, fixtures};

const REQUESTS: &str = "/api/acquire/requests";
const FOLLOWS: &str = "/api/acquire/follows";
const WORK: &str = "/api/discover/work/mangaupdates/7";
const KEY: &str = "fixture-private-key";
const OPAQUE: &str = "private-transfer-reference";

async fn listen(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    base
}

fn write_settings(dir: &Path, config: Value) -> String {
    let path = dir.join("settings.json");
    fs::write(dir.join("key"), KEY).unwrap();
    let mut config = config;
    config["local_catalogue"] = json!(true);
    if !config["mangaupdates_url"].is_null() && config["anilist_url"].is_null() {
        config["anilist_url"] = config["mangaupdates_url"].clone();
    }
    fs::write(&path, config.to_string()).unwrap();
    path.to_str().unwrap().to_owned()
}

fn safe(reply: &Value) {
    let text = reply.to_string().to_lowercase();
    for word in [
        KEY,
        OPAQUE,
        "127.0.0.1",
        "newznab",
        "indexer",
        "sabnzbd",
        "torbox",
        "sqlite",
        "quarantined",
        "failed_retryable",
        "needs_manual",
        "transfer_ref",
        "\"note\"",
        "acquire.db",
    ] {
        assert!(!text.contains(word), "unexpected field or value: {word}");
    }
}

async fn store(dir: &Path) -> Store {
    Store::open(&dir.join("data/acquire.db"), Arc::new(SystemClock::default())).await.unwrap()
}

async fn database(app: &Instance) -> SqlitePool {
    SqlitePool::connect_with(SqliteConnectOptions::new().filename(app.dir.path().join("data/acquire.db")))
        .await
        .unwrap()
}

async fn wait_for(app: &Instance, who: &[(&str, &str)], stage: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let list = app.json(REQUESTS, who).await;
            safe(&list);
            if let Some(item) = list["requests"].as_array().unwrap().iter().find(|i| i["stage"] == stage) {
                return item.clone();
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("never reached {stage}"))
}

fn series() -> Value {
    json!({
        "series_id": 7, "title": "Harbour", "type": "Manga", "authors": [{"name": "Ada"}],
        "year": "2021", "status": "3 Volumes (Ongoing)", "description": "At sea.",
        "image": {"url":{"original":"https://images.example/book.jpg"}}
    })
}

fn metadata() -> Router {
    Router::new()
        .route("/series/search", post(|| async { Json(json!({"results":[{"record":series()}]})) }))
        .route("/series/7", get(|| async { Json(series()) }))
        .route("/series/42", get(|| async { (StatusCode::FORBIDDEN, KEY) }))
        .route("/search.json", get(|| async { Json(json!({"docs":[{
            "key":"/works/OL1W","title":"Island","author_name":["Ada"],"cover_i":22,
        }]})) }))
        .route("/works/OL1W.json", get(|| async { Json(json!({"type":{"key":"/type/work"},"title":"Island"})) }))
        .route("/works/OL1W/editions.json", get(|| async { Json(json!({"entries":[{
            "key":"/books/OL2M","title":"Island","languages":[{"key":"/languages/eng"}],"isbn_13":["1234567890123"]
        }]})) }))
}

#[tokio::test]
async fn disabled_routes_are_absent_and_bad_settings_do_not_echo_input() {
    let app = Instance::local(&["--acquire-enabled=false", "--acquire-config", "absent"]).await;
    assert!(!app.dir.path().join("data/acquire.db").exists());
    for path in [REQUESTS, FOLLOWS, "/api/discover?q=x", WORK] {
        assert_eq!(app.get(path, &[]).await.status, StatusCode::NOT_FOUND);
    }
    let config = write_settings(app.dir.path(), json!({"indexers":[{"url":"https://example.org", "key": KEY}]}));
    let invalid = settings(app.dir.path(), &["--acquire-config", &config]);
    let error = readwan_server::Server::open(&invalid, LOCAL).await.err().unwrap();
    assert!(!error.to_string().contains(KEY));
}

#[tokio::test]
async fn unopened_apple_comic_volume_recognizes_a_local_copy() {
    let base = listen(Router::new().route("/search", get(|| async {
        Json(json!({"results":[{
            "kind":"ebook", "trackId":11, "trackName":"Absolute Superman Vol. 2",
            "artistName":"Jason Aaron", "genreIds":["9026"]
        }]}))
    }))).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({"apple_books_url":base, "gcd_url":base, "open_library_url":base, "mangaupdates_url":base}),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let url = "/api/discover?q=Absolute+Superman&format=comic";
    let before = app.json(url, &[]).await;
    assert_eq!(before["works"][0]["alreadyOwned"], false, "{before}");
    let info = "<ComicInfo><Title>Absolute Superman Vol 2</Title><Series>Absolute Superman</Series><Writer>Jason Aaron</Writer></ComicInfo>";
    app.add("Comics/Absolute Superman Vol 2.cbz", &fixtures::comic(1, 42, Some(info))).await;
    let after = app.json(url, &[]).await;
    let card = &after["works"][0];
    assert_eq!(card["provider"], "apple_books", "{after}");
    assert_eq!(card["unitKind"], "volume");
    assert_eq!(card["alreadyOwned"], true, "{after}");
}

#[tokio::test]
async fn discovery_credits_ownership_and_edition_requests() {
    let base = listen(metadata()).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.toml");
    fs::write(&path, format!("local_catalogue = true\nopen_library_url = '{base}'\nmangaupdates_url = '{base}'"))
        .unwrap();
    let app = Instance::new(dir, &["--acquire-config", path.to_str().unwrap()]).await;
    let caps = app.json("/api/capabilities", &[]).await;
    assert_eq!(caps["discoverEnabled"], true);
    assert_eq!(caps["acquireEnabled"], false);
    assert!(caps["acquireMessage"].is_string());
    safe(&caps);
    let result = app.json("/api/discover?q=Island&format=book", &[]).await;
    let item = &result["works"][0];
    assert_eq!(item["title"], "Island");
    assert_eq!(item["creators"], json!(["Ada"]));
    assert_eq!(item["attributionUrl"], "https://openlibrary.org/works/OL1W");
    assert_eq!(item["alreadyOwned"], false);
    assert_eq!(item["coverUrl"], format!("/api/discover/cover/{}", item["workKey"].as_str().unwrap()));
    let details = app.json("/api/discover/work/open_library/OL1W", &[]).await;
    let edition = &details["editions"][0];
    assert_eq!(edition["language"], "en");
    assert_eq!(edition["attributionUrl"], "https://openlibrary.org/books/OL2M");
    let create = json!({"workId": details["workId"], "editionId": edition["editionId"]});
    let request = app.send("POST", REQUESTS, &[], Some(create)).await;
    assert_eq!(request.status, StatusCode::CREATED);
    assert_eq!(request.json()["stage"], "Looking for a copy");
    let updated = app.json("/api/discover/work/open_library/OL1W", &[]).await;
    assert_eq!(updated["editions"][0]["onTheWay"], true);
    assert_eq!(updated["editions"][0]["editionId"], edition["editionId"]);
    assert_eq!(updated["onTheWay"], true);
    let failed = app.get("/api/discover/work/mangaupdates/42", &[]).await;
    assert_eq!(failed.status, StatusCode::BAD_GATEWAY);
    safe(&failed.json());
    let previous = app.json(WORK, &[]).await;
    let book = fixtures::comic(
        1,
        51,
        Some("<ComicInfo><Series>Harbour</Series><Number>2</Number><Writer>Ada</Writer></ComicInfo>"),
    );
    app.add("Harbour v2.cbz", &book).await;
    let second = json!({"workId":previous["workId"],"number":2});
    assert_eq!(app.send("POST", REQUESTS, &[], Some(second)).await.status, StatusCode::CONFLICT);
    let found = app.json("/api/discover?q=Harbour&format=manga", &[]).await;
    assert_eq!(found["works"][0]["alreadyOwned"], true);
    let owned = app.json(WORK, &[]).await;
    assert_eq!(owned["alreadyOwned"], true);
    assert!(
        owned["editions"].as_array().unwrap().iter().any(|e| e["span"]["start"] == 2. && e["alreadyOwned"] == true)
    );
    let path = app.library().join("Harbour v2.cbz");
    let away = app.dir.path().join("away.cbz");
    fs::rename(&path, &away).unwrap();
    app.server.app.scan_library().await.unwrap();
    assert_eq!(app.json(WORK, &[]).await["alreadyOwned"], false);
    fs::rename(&away, &path).unwrap();
    app.server.app.scan_library().await.unwrap();
    assert_eq!(app.json(WORK, &[]).await["alreadyOwned"], true);
}

#[tokio::test]
async fn a_request_after_manual_import_links_only_a_credited_publisher() {
    use readwan_acquire::{db::NewEdition, types::{EditionKind, UnitKind}};
    let base = listen(metadata()).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(dir.path(), json!({"mangaupdates_url":base}));
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let previous = app.json(WORK, &[]).await;
    let id = previous["workId"].as_str().unwrap();
    let db = store(app.dir.path()).await;
    let span = |n| Span::one(UnitKind::Volume, n).unwrap();
    let edition = NewEdition {
        publisher: Some("New Press".into()),
        ..NewEdition::new(EditionKind::Volume, span(2.))
    };
    db.add_edition(id, &edition).await.unwrap();
    for (n, prefix) in [(1, "Other"), (2, "New.Press"), (3, "New Press")] {
        let info = format!(
            "<ComicInfo><Title>{prefix}-Harbour v0{n}</Title><Series>Harbour</Series><Writer>Ada</Writer></ComicInfo>"
        );
        app.add(&format!("copy{n}.cbz"), &fixtures::comic(1, 51, Some(&info))).await;
        if n == 1 {
            continue;
        }
        let mut ask = json!({"workId":id,"number":n});
        if n == 3 {
            ask["workKey"] = previous["workKey"].clone();
        }
        let response = app.send("POST", REQUESTS, &[], Some(ask)).await;
        assert_eq!(response.status, StatusCode::CONFLICT);
        assert!(db.held(id).await.unwrap().contains(&span(f64::from(n))));
    }
    assert!(!db.held(id).await.unwrap().contains(&span(1.)));
}

#[tokio::test]
async fn only_people_can_request_and_only_managers_can_review() {
    let app = Instance::friends(&["--acquire-enabled", "--friend-active-cap", "1"]).await;
    let owner = app.owner().await;
    let friend = app.friend(&owner, "Ada").await;
    let other = app.friend(&owner, "Lee").await;
    let admin = app.friend(&owner, "Jo").await;
    app.server.auth.set_role(&app.identity(&owner).await, &admin.id, Role::Admin).await.unwrap();
    let db = store(app.dir.path()).await;
    let book = db.add_work(&NewWork::new(FormatFamily::Manga, "Harbour")).await.unwrap();
    let want = |n| json!({"workId":book.id,"number":n});
    assert_eq!(app.get(REQUESTS, &[]).await.status, StatusCode::UNAUTHORIZED);
    for protocol in [Protocol::Opds, Protocol::Koreader, Protocol::Kobo, Protocol::Api] {
        let scopes = if protocol == Protocol::Koreader { vec![Scope::Progress] } else { vec![Scope::Browse] };
        let grant = app.grant(&owner, protocol, &scopes, &["manga"]).await;
        for (method, path) in [
            ("GET", "/api/discover?q=x"),
            ("GET", WORK),
            ("GET", REQUESTS),
            ("POST", REQUESTS),
            ("GET", FOLLOWS),
            ("POST", FOLLOWS),
            ("PATCH", "/api/acquire/follows/x"),
            ("DELETE", "/api/acquire/follows/x"),
            ("DELETE", "/api/acquire/requests/x"),
            ("POST", "/api/acquire/requests/x/approve"),
            ("POST", "/api/acquire/requests/x/decline"),
            ("POST", "/api/acquire/requests/x/retry"),
        ] {
            let reply = app.send(method, path, &grant.who(), Some(want(1))).await;
            assert_eq!(reply.status, StatusCode::FORBIDDEN, "{protocol:?} {method} {path}");
        }
    }
    let ask = async |member: &Member, n| app.send("POST", REQUESTS, &member.who(), Some(want(n))).await;
    let pending = ask(&friend, 1).await.json();
    assert_eq!(pending["stage"], "Requested");
    assert!(pending.get("accountId").is_none());
    let url = format!("{REQUESTS}/{}", pending["id"].as_str().unwrap());
    assert_eq!(ask(&friend, 2).await.status, StatusCode::CONFLICT);
    assert_eq!(app.json(REQUESTS, &other.who()).await["requests"], json!([]));
    assert_eq!(ask(&other, 1).await.status, StatusCode::CONFLICT);
    assert_eq!(app.send("DELETE", &url, &other.who(), None).await.status, StatusCode::FORBIDDEN);
    for action in ["approve", "decline", "retry"] {
        assert_eq!(
            app.send("POST", &format!("{url}/{action}"), &friend.who(), None).await.status,
            StatusCode::FORBIDDEN
        );
    }
    let review = app.json(REQUESTS, &admin.who()).await;
    assert_eq!(review["requests"][0]["canApprove"], true);
    assert_eq!(review["requests"][0]["accountId"], friend.id);
    assert_eq!(app.send("POST", &format!("{url}/decline"), &admin.who(), None).await.json()["stage"], "Cancelled");
    let next = ask(&friend, 2).await.json();
    let url = format!("{REQUESTS}/{}", next["id"].as_str().unwrap());
    assert_eq!(app.send("DELETE", &url, &friend.who(), None).await.json()["stage"], "Cancelled");
    assert_eq!(ask(&friend, 3).await.status, StatusCode::CREATED);
    for (who, n) in [(&owner, 4), (&admin, 5), (&admin, 6)] {
        assert_eq!(ask(who, n).await.json()["stage"], "Looking for a copy");
    }
    let tasks = app.server.start_background();
    let failed = wait_for(&app, &admin.who(), "Needs attention").await;
    assert_eq!(failed["canRetry"], true);
    let id = failed["id"].as_str().unwrap();
    let db2 = database(&app).await;
    sqlx::query("UPDATE acquisition_intents SET note=? WHERE id=?").bind(KEY).bind(id).execute(&db2).await.unwrap();
    safe(&app.json(REQUESTS, &owner.who()).await);
    assert_eq!(
        app.send("POST", &format!("{REQUESTS}/{id}/retry"), &admin.who(), None).await.status,
        StatusCode::ACCEPTED
    );
    tokio::time::timeout(Duration::from_secs(10), async {
        while db.jobs_of(id).await.unwrap().len() < 2 {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(app.send("DELETE", &format!("{REQUESTS}/{id}"), &owner.who(), None).await.status, StatusCode::OK);
    for task in tasks {
        task.abort();
    }
}

fn signed(headers: &HeaderMap, body: &[u8]) {
    let timestamp = headers["x-readwan-timestamp"].to_str().unwrap().parse().unwrap();
    let signature = headers["x-readwan-signature-256"].to_str().unwrap();
    assert!(source_provider::verify(KEY.as_bytes(), timestamp, body, signature));
}

async fn source() -> String {
    let search = |headers: HeaderMap, body: Bytes| async move {
        signed(&headers, &body);
        let query: Value = serde_json::from_slice(&body).unwrap();
        let n = query["edition"]["start"].as_f64().unwrap() as u32;
        Json(json!([{"id":format!("v{n}"), "name":format!("Harbour v{n:02}"), "token":format!("{OPAQUE}{n}"),
            "format_hint":"cbz", "quality_hints":["digital"]}]))
    };
    let fetch = |headers: HeaderMap, body: Bytes| async move {
        signed(&headers, &body);
        let query: Value = serde_json::from_slice(&body).unwrap();
        let n: u8 = query["token"].as_str().unwrap().strip_prefix(OPAQUE).unwrap().parse().unwrap();
        fixtures::comic(1, n, None)
    };
    listen(metadata().route("/v1/search", post(search)).route("/v1/fetch", post(fetch))).await
}

async fn progress(app: &Instance, reader: &Member, edition: &Value, fraction: f64) {
    let op = json!({ "ops": [{
        "opId": format!("at-{fraction}"), "editionId": edition, "type": "progress",
        "op": {"epoch":1, "kind":"passive", "locator":{"fraction":fraction,"canonical":"p:1"}}
    }] });
    let reply = app.send("POST", "/api/sync/ops", &reader.who(), Some(op)).await;
    assert_eq!(reply.json()["results"][0]["status"], "applied");
}

#[tokio::test]
async fn signed_transfer_progress_prefetch_and_push_are_scoped_to_the_reader() {
    let base = source().await;
    let config = tempfile::tempdir().unwrap();
    let path = write_settings(
        config.path(),
        json!({
            "mangaupdates_url":base, "source_providers":[{"id":"source", "url":base, "key_file":"key"}],
        }),
    );
    let (app, phones) =
        alerts::instance(&["--vapid-public-key", "auto", "--acquire-config", &path, "--friend-active-cap", "1"]).await;
    let owner = app.owner().await;
    let friend = app.friend(&owner, "Ada").await;
    let other = app.friend(&owner, "Lee").await;
    phones.turn_on(&app, &friend, "ada", "mine").await;
    let found = app.json("/api/discover?q=Harbour&format=manga", &friend.who()).await;
    assert_eq!(found["works"][0]["formatFamily"], "manga");
    assert_eq!(found["works"][0]["attributionUrl"], "https://www.mangaupdates.com/series/7");
    let detail = app.json(WORK, &friend.who()).await;
    assert_eq!(detail["credits"], json!([]));
    assert_eq!(detail["editions"].as_array().unwrap().len(), 3);
    assert_eq!(detail["description"], "At sea.");
    let work = &detail["workId"];
    let follow = app.send("POST", FOLLOWS, &friend.who(), Some(json!({"workId":work}))).await.json();
    assert_eq!(follow["policy"], "pilot_rolling");
    assert_eq!(follow["prefetchThresholdFraction"], 0.6);
    let url = format!("{FOLLOWS}/{}", follow["id"].as_str().unwrap());
    let patch = async |input| app.send("PATCH", &url, &friend.who(), Some(input)).await.json();
    assert_eq!(patch(json!({"paused":true,"upgradeChaptersToVolumes":true})).await["paused"], true);
    assert_eq!(app.send("DELETE", &url, &other.who(), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(app.json(FOLLOWS, &other.who()).await["follows"], json!([]));
    assert_eq!(app.json(WORK, &other.who()).await["follow"], Value::Null);
    assert_eq!(patch(json!({"paused":false})).await["upgradeChaptersToVolumes"], true);
    assert_eq!(app.json(WORK, &friend.who()).await["follow"]["paused"], false);
    let first = wait_for(&app, &friend.who(), "Requested").await;
    assert_eq!(first["span"]["start"], 1.);
    let db = database(&app).await;
    sqlx::raw_sql(
        "CREATE TABLE moves(stage TEXT);
                   CREATE TRIGGER watch AFTER UPDATE OF state ON acquisition_intents
                   BEGIN INSERT INTO moves VALUES(new.state); END;",
    )
    .execute(&db)
    .await
    .unwrap();
    let tasks = app.server.start_background();
    let approve = format!("{REQUESTS}/{}/approve", first["id"].as_str().unwrap());
    assert_eq!(app.send("POST", &approve, &owner.who(), None).await.status, StatusCode::OK);
    let ready = wait_for(&app, &friend.who(), "Ready to read").await;
    let moves: Vec<String> = sqlx::query_scalar("SELECT stage FROM moves ORDER BY rowid").fetch_all(&db).await.unwrap();
    assert_eq!(moves, ["approved", "searching", "queued", "downloading", "verifying", "imported"]);
    let edition = &ready["editionId"];
    let shelf = app.json("/api/library", &friend.who()).await;
    assert_eq!(shelf["items"][0]["editionId"], *edition);
    assert_eq!(shelf["items"][0]["creator"], "Ada");
    assert_eq!(shelf["items"][0]["title"], "Harbour Volume 1");
    assert_eq!(shelf["items"][0]["series"], "Harbour");
    let engine = store(app.dir.path()).await;
    let owned = engine.editions(work.as_str().unwrap()).await.unwrap().remove(0);
    assert_eq!(owned.owned_library_edition_id.as_deref(), edition.as_str());
    assert!(engine.file_details(&owned.id).await.unwrap().unwrap().cover_png.is_some());
    assert_eq!(shelf["items"][0]["hasCover"], true);
    let (name, alert) = phones.next().await;
    assert_eq!(name, "ada");
    assert_eq!(alert["title"], "Harbour is ready to read");
    let ask = async || app.send("POST", REQUESTS, &friend.who(), Some(json!({"workId":work,"number":3}))).await;
    assert_eq!(ask().await.status, StatusCode::CONFLICT);
    progress(&app, &other, edition, 0.8).await;
    assert_eq!(ask().await.status, StatusCode::CONFLICT);
    progress(&app, &friend, edition, 0.59).await;
    assert_eq!(app.json(REQUESTS, &friend.who()).await["requests"].as_array().unwrap().len(), 1);
    let third = ask().await;
    assert_eq!(third.status, StatusCode::CREATED);
    let third = format!("{REQUESTS}/{}", third.json()["id"].as_str().unwrap());
    assert_eq!(app.send("DELETE", &third, &friend.who(), None).await.status, StatusCode::OK);
    progress(&app, &friend, edition, 0.6).await;
    let second = wait_for(&app, &friend.who(), "Requested").await;
    assert_eq!(second["span"]["start"], 2.);
    let details = app.json(WORK, &friend.who()).await;
    assert_eq!(details["alreadyOwned"], true);
    assert_eq!(details["onTheWay"], true);
    safe(&details);
    assert_eq!(app.send("DELETE", &url, &friend.who(), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(app.json(FOLLOWS, &friend.who()).await["follows"], json!([]));
    for task in tasks {
        task.abort();
    }
}

#[tokio::test]
async fn trusted_friends_prefetch_only_while_following() {
    let base = source().await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({
            "mangaupdates_url":base, "source_providers":[{"id":"source","url":base,"key_file":"key"}],
        }),
    );
    let app = Instance::new(dir, &["--mode", "friends", "--auto-approve-friends", "--acquire-config", &path]).await;
    let owner = app.owner().await;
    let friend = app.friend(&owner, "Ada").await;
    let tasks = app.server.start_background();
    let target = json!({"provider":"mangaupdates", "externalId":"7"});
    let follow = app.send("POST", FOLLOWS, &friend.who(), Some(target)).await.json();
    let ready = wait_for(&app, &friend.who(), "Ready to read").await;
    let url = format!("{FOLLOWS}/{}", follow["id"].as_str().unwrap());
    let shelf = app.json("/api/library?group=series", &friend.who()).await;
    let sheet = format!("/api/library/series/{}", shelf["stacks"][0]["seriesId"].as_str().unwrap());
    assert_eq!(app.json(&sheet, &friend.who()).await["follow"]["id"], follow["id"]);
    assert!(app.json(&sheet, &owner.who()).await["follow"].is_null());
    let pause = async |paused| app.send("PATCH", &url, &friend.who(), Some(json!({"paused":paused}))).await;
    assert_eq!(pause(true).await.status, StatusCode::OK);
    progress(&app, &friend, &ready["editionId"], 0.6).await;
    assert_eq!(app.json(REQUESTS, &friend.who()).await["requests"].as_array().unwrap().len(), 1);
    assert_eq!(pause(false).await.status, StatusCode::OK);
    progress(&app, &friend, &ready["editionId"], 0.65).await;
    tokio::time::timeout(Duration::from_secs(20), async {
        while app.json("/api/library", &friend.who()).await["total"] != 2 {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    for task in tasks {
        task.abort();
    }
}

#[tokio::test]
async fn restart_resumes_the_existing_transfer_and_recovers_interrupted_search_once() {
    let dir = tempfile::tempdir().unwrap();
    let spool = dir.path().join("completed");
    fs::create_dir(&spool).unwrap();
    let file = spool.join("Island.epub");
    fs::write(&file, fixtures::epub("Island", "en", "ltr")).unwrap();
    let submitted = Arc::new(AtomicUsize::new(0));
    let completed = Arc::new(AtomicBool::new(false));
    let (adds, done) = (submitted.clone(), completed.clone());
    let sab = move |Query(params): Query<HashMap<String, String>>| {
        let (adds, done, file) = (adds.clone(), done.clone(), file.clone());
        async move {
            assert_eq!(params["apikey"], KEY);
            Json(match params["mode"].as_str() {
                "queue" if !params.contains_key("nzo_ids") => json!({"queue":{"diskspace1":"5"}}),
                "addurl" => {
                    assert!(params["name"].contains(OPAQUE));
                    adds.fetch_add(1, Ordering::SeqCst);
                    json!({"status":true,"nzo_ids":["job1"]})
                }
                "queue" if !done.load(Ordering::SeqCst) => {
                    json!({"queue":{"slots":[{"nzo_id":"job1","status":"Downloading","mb":"8","mbleft":"6","bytespersec":1048576,"timeleft":"0:00:06"}]}})
                }
                "queue" => json!({"queue":{"slots":[]}}),
                "history" => {
                    json!({"history":{"slots":[{"nzo_id":"job1","status":"Completed","storage":file}]}})
                }
                _ => unreachable!(),
            })
        }
    };
    let feed = |Query(params): Query<HashMap<String, String>>| async move {
        assert_eq!(params["apikey"], KEY);
        format!(
            "<rss><channel><item><guid>one</guid><title>Island.epub</title><link>https://indexer.example/file?id={OPAQUE}</link></item></channel></rss>"
        )
    };
    let base = listen(Router::new().route("/feed", get(feed)).route("/api", get(sab))).await;
    let path = write_settings(
        dir.path(),
        json!({
            "indexers":[{"id":"local","url":format!("{base}/feed"),"key_file":"key"}],
            "sabnzbd":{"url":format!("{base}/api"),"key_file":"key","spool":"completed"},
        }),
    );
    let library = dir.path().join("books");
    let args = ["--acquire-config", &path, "--min-free-gib", "1", "--library-dir", library.to_str().unwrap()];
    let app = Instance::new(dir, &args).await;
    let db = store(app.dir.path()).await;
    let work = db.add_work(&NewWork::new(FormatFamily::Book, "Island")).await.unwrap();
    let requested = app.send("POST", REQUESTS, &[], Some(json!({"workId":work.id}))).await;
    assert_eq!(requested.status, StatusCode::CREATED);
    let tasks = app.server.start_background();
    let active = wait_for(&app, &[], "Downloading").await;
    let active_id = active["id"].as_str().unwrap();
    assert_eq!(active_id, requested.json()["id"]);
    // Both Queued and Downloading present as "Downloading"; wait until the transfer ticket is persisted.
    tokio::time::timeout(Duration::from_secs(30), async {
        while db.intent(active_id).await.unwrap().state != State::Downloading {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("never persisted Downloading state");
    let measured = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let row = app.json(REQUESTS, &[]).await["requests"][0].clone();
            if !row["percent"].is_null() {
                break row;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(measured["phase"], "downloading");
    assert_eq!(measured["percent"], 25);
    assert_eq!(measured["bytesDone"], 2 * 1048576);
    assert_eq!(measured["bytesTotal"], 8 * 1048576);
    assert_eq!(measured["rateBps"], 1048576);
    assert_eq!(measured["etaSeconds"], 6);
    assert_eq!(measured["stalled"], false);
    for task in tasks {
        task.abort();
        let _ = task.await;
    }
    assert_eq!(submitted.load(Ordering::SeqCst), 1);
    completed.store(true, Ordering::SeqCst);
    let interrupted = db.add_work(&NewWork::new(FormatFamily::Book, "North")).await.unwrap();
    let Admission::Created(i) = db
        .request(&NewIntent {
            work_id: &interrupted.id,
            account_id: "reader",
            follow_id: None,
            span: Span::BOOK,
            approved: true,
            cap: None,
        })
        .await
        .unwrap()
    else {
        panic!()
    };
    let searching = db.transition(&i.id, i.generation, &Move::to(State::Searching)).await.unwrap();
    let Instance { server, web, dir, .. } = app;
    drop((server, web));
    let app = Instance::new(dir, &args).await;
    let recovered = db.intent(&i.id).await.unwrap();
    assert_eq!((recovered.state, recovered.interruptions), (State::Approved, 1));
    assert_eq!(searching.generation + 1, recovered.generation);
    db.transition(&i.id, recovered.generation, &Move::to(State::Cancelled)).await.unwrap();
    let tasks = app.server.start_background();
    let ready = wait_for(&app, &[], "Ready to read").await;
    assert_eq!(ready["id"], active["id"]);
    assert_eq!(submitted.load(Ordering::SeqCst), 1);
    let shelf = app.json("/api/library", &[]).await;
    assert_eq!(shelf["items"][0]["editionId"], ready["editionId"]);
    assert!(shelf["items"][0]["unitLabel"].is_null());
    assert!(shelf["items"][0]["seriesOrdinal"].is_null());
    assert_eq!(fs::read_dir(library).unwrap().count(), 1);
    for task in tasks {
        task.abort();
    }
}

#[tokio::test]
async fn comic_issue_details_keep_secondary_credits_and_containment() {
    let series = |headers: HeaderMap| async move {
        assert_eq!(headers["authorization"], format!("Bearer {KEY}"));
        Json(json!({"id":8, "name":"Crossing", "language":"en",
            "attribution":[{"source":"Original catalogue", "url":"https://example.org/credits"},
                {"source":"Private link","url":format!("https://example.org/link?token={KEY}")}]}))
    };
    let issues = || async {
        Json(json!({"results":[{"id":5,"number":"1","issue":"Crossing 1",
        "image":format!("https://example.org/image?api_key={KEY}")},
        {"id":6,"number":"2","issue":"Crossing 2"}]}))
    };
    let base = listen(Router::new().route("/series/8/", get(series)).route("/series/8/issue_list/", get(issues))).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(dir.path(), json!({"metron":{"url":base,"password_file":"key"}}));
    let app = Instance::new(dir, &["--acquire-config", &path, "--metron-user", "reader"]).await;
    let url = "/api/discover/work/metron/8";
    let detail = app.json(url, &[]).await;
    safe(&detail);
    assert_eq!(detail["credits"].as_array().unwrap().len(), 1);
    assert!(detail["coverUrl"].is_null());
    assert_eq!(detail["credits"][0]["url"], "https://example.org/credits");
    assert_eq!(detail["editions"][0]["attributionUrl"], "https://metron.cloud/issue/5/");
    let db = store(app.dir.path()).await;
    let trade = readwan_acquire::db::NewEdition::new(
        readwan_acquire::types::EditionKind::Tpb,
        Span::one(readwan_acquire::types::UnitKind::Volume, 1.).unwrap(),
    )
    .holding(vec![Span::new(readwan_acquire::types::UnitKind::Issue, 1., 2.).unwrap()])
    .owned_as("trade");
    db.add_edition(detail["workId"].as_str().unwrap(), &trade).await.unwrap();
    let detail = app.json(url, &[]).await;
    safe(&detail);
    assert!(detail["editions"].as_array().unwrap().iter().all(|e| e["alreadyOwned"] == true));
    let ask = json!({"workId":detail["workId"], "kind":"issue", "number":2});
    assert_eq!(app.send("POST", REQUESTS, &[], Some(ask)).await.status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn cancelling_during_transfer_prevents_import_and_releases_the_slot() {
    let waiting = Arc::new(tokio::sync::Notify::new());
    let finish = Arc::new(tokio::sync::Notify::new());
    let (started, resume) = (waiting.clone(), finish.clone());
    let fetch = move || async move {
        started.notify_one();
        resume.notified().await;
        fixtures::comic(1, 9, None)
    };
    let search = || async { Json(json!([{"id":"one","name":"Harbour v01.cbz","token":OPAQUE,"format_hint":"cbz"}])) };
    let base = listen(Router::new().route("/v1/search", post(search)).route("/v1/fetch", post(fetch))).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({
            "source_providers":[{"id":"source", "url":base, "key_file":"key"}],
        }),
    );
    let app = Instance::new(
        dir,
        &["--mode", "friends", "--auto-approve-friends", "--acquire-config", &path, "--friend-active-cap", "1"],
    )
    .await;
    let owner = app.owner().await;
    let reader = app.friend(&owner, "Lee").await;
    let db = store(app.dir.path()).await;
    let book = db.add_work(&NewWork::new(FormatFamily::Manga, "Harbour")).await.unwrap();
    let ask = async |number| {
        app.send(
            "POST",
            REQUESTS,
            &reader.who(),
            Some(json!({
                "workId":book.id, "number":number
            })),
        )
        .await
    };
    let tasks = app.server.start_background();
    let request = ask(1).await.json();
    tokio::time::timeout(Duration::from_secs(10), waiting.notified()).await.unwrap();
    let id = request["id"].as_str().unwrap();
    assert_eq!(db.intent(id).await.unwrap().state, State::Downloading);
    assert_eq!(ask(2).await.status, StatusCode::CONFLICT);
    assert_eq!(app.send("DELETE", &format!("{REQUESTS}/{id}"), &reader.who(), None).await.json()["stage"], "Cancelled");
    assert_eq!(ask(2).await.status, StatusCode::CREATED);
    finish.notify_one();
    wait_for(&app, &reader.who(), "Needs attention").await;
    assert_eq!(db.intent(id).await.unwrap().state, State::Cancelled);
    assert_eq!(app.json("/api/library", &reader.who()).await["total"], 0);
    for task in tasks {
        task.abort();
    }
}

fn batman_trade() -> Value {
    json!({
        "api_url":"https://www.comics.org/api/series/226633/?format=json",
        "name":"Absolute Batman", "year_began":2025, "language":"en",
        "publisher":"https://www.comics.org/api/publisher/54/?format=json",
        "publishing_format":"collected edition", "binding":"trade paperback",
        "issue_descriptors":["1 - The Zoo", "2 - Abomination", "3 - Devil's Workshop"],
        "active_issues":["/api/issue/81/", "/api/issue/82/", "/api/issue/83/"]
    })
}

async fn all_catalogues(mirror: Router) -> Instance {
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("acquire.toml");
    let ani = listen(Router::new().route("/", post(|| async { Json(json!({"data":{"Page":{"media":[]}}})) }))).await;
    let config = format!(
        "local_catalogue = true\nanilist_url = '{ani}'\ngcd_url = '{base}/api'\nopen_library_url = '{base}'\nmangaupdates_url = '{base}'"
    );
    fs::write(&path, config).unwrap();
    Instance::new(dir, &["--acquire-config", path.to_str().unwrap()]).await
}

#[tokio::test]
async fn all_searches_every_family_concurrently_and_ranks_collected_comics_first() {
    // No catalogue answers until all three provider searches are in flight. A serial search
    // cannot produce these four families, regardless of machine speed.
    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    let mirror = Router::new()
        .route(
            "/search.json",
            get(|Query(params): Query<HashMap<String, String>>| async move {
                assert_eq!(params["q"], "Absolute Batman volumes");
                Json(json!({"docs":[{"key":"/works/OL1W","title":"Absolute Batman"}]}))
            }),
        )
        .route(
            "/series/search",
            post(|Json(body): Json<Value>| async move {
                assert_eq!(body["search"], "Absolute Batman");
                Json(json!({"results":[
                    {"record":{"series_id":7,"title":"Absolute Batman Manga","type":"Manga"}},
                    {"record":{"series_id":8,"title":"Absolute Batman Webtoon","type":"Manhwa"}}
                ]}))
            }),
        )
        .route(
            "/api/series/name/Absolute%20Batman/",
            get(|headers: HeaderMap| async move {
                assert!(!headers.contains_key("authorization"));
                // Put a newer issue run first so the catalogue's default ranking would lose the trade.
                Json(json!({"results":[
                    {"id":216143, "name":"Absolute Batman", "year_began":2026, "language":"en",
                     "publishing_format":"ongoing series", "publisher":"/api/publisher/54/",
                     "issue_descriptors":["1","25"]},
                    batman_trade()
                ]}))
            }),
        )
        .layer(axum::middleware::from_fn(move |request: axum::extract::Request, next: axum::middleware::Next| {
            let barrier = barrier.clone();
            async move {
                barrier.wait().await;
                next.run(request).await
            }
        }));
    let app = all_catalogues(mirror).await;
    let found = app.json("/api/discover?q=Absolute+Batman+volumes", &[]).await;
    safe(&found);
    let works = found["works"].as_array().unwrap();
    let first = &works[0];
    assert_eq!(first["provider"], "gcd");
    assert_eq!(first["title"], "Absolute Batman");
    assert_eq!(first["publisher"], "DC Comics");
    assert_eq!(first["unitKind"], "volume");
    assert_eq!(first["latestUnit"], 3.);
    assert_eq!(first["unitCount"], 3);
    let families: Vec<_> = works.iter().map(|r| r["formatFamily"].as_str().unwrap()).collect();
    assert_eq!(families, ["comic", "comic", "manga", "webtoon"]);
    // The same clean query hits the cache. Reorder the answer for this reader.
    let issues = tokio::time::timeout(
        Duration::from_secs(3),
        app.json("/api/discover?q=Absolute+Batman+issue+1&format=comic", &[]),
    )
    .await
    .unwrap();
    assert_eq!(issues["works"][0]["externalId"], "216143");
    assert_eq!(issues["works"][0]["unitCount"], 2);
    assert_eq!(issues["works"][0]["unitKind"], "issue");
    assert_eq!(issues["works"][0]["publisher"], "DC Comics");
    assert_eq!(issues["works"][1]["unitKind"], "volume");
}

#[tokio::test]
async fn all_keeps_results_when_a_catalogue_stalls_and_another_fails() {
    let mirror = Router::new()
        .route("/search.json", get(std::future::pending::<StatusCode>))
        .route("/series/search", post(|| async { StatusCode::INTERNAL_SERVER_ERROR }))
        .route("/api/series/name/Absolute%20Batman/", get(|| async { Json(json!([batman_trade()])) }));
    let app = all_catalogues(mirror).await;
    let found =
        tokio::time::timeout(Duration::from_secs(10), app.json("/api/discover?q=Absolute+Batman+TPB&format=", &[]))
            .await
            .unwrap();
    assert_eq!(found["works"].as_array().unwrap().len(), 1);
    // One serial catalogue fails and its sibling returns no manga or webtoons.
    assert_eq!(found["partial"], true);
    assert_eq!(found["failedFamilies"], json!(["book", "manga", "webtoon"]));
    assert_eq!(found["unansweredFamilies"], found["failedFamilies"]);
    assert_eq!(found["works"][0]["unitKind"], "volume");
}

#[tokio::test]
async fn comics_without_keys_discover_request_and_follow_collected_volumes() {
    let mirror = Router::new()
        .route(
            "/api/series/name/{name}/",
            get(|headers: HeaderMap| async move {
                assert!(!headers.contains_key("authorization"));
                Json(json!({"results":[batman_trade()]}))
            }),
        )
        .route("/api/series/226633/", get(|| async { Json(batman_trade()) }))
        .route("/api/issue/81/", get(|| async { StatusCode::TOO_MANY_REQUESTS }));
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("acquire.toml");
    fs::write(&path, format!("local_catalogue = true\ngcd_url = '{base}/api'")).unwrap();
    let app = Instance::new(dir, &["--acquire-config", path.to_str().unwrap()]).await;
    let found = app.json("/api/discover?q=Absolute+Batman&format=comic", &[]).await;
    safe(&found);
    let work = &found["works"][0];
    assert_eq!(work["provider"], "gcd");
    assert_eq!(work["title"], "Absolute Batman");
    assert_eq!(work["externalId"], "226633");
    assert_eq!(work["publisher"], "DC Comics");
    let details = app.json("/api/discover/work/gcd/226633", &[]).await;
    safe(&details);
    assert_eq!(details["credits"][0]["name"], "Grand Comics Database");
    assert_eq!(details["latestUnit"], 3.);
    assert_eq!(details["unitKind"], "volume");
    let editions = details["editions"].as_array().unwrap();
    assert_eq!(editions.len(), 3);
    for (i, edition) in editions.iter().enumerate() {
        assert_eq!(edition["kind"], "tpb");
        assert_eq!(edition["span"]["kind"], "volume");
        assert_eq!(edition["span"]["start"], (i + 1) as f64);
    }
    let id = &details["workId"];
    let request = json!({"workId": id, "editionId": editions[0]["editionId"]});
    let created = app.send("POST", REQUESTS, &[], Some(request)).await;
    assert_eq!(created.status, StatusCode::CREATED);
    let first = created.json();
    assert_eq!(first["span"], json!({"kind":"volume", "start":1., "end":1.}));
    let by_number = app.send("POST", REQUESTS, &[], Some(json!({"workId":id,"number":1}))).await;
    assert_eq!(by_number.status, StatusCode::OK);
    assert_eq!(by_number.json()["id"], first["id"]);
    let follow = app.send("POST", FOLLOWS, &[], Some(json!({"workId":id,"policy":"all_released"}))).await;
    assert_eq!(follow.status, StatusCode::CREATED);
    let items = app.json(REQUESTS, &[]).await;
    let requests = items["requests"].as_array().unwrap();
    assert_eq!(requests.len(), 3);
    for n in 1..=3 {
        assert!(requests.iter().any(|r| r["span"] == json!({"kind":"volume","start":n as f64,"end":n as f64})));
    }
    let rows: Vec<(String, f64, Option<String>)> = sqlx::query_as(
        "SELECT unit_kind,number_start,follow_id FROM acquisition_intents WHERE work_id=? ORDER BY number_start",
    )
    .bind(id.as_str().unwrap())
    .fetch_all(&database(&app).await)
    .await
    .unwrap();
    let follow_id = follow.json()["id"].as_str().unwrap().to_owned();
    assert_eq!(
        rows,
        [
            ("volume".into(), 1., None),
            ("volume".into(), 2., Some(follow_id.clone())),
            ("volume".into(), 3., Some(follow_id)),
        ]
    );
}

#[tokio::test]
async fn following_unnumbered_trades_and_an_issue_run_agrees_with_add() {
    let mirror = Router::new().route(
        "/api/series/{id}/",
        get(|axum::extract::Path(id): axum::extract::Path<u64>| async move {
            let mut series = batman_trade();
            series["id"] = json!(id);
            series["active_issues"] = json!([]);
            series["issue_descriptors"] = match id {
                1 => json!(["nn"]),
                2 => {
                    series["name"] = json!("Collected Stories");
                    json!([])
                }
                3 => {
                    // Same title and year as the first collection, but a different run.
                    series["publishing_format"] = json!("ongoing series");
                    series["binding"] = json!("saddle-stitched");
                    json!(["1"])
                }
                _ => unreachable!(),
            };
            Json(series)
        }),
    );
    let app = all_catalogues(mirror).await;
    let db = database(&app).await;
    for (id, kind) in [(1, "volume"), (2, "volume"), (3, "issue")] {
        let url = format!("/api/discover/work/gcd/{id}");
        let details = app.json(&url, &[]).await;
        let work = &details["workId"];
        let one = json!({"kind":kind, "start":1., "end":1.});
        assert_eq!(details["unitKind"], kind);
        assert_eq!(details["editions"][0]["span"], one);
        assert_eq!(details["editions"][0]["onTheWay"], false);
        if kind == "volume" {
            assert!(details["editions"][0].get("editionId").is_none());
        }
        let follow = app.send("POST", FOLLOWS, &[], Some(json!({"workId":work}))).await;
        assert_eq!(follow.status, StatusCode::CREATED);
        let after = app.json(&url, &[]).await;
        assert_eq!(after["editions"][0]["span"], one);
        assert_eq!(after["editions"][0]["onTheWay"], true);
        let items = app.json(REQUESTS, &[]).await;
        let requests = items["requests"].as_array().unwrap();
        assert_eq!(requests.len(), id);
        let first = requests.iter().find(|r| r["workId"] == *work).unwrap();
        assert_eq!(first["span"], one);
        for ask in [json!({"workId":work,"span":one}), json!({"workId":work,"number":1})] {
            let again = app.send("POST", REQUESTS, &[], Some(ask)).await;
            assert_eq!(again.status, StatusCode::OK);
            assert_eq!(again.json()["id"], first["id"]);
        }
        let rows: Vec<(String, f64, f64)> =
            sqlx::query_as("SELECT unit_kind,number_start,number_end FROM acquisition_intents WHERE work_id=?")
                .bind(work.as_str().unwrap())
                .fetch_all(&db)
                .await
                .unwrap();
        assert_eq!(rows, [(kind.to_string(), 1., 1.)]);
    }
}

async fn requested_numbers(db: &SqlitePool, work: &str) -> Vec<f64> {
    sqlx::query_scalar("SELECT number_start FROM acquisition_intents WHERE work_id=? ORDER BY number_start")
        .bind(work)
        .fetch_all(db)
        .await
        .unwrap()
}

#[tokio::test]
async fn follow_and_progress_use_only_the_listed_releases() {
    use readwan_acquire::{
        db::NewEdition,
        types::{EditionKind, UnitKind},
        worker::on_account_progress,
    };
    let rows = [
        (vec!["0"], vec![0.]),
        (vec!["1", "0", "1/2", "1 [Variant]"], vec![0., 0.5, 1.]),
        (vec!["7", "8", "9"], vec![7., 8., 9.]),
        (vec!["2", "3"], vec![2., 3.]),
        (vec!["1", "2", "3"], vec![1., 2., 3.]),
        (vec!["nn"], vec![1.]),
    ];
    let mirror = metadata().route(
        "/api/series/{id}/",
        get({
            let catalogue = rows.clone();
            move |axum::extract::Path(id): axum::extract::Path<usize>| async move {
                Json(json!({"id":id,"name":format!("Run {id}"),"language":"en",
                "publishing_format":if id <= 3 {"ongoing series"} else {"trade paperback"},
                "issue_descriptors":catalogue[id-1].0}))
            }
        }),
    );
    let app = all_catalogues(mirror).await;
    let db = database(&app).await;
    let engine = store(app.dir.path()).await;
    for (index, expected) in rows.into_iter().map(|(_, ns)| ns).chain([vec![1., 2., 3.]]).enumerate() {
        let url = if index == 6 { WORK.to_owned() } else { format!("/api/discover/work/gcd/{}", index + 1) };
        let detail = app.json(&url, &[]).await;
        let work = detail["workId"].as_str().unwrap();
        let (kind, unit) =
            if index < 3 { (EditionKind::Issue, UnitKind::Issue) } else { (EditionKind::Volume, UnitKind::Volume) };
        if index < 5 {
            assert_eq!(detail["unitCount"], expected.len());
            assert_eq!(detail["latestUnit"], *expected.last().unwrap());
        }
        let follow = app.send("POST", FOLLOWS, &[], Some(json!({"workId":work}))).await.json();
        assert_eq!(follow["policy"], "pilot_rolling");
        assert_eq!(requested_numbers(&db, work).await, expected[..1]);
        let reader = engine.follows_of(work).await.unwrap()[0].account_id.clone().unwrap();
        let first = NewEdition::new(kind, Span::one(unit, expected[0]).unwrap()).owned_as(format!("shelf-{index}"));
        let owned = engine.add_edition(work, &first).await.unwrap();
        for _ in 0..2 {
            on_account_progress(&engine, &reader, work, &owned.id, 0.6, None).await.unwrap();
            assert_eq!(requested_numbers(&db, work).await, expected[..expected.len().min(2)]);
        }
        let all = json!({"workId":work,"policy":"all_released"});
        assert_eq!(app.send("POST", FOLLOWS, &[], Some(all)).await.status, StatusCode::CREATED);
        assert_eq!(requested_numbers(&db, work).await, expected);
    }
}

async fn expire(db: &SqlitePool, work: &str) {
    let changed =
        sqlx::query("UPDATE work_external_refs SET expires_at=0 WHERE work_id=?").bind(work).execute(db).await.unwrap();
    assert_eq!(changed.rows_affected(), 1);
}

#[tokio::test]
async fn new_only_advances_for_untyped_series_in_fresh_and_upgraded_catalogues() {
    let published = Arc::new(AtomicUsize::new(2));
    let mirror = Router::new()
        .route("/series/{id}/", get(|axum::extract::Path(id): axum::extract::Path<usize>| async move {
            Json(json!({"id":id,"name":format!("Crossing {id}"),"language":"en"}))
        }))
        .route("/series/{id}/issue_list/", get({
            let published = published.clone();
            move || {
                let count = published.load(Ordering::SeqCst);
                async move {
                    Json(json!({"results":(1..=count).map(|n| json!({"id":n,"number":n.to_string()})).collect::<Vec<_>>()}))
                }
            }
        }));
    let base = listen(mirror).await;
    for id in [8, 9] {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("data")).unwrap();
        let db = SqlitePool::connect_with(
            SqliteConnectOptions::new().filename(dir.path().join("data/acquire.db")).create_if_missing(true),
        )
        .await
        .unwrap();
        if id == 9 {
            for migration in [
                include_str!("../../../readwan-acquire/src/schema.sql"),
                include_str!("../../../readwan-acquire/src/file_details.sql"),
                include_str!("../../../readwan-acquire/src/gcd_provider.sql"),
            ] {
                sqlx::raw_sql(migration).execute(&db).await.unwrap();
            }
            sqlx::raw_sql(
                "CREATE TABLE acquire_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
                 INSERT INTO acquire_migrations VALUES (1,0),(2,1),(3,2);
                 INSERT INTO works(id,format_family,canonical_title,sort_title,status,default_direction,created_at,updated_at)
                     VALUES ('old','comic','Crossing 9','crossing 9','ongoing','ltr',0,0);
                 INSERT INTO work_external_refs VALUES ('ref','old','metron','9','https://example.org/9','{}',0,0,0);",
            )
            .execute(&db)
            .await
            .unwrap();
        }
        let path = write_settings(dir.path(), json!({"metron":{"url":base,"password_file":"key"}}));
        let app =
            Instance::new(dir, &["--mode", "friends", "--acquire-config", &path, "--metron-user", "reader"]).await;
        let owner = app.owner().await;
        let friend = app.friend(&owner, "Test reader").await;
        let who = friend.who();
        let engine = store(app.dir.path()).await;
        published.store(2, Ordering::SeqCst);
        let url = format!("/api/discover/work/metron/{id}");
        let detail = app.json(&url, &who).await;
        let work = detail["workId"].as_str().unwrap();
        assert_eq!(work == "old", id == 9);
        assert_eq!(engine.work(work).await.unwrap().unwrap().default_unit, None);
        let follow = json!({"workId":work,"policy":"ongoing_only","lookaheadUnits":1});
        assert_eq!(app.send("POST", FOLLOWS, &who, Some(follow)).await.status, 201);
        let began_after = async || engine.follows_of(work).await.unwrap()[0].began_after;
        assert_eq!(began_after().await, Some(2.));
        let refresh = async |n| {
            published.store(n, Ordering::SeqCst);
            expire(&db, work).await;
            assert_eq!(app.json(&url, &who).await["latestUnit"], n as f64);
        };
        refresh(3).await;
        assert_eq!(began_after().await, Some(3.));
        refresh(4).await;
        assert_eq!(began_after().await, Some(4.));
        assert_eq!(requested_numbers(&db, work).await, [3., 4.]);
        let third: String = sqlx::query_scalar(
            "SELECT id FROM acquisition_intents WHERE work_id=? AND number_start=3 AND state='requested'",
        )
        .bind(work)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(app.send("DELETE", &format!("{REQUESTS}/{third}"), &who, None).await.status, 200);
        refresh(4).await;
        assert_eq!(requested_numbers(&db, work).await, [3., 4.]);
    }
}

#[tokio::test]
async fn new_only_refreshes_in_the_worker_and_on_open_without_repeating_a_release() {
    let published = Arc::new(AtomicUsize::new(2));
    let mirror = Router::new().route(
        "/api/series/{id}/",
        get({
            let published = published.clone();
            move |axum::extract::Path(id): axum::extract::Path<usize>| {
                let count = published.load(Ordering::SeqCst);
                async move {
                    Json(json!({"id":id, "name":format!("Harbour {id}"),"publishing_format":"trade paperback",
                    "issue_descriptors":(1..=count).map(|n| n.to_string()).collect::<Vec<_>>() }))
                }
            }
        }),
    );
    let app = all_catalogues(mirror).await;
    let db = database(&app).await;
    let url = "/api/discover/work/gcd/31";
    let details = app.json(url, &[]).await;
    let work = details["workId"].as_str().unwrap();
    let paused = app.json("/api/discover/work/gcd/32", &[]).await;
    let other = paused["workId"].as_str().unwrap();
    let pilot = app.send("POST", FOLLOWS, &[], Some(json!({"workId":work}))).await.json();
    assert_eq!(pilot["policy"], "pilot_rolling");
    for id in [work, other] {
        let change = json!({"workId":id,"policy":"ongoing_only","paused":id == other});
        assert_eq!(app.send("POST", FOLLOWS, &[], Some(change)).await.status, StatusCode::CREATED);
        expire(&db, id).await;
    }
    assert_eq!(requested_numbers(&db, work).await, [1.]);
    published.store(3, Ordering::SeqCst);
    let tasks = app.server.start_background();
    tokio::time::timeout(Duration::from_secs(25), async {
        while requested_numbers(&db, work).await.len() < 2 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(requested_numbers(&db, work).await, [1., 3.]);
    assert!(requested_numbers(&db, other).await.is_empty());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT expires_at FROM work_external_refs WHERE work_id=?")
            .bind(other)
            .fetch_one(&db)
            .await
            .unwrap(),
        0
    );
    for task in tasks {
        task.abort();
        let _ = task.await;
    }
    for count in [3, 4, 4] {
        published.store(count, Ordering::SeqCst);
        expire(&db, work).await;
        assert_eq!(app.json(url, &[]).await["latestUnit"], count as f64);
        assert_eq!(requested_numbers(&db, work).await, [1., 3., 4.][..count - 1]);
    }
    assert_eq!(app.json("/api/discover/work/gcd/32", &[]).await["latestUnit"], 4.);
    assert!(requested_numbers(&db, other).await.is_empty());
}

#[tokio::test]
async fn new_only_starts_at_switch_and_preserves_friend_limits_and_review() {
    let published = Arc::new(AtomicUsize::new(1));
    let base = listen(Router::new().route(
        "/series/7",
        get({
            let published = published.clone();
            move || {
                let mut row = series();
                row["status"] = json!(format!("{} Volumes (Ongoing)", published.load(Ordering::SeqCst)));
                async move { Json(row) }
            }
        }),
    ))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(dir.path(), json!({"mangaupdates_url":base}));
    let app = Instance::new(dir, &["--mode", "friends", "--friend-active-cap", "1", "--acquire-config", &path]).await;
    let owner = app.owner().await;
    let friend = app.friend(&owner, "Test reader").await;
    let who = friend.who();
    let db = database(&app).await;
    let detail = app.json(WORK, &who).await;
    let work = detail["workId"].as_str().unwrap();
    let pilot = app.send("POST", FOLLOWS, &who, Some(json!({"workId":work}))).await.json();
    let refresh = async |n| {
        published.store(n, Ordering::SeqCst);
        expire(&db, work).await;
        assert_eq!(app.json(WORK, &owner.who()).await["latestUnit"], n as f64);
    };
    refresh(2).await;
    let url = format!("{FOLLOWS}/{}", pilot["id"].as_str().unwrap());
    assert_eq!(app.send("PATCH", &url, &who, Some(json!({"policy":"ongoing_only"}))).await.status, 200);
    refresh(3).await;
    assert_eq!(requested_numbers(&db, work).await, [1.]);
    let request = app.json(REQUESTS, &who).await;
    let url = format!("{REQUESTS}/{}", request["requests"][0]["id"].as_str().unwrap());
    assert_eq!(app.send("DELETE", &url, &who, None).await.status, 200);
    refresh(3).await;
    assert_eq!(requested_numbers(&db, work).await, [1., 3.]);
    let third = wait_for(&app, &who, "Requested").await;
    assert_eq!(third["span"]["start"], 3.);
    let url = format!("{REQUESTS}/{}", third["id"].as_str().unwrap());
    assert_eq!(app.send("DELETE", &url, &who, None).await.status, 200);
    app.server.auth.revoke_account(&app.identity(&owner).await, &friend.id).await.unwrap();
    refresh(4).await;
    assert_eq!(requested_numbers(&db, work).await, [1., 3.]);
}

#[tokio::test]
async fn an_unfollowed_request_can_still_be_retried() {
    let app = Instance::local(&["--acquire-enabled"]).await;
    let engine = store(app.dir.path()).await;
    let work = engine.add_work(&NewWork::new(FormatFamily::Manga, "Harbour")).await.unwrap();
    let follow = app.send("POST", FOLLOWS, &[], Some(json!({"workId":work.id}))).await.json();
    let url = format!("{FOLLOWS}/{}", follow["id"].as_str().unwrap());
    assert_eq!(app.send("DELETE", &url, &[], None).await.status, 204);
    let tasks = app.server.start_background();
    let failed = wait_for(&app, &[], "Needs attention").await;
    let id = failed["id"].as_str().unwrap();
    assert!(engine.intent(id).await.unwrap().follow_id.is_none());
    assert_eq!(app.send("POST", &format!("{REQUESTS}/{id}/retry"), &[], None).await.status, 202);
    tokio::time::timeout(Duration::from_secs(15), async {
        while engine.jobs_of(id).await.unwrap().len() < 2 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    for task in tasks {
        task.abort();
    }
}

#[tokio::test]
async fn golden_089_concurrent_language_admission_and_revoked_event_stream() {
    use axum::{body::Body, extract::ConnectInfo, http::Request};
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let app = Instance::friends(&["--acquire-enabled", "--friend-active-cap", "6"]).await;
    let owner = app.owner().await;
    let reader = app.friend(&owner, "Test Reader").await;
    let engine = store(app.dir.path()).await;
    let work = engine.add_work(&NewWork::new(FormatFamily::Manga, "Harbour")).await.unwrap();
    let ask = async |lang: &str| {
        app.send("POST", REQUESTS, &reader.who(), Some(json!({"workId":work.id,"number":1,"language":lang}))).await
    };
    let (a, b) = tokio::join!(ask("en"), ask("en"));
    assert_eq!(a.json()["id"], b.json()["id"]);
    assert_ne!(a.status, b.status);
    let url = format!("{REQUESTS}/events");
    assert_eq!(app.get(&url, &[]).await.status, StatusCode::UNAUTHORIZED);
    app.send("POST", REQUESTS, &owner.who(), Some(json!({"workId":work.id,"number":2}))).await;
    let (k, v) = reader.who()[0];
    let mut req =
        Request::builder().uri(url).header("host", "books.example.com").header(k, v).body(Body::empty()).unwrap();
    req.extensions_mut().insert(ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 50000))));
    let resp = app.web.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers()["content-type"], "text/event-stream");
    let mut stream = resp.into_body();
    let parse = |bytes: Bytes, kind: &str| -> Value {
        let s = std::str::from_utf8(&bytes).unwrap();
        assert!(s.contains(&format!("event: {kind}")));
        serde_json::from_str(s.split_once("data: ").unwrap().1.trim()).unwrap()
    };
    let first = parse(stream.frame().await.unwrap().unwrap().into_data().unwrap(), "snapshot");
    assert_eq!(first["requests"].as_array().unwrap().len(), 1);
    assert_eq!(first["requests"][0]["language"], "en");
    assert!(first["requests"][0]["percent"].is_null());
    assert!(first["requests"][0].get("accountId").is_none());
    let fr = ask("fr").await;
    assert_eq!(fr.status, StatusCode::CREATED);
    let update = parse(
        tokio::time::timeout(Duration::from_secs(4), stream.frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_data()
            .unwrap(),
        "update",
    );
    assert_eq!(update["request"]["language"], "fr");
    assert!(update["revision"].as_i64() > first["revision"].as_i64());
    let id = fr.json()["id"].as_str().unwrap().to_owned();
    assert_eq!(app.get(&format!("{REQUESTS}/{id}/candidates"), &reader.who()).await.status, StatusCode::FORBIDDEN);
    app.server.auth.revoke_account(&app.identity(&owner).await, &reader.id).await.unwrap();
    assert!(tokio::time::timeout(Duration::from_secs(3), stream.frame()).await.unwrap().is_none());
}

#[tokio::test]
async fn canonical_details_keep_available_tracks_and_recognize_one_shots() {
    let mirror = Router::new()
        .route(
            "/api/series/name/{name}/",
            get(|| async {
                Json(json!({"results":[
                    {"id":216143, "name":"Absolute Batman","year_began":2024,"language":"en",
                     "publisher":"/api/publisher/54/","issue_descriptors":["1","2","25"]},batman_trade()
                ]}))
            }),
        )
        .route("/api/series/226633/", get(|| async { Json(batman_trade()) }))
        .route(
            "/series/7",
            get(|| async {
                Json(json!({"series_id":7,"title":"Harbour","type":"Manga",
            "status":"1 Volume (Complete)","latest_chapter":1}))
            }),
        );
    let app = all_catalogues(mirror).await;
    let results = app.json("/api/discover?q=Absolute+Batman&format=comic", &[]).await;
    let key = results["works"][0]["workKey"].as_str().unwrap();
    let detail = app.json(&format!("/api/discover/work/{key}"), &[]).await;
    assert_eq!(detail["partial"], true);
    assert_eq!(detail["sections"], json!(["volume"]));
    assert_eq!(detail["editions"].as_array().unwrap().len(), 3);
    let manga = app.json(WORK, &[]).await;
    assert_eq!(manga["counts"], json!({"volumes":1,"chapters":1}));
    assert_eq!(manga["standalone"], true);
}

#[tokio::test]
async fn golden_052_090_091_093_to_100_canonical_tracks_and_follow_switch() {
    let run = || json!({"id":216143,"name":"Absolute Batman","year_began":2024,"language":"en","publisher":"/api/publisher/54/","issue_descriptors":["1","2","25"]});
    let mirror = Router::new()
        .route("/api/series/226633/", get(|| async { Json(batman_trade()) }))
        .route("/api/series/216143/", get(move || async move { Json(run()) }))
        .route("/api/series/name/{name}/", get(move || async move { Json(json!({"results":[run(),batman_trade()]})) }))
        .route("/api/series/name/{name}/year/2024/", get(move || async move { Json(json!({"results":[run()]})) }))
        .route(
            "/api/issue/81/",
            get(|| async {
                Json(json!({"isbn":"9781799505259","notes":"Collects Absolute Batman (DC, 2024 series) #1-6."}))
            }),
        );
    let app = all_catalogues(mirror).await;
    let old = app.json("/api/discover/gcd/226633", &[]).await;
    let old_key = old["workKey"].as_str().unwrap();
    let db = database(&app).await;
    let found = app.json("/api/discover?q=Absolute+Batman&format=comic", &[]).await;
    let card = &found["works"][0];
    assert_eq!(found["works"].as_array().unwrap().len(), 1);
    assert_eq!(card["counts"], json!({"issues":3,"volumes":3}));
    let key = card["workKey"].as_str().unwrap();
    assert_ne!(old_key, key);
    let details = app.json(&format!("/api/discover/work/{old_key}"), &[]).await;
    assert_eq!(details["sections"], json!(["volume", "issue"]));
    assert_eq!(details["defaultUnit"], "volume");
    let editions = details["editions"].as_array().unwrap();
    assert_eq!(editions.len(), 6);
    assert_eq!(editions[0]["title"], "The Zoo");
    assert_ne!(editions[0]["workId"], editions[3]["workId"]);
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT count(*) FROM works").fetch_one(&db).await.unwrap(), 2);
    let focused = app.json("/api/discover?q=Absolute+Batman+issues&format=comic", &[]).await;
    assert_eq!(focused["works"][0]["unitKind"], "issue");
    let exact = app.json("/api/discover?q=Absolute+Batman+2024&format=comic", &[]).await;
    assert_eq!(exact["works"][0]["firstYear"], 2024);
    let engine = store(app.dir.path()).await;
    let track = old["workId"].as_str().unwrap();
    let id = app.add("vol1.cbz", &fixtures::comic(2, 8, None)).await;
    sqlx::query("UPDATE editions SET owned_library_edition_id=? WHERE work_id=? AND number_start=1")
        .bind(&id)
        .bind(track)
        .execute(&db)
        .await
        .unwrap();
    let follow = async || {
        app.send(
            "POST",
            FOLLOWS,
            &[],
            Some(json!({"workKey":key,"policy":"all_released","upgrade":true,"language":"en"})),
        )
        .await
    };
    let f = follow().await.json();
    assert_eq!(f["unitKind"], "volume");
    assert_eq!(f["workKey"], key);
    assert_eq!(requested_numbers(&db, track).await, [2., 3.]);
    assert_eq!(follow().await.json()["id"], f["id"]);
    assert_eq!(requested_numbers(&db, track).await, [2., 3.]);
    let url = format!("{FOLLOWS}/{}", f["id"].as_str().unwrap());
    let switched = app.send("PATCH", &url, &[], Some(json!({"unitKind":"issue"}))).await.json();
    assert_eq!(switched["unitKind"], "issue");
    assert_eq!(switched["id"], f["id"]);
    assert!(switched["upgrade"].as_bool().unwrap());
    assert_eq!(app.json(FOLLOWS, &[]).await["follows"].as_array().unwrap().len(), 1);
    assert_eq!(requested_numbers(&db, track).await, [2., 3.]);
    assert_eq!(requested_numbers(&db, switched["workId"].as_str().unwrap()).await, [1., 2., 25.]);
    sqlx::query("UPDATE work_external_refs SET expires_at=0").execute(&db).await.unwrap();
    engine.purge_expired_refs().await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT work_key FROM canonical_members WHERE work_id=?")
            .bind(track)
            .fetch_one(&db)
            .await
            .unwrap(),
        key
    );
    let bad = app.send("PATCH", &url, &[], Some(json!({"unitKind":"issue","workId":track,"workKey":key}))).await;
    assert!(!bad.status.is_success());
    assert_eq!(app.json(FOLLOWS, &[]).await["follows"][0]["workId"], switched["workId"]);
    sqlx::query("UPDATE canonical_members SET record=json_set(record,'$.first_year',2016) WHERE external_id='216143'")
        .execute(&db)
        .await
        .unwrap();
    let disputed = app.json("/api/discover?q=Absolute+Batman&format=comic", &[]).await;
    assert_eq!(disputed["partial"], true);
    assert_eq!(app.get(&format!("/api/discover/work/{key}"), &[]).await.status, StatusCode::CONFLICT);
    assert_eq!(follow().await.status, StatusCode::CONFLICT);
    assert_eq!(app.json(FOLLOWS, &[]).await["follows"][0]["workId"], switched["workId"]);
    engine.purge_provider_cache(readwan_acquire::types::Provider::Gcd).await.unwrap();
    assert_eq!(app.get(&format!("/api/discover/work/{key}"), &[]).await.status, StatusCode::NOT_FOUND);
    assert_eq!(app.json("/api/library", &[]).await["total"], 1);
}

#[tokio::test]
async fn replacement_waits_for_verified_bytes_and_delete_reconciles_both_databases() {
    let gate = Arc::new(tokio::sync::Notify::new());
    let wait = gate.clone();
    let search = |headers: HeaderMap, body: Bytes| async move {
        signed(&headers, &body);
        Json(json!([
 {"id":"first","name":"Harbour v01","token":"first","format_hint":"cbz","quality_hints":["digital"]},
 {"id":"second","name":"Harbour v01","token":"second","format_hint":"cbz"},
 {"id":"bad","name":format!("Harbour v01 preview https://127.0.0.1/{KEY}"),"token":OPAQUE,"format_hint":"cbz"}]))
    };
    let fetch = move |headers: HeaderMap, body: Bytes| {
        let wait = wait.clone();
        async move {
            signed(&headers, &body);
            let query: Value = serde_json::from_slice(&body).unwrap();
            let second = query["token"] == "second";
            if second {
                wait.notified().await
            }
            fixtures::comic(2, if second { 30 } else { 10 }, None)
        }
    };
    let base = listen(metadata().route("/v1/search", post(search)).route("/v1/fetch", post(fetch))).await;
    let config = tempfile::tempdir().unwrap();
    let path = write_settings(
        config.path(),
        json!({"mangaupdates_url":base,"source_providers":[{"id":"source","url":base,"key_file":"key"}]}),
    );
    let app = Instance::local(&["--acquire-config", &path]).await;
    let work = app.json(WORK, &[]).await;
    let req = app.send("POST", REQUESTS, &[], Some(json!({"workId":work["workId"],"number":1}))).await.json();
    let tasks = app.server.start_background();
    let ready = wait_for(&app, &[], "Ready to read").await;
    assert_eq!(ready["percent"], 100);
    assert_eq!(ready["qualityTier"], "A");
    let old = ready["editionId"].as_str().unwrap();
    let url = format!("{REQUESTS}/{}", req["id"].as_str().unwrap());
    let list = app.json(&format!("{url}/candidates"), &[]).await;
    safe(&list);
    let alternatives = list["candidates"].as_array().unwrap();
    assert_eq!(alternatives.len(), 3);
    for row in alternatives.iter().filter(|c| c["eligible"] == false) {
        assert_eq!(row["reason"].is_null(), row["current"] == true);
        let denied = app
            .send(
                "POST",
                &format!("{url}/grab"),
                &[],
                Some(json!({"candidateId":row["candidateId"],"revision":list["revision"]})),
            )
            .await;
        assert_eq!(denied.status, StatusCode::CONFLICT);
    }
    let other = alternatives.iter().find(|r| r["eligible"] == true).unwrap();
    assert_eq!(
        app.send("POST", &format!("{url}/grab"), &[], Some(json!({"candidateId":other["candidateId"],"revision":-1})))
            .await
            .status,
        StatusCode::CONFLICT
    );
    let start = format!("/api/owner/editions/{old}/replace");
    let ask = async || app.send("POST", &start, &[], Some(json!({"blacklistCurrent":true}))).await;
    let (a, b) = tokio::join!(ask(), ask());
    assert!(
        a.status == StatusCode::OK && b.status == StatusCode::CONFLICT
            || b.status == StatusCode::OK && a.status == StatusCode::CONFLICT,
        "{} {}",
        a.text(),
        b.text()
    );
    let req = if a.status == StatusCode::OK { a.json() } else { b.json() };
    assert_ne!(req["request"]["percent"], 100);
    assert_eq!(app.json("/api/library", &[]).await["items"][0]["editionId"], old);
    assert_eq!(app.get(&format!("/api/editions/{old}/file"), &[]).await.status, StatusCode::OK);
    gate.notify_one();
    let new = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let list = app.json("/api/library", &[]).await;
            assert_eq!(list["total"], 1);
            let row = &list["items"][0];
            if row["editionId"] != old
                && app.json(REQUESTS, &[]).await["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r["id"] == req["requestId"] && r["percent"] == 100)
            {
                break row["editionId"].as_str().unwrap().to_string();
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(app.get(&format!("/api/editions/{old}/file"), &[]).await.status, StatusCode::NOT_FOUND);
    let db = database(&app).await;
    sqlx::query("INSERT INTO edition_contents SELECT id,'chapter',1,6 FROM editions WHERE owned_library_edition_id=?")
        .bind(&new)
        .execute(&db)
        .await
        .unwrap();
    let removed = app.send("DELETE", &format!("/api/owner/editions/{new}?resetProgress=true"), &[], None).await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.text());
    assert_eq!(removed.json()["deletedEditionId"], new);
    assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    for query in ["SELECT count(*) FROM server_imports", "SELECT count(*) FROM server_missing"] {
        assert_eq!(sqlx::query_scalar::<_, i64>(query).fetch_one(&db).await.unwrap(), 0)
    }
    assert_eq!(
        sqlx::query_as::<_, (String, f64, f64)>("SELECT unit_kind,lo,hi FROM removal_suppression ORDER BY unit_kind")
            .fetch_all(&db)
            .await
            .unwrap(),
        [("chapter".to_owned(), 1., 6.), ("volume".to_owned(), 1., 1.)]
    );
    let follow = app.send("POST", FOLLOWS, &[], Some(json!({"workId":work["workId"],"unitKind":"chapter"}))).await;
    assert_eq!(follow.status, StatusCode::CREATED);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM acquisition_intents WHERE unit_kind='chapter' AND number_start BETWEEN 1 AND 6"
        )
        .fetch_one(&db)
        .await
        .unwrap(),
        0
    );
    assert!(sqlx::query("PRAGMA foreign_key_check").fetch_all(&db).await.unwrap().is_empty());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM editions WHERE owned_library_edition_id IS NOT NULL")
            .fetch_one(&db)
            .await
            .unwrap(),
        0
    );
    for task in tasks {
        task.abort()
    }
}

#[tokio::test]
async fn golden_078_086_087_only_proven_bindings_compete_for_one_job() {
    use readwan_acquire::{
        rules::scoring::{Candidate, rank},
        types::UnitKind,
    };
    let mut hc = batman_trade();
    hc["id"] = json!(226632);
    hc["binding"] = json!("hardcover");
    hc["active_issues"] = json!(["/api/issue/91/", "/api/issue/92/", "/api/issue/93/"]);
    let list = hc.clone();
    let mirror = Router::new()
        .route("/api/series/226633/", get(|| async { Json(batman_trade()) }))
        .route("/api/series/226632/", get(move || async move { Json(hc) }))
        .route("/api/series/name/{name}/", get(move || async move { Json(json!({"results":[list,batman_trade()]})) }))
        .route(
            "/api/issue/{id}/",
            get(|| async { Json(json!({"notes":"Collects Absolute Batman (DC, 2024 series) #1-6."})) }),
        );
    let app = all_catalogues(mirror).await;
    let card = app.json("/api/discover?q=Absolute+Batman+HC&format=comic", &[]).await;
    assert_eq!(card["works"][0]["externalId"], "226632");
    let key = card["works"][0]["workKey"].as_str().unwrap();
    let details = app.json(&format!("/api/discover/work/{key}"), &[]).await;
    let track = details["workId"].as_str().unwrap();
    let store = store(app.dir.path()).await;
    for (n, best, count) in [(1, "HC", 2), (2, "TPB", 1)] {
        let span = Span::one(UnitKind::Volume, n as f64).unwrap();
        let auto = store.automatic_wanted(track, span, None).await.unwrap();
        let candidates = || {
            [("TPB", "Scan"), ("HC", "Digital")].map(|(id, q)| Candidate {
                categories: vec![],
                id: id.into(),
                name: format!("Absolute Batman {id} {n} ({q}).cbz"),
                bytes: None,
            })
        };
        let ranked = rank(&auto, candidates());
        assert_eq!(ranked.len(), count, "{auto:?}");
        assert_eq!(ranked[0].candidate.id, best);
        let exact = store.wanted(track, span, None).await.unwrap();
        assert_eq!(rank(&exact, candidates()).len(), 1);
    }
    let post =
        async || app.send("POST", REQUESTS, &[], Some(json!({"workKey":key,"unitKind":"volume","number":1}))).await;
    let (a, b) = tokio::join!(post(), post());
    assert_eq!(a.json()["id"], b.json()["id"]);
    assert_eq!(requested_numbers(&database(&app).await, track).await, [1.]);
}

#[tokio::test]
async fn manual_import_can_be_replaced_and_deletion_cancels_the_pending_swap() {
    let app = Instance::local(&["--acquire-enabled"]).await;
    let id = app.add("Island.epub", &fixtures::epub("Island", "en", "ltr")).await;
    let url = format!("/api/owner/editions/{id}");
    let start = app.send("POST", &format!("{url}/replace"), &[], Some(json!({}))).await;
    assert_eq!(start.status, StatusCode::OK, "{}", start.text());
    let request = start.json();
    assert_eq!(request["request"]["language"], "en");
    assert_eq!(app.json("/api/library", &[]).await["total"], 1);
    assert_eq!(app.send("DELETE", &url, &[], None).await.status, StatusCode::OK);
    let rows = app.json(REQUESTS, &[]).await;
    assert_eq!(rows["requests"][0]["id"], request["requestId"]);
    assert_eq!(rows["requests"][0]["phase"], "cancelled");
    assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    let db = database(&app).await;
    assert!(sqlx::query("PRAGMA foreign_key_check").fetch_all(&db).await.unwrap().is_empty());
}

#[tokio::test]
async fn catalogue_covers_require_a_session_and_reject_broken_or_tiny_cache_entries() {
    let base = listen(metadata()).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(dir.path(), json!({"mangaupdates_url":base}));
    let app = Instance::new(dir, &["--mode", "friends", "--acquire-config", &path]).await;
    let owner = app.owner().await;
    let card = app.json("/api/discover?q=Harbour&format=manga", &owner.who()).await;
    let key = card["works"][0]["workKey"].as_str().unwrap();
    let url = format!("/api/discover/cover/{key}");
    let path = app.dir.path().join(format!("data/covers/discover/{key}.jpg"));
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, [255, 216, 1]).unwrap();
    assert_eq!(app.get(&url, &owner.who()).await.status, StatusCode::NOT_FOUND);
    for (w, h) in [(16, 40), (40, 16), (32, 48)] {
        image::RgbImage::new(w, h).save(&path).unwrap();
        assert_eq!(app.get(&url, &[]).await.status, StatusCode::UNAUTHORIZED);
        let cover = app.get(&url, &owner.who()).await;
        if w <= 16 || h <= 16 {
            assert_eq!(cover.status, StatusCode::NOT_FOUND);
        } else {
            assert_eq!(cover.status, StatusCode::OK);
            assert_eq!(cover.header("cache-control"), "private, max-age=86400");
            assert_eq!(cover.header("content-type"), "image/jpeg");
            assert_eq!(cover.body, fs::read(&path).unwrap());
        }
    }
}

#[tokio::test]
async fn catalogue_art_survives_arrival_and_owner_can_grab_a_different_copy() {
    let search = |headers: HeaderMap, body: Bytes| async move {
        signed(&headers, &body);
        Json(json!([
            {"id":"a","name":"Island","token":"a","format_hint":"epub"},
            {"id":"b","name":"Island","token":"b","format_hint":"epub"},
            {"id":"c","name":"Island (French)","token":"c","format_hint":"epub"}
        ]))
    };
    let fetch = |headers: HeaderMap, body: Bytes| async move {
        signed(&headers, &body);
        let data: Value = serde_json::from_slice(&body).unwrap();
        assert_ne!(data["token"], "c");
        let text = format!("<html><body>The lighthouse at the edge of the island. {}</body></html>", data["token"]);
        fixtures::zip(&[
            ("mimetype", b"application/epub+zip"),
            ("META-INF/container.xml", br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
            ("book.opf",br#"<package><metadata><title>Island</title><language>en-US</language></metadata><manifest><item id="p" href="text.xhtml"/></manifest><spine><itemref idref="p"/></spine></package>"#),
            ("text.xhtml",text.as_bytes())
        ])
    };
    let base = listen(metadata().route("/v1/search", post(search)).route("/v1/fetch", post(fetch))).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({"open_library_url":base,"source_providers":[{"id":"source","url":base,"key_file":"key"}]}),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let work = app.json("/api/discover/open_library/OL1W", &[]).await;
    let key = work["workKey"].as_str().unwrap();
    let path = app.dir.path().join(format!("data/covers/discover/{key}.jpg"));
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    image::RgbImage::new(120, 170).save(&path).unwrap();
    let request = app.send("POST", REQUESTS, &[], Some(json!({"workKey":key,"language":"en-GB"}))).await;
    assert_eq!(request.status, StatusCode::CREATED, "{}", request.text());
    let tasks = app.server.start_background();
    let first = wait_for(&app, &[], "Ready to read").await;
    let old = first["editionId"].as_str().unwrap();
    let db = store(app.dir.path()).await;
    let track = work["workId"].as_str().unwrap();
    assert_eq!(db.held_in_language(track, Some("en")).await.unwrap(), [Span::BOOK]);
    assert!(db.held_in_language(track, Some("fr")).await.unwrap().is_empty());
    let cover = app.get(&format!("/api/editions/{old}/cover"), &[]).await;
    assert_eq!(cover.status, StatusCode::OK);
    assert!(image::load_from_memory(&cover.body).unwrap().width() > 16);
    let url = format!("{REQUESTS}/{}", first["id"].as_str().unwrap());
    let list = app.json(&format!("{url}/candidates"), &[]).await;
    safe(&list);
    let rows = list["candidates"].as_array().unwrap();
    assert_eq!(rows.iter().filter(|c| c["eligible"] == true).count(), 1);
    assert_eq!(rows.iter().filter(|c| c["current"] == true).count(), 1);
    let pick = rows.iter().find(|c| c["eligible"] == true).unwrap();
    let grab = app
        .send(
            "POST",
            &format!("{url}/grab"),
            &[],
            Some(json!({"revision":list["revision"],"candidateId":pick["candidateId"]})),
        )
        .await;
    assert_eq!(grab.status, StatusCode::OK, "{}", grab.text());
    let new_id = grab.json()["requestId"].clone();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let rows = app.json(REQUESTS, &[]).await;
            if let Some(next) =
                rows["requests"].as_array().unwrap().iter().find(|r| r["id"] == new_id && r["phase"] == "ready")
            {
                assert_ne!(next["editionId"], old);
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let shelf = app.json("/api/library", &[]).await;
    assert_eq!(shelf["total"], 1);
    assert_eq!(shelf["items"][0]["hasCover"], true);
    for task in tasks {
        task.abort()
    }
}

#[tokio::test]
async fn next_unowned_can_be_posted_verbatim_and_yields_to_the_owned_handoff() {
    let base = source().await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({
            "mangaupdates_url":base, "source_providers":[{"id":"source","url":base,"key_file":"key"}]
        }),
    );
    let app = Instance::new(dir, &["--mode", "friends", "--acquire-config", &path]).await;
    let owner = app.owner().await;
    let work = app.json(WORK, &owner.who()).await;
    let first = app.send("POST", REQUESTS, &owner.who(), Some(json!({"workId":work["workId"],"number":1}))).await;
    assert_eq!(first.status, StatusCode::CREATED);
    let tasks = app.server.start_background();
    let ready = wait_for(&app, &owner.who(), "Ready to read").await;
    let list = app.json("/api/library?group=series&status=unread", &owner.who()).await;
    let row = &list["items"][0];
    assert_eq!(row["editionId"], ready["editionId"]);
    assert!(row["nextEditionId"].is_null());
    assert!(row["nextTitle"].is_null());
    let sheet = format!("/api/library/series/{}", row["seriesId"].as_str().unwrap());
    let ask =
        json!({"workKey":work["workKey"],"workId":work["workId"],"unitKind":"volume","number":2.0,"label":"Vol. 2"});
    assert_eq!(row["nextUnowned"], ask);
    assert_eq!(app.json(&sheet, &owner.who()).await["items"][0]["nextUnowned"], ask);
    let grant = app.grant(&owner, Protocol::Api, &[Scope::Browse], &["manga"]).await;
    assert!(app.json("/api/library", &grant.who()).await["items"][0].get("nextUnowned").is_none());
    let next = app.send("POST", REQUESTS, &owner.who(), Some(ask)).await;
    assert_eq!(next.status, StatusCode::CREATED, "{}", next.text());
    assert_eq!(next.json()["span"]["start"], 2.);
    let sheet = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let sheet = app.json(&sheet, &owner.who()).await;
            assert!(sheet["items"][0].get("nextUnowned").is_none());
            if sheet["items"].as_array().unwrap().len() == 2 {
                break sheet;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let one = &sheet["items"][0];
    let two = &sheet["items"][1];
    assert_eq!(one["nextEditionId"], two["editionId"]);
    let page = app.json("/api/library?limit=1", &owner.who()).await;
    assert_eq!(page["items"][0]["nextEditionId"], two["editionId"]);
    assert_eq!(one["nextTitle"], two["title"]);
    assert_eq!(two["nextUnowned"]["label"], "Vol. 3");
    let hide = format!("/api/editions/{}/hide", two["editionId"].as_str().unwrap());
    assert_eq!(app.send("POST", &hide, &owner.who(), Some(json!({"hidden":true}))).await.status, StatusCode::OK);
    let list = app.json("/api/library", &owner.who()).await;
    assert_eq!(list["total"], 1);
    assert!(list["items"][0].get("nextUnowned").is_none());
    for task in tasks {
        task.abort();
    }
}

#[tokio::test]
async fn next_unowned_respects_chapter_counts_issue_gaps_and_collected_contents() {
    use readwan_acquire::{
        db::NewEdition,
        types::{EditionKind, UnitKind},
    };
    let mirror = Router::new()
        .route(
            "/series/8",
            get(|| async {
                Json(json!({"series_id":8, "title":"Tides", "type":"Manhwa",
             "status":"200 Chapters (Complete)\n13 Volumes (Complete)"}))
            }),
        )
        .route(
            "/api/series/9/",
            get(|| async {
                Json(json!({"id":9,"name":"Sea","year_began":2024,
            "language":"en","publisher":"/api/publisher/54/","issue_descriptors":["1","2","4"]}))
            }),
        );
    let app = all_catalogues(mirror).await;
    let engine = store(app.dir.path()).await;
    let webtoon = app.json("/api/discover/mangaupdates/8", &[]).await;
    let comic = app.json("/api/discover/gcd/9", &[]).await;
    let link = async |title: &str, kind: UnitKind, n: f64, work: &Value, shade: u8| {
        let id = app.add(&format!("{shade}.cbz"), &fixtures::comic(1, shade, None)).await;
        let patch = app
            .send("PATCH", &format!("/api/owner/editions/{id}"), &[], Some(json!({"series":title,"seriesOrdinal":n})))
            .await;
        assert_eq!(patch.status, StatusCode::OK);
        let binding = if kind == UnitKind::Issue { EditionKind::Issue } else { EditionKind::Chapter };
        engine
            .add_edition(
                work["workId"].as_str().unwrap(),
                &NewEdition::new(binding, Span::one(kind, n).unwrap()).owned_as(&id),
            )
            .await
            .unwrap();
        id
    };
    let ch = link("Tides", UnitKind::Chapter, 199., &webtoon, 10).await;
    let issue = link("Sea", UnitKind::Issue, 1., &comic, 11).await;
    let find = |data: &Value, id: &str| {
        data["items"].as_array().unwrap().iter().find(|r| r["editionId"] == id).unwrap().clone()
    };
    let list = app.json("/api/library", &[]).await;
    assert_eq!(
        find(&list, &ch)["nextUnowned"],
        json!({"workKey":webtoon["workKey"],"workId":webtoon["workId"],"unitKind":"chapter","number":200.0,"label":"Chapter 200"})
    );
    assert_eq!(find(&list, &issue)["nextUnowned"]["label"], "Issue 2");
    let final_ch = link("Tides", UnitKind::Chapter, 200., &webtoon, 12).await;
    let second = link("Sea", UnitKind::Issue, 2., &comic, 13).await;
    let list = app.json("/api/library", &[]).await;
    for id in [&final_ch, &second] {
        assert!(find(&list, id).get("nextUnowned").is_none());
    }
    // A collected edition in the same catalogue covers the successor even when it
    // does not appear on this reader's shelf as a separate issue.
    let db = database(&app).await;
    sqlx::query("UPDATE editions SET owned_library_edition_id=NULL WHERE owned_library_edition_id=?")
        .bind(&second)
        .execute(&db)
        .await
        .unwrap();
    engine
        .add_edition(
            comic["workId"].as_str().unwrap(),
            &NewEdition::new(EditionKind::Tpb, Span::one(UnitKind::Volume, 1.).unwrap())
                .holding(vec![Span::new(UnitKind::Issue, 1., 3.).unwrap()])
                .owned_as(&second),
        )
        .await
        .unwrap();
    let list = app.json("/api/library?q=11", &[]).await;
    assert!(find(&list, &issue).get("nextUnowned").is_none());
}

// Public search responses captured 2026-12-28. Only the relevant rows and fields
// are retained. Series data from the Grand Comics Database, CC BY-SA 4.0.
#[tokio::test]
async fn frozen_catalogues_rank_all_eight_titles_and_coalesce_the_cold_requests() {
    use axum::extract::Path as Route;
    macro_rules! fixture {
        ($name:literal) => {
            serde_json::from_str::<Value>(include_str!(concat!("catalogues/", $name, ".json"))).unwrap()
        };
    }
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let mirror = Router::new()
        .route(
            "/search.json",
            get(|Query(p): Query<HashMap<String, String>>| async move {
                assert!(p["fields"].contains("edition_count"));
                Json(match p["q"].as_str() {
                    "Xenocide" => fixture!("xen"),
                    "Project Hail Mary" => fixture!("hail"),
                    "Absolute Batman" => fixture!("batbook"),
                    _ => json!({"docs":[]}),
                })
            }),
        )
        .route(
            "/api/series/name/{name}/",
            get(|Route(name): Route<String>, Query(p): Query<HashMap<String, String>>| async move {
                Json(match name.as_str() {
                    "Ultimate Spider-Man" if p.get("page").is_some_and(|n| n == "3") => json!([]),
                    "Ultimate Spider-Man" if p.contains_key("page") => fixture!("spider2"),
                    "Ultimate Spider-Man" => fixture!("spider"),
                    "Absolute Batman" => fixture!("bat"),
                    "Solo Leveling" => fixture!("print"),
                    _ => json!([]),
                })
            }),
        )
        .route(
            "/api/series/{id}/",
            get(|Route(id): Route<String>| async move {
                Json(
                    fixture!("bat")["results"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|r| r["api_url"].as_str().unwrap().contains(&format!("/{id}/")))
                        .unwrap()
                        .clone(),
                )
            }),
        )
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
        .route(
            "/graphql",
            post(move |Json(body): Json<Value>| {
                counter.fetch_add(1, Ordering::SeqCst);
                async move {
                    let v = &body["variables"];
                    if v["id"] == 105398 {
                        return Json(json!({"data":{"Media":fixture!("solo")["data"]["Page"]["media"][0]}}));
                    }
                    Json(match v["search"].as_str().unwrap() {
                        "Solo Leveling" => fixture!("solo"),
                        "One Piece" => fixture!("piece"),
                        "Berserk" => fixture!("berserk"),
                        "Omniscient Reader" => fixture!("reader"),
                        _ => json!({"data":{"Page":{"media":[]}}}),
                    })
                }
            }),
        );
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({"open_library_url":base,"mangaupdates_url":base,"gcd_url":format!("{base}/api"),"anilist_url":format!("{base}/graphql")}),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    for (title, family, year) in [
        ("Solo Leveling", "webtoon", 2018),
        ("Xenocide", "book", 1991),
        ("Project Hail Mary", "book", 2021),
        ("Berserk", "manga", 1989),
        ("One Piece", "manga", 1997),
        ("Omniscient Reader", "webtoon", 2020),
        ("Ultimate Spider-Man", "comic", 2000),
        ("Absolute Batman", "comic", 2024),
    ] {
        let url = format!("/api/acquire/search?q={}&lang=en", title.replace(' ', "+"));
        let (result, duplicate) = tokio::join!(app.json(&url, &[]), app.json(&url, &[]));
        assert_eq!(duplicate, result);
        assert_eq!(result["failedFamilies"], json!([]), "{title}");
        let works = result["works"].as_array().unwrap();
        let first = &works[0];
        assert_eq!(first["title"], title);
        assert_eq!(first["formatFamily"], family);
        assert_eq!(first["firstYear"], year, "{title}");
        // These frozen GCD series rows contain no issue artwork, and the
        // offline fixture has no artwork service to verify a fallback.
        if family == "comic" {
            assert_eq!(first["coverPresent"], false, "{title}");
            assert!(first["coverUrl"].is_null());
        } else {
            assert_eq!(first["coverPresent"], true, "{title}");
            assert!(first["coverUrl"].as_str().unwrap().starts_with("/api/discover/cover/"));
        }
        if family == "webtoon" || family == "manga" {
            assert!(!first["creators"].as_array().unwrap().is_empty())
        }
        match title {
            "Solo Leveling" => {
                assert_eq!(first["secondaryFormats"], json!(["comic"]));
                assert_eq!(first["counts"]["chapters"], 201);
                assert_eq!(first["counts"]["volumes"], 15);
                assert_eq!(works.iter().filter(|r| r["title"] == title).count(), 1);
            }
            "Absolute Batman" => {
                assert_eq!(works.len(), 1, "{works:?}");
                let key = first["workKey"].as_str().unwrap();
                let detail = app.json(&format!("/api/acquire/canonical/{key}"), &[]).await;
                assert_eq!(detail["sections"], json!(["volume", "issue"]));
                let units = detail["editions"].as_array().unwrap();
                assert!(units.iter().any(|e| e["unitKind"] == "issue" && e["number"] == 25.));
                assert!(units.iter().any(|e| e["unitKind"] == "volume" && e["number"] == 1.));
            }
            "Ultimate Spider-Man" => {
                assert!(works.iter().any(|r| r["firstYear"] == 2024 && r["workKey"] != first["workKey"]))
            }
            "Xenocide" => {
                assert_eq!(works.len(), 1);
                assert_eq!(first["creators"][0], "Orson Scott Card");
                let books = app.json(&format!("{url}&format=book"), &[]).await;
                let choices = books["works"].as_array().unwrap();
                assert_eq!(choices.len(), 2);
                assert_eq!(choices[1]["creators"][0], "BookCaps Study Guides Staff");
                assert_eq!(choices[1]["alreadyOwned"], false);
            }
            _ => (),
        }
    }
    assert_eq!(calls.load(Ordering::SeqCst), 8);
}

#[tokio::test]
async fn solo_sheet_add_and_follow_share_the_search_record_and_reader_language() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let mirror = Router::new().route("/series/search", post(|| async { Json(json!({"results":[]})) })).route(
        "/graphql",
        post(move |Json(body): Json<Value>| {
            counter.fetch_add(1, Ordering::SeqCst);
            async move {
                assert_eq!(body["variables"]["search"], "Solo Leveling");
                Json(serde_json::from_str::<Value>(include_str!("catalogues/solo.json")).unwrap())
            }
        }),
    );
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(dir.path(), json!({"mangaupdates_url":base,"anilist_url":format!("{base}/graphql")}));
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let found = app.json("/api/acquire/search?q=Solo+Leveling&format=webtoon", &[]).await;
    let key = found["works"][0]["workKey"].as_str().unwrap();
    let detail = app.json(&format!("/api/acquire/canonical/{key}"), &[]).await;
    assert_eq!(detail["sections"], json!(["chapter", "volume"]));
    let volume = detail["editions"].as_array().unwrap().iter().find(|e| e["unitKind"] == "volume").unwrap();
    let add = app
        .send(
            "POST",
            REQUESTS,
            &[],
            Some(json!({"workKey":key,"workId":volume["workId"],
        "unitKind":"volume","editionId":volume["id"],"language":"en"})),
        )
        .await;
    assert_eq!(add.status, StatusCode::CREATED);
    let follow = app
        .send("POST", FOLLOWS, &[], Some(json!({"workKey":key,"unitKind":"chapter","language":"en","paused":true})))
        .await;
    assert_eq!(follow.status, StatusCode::CREATED);
    assert_eq!(follow.json()["language"], "en");
    let db = database(&app).await;
    let intent: (String, f64, String) =
        sqlx::query_as("SELECT unit_kind,number_start,language FROM acquisition_intents").fetch_one(&db).await.unwrap();
    assert_eq!(intent, ("volume".into(), 1., "en".into()));
    assert_eq!(sqlx::query_scalar::<_, String>("SELECT language FROM follows").fetch_one(&db).await.unwrap(), "en");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn apple_art_is_last_after_primary_and_isbn_and_never_uses_another_run() {
    use axum::extract::OriginalUri;
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let events = seen.clone();
    let mirror = Router::new()
        .route("/search.json",get(||async {Json(json!({"docs":[
            {"key":"/works/OL10W","title":"Xenocide","author_name":["Orson Scott Card"],
             "cover_i":10,"isbn":["9780306406157"],"first_publish_year":1991},
            {"key":"/works/OL11W","title":"Xenocide Anonymous"}
        ]}))}))
        .route("/series/name/{name}/",get(||async {Json(json!({"results":[
            {"id":1,"name":"Absolute Batman","language":"en","year_began":2024,"publisher":"/api/publisher/54/",
            "issue_descriptors":["1","2"]},
            {"id":2,"name":"Unknown","language":"en","year_began":2024}
        ]}))}))
        .fallback(get(move |OriginalUri(uri):OriginalUri, Query(p):Query<HashMap<String,String>>| {
            use axum::response::IntoResponse;
            events.lock().unwrap().push(uri.path().to_owned());
            async move {
                match uri.path() {
                    "/search" => {
                        assert_eq!(p["country"],"us");
                        assert_eq!(p["limit"],"15");
                        assert_eq!(p["media"],"ebook");
                        let hits = match p["term"].as_str() {
                            "Xenocide" => json!([
                                {"kind":"ebook","trackName":"Xenocide","artistName":"Larry Kollar","genres":["Books"],
                                    "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication/wrong/100x100bb.jpg"},
                                {"kind":"ebook","trackName":"Xenocide","artistName":"Orson Scott Card","genres":["Books"],
                                    "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication/right/100x100bb.jpg"}
                            ]),
                            "Absolute Batman" => json!([
                                {"kind":"ebook","trackName":"Absolute Batman (2025-) #1","genres":["Comics & Graphic Novels"],
                                    "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication/wrong/100x100bb.jpg"}
                            ]),
                            _ => panic!("unexpected query"),
                        };
                        Json(json!({"results":hits})).into_response()
                    }
                    "/image/thumb/Publication/right/600x600bb.jpg" => {
                        let mut bytes=Vec::new();
                        image::codecs::jpeg::JpegEncoder::new(&mut bytes).encode_image(&image::RgbImage::new(64,96)).unwrap();
                        ([("content-type","image/jpeg")],bytes).into_response()
                    }
                    _ => StatusCode::NOT_FOUND.into_response()
                }
            }
        }));
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({"open_library_url":base,"gcd_url":base,"itunes_url":format!("{base}/search")}),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let books = app.json("/api/acquire/search?q=Xenocide&format=book", &[]).await;
    let url = books["works"][0]["coverUrl"].as_str().unwrap();
    assert_eq!(books["works"][1]["coverPresent"], false);
    let (a, b) = tokio::join!(app.get(url, &[]), app.get(url, &[]));
    assert_eq!(a.status, StatusCode::OK);
    assert_eq!(a.body, b.body);
    assert_eq!(a.header("content-type"), "image/jpeg");
    assert_eq!(
        *seen.lock().unwrap(),
        ["/b/id/10-L.jpg", "/b/isbn/9780306406157-L.jpg", "/search", "/image/thumb/Publication/right/600x600bb.jpg"]
    );
    let runs = app.json("/api/acquire/search?q=Absolute+Batman&format=comic", &[]).await;
    let run = &runs["works"][0];
    assert_eq!(run["coverPresent"], false);
    assert!(run["coverUrl"].is_null());
    let url = format!("/api/discover/cover/{}", run["workKey"].as_str().unwrap());
    for _ in 0..2 {
        assert_eq!(app.get(&url, &[]).await.status, StatusCode::NOT_FOUND);
    }
    assert_eq!(seen.lock().unwrap()[4..], ["/search"]);
}

#[tokio::test]
async fn hardcover_popularity_art_and_reprints_survive_opening_the_book() {
    let mirror = Router::new()
        .route(
            "/graphql",
            post(|Json(request): Json<Value>| async move {
                let mut book = json!({"id":1,"slug":"xenocide","title":"Xenocide","release_year":1991,
                "users_count":1991,"image":{"url":"https://assets.hardcover.app/xeno.jpg"}});
                if request["query"].as_str().unwrap().contains("search(") {
                    book["author_names"] = json!(["Orson Scott Card"]);
                    book["isbns"] = json!(["9780312850562", "9780099194415"]);
                    Json(json!({"data":{"search":{"results":{"hits":[{"document":book}]}}}}))
                } else {
                    assert_eq!(request["variables"]["id"], 1);
                    book["contributions"] = json!([{"author":{"name":"Orson Scott Card"}}]);
                    book["editions"] = json!([
                        {"title":"Xenocide","isbn_13":"9780312850562","language":{"code2":"en"}},
                        {"title":"Xenocide","isbn_13":"9780312861872","language":{"code2":"en"}}
                    ]);
                    Json(json!({"data":{"books":[book]}}))
                }
            }),
        )
        .route(
            "/search.json",
            get(|| async {
                Json(json!({"docs":[
                    {"key":"/works/OL1W","title":"Xenocide","author_name":["Card, Orson Scott"],
                     "edition_count":38,"language":["eng"],"first_publish_year":1992,
                     "isbn":["0312850565","9780812509250"],"cover_i":10564838},
                    {"key":"/works/OL2W","title":"Xenocide","author_name":["Another Writer"],
                     "edition_count":500,"language":["eng"],"first_publish_year":1987,"cover_i":1}
                ]}))
            }),
        )
        .route("/works/OL1W.json", get(|| async { Json(json!({"type":{"key":"/type/work"},"title":"Xenocide"})) }))
        .route(
            "/works/OL1W/editions.json",
            get(|| async {
                Json(json!({"entries":[
                    {"key":"/books/OL2M","title":"Xenocide","isbn_10":["0312850565"]},
                    {"key":"/books/OL3M","title":"Xenocide","isbn_13":["9780812509250"]},
                    {"key":"/books/OL4M","title":"Xenocide","isbn_13":["9780356501864"]}
                ]}))
            }),
        )
        .route(
            "/xeno.jpg",
            get(|| async {
                let mut bytes = Vec::new();
                image::codecs::jpeg::JpegEncoder::new(&mut bytes).encode_image(&image::RgbImage::new(64, 96)).unwrap();
                ([("content-type", "image/jpeg")], bytes)
            }),
        );
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({"open_library_url":base,
        "hardcover":{"url":base,"key_file":"key"},"itunes_url":format!("{base}/search")}),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let search = "/api/acquire/search?q=Xenocide&format=book";
    let found = app.json(search, &[]).await;
    assert_eq!(found["works"].as_array().unwrap().len(), 2);
    let card = &found["works"][0];
    assert_eq!(card["firstYear"], 1991);
    assert_eq!(card["sources"].as_array().unwrap().len(), 2);
    assert_eq!(card["isbns"], json!(["9780099194415", "9780312850562", "9780812509250"]));
    assert_eq!(found["works"][1]["creators"], json!(["Another Writer"]));
    assert_eq!(app.get(card["coverUrl"].as_str().unwrap(), &[]).await.status, StatusCode::OK);
    let key = card["workKey"].as_str().unwrap();
    let sheet = app.json(&format!("/api/acquire/canonical/{key}"), &[]).await;
    assert_eq!(
        sheet["isbns"],
        json!(["9780099194415", "9780312850562", "9780312861872", "9780356501864", "9780812509250"])
    );
    let editions = sheet["editions"].as_array().unwrap();
    assert_eq!(editions.len(), 4);
    let edition = editions.iter().find(|e| e["isbn"] == "9780812509250").unwrap();
    let again = app.json(search, &[]).await;
    assert_eq!(again["works"].as_array().unwrap().len(), 2);
    assert_eq!(again["works"][0]["workKey"], key);
    assert_eq!(again["works"][0]["isbns"], sheet["isbns"]);
    let add = app
        .send(
            "POST",
            REQUESTS,
            &[],
            Some(json!({"workKey":key,"workId":edition["workId"],
        "editionId":edition["editionId"],"language":"en"})),
        )
        .await;
    assert_eq!(add.status, StatusCode::CREATED);
    assert_eq!(add.json()["workId"], edition["workId"]);
}

#[tokio::test]
async fn publication_collision_retry_same_bytes_and_remount() {
    use readwan_acquire::{
        verifier::Stage,
        worker::{Sources, Worker},
    };
    let app = Instance::local(&["--acquire-enabled"]).await;
    let bytes = fixtures::comic(2, 65, None);
    let id = app.add("loose.cbz", &bytes).await;
    let engine = store(app.dir.path()).await;
    let work = engine.add_work(&NewWork::new(FormatFamily::Manga, "Harbour")).await.unwrap();
    let response = app.send("POST", REQUESTS, &[], Some(json!({"workId":work.id,"number":2}))).await.json();
    let intent_id = response["id"].as_str().unwrap();
    let mut intent = engine.intent(intent_id).await.unwrap();
    for state in [State::Searching, State::Queued, State::Downloading] {
        intent = engine.transition(intent_id, intent.generation, &Move::to(state)).await.unwrap();
    }
    let root = app.dir.path().join("data/acquisition");
    let job = &engine.jobs_of(intent_id).await.unwrap()[0];
    let stage = Stage::new(&root, &job.id).unwrap();
    fs::write(stage.file(), &bytes).unwrap();
    let (worker, _) = Worker::start(engine.clone(), &root, Sources::default()).await.unwrap();
    assert_eq!(worker.run(intent).await.unwrap().state, State::Imported);
    let db = database(&app).await;
    let path: String = sqlx::query_scalar("SELECT path FROM pending_publications WHERE intent_id=?")
        .bind(intent_id)
        .fetch_one(&db)
        .await
        .unwrap();
    let target = app.library().join(Path::new(&path).file_name().unwrap());
    fs::write(&target, b"existing file").unwrap();
    assert_eq!(app.json(REQUESTS, &[]).await["requests"][0]["stageCode"], "indexing");
    let tasks = app.server.start_background();
    let conflict = wait_for(&app, &[], "Needs attention").await;
    assert_eq!(conflict["stageCode"], "needs_attention");
    assert_eq!(conflict["canRetry"], true);
    assert_eq!(fs::read(&target).unwrap(), b"existing file");
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT retry_at IS NULL AND reason IS NOT NULL FROM pending_publications")
            .fetch_one(&db)
            .await
            .unwrap()
    );
    fs::remove_file(&target).unwrap();
    assert_eq!(
        app.send("POST", &format!("{REQUESTS}/{intent_id}/retry"), &[], None).await.status,
        StatusCode::ACCEPTED
    );
    let ready = wait_for(&app, &[], "Ready to read").await;
    assert_eq!(ready["editionId"], id);
    assert_eq!(ready["stageCode"], "ready");
    assert_eq!(ready["unitKind"], "volume");
    assert_eq!(ready["unitStart"], 2.);
    assert_eq!(ready["unitEnd"], 2.);
    assert_eq!(ready["qualityTier"], "B");
    let shelf = app.json("/api/library", &[]).await;
    assert_eq!(shelf["total"], 1);
    assert_eq!(shelf["items"][0]["seriesOrdinal"], 2.);
    assert_eq!(shelf["items"][0]["unitKind"], "volume");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM pending_publications").fetch_one(&db).await.unwrap(),
        0
    );
    fs::remove_file(app.library().join("loose.cbz")).unwrap();
    let away = app.dir.path().join("away.cbz");
    fs::rename(&target, &away).unwrap();
    app.server.app.scan_library().await.unwrap();
    let offline = app.json(REQUESTS, &[]).await;
    assert_eq!(offline["requests"][0]["stageCode"], "offline");
    assert_eq!(offline["requests"][0]["stage"], "Offline");
    fs::rename(&away, &target).unwrap();
    app.server.app.scan_library().await.unwrap();
    assert_eq!(app.json(REQUESTS, &[]).await["requests"][0]["stageCode"], "ready");
    for task in tasks {
        task.abort();
    }
}

#[tokio::test]
async fn worker_recovers_an_abandoned_search_without_reopening_the_server() {
    let app = Instance::local(&["--acquire-enabled"]).await;
    let db = store(app.dir.path()).await;
    let work = db.add_work(&NewWork::new(FormatFamily::Book, "Island")).await.unwrap();
    let request = app.send("POST", REQUESTS, &[], Some(json!({"workId":work.id}))).await.json();
    let id = request["id"].as_str().unwrap();
    let current = db.intent(id).await.unwrap();
    db.transition(id, current.generation, &Move::to(State::Searching)).await.unwrap();
    let tasks = app.server.start_background();
    let recovered = wait_for(&app, &[], "Needs attention").await;
    assert_eq!(recovered["id"], id);
    assert_eq!(recovered["stageCode"], "needs_attention");
    assert_eq!(db.jobs_of(id).await.unwrap().len(), 2);
    for task in tasks {
        task.abort();
    }
}

#[tokio::test]
async fn repeated_editions_share_a_source_and_fresh_search_bypasses_the_cache() {
    let calls = Arc::new(AtomicUsize::new(0));
    let seen = calls.clone();
    let mirror = Router::new()
        .route(
            "/search.json",
            get(move || {
                seen.fetch_add(1, Ordering::SeqCst);
                async {
                    Json(json!({"docs": [
                        {"key":"/works/OL1W","title":"Island","author_name":["Ada"],"cover_i":1},
                        {"key":"/works/OL2W","title":"Island","author_name":["Ada"],"cover_i":2}
                    ]}))
                }
            }),
        )
        .route("/works/{work}", get(|| async { Json(json!({"type":{"key":"/type/work"}})) }))
        .route("/works/{id}/editions.json", get(|| async { Json(json!({"size":500,"entries":[]})) }));
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(dir.path(), json!({"open_library_url":base}));
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let url = "/api/discover?q=Island&format=book";
    let result = app.json(url, &[]).await;
    assert_eq!(result["works"].as_array().unwrap().len(), 1);
    let card = &result["works"][0];
    assert_eq!(card["sources"].as_array().unwrap().len(), 1);
    assert_eq!(card["sources"][0]["url"], card["attributionUrl"]);
    app.json(url, &[]).await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    app.json(&format!("{url}&fresh=1"), &[]).await;
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let key = card["workKey"].as_str().unwrap();
    let detail = app.json(&format!("/api/discover/work/{key}"), &[]).await;
    assert_eq!(detail["sources"], card["sources"]);
    assert_eq!(detail["partial"], false);
}

fn dune_comic() -> Value {
    json!({"id":71, "name":"Dune", "language":"en", "year_began":2020,
        "publishing_format":"ongoing series", "issue_descriptors":["1","2"],
        "active_issues":["/api/issue/1/","/api/issue/2/"]})
}

#[tokio::test]
async fn discover_reports_interrupted_catalogues_even_when_the_first_page_is_empty() {
    for populated in [false, true] {
        let requests = Arc::new(AtomicUsize::new(0));
        let count = requests.clone();
        let mirror = Router::new().route(
            "/api/series/name/Dune/",
            get(move |Query(params): Query<HashMap<String, String>>| {
                let n = count.fetch_add(1, Ordering::SeqCst);
                async move {
                    match (n, params.get("page").map(String::as_str)) {
                        (0, None) => {
                            let rows = if populated {
                                vec![dune_comic()]
                            } else {
                                vec![json!({"id":70, "name":"", "language":"en", "year_began":2020})]
                            };
                            (StatusCode::OK, Json(json!({"results":rows,"next":"?page=2"})))
                        }
                        (1, Some("2")) | (3..=5, None) => (StatusCode::SERVICE_UNAVAILABLE, Json(Value::Null)),
                        (2, None) => (StatusCode::OK, Json(json!({"results":[]}))),
                        _ => panic!("unexpected page {n}: {params:?}"),
                    }
                }
            }),
        );
        let app = all_catalogues(mirror).await;
        let url = "/api/discover?q=Dune&format=comic";
        let interrupted = app.json(url, &[]).await;
        assert_eq!(requests.load(Ordering::SeqCst), 2);
        assert_eq!(interrupted["partial"], true);
        assert_eq!(interrupted["failedFamilies"], json!(["comic"]));
        assert_eq!(interrupted["unansweredFamilies"], json!([]));
        assert_eq!(interrupted["partialFamilies"], if populated { json!(["comic"]) } else { json!([]) });
        assert_eq!(interrupted["works"].as_array().unwrap().len(), usize::from(populated));
        if populated {
            assert_eq!(interrupted["works"][0]["externalId"], "71");
        }
        // Neither an empty nor a populated partial response can poison the cache.
        let complete = app.json(url, &[]).await;
        assert_eq!(complete["partial"], false);
        assert_eq!(complete["failedFamilies"], json!([]));
        assert_eq!(complete["works"], json!([]));
        assert_eq!(app.json(url, &[]).await, complete);
        assert_eq!(requests.load(Ordering::SeqCst), 3);
        let failed = app.get(&format!("{url}&fresh=1"), &[]).await;
        assert_eq!(failed.status, StatusCode::BAD_GATEWAY);
        assert_eq!(requests.load(Ordering::SeqCst), 6);
    }
}

#[tokio::test]
async fn discover_all_and_books_lead_with_the_same_sparse_novel() {
    let mirror = Router::new()
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
        .route("/api/series/name/Dune/", get(|| async { Json(json!({"results":[dune_comic()]})) }))
        .route(
            "/search.json",
            get(|| async {
                Json(json!({"docs":[{"key":"/works/OL11W", "title":"Dune", "author_name":["Frank Herbert"],
                    "first_publish_year":1965, "cover_i":11, "edition_count":1, "language":["eng"]}]}))
            }),
        );
    let app = all_catalogues(mirror).await;
    for format in ["", "book"] {
        let results = app.json(&format!("/api/discover?q=Dune&format={format}"), &[]).await;
        assert_eq!(results["partial"], false, "{results}");
        let first = &results["works"][0];
        assert_eq!(first["formatFamily"], "book");
        assert_eq!(first["firstYear"], 1965);
        assert_eq!(first["creators"], json!(["Frank Herbert"]));
        if format == "book" {
            assert_eq!(results["works"].as_array().unwrap().len(), 1);
        }
    }
}

#[tokio::test]
async fn metron_follows_empty_and_populated_pages_and_retries_only_interruptions() {
    for nrows in [0, 10] {
        for fail_once in [false, true] {
            let calls = Arc::new(AtomicUsize::new(0));
            let seen = calls.clone();
            let mirror =
                Router::new().route("/series/name/Island/", get(|| async { Json(json!({"results":[]})) })).route(
                    "/series/",
                    get(move |Query(params): Query<HashMap<String, String>>| {
                        let n = seen.fetch_add(1, Ordering::SeqCst);
                        async move {
                            assert_eq!(params["q"], "Island");
                            if params.get("page").is_some_and(|p| p == "2") {
                                if fail_once && n == 1 {
                                    return (StatusCode::SERVICE_UNAVAILABLE, Json(Value::Null));
                                }
                                return (
                                    StatusCode::OK,
                                    Json(json!({"count":nrows+1,"next":null,"results":[
                                        {"id":11,"series":"Island","year_began":2015}
                                    ]})),
                                );
                            }
                            let rows = if nrows == 0 {
                                vec![json!({"id":99,"series":"","year_began":2000})]
                            } else {
                                (1..=nrows)
                                    .map(|id| {
                                        json!({"id":id,"series":format!("Island Chronicles {id}"),
                                "year_began":2000+id})
                                    })
                                    .collect::<Vec<_>>()
                            };
                            (StatusCode::OK, Json(json!({"count":nrows+1,"next":"?q=Island&page=2","results":rows})))
                        }
                    }),
                );
            let base = listen(mirror).await;
            let dir = tempfile::tempdir().unwrap();
            let path = write_settings(dir.path(), json!({"gcd_url":base,"metron":{"url":base,"password_file":"key"}}));
            let app = Instance::new(dir, &["--acquire-config", &path, "--metron-user", "reader"]).await;
            let url = "/api/discover?q=Island&format=comic";
            if fail_once {
                let interrupted = app.json(url, &[]).await;
                assert_eq!(interrupted["partial"], true);
                assert_eq!(interrupted["failedFamilies"], json!(["comic"]));
                assert_eq!(interrupted["unansweredFamilies"], json!([]));
                assert_eq!(interrupted["partialFamilies"], if nrows > 0 { json!(["comic"]) } else { json!([]) });
                assert_eq!(interrupted["works"].as_array().unwrap().len(), nrows);
            }
            let complete = app.json(url, &[]).await;
            assert_eq!(complete["partial"], false);
            assert_eq!(complete["failedFamilies"], json!([]));
            assert_eq!(complete["partialFamilies"], json!([]));
            assert_eq!(complete["works"][0]["title"], "Island");
            assert_eq!(app.json(url, &[]).await, complete);
            assert_eq!(calls.load(Ordering::SeqCst), if fail_once { 4 } else { 2 });
        }
    }
}

#[tokio::test]
async fn popular_searches_with_more_hits_than_the_window_have_no_failure_banner() {
    let calls = Arc::new(AtomicUsize::new(0));
    let seen = calls.clone();
    let mirror = Router::new()
        .route("/search.json", get(|| async { Json(json!({"docs":[]})) }))
        .route("/api/series/name/{name}/", get(|| async { Json(json!({"results":[]})) }))
        .route(
            "/series/search",
            post(move |Json(body): Json<Value>| {
                seen.fetch_add(1, Ordering::SeqCst);
                async move {
                    assert!(body["page"].is_null());
                    let rows = (1..=50)
                        .map(|id| {
                            json!({"record":{
                                "series_id":id, "title":format!("{} {id}", body["search"].as_str().unwrap()),
                                "type":if id <= 25 {"Manga"} else {"Webtoon"}
                            }})
                        })
                        .collect::<Vec<_>>();
                    Json(json!({"total_hits":999,"results":rows}))
                }
            }),
        );
    let app = all_catalogues(mirror).await;
    for q in ["Dune", "Absolute+Batman", "Solo+Leveling", "Moby-Dick", "Naruto", "One+Piece", "Saga", "Berserk"] {
        let url = format!("/api/discover?q={q}");
        let reply = app.json(&url, &[]).await;
        assert_eq!(reply["partial"], false, "{q}");
        assert_eq!(reply["failedFamilies"], json!([]), "{q}");
        assert_eq!(reply["partialFamilies"], json!([]), "{q}");
        // The catalogue still supplies a full page for each family. The reader
        // receives a bounded window and narrowing the format uses the same page.
        assert_eq!(reply["works"].as_array().unwrap().len(), 12, "{q}");
        for family in ["manga", "webtoon"] {
            let narrowed = app.json(&format!("{url}&format={family}"), &[]).await;
            assert_eq!(narrowed["works"].as_array().unwrap().len(), 20);
            assert!(
                narrowed["works"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|r| r["formatFamily"] == family)
            );
            assert_eq!(narrowed["partial"], false);
        }
        assert_eq!(app.json(&url, &[]).await, reply);
    }
    assert_eq!(calls.load(Ordering::SeqCst), 8);
}

#[tokio::test]
async fn absolute_batman_verified_art_leads_and_cached_misses_stay_off_cards() {
    use axum::{extract::OriginalUri, response::IntoResponse};
    let misses = Arc::new(AtomicUsize::new(0));
    let count = misses.clone();
    let mirror = Router::new()
        .route("/search.json", get(|| async {
            Json(json!({"docs":[
                {"key":"/works/OL16586709W","title":"Absolute Batman hush","cover_i":749064},
                {"key":"/works/OL21338785W","title":"Absolute Batman : the Dark Knight","author_name":["Frank Miller"],"cover_i":13193524},
                {"key":"/works/OL17470836W","title":"Absolute Batman Robin Batman Reborn","author_name":["Grant Morrison"],"cover_i":7643862},
                {"key":"/works/OL21083898W","title":"Absolute Batman Incorporated","isbn":["9781401251215"]},
                {"key":"/works/OL21130612W","title":"Absolute Batman Year One","author_name":["Frank Miller"],"first_publish_year":2016,"isbn":["9781401243791"]},
                {"key":"/works/OL45337868W","title":"Absolute Batman: The Long Halloween (2026 Edition)","isbn":["9781799506584"]}
            ]}))
        }))
        .route("/series/name/Absolute%20Batman/", get(|| async {
            Json(json!({"results":[batman_trade(),
                {"id":108742,"name":"Absolute Batman: Year One","language":"en","year_began":2017,"publisher":"/api/publisher/54/","issue_descriptors":["1","2"]},
                {"id":228397,"name":"Absolute Batman 2025 Annual","language":"en","year_began":2025,"publisher":"/api/publisher/54/","issue_descriptors":["1"]}
            ]}))
        }))
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
        .route("/", post(|| async { Json(json!({"data":{"Page":{"media":[]}}})) }))
        .route("/search", get(|Query(p): Query<HashMap<String, String>>| async move {
            let title = &p["term"];
            let results = if matches!(title.as_str(), "Absolute Batman" | "Absolute Batman 2025 Annual") {
                vec![json!({"kind":"ebook","trackName":format!("{title} (2025-) #1"),"genres":["Comics & Graphic Novels"],
                    "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication/right/100x100bb.jpg"})]
            } else { vec![] };
            Json(json!({"results":results}))
        }))
        .fallback(get(move |OriginalUri(uri): OriginalUri| {
            let count = count.clone();
            async move {
                match uri.path() {
                    "/b/id/13193524-L.jpg" | "/b/id/7643862-L.jpg" | "/image/thumb/Publication/right/600x600bb.jpg" => {
                        let mut bytes = Vec::new();
                        image::codecs::jpeg::JpegEncoder::new(&mut bytes).encode_image(&image::RgbImage::new(64,96)).unwrap();
                        ([("content-type","image/jpeg")],bytes).into_response()
                    }
                    _ => {
                        count.fetch_add(1, Ordering::SeqCst);
                        StatusCode::NOT_FOUND.into_response()
                    }
                }
            }
        }));
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({"open_library_url":base,"gcd_url":base,"mangaupdates_url":base,
        "itunes_url":format!("{base}/search")}),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let url = "/api/discover?q=Absolute+Batman";
    let result = app.json(url, &[]).await;
    assert_eq!(result["partial"], false, "{result}");
    let rows = result["works"].as_array().unwrap();
    assert_eq!(rows.len(), 5);
    assert_eq!(rows[0]["title"], "Absolute Batman");
    for (index, row) in rows.iter().enumerate() {
        let present =
            matches!(row["externalId"].as_str().unwrap(), "226633" | "228397" | "OL21338785W" | "OL17470836W");
        assert_eq!(row["coverPresent"], present, "{}", row["title"]);
        assert_eq!(present, index < 4, "{}", row["title"]);
        let endpoint = format!("/api/discover/cover/{}", row["workKey"].as_str().unwrap());
        let response = app.get(&endpoint, &[]).await;
        assert_eq!(response.status, if present { StatusCode::OK } else { StatusCode::NOT_FOUND });
        if present {
            assert_eq!(row["coverUrl"], endpoint);
            assert_eq!(response.header("content-type"), "image/jpeg");
        } else {
            assert!(row["coverUrl"].is_null());
        }
    }
    assert_eq!(misses.load(Ordering::SeqCst), 4);
    assert_eq!(app.json(url, &[]).await, result);
    assert_eq!(misses.load(Ordering::SeqCst), 4, "misses must be cached too");
}

#[tokio::test]
async fn discovery_ranks_the_issue_year_even_when_the_card_selects_a_later_trade() {
    let issue = || {
        json!({
            "id":216143,"name":"Absolute Batman","language":"en","year_began":2024,
            "publisher":"/api/publisher/54/","issue_descriptors":["1","2","3","4"]
        })
    };
    let mirror = Router::new()
        .route(
            "/series/name/Absolute%20Batman/",
            get(move || async move { Json(json!({"results":[issue(), batman_trade()]})) }),
        )
        .route(
            "/series/name/Absolute%20Batman/year/2024/",
            get(move || async move { Json(json!({"results":[issue()]})) }),
        )
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
        .route("/", post(|| async { Json(json!({"data":{"Page":{"media":[]}}})) }))
        .route(
            "/search.json",
            get(|| async {
                Json(json!({"docs":[{
                    "key":"/works/OL1W","title":"Absolute Batman","author_name":["Alex Smith"],
                    "first_publish_year":1990,"cover_i":123
                }]}))
            }),
        );
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({"open_library_url":base, "gcd_url":base, "mangaupdates_url":base}),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    // Remember both bindings before the catalogue applies its year filter.
    let initial = app.json("/api/discover?q=Absolute+Batman&format=comic", &[]).await;
    assert_eq!(initial["works"][0]["counts"]["issues"], 4);
    assert_eq!(initial["works"][0]["counts"]["volumes"], 3);
    let result = app.json("/api/discover?q=Absolute+Batman+TPB+2024", &[]).await;
    assert_eq!(result["partial"], false, "{result}");
    let rows = result["works"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "{result}");
    assert_eq!(rows[0]["externalId"], "226633", "{result}");
    assert_eq!(rows[0]["firstYear"], 2024);
    assert_eq!(rows[1]["firstYear"], 1990);
}

#[tokio::test]
async fn discovery_checks_every_visible_cover_and_keeps_sparse_results() {
    use axum::{extract::OriginalUri, response::IntoResponse};
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let mirror = Router::new()
        .route(
            "/search.json",
            get(|| async {
                let docs = (1..=14)
                    .map(|n| {
                        json!({
                            "key":format!("/works/OL{n}W"),"title":format!("Shore {n:02}"),"cover_i":n
                        })
                    })
                    .collect::<Vec<_>>();
                Json(json!({"docs":docs}))
            }),
        )
        .fallback(get(move |OriginalUri(uri): OriginalUri| {
            count.fetch_add(1, Ordering::SeqCst);
            async move {
                if matches!(uri.path(), "/b/id/11-L.jpg" | "/b/id/14-L.jpg") {
                    let mut bytes = Vec::new();
                    image::codecs::jpeg::JpegEncoder::new(&mut bytes)
                        .encode_image(&image::RgbImage::new(64, 96))
                        .unwrap();
                    return ([("content-type", "image/jpeg")], bytes).into_response();
                }
                StatusCode::NOT_FOUND.into_response()
            }
        }));
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({"open_library_url":base,"itunes_url":format!("{base}/search")}),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let url = "/api/discover?q=Shore&format=book";
    let result = app.json(url, &[]).await;
    let rows = result["works"].as_array().unwrap();
    assert_eq!(rows.len(), 14);
    assert_eq!(calls.load(Ordering::SeqCst), 14);
    assert_eq!(rows[0]["externalId"], "OL11W");
    assert_eq!(rows[1]["externalId"], "OL14W");
    assert_eq!(rows[1]["coverPresent"], true);
    assert_eq!(rows[0]["coverPresent"], true);
    assert!(
        rows[2..]
            .iter()
            .all(|r| r["coverPresent"] == false && r["coverUrl"].is_null())
    );
    for (id, status) in [("OL14W", StatusCode::OK), ("OL13W", StatusCode::NOT_FOUND)] {
        let row = rows.iter().find(|r| r["externalId"] == id).unwrap();
        let endpoint = format!("/api/discover/cover/{}", row["workKey"].as_str().unwrap());
        assert_eq!(app.get(&endpoint, &[]).await.status, status);
        let next = app.json(url, &[]).await;
        assert_eq!(next["works"][0]["externalId"], "OL11W");
        assert_eq!(next["works"][1]["externalId"], "OL14W");
        assert_eq!(next["works"][1]["coverPresent"], true);
        assert_eq!(next["works"][2]["coverPresent"], false);
    }
    assert_eq!(calls.load(Ordering::SeqCst), 14);
}

// Search fields captured 2026-12-30. Grand Comics Database series data CC BY-SA 4.0.
// The local mirror supplies synthetic images and Hardcover identifiers.
#[tokio::test]
async fn print_search_across_four_catalogues_keeps_one_covered_run() {
    let fixture: Value = serde_json::from_str(include_str!("catalogues/print-search.json")).unwrap();
    let rows = |name: &str, count| {
        assert_eq!(fixture[name].as_array().unwrap().len(), count);
        fixture[name].clone()
    };
    let docs = rows("open_library", 25);
    let comics = rows("gcd", 25);
    let hits = rows("hardcover", 25);
    let strips = rows("mangaupdates", 32);
    let mirror = Router::new()
        .route("/search.json", get(move || async move { Json(json!({"docs":docs})) }))
        .route(
            "/series/name/Absolute%20Batman/",
            get(move || async move { Json(json!({"results":comics})) }),
        )
        .route(
            "/graphql",
            post(move || async move { Json(json!({"data":{"search":{"results":{"hits":hits}}}})) }),
        )
        .route(
            "/series/search",
            post(move || async move { Json(json!({"results":strips})) }),
        )
        .route("/", post(|| async { Json(json!({"data":{"Page":{"media":[]}}})) }))
        .route("/search", get(|| async { Json(json!({"results":[]})) }))
        .fallback(get(|| async {
            let mut bytes = Vec::new();
            image::codecs::jpeg::JpegEncoder::new(&mut bytes)
                .encode_image(&image::RgbImage::new(64, 96))
                .unwrap();
            ([("content-type", "image/jpeg")], bytes)
        }));
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({"open_library_url":base,"gcd_url":base,
        "mangaupdates_url":base,"hardcover":{"url":base,"key_file":"key"},"itunes_url":format!("{base}/search")}),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let url = "/api/discover?q=Absolute+Batman";
    let result = app.json(url, &[]).await;
    assert_eq!(result["partial"], false, "{result}");
    let cards = result["works"].as_array().unwrap();
    let titles: Vec<_> = cards.iter().map(|c| c["title"].as_str().unwrap()).collect();
    assert_eq!(cards.len(), 10, "{titles:?}");
    let lead = &cards[0];
    assert_eq!(lead["title"], "Absolute Batman");
    assert_eq!(lead["firstYear"], 2024);
    assert_eq!(lead["formatFamily"], "comic");
    assert_eq!(lead["creators"], json!(["Scott Snyder", "Nick Dragotta"]));
    assert_eq!(lead["counts"], json!({"issues":25,"volumes":3}));
    assert_eq!(lead["coverPresent"], true);
    let cover = app.get(lead["coverUrl"].as_str().unwrap(), &[]).await;
    assert_eq!(cover.status, StatusCode::OK);
    assert_eq!(cover.header("content-type"), "image/jpeg");
    for name in [
        "Absolute Batman",
        "Absolute Batman: Year One",
        "Absolute Batman: The Long Halloween",
        "Absolute Batman 2025 Annual",
        "Absolute Batman: Ark-M",
        "Absolute Batman and Robin: Batman Reborn",
        "Absolute Batman Zero Year",
        "Absolute Batman Hush",
        "Absolute Batman Incorporated",
        "Absolute Batman: The Dark Knight",
    ] {
        assert_eq!(titles.iter().filter(|t| **t == name).count(), 1, "{titles:?}");
    }
    let halloween = cards.iter().find(|c| c["title"] == "Absolute Batman: The Long Halloween").unwrap();
    assert_eq!(halloween["creators"], json!(["Jeph Loeb"]));
    for card in cards {
        assert!(
            card["title"].as_str().unwrap().starts_with("Absolute Batman"),
            "{titles:?}"
        );
        assert!(card["coverPresent"] == true || !card["creators"].as_array().unwrap().is_empty());
    }
    assert_eq!(app.json(url, &[]).await, result);
}

#[tokio::test]
async fn uncached_comic_details_use_the_print_cover_without_adopting_book_editions() {
    let run = || {
        json!({
            "id":216143,"name":"Absolute Batman","year_began":2024,"language":"en",
            "publisher":"/api/publisher/54/","issue_descriptors":["1","2"]
        })
    };
    let mirror = Router::new()
        .route(
            "/series/name/Absolute%20Batman/",
            get(move || async move { Json(json!([run()])) }),
        )
        .route("/series/216143/", get(move || async move { Json(run()) }))
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
        .route("/", post(|| async { Json(json!({"data":{"Page":{"media":[]}}})) }))
        .route(
            "/search.json",
            get(|| async {
                Json(json!({"docs":[{
                    "key":"/works/OL1W","title":"Absolute Batman #1","first_publish_year":2024,
                    "author_name":["Scott Snyder","Nick Dragotta"],"cover_i":123
                }]}))
            }),
        )
        .route(
            "/b/id/123-L.jpg",
            get(|| async {
                let mut bytes = Vec::new();
                image::codecs::jpeg::JpegEncoder::new(&mut bytes)
                    .encode_image(&image::RgbImage::new(64, 96))
                    .unwrap();
                ([("content-type", "image/jpeg")], bytes)
            }),
        );
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(
        dir.path(),
        json!({
            "open_library_url":base,"gcd_url":base,"mangaupdates_url":base,"itunes_url":format!("{base}/search")
        }),
    );
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let search = app.json("/api/discover?q=Absolute+Batman", &[]).await;
    assert_eq!(search["partial"], false, "{search}");
    assert_eq!(search["works"].as_array().unwrap().len(), 1, "{search}");
    let card = &search["works"][0];
    assert_eq!(card["provider"], "gcd");
    assert_eq!(card["coverPresent"], true);
    let key = card["workKey"].as_str().unwrap();
    // Evict the search probe so a warm file cannot mask a lost display track.
    let cache = app.dir.path().join(format!("data/covers/discover/{key}.jpg"));
    fs::remove_file(&cache).unwrap();
    let detail = app.json(&format!("/api/discover/work/{key}"), &[]).await;
    assert!(!cache.exists());
    assert_eq!(detail["coverPresent"], true, "{detail}");
    assert_eq!(detail["coverUrl"], format!("/api/discover/cover/{key}"));
    assert_eq!(detail["creators"], json!(["Scott Snyder", "Nick Dragotta"]));
    assert_eq!(detail["partial"], false);
    let sources: Vec<_> = detail["sources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["provider"].as_str().unwrap())
        .collect();
    assert_eq!(sources, ["gcd", "open_library"]);
    assert_eq!(detail["sections"], json!(["issue"]));
    assert_eq!(detail["counts"], json!({"issues":2}));
    let editions = detail["editions"].as_array().unwrap();
    assert_eq!(editions.len(), 2);
    assert!(editions.iter().all(|e| e["unitKind"] == "issue"));
    let db = database(&app).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM works")
            .fetch_one(&db)
            .await
            .unwrap(),
        1
    );
    let cover = app.get(detail["coverUrl"].as_str().unwrap(), &[]).await;
    assert_eq!(cover.status, StatusCode::OK);
    assert_eq!(cover.header("content-type"), "image/jpeg");
}

#[tokio::test]
async fn a_corrected_edition_replaces_the_old_cached_work_image() {
    let generation = Arc::new(AtomicUsize::new(0));
    let current = generation.clone();
    let mirror = Router::new()
        .route("/search.json", get(move || async move {
            let id = current.fetch_add(1, Ordering::SeqCst) + 1;
            Json(json!({"docs":[{
                "key":"/works/OL1W","title":"Island","author_name":["Ada"],"cover_i":1,
                "language":["eng","fre"],"editions":{"docs":[
                    {"title":"Island","author_name":["Ada"],"language":["eng"],"cover_i":id}
                ]}
            }]}))
        }))
        .route("/b/id/{image}", get(|axum::extract::Path(image): axum::extract::Path<String>| async move {
            let width = if image == "1-L.jpg" { 64 } else { 72 };
            let mut bytes = Vec::new();
            image::codecs::jpeg::JpegEncoder::new(&mut bytes)
                .encode_image(&image::RgbImage::new(width, 96)).unwrap();
            ([("content-type","image/jpeg")], bytes)
        }));
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(dir.path(), json!({"open_library_url":base, "itunes_url":format!("{base}/search")}));
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let url = "/api/discover?q=Island&format=book&fresh=1";
    let mut previous = None;
    for width in [64, 72] {
        let result = app.json(url, &[]).await;
        let cover = result["works"][0]["coverUrl"].as_str().unwrap();
        if let Some(old) = previous {
            assert_eq!(cover, old);
        }
        previous = Some(cover.to_string());
        let response = app.get(cover, &[]).await;
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(image::load_from_memory(&response.body).unwrap().width(), width);
    }
}

#[tokio::test]
async fn a_missing_novel_cover_does_not_borrow_a_display_tracks_illustration() {
    let mirror = Router::new()
        .route("/search.json", get(|| async {
            Json(json!({"docs":[
                {"key":"/works/OL1W","title":"Island","author_name":["Ada"],
                    "first_publish_year":1900,"edition_count":50,"cover_i":1},
                {"key":"/works/OL2W","title":"Island","author_name":["Artist","Ada"],
                    "first_publish_year":2025,"cover_i":2}
            ]}))
        }))
        .route("/search", get(|| async { Json(json!({"results":[]})) }))
        .route("/b/id/2-L.jpg", get(|| async {
            let mut bytes = Vec::new();
            image::codecs::jpeg::JpegEncoder::new(&mut bytes)
                .encode_image(&image::RgbImage::new(72, 96)).unwrap();
            ([("content-type","image/jpeg")], bytes)
        }));
    let base = listen(mirror).await;
    let dir = tempfile::tempdir().unwrap();
    let path = write_settings(dir.path(), json!({"open_library_url":base, "itunes_url":format!("{base}/search")}));
    let app = Instance::new(dir, &["--acquire-config", &path]).await;
    let result = app.json("/api/discover?q=Island&format=book", &[]).await;
    let card = &result["works"][0];
    assert_eq!(card["externalId"], "OL1W");
    assert_eq!(card["coverPresent"], false);
    let url = format!("/api/discover/cover/{}", card["workKey"].as_str().unwrap());
    assert_eq!(app.get(&url, &[]).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn batches_share_caps_dedupe_permissions_and_atomic_changes() {
    let app = Instance::friends(&["--acquire-enabled", "--friend-active-cap", "2"]).await;
    let owner = app.owner().await;
    let friend = app.friend(&owner, "Test reader").await;
    let db = store(app.dir.path()).await;
    let work = db
        .add_work(&NewWork::new(FormatFamily::Manga, "Harbour"))
        .await
        .unwrap();
    let send = async |who: &Member, action: &str, body: Value| {
        app.send(
            "POST",
            &format!("/api/acquire/intents/{action}"),
            &who.who(),
            Some(body),
        )
        .await
    };
    let range = |lo, hi| json!({"workId":work.id,"unitKind":"volume","start":lo,"end":hi});
    assert_eq!(
        send(&owner, "batch", range(1, 51)).await.status,
        StatusCode::BAD_REQUEST
    );
    let units = json!({"workId":work.id,"units":[{"kind":"volume","number":1},{"kind":"issue","number":2}]});
    assert_eq!(send(&owner, "batch", units).await.status, StatusCode::BAD_REQUEST);
    assert_eq!(app.json(REQUESTS, &owner.who()).await["requests"], json!([]));
    let added = send(&friend, "batch", range(1, 3)).await.json();
    assert_eq!(added["created"].as_array().unwrap().len(), 2);
    assert_eq!(added["skipped"][0]["reason"], "cap_reached");
    assert_eq!(added["intents"][0]["stage"], "Requested");
    let repeated = send(
        &friend,
        "batch",
        json!({"workId":work.id,"units":[{"kind":"volume","number":2},{"kind":"volume","number":1}]}),
    )
    .await
    .json();
    assert_eq!(repeated["existing"].as_array().unwrap().len(), 2);
    let third = send(&owner, "batch", range(3, 3)).await.json();
    let mixed = json!({"intentIds":[added["created"][0],third["created"][0]]});
    assert_eq!(
        send(&friend, "batch-cancel", mixed.clone()).await.status,
        StatusCode::FORBIDDEN
    );
    let filter = json!({"workId":work.id});
    assert_eq!(
        send(&friend, "batch-retry", filter.clone()).await.status,
        StatusCode::FORBIDDEN
    );
    let cancelled = send(&friend, "batch-cancel", filter.clone()).await.json();
    assert_eq!(cancelled["cancelled"].as_array().unwrap().len(), 2);
    let id = third["created"][0].as_str().unwrap();
    let active = db.intent(id).await.unwrap();
    let search = db
        .transition(id, active.generation, &Move::to(State::Searching))
        .await
        .unwrap();
    db.transition(id, search.generation, &Move::to(State::NeedsManual))
        .await
        .unwrap();
    let retried = send(&owner, "batch-retry", filter.clone()).await.json();
    assert_eq!(retried["retried"], json!([id]));
    assert_eq!(retried["skipped"].as_array().unwrap().len(), 2);
    assert_eq!(send(&owner, "batch-retry", filter).await.json()["retried"], json!([]));
    assert_eq!(
        send(&owner, "batch-cancel", mixed).await.json()["cancelled"],
        json!([id])
    );
}

#[tokio::test]
async fn chapter_count_does_not_seed_volume_follow() {
    use readwan_acquire::types::UnitKind;
    let app = Instance::friends(&["--acquire-enabled"]).await;
    let owner = app.owner().await;
    let db = store(app.dir.path()).await;
    let work = db
        .add_work(&NewWork {
            unit_kind: Some(UnitKind::Chapter),
            latest_unit: Some(201.),
            ..NewWork::new(FormatFamily::Webtoon, "Harbour")
        })
        .await
        .unwrap();
    let follow = json!({"workId":work.id,"unitKind":"volume","policy":"all_released"});
    let reply = app.send("POST", FOLLOWS, &owner.who(), Some(follow)).await;
    assert!(reply.status.is_success());
    assert_eq!(requested_numbers(&database(&app).await, &work.id).await, vec![1.]);
}

#[tokio::test]
async fn work_key_batches_keep_owned_editions_and_cancel_only_pending_units() {
    let dir = tempfile::tempdir().unwrap();
    let base = source().await;
    let path = write_settings(
        dir.path(),
        json!({"mangaupdates_url":base, "source_providers":[{"id":"source","url":base,"key_file":"key"}]}),
    );
    let app = Instance::new(dir, &["--mode", "friends", "--acquire-config", &path]).await;
    let owner = app.owner().await;
    let work = app.json(WORK, &owner.who()).await;
    let key = &work["workKey"];
    assert!(key.is_string());
    let body = json!({"workKey":key,"unitKind":"volume","start":1,"end":1});
    let endpoint = "/api/acquire/intents/batch";
    let first = app.send("POST", endpoint, &owner.who(), Some(body)).await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.text());
    assert_eq!(first.json()["created"].as_array().unwrap().len(), 1);
    let tasks = app.server.start_background();
    wait_for(&app, &owner.who(), "Ready to read").await;
    for task in tasks {
        task.abort();
        let _ = task.await;
    }
    let body = json!({"workKey":key,"unitKind":"volume","start":1,"end":2});
    let more = app.send("POST", endpoint, &owner.who(), Some(body)).await.json();
    assert_eq!(more["skipped"][0]["reason"], "already_owned");
    assert_eq!(more["created"].as_array().unwrap().len(), 1);
    let cancel = app
        .send("POST", "/api/acquire/intents/batch-cancel", &owner.who(), Some(json!({"workKey":key})))
        .await
        .json();
    assert_eq!(cancel["cancelled"], more["created"]);
    assert_eq!(cancel["kept"], first.json()["created"]);
}
