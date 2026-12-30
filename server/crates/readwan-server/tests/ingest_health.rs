//! Admission and worker health at the CLI, folder and HTTP boundaries.
#[allow(dead_code)]
#[path = "server/common.rs"]
mod common;
#[allow(dead_code)]
#[path = "server/fixtures.rs"]
mod fixtures;

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
};
use common::Instance;
use http_body_util::BodyExt;
use readwan_acquire::{types::FormatFamily, verifier};
use std::{fs, net::SocketAddr, process::Command, time::Duration};
use tower::ServiceExt;

async fn database(app: &Instance) -> sqlx::SqlitePool {
    sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap()
}

async fn check_book(app: &Instance, book: &[u8]) {
    let shelf = app.json("/api/library", &[]).await;
    assert_eq!(shelf["total"], 1, "{shelf}");
    let item = &shelf["items"][0];
    assert_eq!(item["format"], "epub");
    let id = item["editionId"].as_str().unwrap();
    let manifest = app.json(&format!("/api/editions/{id}/manifest"), &[]).await;
    assert_eq!(manifest["chapters"].as_array().unwrap().len(), 2);
    let file = app.get(&format!("/api/editions/{id}/file"), &[]).await;
    assert_eq!(file.header("content-type"), "application/epub+zip");
    assert_eq!(file.body, book);
}

#[tokio::test]
async fn epub_is_one_book_in_every_cli_and_incoming_order() {
    let book = fixtures::epub("Letters", "en", "ltr");
    let names = ["Book.zip", "Book.cbz", "Book.epub"];
    for order in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
        for cli in [true, false] {
            let app = Instance::local(&[]).await;
            for i in order {
                let name = names[i];
                if cli {
                    let path = app.library().join(name);
                    fs::write(&path, &book).unwrap();
                    let output = Command::new(env!("CARGO_BIN_EXE_readwan"))
                        .arg("import")
                        .arg(&path)
                        .arg("--data-dir")
                        .arg(app.dir.path().join("data"))
                        .env("TOKIO_WORKER_THREADS", "2")
                        .output()
                        .unwrap();
                    assert!(output.status.success(), "{output:?}");
                } else {
                    app.put(name, &book);
                    let report = app.server.import_incoming_once().await.unwrap();
                    assert_eq!(report.imported.len() + report.already_known.len(), 1, "{report:?}");
                }
                check_book(&app, &book).await;
            }
            let db = database(&app).await;
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM editions").fetch_one(&db).await.unwrap();
            assert_eq!(count, 0, "the jacket was indexed as a comic");
        }
    }
}

#[tokio::test]
async fn scan_repairs_a_legacy_jacket_and_preserves_the_edition() {
    let app = Instance::local(&[]).await;
    let book = fixtures::epub("Letters", "en", "ltr");
    let id = app.add("Book.zip", &book).await;
    let db = database(&app).await;
    sqlx::query("UPDATE server_editions SET display_version=1, format='comic', sections='[]', page_count=1")
        .execute(&db)
        .await
        .unwrap();
    app.server.app.scan_library().await.unwrap();
    check_book(&app, &book).await;
    assert_eq!(app.json("/api/library", &[]).await["items"][0]["editionId"], id);
    let path = app.library().join("Book.zip");
    assert_eq!(verifier::inspect(&path, FormatFamily::Book, None), Ok(verifier::Format::Epub));
    assert!(verifier::inspect(&path, FormatFamily::Comic, None).is_err());
}

#[tokio::test]
async fn no_page_no_publication_even_with_pdf_markers() {
    let app = Instance::local(&[]).await;
    let bytes = fixtures::pdf();
    let damaged = [&bytes[..80], &bytes[bytes.len() - 38..]].concat();
    assert_eq!(damaged.len(), 118);
    let file = app.put("Damaged.pdf", &damaged);
    assert_eq!(verifier::inspect(&file, FormatFamily::Book, None), Err(verifier::Failure::Pdf));
    fs::write(app.library().join("Bad.pdf"), &damaged).unwrap();
    let response = app.send("POST", "/api/owner/import-now", &[], None).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.json()["quarantined"][0]["file"], "Damaged.pdf");
    assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    let db = database(&app).await;
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM server_editions), (SELECT count(*) FROM server_files)",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(counts, (0, 0));

    // A broken xref offset can be recovered from the real page objects.
    let mut legacy = bytes;
    let offset = legacy.windows(10).rposition(|s| s == b"startxref\n").unwrap() + 10;
    let end = offset + legacy[offset..].iter().position(|b| !b.is_ascii_digit()).unwrap();
    legacy[offset..end].fill(b'0');
    assert!(lopdf::Document::load_mem(&legacy).unwrap().xref_recovery.is_some());
    app.add("Legacy.pdf", &legacy).await;
    assert_eq!(app.json("/api/library", &[]).await["items"][0]["pageCount"], 1);
}

