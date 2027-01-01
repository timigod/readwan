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

async fn serve_probe(app: &Instance) -> (tokio::task::JoinHandle<()>, impl Fn(i32) + use<>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = app.web.clone().into_make_service_with_connect_info::<SocketAddr>();
    let http = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let check = move |expected| {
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
    (http, check)
}

async fn wait_for_worker(app: &Instance, status: StatusCode) {
    tokio::time::timeout(Duration::from_secs(18), wait_for_health(app, status))
        .await
        .expect("worker health should change without a library rescan");
}

#[cfg(unix)]
struct ReadOnlyData(std::path::PathBuf);

#[cfg(unix)]
impl ReadOnlyData {
    fn new(app: &Instance) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let path = app.dir.path().join("data");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o555)).unwrap();
        Self(path)
    }
}

#[cfg(unix)]
impl Drop for ReadOnlyData {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

async fn webhook(status: StatusCode) -> (Instance, tokio::sync::mpsc::UnboundedReceiver<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let (sender, received) = tokio::sync::mpsc::unbounded_channel();
    let receiver = axum::Router::new().route(
        "/",
        axum::routing::post(move || async move {
            sender.send(()).unwrap();
            status
        }),
    );
    tokio::spawn(async move { axum::serve(listener, receiver).await.unwrap() });
    let app = Instance::local(&["--acquire-enabled=false", "--request-webhook-url", &url]).await;
    let response = app.send("POST", "/api/requests", &[], Some(serde_json::json!({"title":"Letters"}))).await;
    assert_eq!(response.status, StatusCode::CREATED);
    (app, received)
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn webhook_reports_read_only_data_and_resumes_without_a_second_post() {
    let (app, mut received) = webhook(StatusCode::NO_CONTENT).await;
    let db = database(&app).await;
    let (http, check) = serve_probe(&app).await;
    let read_only = ReadOnlyData::new(&app);
    let jobs = app.server.start_background();
    wait_for_worker(&app, StatusCode::SERVICE_UNAVAILABLE).await;
    check(1);
    drop(read_only);
    wait_for_worker(&app, StatusCode::OK).await;
    check(0);
    let delivered: bool =
        sqlx::query_scalar("SELECT delivered_at IS NOT NULL FROM server_deliveries").fetch_one(&db).await.unwrap();
    assert!(delivered);
    assert_eq!(received.try_recv(), Ok(()));
    assert!(received.try_recv().is_err());
    for task in jobs {
        task.abort();
    }
    http.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_webhook_failures_are_retried_without_failing_local_health() {
    let (app, _received) = webhook(StatusCode::INTERNAL_SERVER_ERROR).await;
    let db = database(&app).await;
    let jobs = app.server.start_background();
    let (http, check) = serve_probe(&app).await;
    // Three separate passes would exhaust the grace period for local errors.
    for expected in 1..=3_i64 {
        if expected > 1 {
            let body = serde_json::json!({"title":format!("Book {expected}")});
            assert_eq!(app.send("POST", "/api/requests", &[], Some(body)).await.status, StatusCode::CREATED);
        }
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let retries: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM server_deliveries WHERE attempts=1 AND next_attempt_at IS NOT NULL
                     AND delivered_at IS NULL AND last_error LIKE '%500%'",
                )
                .fetch_one(&db)
                .await
                .unwrap();
                if retries == expected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
    }
    assert_eq!(health(&app).await, StatusCode::OK);
    check(0);
    for task in jobs {
        task.abort();
    }
    http.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_successful_post_does_not_hide_a_failed_delivery_update_or_repeat_on_retry() {
    let (app, mut received) = webhook(StatusCode::NO_CONTENT).await;
    let db = database(&app).await;
    sqlx::query(
        "CREATE TRIGGER fail_receipt BEFORE UPDATE ON server_deliveries
                 BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END",
    )
    .execute(&db)
    .await
    .unwrap();
    let jobs = app.server.start_background();
    let (http, check) = serve_probe(&app).await;
    wait_for_worker(&app, StatusCode::SERVICE_UNAVAILABLE).await;
    check(1);
    assert_eq!(received.try_recv(), Ok(()));
    sqlx::query("DROP TRIGGER fail_receipt").execute(&db).await.unwrap();
    wait_for_worker(&app, StatusCode::OK).await;
    check(0);
    let saved: (i64, bool) =
        sqlx::query_as("SELECT attempts, delivered_at IS NOT NULL AND next_attempt_at IS NULL FROM server_deliveries")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(saved, (1, true));
    assert!(received.try_recv().is_err(), "the receiver already accepted the delivery");
    for task in jobs {
        task.abort();
    }
    http.abort();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn idle_acquisition_reports_read_only_data_and_recovers_promptly() {
    let app = Instance::local(&["--acquire-enabled"]).await;
    let db = acquisition_database(&app).await;
    let jobs = app.server.start_background();
    let (http, check) = serve_probe(&app).await;
    assert_eq!(health(&app).await, StatusCode::OK);
    check(0);
    let pending: i64 = sqlx::query_scalar("SELECT count(*) FROM pending_publications").fetch_one(&db).await.unwrap();
    assert_eq!(pending, 0);
    assert_eq!(fs::read_dir(app.incoming("ready")).unwrap().count(), 0);
    let read_only = ReadOnlyData::new(&app);
    wait_for_worker(&app, StatusCode::SERVICE_UNAVAILABLE).await;
    check(1);
    drop(read_only);
    wait_for_worker(&app, StatusCode::OK).await;
    check(0);
    for task in jobs {
        task.abort();
    }
    http.abort();
}

#[tokio::test]
async fn a_failed_acquisition_write_recovers_even_when_the_indexer_returns_500() {
    use readwan_acquire::{Store, SystemClock, db::NewWork, types::State};
    use serde_json::json;
    use std::sync::Arc;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let (sender, mut hits) = tokio::sync::mpsc::unbounded_channel();
    let indexer = axum::Router::new().fallback(move || async move {
        sender.send(()).unwrap();
        StatusCode::INTERNAL_SERVER_ERROR
    });
    let upstream = tokio::spawn(async move { axum::serve(listener, indexer).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("settings.json");
    fs::write(dir.path().join("key"), "fixture").unwrap();
    fs::write(&config, json!({"indexers":[{"id":"fixture","url":url,"key_file":"key"}]}).to_string()).unwrap();
    let app = Instance::new(dir, &["--acquire-config", config.to_str().unwrap()]).await;
    let engine = Store::open(&app.dir.path().join("data/acquire.db"), Arc::new(SystemClock::default())).await.unwrap();
    let work = engine.add_work(&NewWork::new(FormatFamily::Manga, "Harbour")).await.unwrap();
    let ask = app.send("POST", "/api/acquire/requests", &[], Some(json!({"workId":work.id,"number":1}))).await;
    assert_eq!(ask.status, StatusCode::CREATED);
    let request = ask.json();
    let id = request["id"].as_str().unwrap();
    let db = acquisition_database(&app).await;
    sqlx::query(
        "CREATE TRIGGER fail_drive BEFORE UPDATE OF state ON acquisition_intents
                 BEGIN SELECT RAISE(ABORT, 'request unavailable'); END",
    )
    .execute(&db)
    .await
    .unwrap();
    let jobs = app.server.start_background();
    wait_for_worker(&app, StatusCode::SERVICE_UNAVAILABLE).await;
    sqlx::query("DROP TRIGGER fail_drive").execute(&db).await.unwrap();
    wait_for_worker(&app, StatusCode::OK).await;
    assert_eq!(hits.try_recv(), Ok(()));
    assert_eq!(engine.intent(id).await.unwrap().state, State::FailedRetryable);
    for task in jobs {
        task.abort();
    }
    upstream.abort();
}

#[tokio::test]
async fn a_healthy_queue_cannot_mask_failed_follow_progress_writes() {
    let app = Instance::local(&["--acquire-enabled"]).await;
    let db = database(&app).await;
    sqlx::raw_sql(
        "INSERT INTO server_follow_progress(account_id,edition_id,revision,person) VALUES ('reader','old',1,1);
         CREATE TRIGGER fail_progress BEFORE DELETE ON server_follow_progress
         BEGIN SELECT RAISE(ABORT, 'progress unavailable'); END;",
    )
    .execute(&db)
    .await
    .unwrap();
    let jobs = app.server.start_background();
    wait_for_worker(&app, StatusCode::SERVICE_UNAVAILABLE).await;
    sqlx::query("DROP TRIGGER fail_progress").execute(&db).await.unwrap();
    wait_for_worker(&app, StatusCode::OK).await;
    let remaining: i64 =
        sqlx::query_scalar("SELECT count(*) FROM server_follow_progress").fetch_one(&db).await.unwrap();
    assert_eq!(remaining, 0);
    for task in jobs {
        task.abort();
    }
}

async fn mark_complete(app: &Instance, edition: &str, completed: bool) -> i64 {
    let path = format!("/api/editions/{edition}/completion");
    let reply = app.send("POST", &path, &[], Some(serde_json::json!({"completed":completed}))).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.text());
    reply.json()["revision"].as_i64().unwrap()
}

async fn failed_progress(app: &Instance, db: &sqlx::SqlitePool, edition: &str) -> i64 {
    let acquire = acquisition_database(app).await;
    sqlx::query("ALTER TABLE editions RENAME COLUMN owned_library_edition_id TO unavailable")
        .execute(&acquire)
        .await
        .unwrap();
    let revision = mark_complete(app, edition, true).await;
    // Extend a real scheduled retry so a worker pass cannot race the assertions.
    let delayed = sqlx::query(
        "UPDATE server_follow_progress SET retry_at=retry_at+300000
         WHERE edition_id=? AND revision=? AND retry_at>unixepoch('subsec')*1000",
    )
    .bind(edition)
    .bind(revision)
    .execute(db)
    .await
    .unwrap();
    assert_eq!(delayed.rows_affected(), 1);
    sqlx::query("ALTER TABLE editions RENAME COLUMN unavailable TO owned_library_edition_id")
        .execute(&acquire)
        .await
        .unwrap();
    revision
}

async fn progress_queue(db: &sqlx::SqlitePool) -> Vec<(String, i64)> {
    sqlx::query_as("SELECT edition_id,revision FROM server_follow_progress ORDER BY revision")
        .fetch_all(db)
        .await
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_progress_backoff_survives_idle_polls_and_an_unrelated_success() {
    let app = Instance::local(&["--acquire-enabled"]).await;
    let first = app.add("First.epub", &fixtures::epub("First", "en", "ltr")).await;
    let other = app.add("Other.epub", &fixtures::epub("Other", "en", "ltr")).await;
    let db = database(&app).await;
    let revision = failed_progress(&app, &db, &first).await;
    let (http, check) = serve_probe(&app).await;
    let jobs = app.server.start_background();
    // Leave a full worker interval with no due rows.
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert_eq!(health(&app).await, StatusCode::SERVICE_UNAVAILABLE);
    check(1);
    mark_complete(&app, &other, true).await;
    assert_eq!(progress_queue(&db).await, [(first.clone(), revision)]);
    assert_eq!(health(&app).await, StatusCode::SERVICE_UNAVAILABLE);
    check(1);
    // Put the replacement just outside the next batch. Enqueuing it resets
    // retry_at, but only delivery should clear the failure.
    sqlx::query(
        "INSERT INTO server_follow_progress(account_id,edition_id,revision,person)
         SELECT 'reader',value,0,1 FROM json_each(?)",
    )
    .bind(serde_json::json!((0..32).collect::<Vec<_>>()).to_string())
    .execute(&db)
    .await
    .unwrap();
    let replacement = mark_complete(&app, &first, false).await;
    assert!(replacement > revision);
    assert_eq!(progress_queue(&db).await, [(first, replacement)]);
    assert_eq!(health(&app).await, StatusCode::SERVICE_UNAVAILABLE);
    check(1);
    wait_for_worker(&app, StatusCode::OK).await;
    assert!(progress_queue(&db).await.is_empty());
    assert_eq!(health(&app).await, StatusCode::OK);
    check(0);
    for job in jobs {
        job.abort();
    }
    http.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restarted_follow_progress_stays_unhealthy_until_every_retry_drains() {
    let (dir, first, other, revision) = {
        let app = Instance::local(&["--acquire-enabled"]).await;
        let first = app.add("First.epub", &fixtures::epub("First", "en", "ltr")).await;
        let other = app.add("Other.epub", &fixtures::epub("Other", "en", "ltr")).await;
        let db = database(&app).await;
        failed_progress(&app, &db, &first).await;
        let revision = failed_progress(&app, &db, &other).await;
        db.close().await;
        (app.dir, first, other, revision)
    };
    let app = Instance::new(dir, &["--acquire-enabled"]).await;
    let db = database(&app).await;
    let (http, check) = serve_probe(&app).await;
    let jobs = app.server.start_background();
    tokio::time::timeout(Duration::from_secs(3), wait_for_health(&app, StatusCode::SERVICE_UNAVAILABLE))
        .await
        .unwrap();
    check(1);
    for edition in [&first, &other] {
        sqlx::query("UPDATE server_follow_progress SET retry_at=1 WHERE edition_id=?")
            .bind(edition)
            .execute(&db)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(12), async {
            loop {
                let status = health(&app).await;
                if !progress_queue(&db).await.iter().any(|(id, _)| id == edition) {
                    break;
                }
                assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        if edition == &first {
            assert_eq!(progress_queue(&db).await, [(other.clone(), revision)]);
            assert_eq!(health(&app).await, StatusCode::SERVICE_UNAVAILABLE);
            check(1);
        }
    }
    wait_for_worker(&app, StatusCode::OK).await;
    assert!(progress_queue(&db).await.is_empty());
    check(0);
    for job in jobs {
        job.abort();
    }
    http.abort();
}

// Create the follow through the same route a reader uses, then let only the
// worker see the second catalogue response.
async fn due_follow(
    remote_failure: bool,
) -> (Instance, sqlx::SqlitePool, tokio::sync::mpsc::UnboundedReceiver<()>) {
    use axum::{Json, Router, routing::get};
    use serde_json::json;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let first = Arc::new(AtomicBool::new(true));
    let (sender, hits) = tokio::sync::mpsc::unbounded_channel();
    let catalogue = Router::new().route(
        "/series/7",
        get(move || {
            let initial = first.swap(false, Ordering::SeqCst);
            let sender = sender.clone();
            async move {
                if !initial {
                    sender.send(()).unwrap();
                    if remote_failure {
                        return Err(StatusCode::INTERNAL_SERVER_ERROR);
                    }
                }
                Ok(Json(json!({
                    "series_id":7, "title":"Harbour Cat", "type":"Manga", "authors":[{"name":"Ada"}],
                    "year":"2021", "status":"3 Volumes (Ongoing)",
                    "description": if initial { "Original" } else { "Renewed" }
                })))
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, catalogue).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("settings.json");
    fs::write(
        &config,
        json!({
            "local_catalogue":true, "mangaupdates_url":base, "anilist_url":base,
            "open_library_url":base, "gcd_url":base
        })
        .to_string(),
    )
    .unwrap();
    let app = Instance::new(dir, &["--acquire-config", config.to_str().unwrap()]).await;
    let target = json!({"provider":"mangaupdates","externalId":"7","policy":"ongoing_only"});
    let follow = app.send("POST", "/api/acquire/follows", &[], Some(target)).await;
    assert_eq!(follow.status, StatusCode::CREATED, "{}", follow.text());
    assert_eq!(follow.json()["paused"], false);
    let db = acquisition_database(&app).await;
    let expired = sqlx::query("UPDATE work_external_refs SET expires_at=1").execute(&db).await.unwrap();
    assert_eq!(expired.rows_affected(), 1);
    (app, db, hits)
}

async fn refresh_storage_fault(
    fault: &'static str,
    repair: &'static str,
    expected_hits: impl std::ops::RangeBounds<usize>,
) {
    let (app, db, mut hits) = due_follow(false).await;
    let library = database(&app).await;
    let (http, check) = serve_probe(&app).await;
    sqlx::query(fault).execute(&db).await.unwrap();
    let jobs = app.server.start_background();
    wait_for_worker(&app, StatusCode::SERVICE_UNAVAILABLE).await;
    check(1);

    // The next progress pass must actually succeed without clearing the failure.
    sqlx::query(
        "INSERT INTO server_follow_progress(account_id,edition_id,revision,person) VALUES ('reader','old',1,1)",
    )
    .execute(&library)
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            assert_eq!(health(&app).await, StatusCode::SERVICE_UNAVAILABLE);
            let pending: i64 = sqlx::query_scalar("SELECT count(*) FROM server_follow_progress")
                .fetch_one(&library)
                .await
                .unwrap();
            if pending == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    check(1);
    assert!(expected_hits.contains(&hits.len()), "catalogue calls: {}", hits.len());
    let before: String = sqlx::query_scalar("SELECT description FROM works").fetch_one(&db).await.unwrap();
    assert_eq!(before, "Original");
    sqlx::query(repair).execute(&db).await.unwrap();
    wait_for_worker(&app, StatusCode::OK).await;
    let saved: (bool, String) = sqlx::query_as(
        "SELECT r.expires_at > r.fetched_at AND r.has_editions, w.description
         FROM work_external_refs r JOIN works w ON w.id=r.work_id",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(saved, (true, "Renewed".into()));
    assert_eq!(hits.try_recv(), Ok(()));
    check(0);
    for job in jobs {
        job.abort();
    }
    http.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_refresh_select_failure_survives_a_healthy_progress_drain() {
    refresh_storage_fault(
        "ALTER TABLE work_external_refs RENAME COLUMN expires_at TO unavailable",
        "ALTER TABLE work_external_refs RENAME COLUMN unavailable TO expires_at",
        0..=0,
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_refresh_retries_a_refused_cache_write_after_catalogue_success() {
    refresh_storage_fault(
        "CREATE TRIGGER fail_cache BEFORE UPDATE ON work_external_refs
         BEGIN SELECT RAISE(ABORT, 'cache unavailable'); END",
        "DROP TRIGGER fail_cache",
        3..,
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_refresh_retries_failed_adoption_even_when_the_cache_is_fresh() {
    refresh_storage_fault(
        "CREATE TRIGGER fail_member BEFORE UPDATE ON canonical_members
         BEGIN SELECT RAISE(ABORT, 'catalogue unavailable'); END",
        "DROP TRIGGER fail_member",
        1..=1,
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_refresh_remote_500_backs_off_without_failing_health() {
    let (app, db, mut hits) = due_follow(true).await;
    let (http, check) = serve_probe(&app).await;
    let jobs = app.server.start_background();
    assert_eq!(tokio::time::timeout(Duration::from_secs(10), hits.recv()).await.unwrap(), Some(()));
    // Stay in backoff past the local failure grace period and three worker passes.
    for _ in 0..4 {
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert_eq!(health(&app).await, StatusCode::OK);
        check(0);
    }
    assert!(hits.is_empty(), "a remote failure must not retry every five seconds");
    let expiry: i64 =
        sqlx::query_scalar("SELECT expires_at FROM work_external_refs").fetch_one(&db).await.unwrap();
    assert_eq!(expiry, 1);
    for job in jobs {
        job.abort();
    }
    http.abort();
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
    let (http, check) = serve_probe(&app).await;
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

#[tokio::test]
async fn acquired_webtoons_follow_the_pages_and_preserve_explicit_rtl() {
    use readwan_acquire::{
        Store, SystemClock,
        db::NewWork,
        state::Move,
        types::{State, UnitKind},
        verifier::Stage,
        worker::{Sources, Worker},
    };
    use serde_json::json;
    use std::sync::Arc;

    let app = Instance::local(&["--acquire-enabled"]).await;
    let data = app.dir.path().join("data");
    let engine = Store::open(&data.join("acquire.db"), Arc::new(SystemClock::default())).await.unwrap();
    let work = engine
        .add_work(&NewWork { unit_kind: Some(UnitKind::Volume), ..NewWork::new(FormatFamily::Webtoon, "Harbour") })
        .await
        .unwrap();
    let root = data.join("acquisition");
    let (worker, _) = Worker::start(engine.clone(), &root, Sources::default()).await.unwrap();
    let print = fixtures::page(1200, 1800, 12);
    let strip = fixtures::page(800, 4000, 36);
    for (number, page) in [(1, &strip), (2, &print), (3, &print)] {
        let request = app
            .send(
                "POST",
                "/api/acquire/requests",
                &[],
                Some(json!({
                    "workId":work.id, "number":number, "unitKind":"volume"
                })),
            )
            .await
            .json();
        let id = request["id"].as_str().unwrap();
        let mut intent = engine.intent(id).await.unwrap();
        for state in [State::Searching, State::Queued, State::Downloading] {
            intent = engine.transition(id, intent.generation, &Move::to(state)).await.unwrap();
        }
        let job = &engine.jobs_of(id).await.unwrap()[0];
        let stage = Stage::new(&root, &job.id).unwrap();
        let mut entries: Vec<(&str, &[u8])> = vec![("1.png", &print), ("2.png", page), ("3.png", page)];
        if number == 3 {
            entries.push(("ComicInfo.xml", b"<ComicInfo><Manga>YesAndRightToLeft</Manga></ComicInfo>"));
        }
        fs::write(stage.file(), fixtures::zip(&entries)).unwrap();
        assert_eq!(worker.run(intent).await.unwrap().state, State::Imported);
    }
    let jobs = app.server.start_background();
    let db = database(&app).await;
    tokio::time::timeout(Duration::from_secs(60), async {
        while app.json("/api/library", &[]).await["total"] != 3 {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    for task in jobs {
        task.abort();
    }
    for (n, format, direction) in [(1, "webtoon", "ltr"), (2, "comic", "ltr"), (3, "manga", "rtl")] {
        let (id, actual, order, detector): (String, String, String, String) = sqlx::query_as(
            "SELECT e.id,e.format,e.direction,json_extract(p.geometry,'$.detector_version')
             FROM server_editions e JOIN server_tracks t ON t.edition_id=e.id
             JOIN pages p ON p.edition_id=e.archive_edition WHERE t.ordinal=? AND p.page_index=1",
        )
        .bind(n)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!((actual.as_str(), order.as_str()), (format, direction));
        let list = app.json("/api/library", &[]).await;
        let item = list["items"].as_array().unwrap().iter().find(|i| i["editionId"] == id).unwrap();
        assert_eq!(item["formatFamily"], "webtoon");
        assert_eq!(item["unitKind"], "volume");
        if format != "webtoon" {
            assert_eq!(detector, "readwan-cv-3");
            let manifest = app.json(&format!("/api/editions/{id}/manifest"), &[]).await;
            let page = &manifest["chapters"][0]["pages"][1];
            assert_eq!(page["panels"].as_array().unwrap().len(), 2);
            let first = page["panels"].as_array().unwrap().iter().find(|p| p["id"] == page["readingOrder"][0]).unwrap();
            assert_eq!(first["rect"]["x"].as_f64().unwrap() > 0.4, direction == "rtl");
        }
    }
}

#[tokio::test]
async fn a_rescan_repairs_a_print_volume_previously_saved_as_a_strip_once() {
    let app = Instance::local(&[]).await;
    let id = app.add("Book.cbz", &fixtures::comic(2, 31, None)).await;
    let db = database(&app).await;
    sqlx::query("UPDATE server_editions SET format='webtoon',format_family=NULL,display_version=5,title='Edited' WHERE id=?")
        .bind(&id)
        .execute(&db)
        .await
        .unwrap();
    for _ in 0..2 {
        app.server.app.scan_library().await.unwrap();
        let list = app.json("/api/library", &[]).await;
        assert_eq!(list["total"], 1);
        let item = &list["items"][0];
        assert_eq!(item["editionId"], id);
        assert_eq!(item["title"], "Edited");
        assert_eq!(item["format"], "comic");
        assert_eq!(item["defaultDirection"], "ltr");
        assert_eq!(item["manifestRevision"], 2);
    }
}

#[tokio::test]
async fn late_strips_outvote_eight_printed_intro_pages_but_not_explicit_rtl() {
    let app = Instance::local(&[]).await;
    let intro = fixtures::page(80, 120, 21);
    let tall = fixtures::page(80, 720, 31);
    let names: Vec<_> = (0..108).map(|i| format!("{i:03}.png")).collect();
    let mut entries: Vec<(&str, &[u8])> = names.iter().enumerate()
        .map(|(i, name)| (name.as_str(), if i < 8 { intro.as_slice() } else { tall.as_slice() }))
        .collect();
    for (name, format, direction) in [("First", "webtoon", "ltr"), ("Second", "manga", "rtl")] {
        if direction == "rtl" {
            entries.push(("ComicInfo.xml", b"<ComicInfo><Manga>YesAndRightToLeft</Manga></ComicInfo>"));
        }
        let id = app.add(&format!("Webtoons/{name}.cbz"), &fixtures::zip(&entries)).await;
        let shelf = app.json("/api/library", &[]).await;
        let row = shelf["items"].as_array().unwrap().iter().find(|e| e["editionId"] == id).unwrap();
        assert_eq!(row["format"], format);
        assert_eq!(row["formatFamily"], format);
        assert_eq!(row["defaultDirection"], direction);
    }
}

#[tokio::test]
async fn acquired_comic_with_vector_art_keeps_its_family_in_a_pdf() {
    use readwan_acquire::{
        Store, SystemClock, db::NewWork, state::Move, types::{State, UnitKind},
        verifier::Stage, worker::{Sources, Worker},
    };
    let app = Instance::local(&["--acquire-enabled"]).await;
    let data = app.dir.path().join("data");
    let store = Store::open(&data.join("acquire.db"), std::sync::Arc::new(SystemClock::default())).await.unwrap();
    let work = store.add_work(&NewWork {
        unit_kind: Some(UnitKind::Volume), ..NewWork::new(FormatFamily::Comic, "Harbour")
    }).await.unwrap();
    let root = data.join("acquisition");
    let (worker, _) = Worker::start(store.clone(), &root, Sources::default()).await.unwrap();
    let request = app.send("POST", "/api/acquire/requests", &[], Some(serde_json::json!({
        "workId":work.id, "number":1, "unitKind":"volume"
    }))).await.json();
    let id = request["id"].as_str().unwrap();
    let mut intent = store.intent(id).await.unwrap();
    for state in [State::Searching, State::Queued, State::Downloading] {
        intent = store.transition(id, intent.generation, &Move::to(state)).await.unwrap();
    }
    let stage = Stage::new(&root, &store.jobs_of(id).await.unwrap()[0].id).unwrap();
    fs::write(stage.file(), fixtures::pdf()).unwrap();
    assert_eq!(worker.run(intent).await.unwrap().state, State::Imported);
    let jobs = app.server.start_background();
    let item = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let shelf = app.json("/api/library", &[]).await;
            if shelf["total"] == 1 { break shelf["items"][0].clone(); }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }).await.unwrap();
    for job in jobs { job.abort(); }
    assert_eq!(item["format"], "pdf");
    assert_eq!(item["formatFamily"], "comic");
    assert_eq!(item["unitKind"], "volume");
}