async fn health(app: &Instance) -> StatusCode {
    let mut req = Request::get("/healthz").header("host", "localhost").body(Body::empty()).unwrap();
    req.extensions_mut().insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 50000))));
    let response = app.web.clone().oneshot(req).await.unwrap();
    assert_eq!(response.headers()["cache-control"], "no-store");
    let (parts, body) = response.into_parts();
    assert!(body.collect().await.unwrap().to_bytes().is_empty());
    parts.status
}

#[tokio::test]
async fn required_workers_must_be_running_and_public_routes_stay_private() {
    let app = Instance::friends(&[]).await;
    assert_eq!(health(&app).await, StatusCode::SERVICE_UNAVAILABLE);
    let mut jobs = app.server.start_background();
    assert_eq!(health(&app).await, StatusCode::OK);
    let worker = jobs.remove(0);
    worker.abort();
    assert!(worker.await.unwrap_err().is_cancelled());
    assert_eq!(health(&app).await, StatusCode::SERVICE_UNAVAILABLE);
    for path in ["/healthz", "/api/library", "/api/capabilities"] {
        assert_eq!(app.get(path, &[]).await.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(app.get("/api/auth/capabilities", &[]).await.status, StatusCode::OK);
    for job in jobs {
        job.abort();
    }
}

#[tokio::test]
async fn watcher_fails_after_repeated_errors_and_recovers_with_the_book() {
    let app = Instance::friends(&[]).await;
    let bytes = fixtures::epub("Letters", "en", "ltr");
    app.put("Book.zip", &bytes);
    let ready = app.incoming("ready");
    let away = app.incoming("offline");
    fs::rename(&ready, &away).unwrap();
    let jobs = app.server.start_background();
    assert_eq!(health(&app).await, StatusCode::OK);
    let wait = async |status, published| {
        tokio::time::timeout(Duration::from_secs(45), async {
            while health(&app).await != status || app.library().join("Book.zip").exists() != published {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
    };
    wait(StatusCode::SERVICE_UNAVAILABLE, false).await;
    assert_eq!(fs::read(away.join("Book.zip")).unwrap(), bytes);
    fs::rename(&away, &ready).unwrap();
    wait(StatusCode::OK, true).await;
    assert!(!ready.join("Book.zip").exists());
    for job in jobs {
        job.abort();
    }
}

#[tokio::test]
async fn a_postponed_import_keeps_health_red_until_the_destination_recovers() {
    let app = Instance::local(&[]).await;
    let file = app.put("Blocked/Book.cbz", &fixtures::epub("Letters", "en", "ltr"));
    let obstruction = app.library().join("Blocked");
    fs::write(&obstruction, b"not a directory").unwrap();
    let jobs = app.server.start_background();
    tokio::time::timeout(Duration::from_secs(45), async {
        while health(&app).await != StatusCode::SERVICE_UNAVAILABLE {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .unwrap();
    assert!(file.is_file());
    fs::remove_file(obstruction).unwrap();
    tokio::time::timeout(Duration::from_secs(45), async {
        while health(&app).await != StatusCode::OK || file.exists() {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(app.json("/api/library", &[]).await["items"][0]["format"], "epub");
    for job in jobs {
        job.abort();
    }
}

async fn wait_for_health(app: &Instance, expected: StatusCode) {
    tokio::time::timeout(Duration::from_secs(45), async {
        while health(app).await != expected {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .unwrap();
}

async fn acquisition_database(app: &Instance) -> sqlx::SqlitePool {
    sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/acquire.db")),
    )
    .await
    .unwrap()
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publication_reports_unwritable_library_and_recovers_once_without_a_new_download() {
    use axum::{
        Json, Router,
        routing::{get, post},
    };
    use serde_json::json;
    use std::{
        os::unix::fs::PermissionsExt,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
    };

    const REQUESTS: &str = "/api/acquire/requests";
    let downloads = Arc::new(AtomicUsize::new(0));
    let count = downloads.clone();
    let source = Router::new()
        .route(
            "/series/7",
            get(|| async {
                Json(json!({"series_id":7,"title":"Harbour Cat","type":"Manga","authors":[{"name":"Ada"}],
                "year":"2021","status":"3 Volumes (Ongoing)"}))
            }),
        )
        .route(
            "/v1/search",
            post(|| async {
                Json(json!([{"id":"v1","name":"Harbour Cat v01","token":"fixture","format_hint":"cbz",
                "quality_hints":["digital"]}]))
            }),
        )
        .route(
            "/v1/fetch",
            post(move || async move {
                count.fetch_add(1, Ordering::SeqCst);
                fixtures::comic(2, 65, None)
            }),
        );
    let supplier = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", supplier.local_addr().unwrap());
    let supplier = tokio::spawn(async move { axum::serve(supplier, source).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("settings.json");
    fs::write(dir.path().join("key"), "fixture").unwrap();
    fs::write(
        &config,
        json!({
            "local_catalogue":true, "mangaupdates_url":base, "anilist_url":base,
            "open_library_url":base, "gcd_url":base,
            "source_providers":[{"id":"fixture","url":base,"key_file":"key"}]
        })
        .to_string(),
    )
    .unwrap();
    let app = Instance::new(dir, &["--acquire-config", config.to_str().unwrap()]).await;
    let library = app.library();
    fs::set_permissions(&library, fs::Permissions::from_mode(0o555)).unwrap();
    // A privileged process may bypass Unix mode bits. This fault needs a real refusal.
    if fs::write(library.join(".probe"), []).is_ok() {
        fs::set_permissions(&library, fs::Permissions::from_mode(0o755)).unwrap();
        eprintln!("Skipping permission test because this process can write through mode 0555");
        return;
    }
    let jobs = app.server.start_background();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = app.web.clone().into_make_service_with_connect_info::<SocketAddr>();
    let http = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let check = |expected| {
        let result = Command::new(env!("CARGO_BIN_EXE_readwan"))
            .args(["healthcheck", "--bind", &address.to_string()])
            .env("TOKIO_WORKER_THREADS", "2")
            .output()
            .unwrap();
        assert_eq!(result.status.code(), Some(expected), "{result:?}");
        if expected != 0 {
            assert!(String::from_utf8_lossy(&result.stderr).contains("a background job is unhealthy"));
        }
    };
    assert_eq!(health(&app).await, StatusCode::OK);
    check(0);
    let work = app.json("/api/discover/work/mangaupdates/7", &[]).await;
    let ask = app.send("POST", REQUESTS, &[], Some(json!({"workId":work["workId"],"number":1}))).await;
    assert_eq!(ask.status, StatusCode::CREATED, "{}", ask.text());
    let request_id = ask.json()["id"].clone();
    let wait = async |stage: &str| {
        tokio::time::timeout(Duration::from_secs(45), async {
            loop {
                let list = app.json(REQUESTS, &[]).await;
                let item = &list["requests"][0];
                assert_eq!(item["id"], request_id);
                if item["stage"] == stage {
                    break item.clone();
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap()
    };
    let waiting = wait("Waiting to add to your library").await;
    assert_eq!(waiting["reason"], "Readwan couldn’t save the book. It will try again automatically.");
    assert_eq!(waiting["phase"], "needs_attention");
    assert_eq!(waiting["canRetry"], false);
    assert!(waiting["editionId"].is_null());
    assert!(!waiting.to_string().contains(app.dir.path().to_str().unwrap()));
    assert_eq!(health(&app).await, StatusCode::OK, "first failure has a grace period");
    wait_for_health(&app, StatusCode::SERVICE_UNAVAILABLE).await;
    check(1);
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(health(&app).await, StatusCode::SERVICE_UNAVAILABLE, "still waiting between attempts");
    assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    assert_eq!(app.json(REQUESTS, &[]).await["requests"][0]["reason"], waiting["reason"]);

    fs::set_permissions(&library, fs::Permissions::from_mode(0o755)).unwrap();
    let ready = wait("Ready to read").await;
    assert!(ready["reason"].is_null());
    assert_eq!(ready["phase"], "ready");
    wait_for_health(&app, StatusCode::OK).await;
    check(0);
    tokio::time::sleep(Duration::from_secs(16)).await;
    assert_eq!(health(&app).await, StatusCode::OK);
    let shelf = app.json("/api/library", &[]).await;
    assert_eq!(shelf["total"], 1);
    assert_eq!(shelf["items"][0]["editionId"], ready["editionId"]);
    assert_eq!(shelf["items"][0]["pageCount"], 2);
    assert_eq!(downloads.load(Ordering::SeqCst), 1);
    let db = acquisition_database(&app).await;
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM pending_publications), (SELECT count(*) FROM server_imports)",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(counts, (0, 1));
    for task in jobs {
        task.abort();
    }
    http.abort();
    supplier.abort();
}

#[tokio::test]
async fn a_saved_publication_retry_survives_idle_polls_and_an_unrelated_success() {
    use readwan_acquire::{
        Store, SystemClock,
        db::NewWork,
        state::Move,
        types::State,
        verifier::Stage,
        worker::{Sources, Worker},
    };
    use serde_json::json;
    use std::sync::Arc;

    const REQUESTS: &str = "/api/acquire/requests";
    let app = Instance::local(&["--acquire-enabled"]).await;
    let path = app.dir.path().join("data/acquire.db");
    let engine = Store::open(&path, Arc::new(SystemClock::default())).await.unwrap();
    let db = acquisition_database(&app).await;
    let root = app.dir.path().join("data/acquisition");
    let work = engine.add_work(&NewWork::new(FormatFamily::Manga, "Harbour")).await.unwrap();
    let (worker, _) = Worker::start(engine.clone(), &root, Sources::default()).await.unwrap();
    for number in [1, 2] {
        let request = app.send("POST", REQUESTS, &[], Some(json!({"workId":work.id,"number":number}))).await.json();
        let id = request["id"].as_str().unwrap();
        let mut intent = engine.intent(id).await.unwrap();
        for state in [State::Searching, State::Queued, State::Downloading] {
            intent = engine.transition(id, intent.generation, &Move::to(state)).await.unwrap();
        }
        let job = &engine.jobs_of(id).await.unwrap()[0];
        let stage = Stage::new(&root, &job.id).unwrap();
        fs::write(stage.file(), fixtures::comic(2, number, None)).unwrap();
        assert_eq!(worker.run(intent).await.unwrap().state, State::Imported);
        if number == 1 {
            // Simulate a restart during a five-minute retry saved by an older server.
            sqlx::query("UPDATE pending_publications SET reason='/private/path', retry_at=? WHERE intent_id=?")
                .bind(engine.now() + 300_000)
                .bind(id)
                .execute(&db)
                .await
                .unwrap();
        }
    }
    let jobs = app.server.start_background();
    tokio::time::sleep(Duration::from_secs(7)).await;
    assert_eq!(health(&app).await, StatusCode::OK, "polls are not failed attempts");
    wait_for_health(&app, StatusCode::SERVICE_UNAVAILABLE).await;
    let list = app.json(REQUESTS, &[]).await;
    assert!(!list.to_string().contains("/private/path"));
    assert_eq!(app.json("/api/library", &[]).await["total"], 1);
    // Only a manual conflict remains. It must not keep the service unhealthy.
    sqlx::query("UPDATE pending_publications SET retry_at=NULL").execute(&db).await.unwrap();
    wait_for_health(&app, StatusCode::OK).await;
    let list = app.json(REQUESTS, &[]).await;
    assert!(!list.to_string().contains("/private/path"));
    assert!(list["requests"].as_array().unwrap().iter().any(|item| item["canRetry"] == true));
    for task in jobs {
        task.abort();
    }
}
