//! Failures at the boundary between a reader, a file and the running server.
#[allow(dead_code)]
#[path = "server/common.rs"]
mod common;
#[allow(dead_code)]
#[path = "server/fixtures.rs"]
mod fixtures;

use axum::{Json, Router, routing::post};
use common::{Instance, Member};
use readwan_acquire::{
    Store, SystemClock,
    db::NewWork,
    metadata::Secret,
    rules::containment::Span,
    source_provider::Provider,
    state::{Admission, NewIntent},
    types::{FormatFamily::Book, State},
    worker::{Sources, Worker},
};
use readwan_auth::{Protocol, Scope};
use serde_json::json;
use std::{fs, path::Path, sync::Arc};

fn locked_pdf() -> Vec<u8> {
    use lopdf::{Document, EncryptionState, EncryptionVersion, Object, Permissions, dictionary};
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let page = doc.add_object(dictionary! {
        "Type" => "Page", "Parent" => pages, "MediaBox" => vec![0.into(),0.into(),100.into(),100.into()]
    });
    doc.objects.insert(
        pages,
        dictionary! {
            "Type" => "Pages", "Count" => 1, "Kids" => vec![Object::Reference(page)]
        }
        .into(),
    );
    let root = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages });
    doc.trailer.set("Root", root);
    doc.trailer.set(
        "ID",
        vec![Object::string_literal(vec![1; 16]), Object::string_literal(vec![2; 16])],
    );
    let state = EncryptionState::try_from(EncryptionVersion::V2 {
        document: &doc,
        owner_password: "fixture-owner",
        user_password: "fixture-reader",
        key_length: 128,
        permissions: Permissions::all(),
    })
    .unwrap();
    doc.encrypt(&state).unwrap();
    let mut bytes = vec![];
    doc.save_to(&mut bytes).unwrap();
    assert!(Document::load_mem(&bytes).unwrap().is_encrypted());
    bytes
}

#[tokio::test]
async fn quarantined_files_do_not_block_the_next_import() {
    let app = Instance::local(&[]).await;
    let good = fixtures::comic(2, 30, None);
    let locked = fixtures::zip(&[
        ("mimetype", b"application/epub+zip"),
        ("META-INF/container.xml", br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
        ("META-INF/encryption.xml", br#"<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/><CipherData><CipherReference URI="story.xhtml"/></CipherData></EncryptedData></encryption>"#),
        ("book.opf", br#"<package><metadata><title>Sea</title></metadata><manifest><item id="s" href="story.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="s"/></spine></package>"#),
        ("story.xhtml", b"<html><body><p>On a ship.</p></body></html>"),
    ]);
    for (name, data) in [
        ("broken.cbz", b"not an archive".as_slice()),
        ("cut.cbz", &good[..good.len() / 2]),
        ("large.cbz", &fixtures::zip(&[("1.jpg", &vec![0; 2 << 20])])),
        ("locked.epub", &locked),
        ("locked.pdf", &locked_pdf()),
    ] {
        app.put(name, data);
        let report = app.server.import_incoming_once().await.unwrap();
        assert!(report.imported.is_empty() && report.postponed.is_empty(), "{report:?}");
        assert_eq!(report.quarantined.len(), 1, "{name}");
        assert_eq!(report.quarantined[0].file, name);
        assert!(app.incoming("quarantine").join(name).is_file());
    }
    let id = app.add("good.cbz", &good).await;
    assert_eq!(app.get(&format!("/api/editions/{id}/file"), &[]).await.body, good);
    assert_eq!(app.json("/api/library", &[]).await["total"], 1);
}

#[tokio::test]
async fn rejected_editions_never_reach_publication() {
    for filename in [
        "Frank Herbert - Dune [Abridged].epub",
        "Frank Herbert - Dune [Messiah].epub",
        "Dune (3-in-1).epub",
        "Dune [1-3].epub",
        "Dune [01-03].epub",
        "Dune (1-6).epub",
        "Dune [Vol 1-3].epub",
        "Dune (Box Set).epub",
        "Dune (3-in-1 Edition).epub",
        "Dune {Books 1 to 3}.epub",
        "Dune (Unabridged).epub",
        "Dune.epub",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("acquire.db");
        let store = Store::open(&path, Arc::new(SystemClock::default())).await.unwrap();
        let work = store
            .add_work(&NewWork {
                creators: vec!["Frank Herbert".into()],
                first_year: Some(1965),
                ..NewWork::new(Book, "Dune")
            })
            .await
            .unwrap();
        let Admission::Created(intent) = store
            .request(&NewIntent {
                work_id: &work.id,
                account_id: "reader",
                follow_id: None,
                span: Span::BOOK,
                approved: true,
                cap: Some(1),
            })
            .await
            .unwrap()
        else {
            panic!("missing request")
        };
        let service = Router::new()
            .route("/v1/search", post(move || async move { Json(json!([{"id":"one","name":filename,"token":"sample"}])) }))
            .route("/v1/fetch", post(|| async {
                fixtures::zip(&[
                    ("mimetype",b"application/epub+zip"),
                    ("META-INF/container.xml",br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
                    ("book.opf", br#"<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Dune</dc:title><dc:creator>Frank Herbert</dc:creator></metadata><manifest><item id="p" href="text.xhtml"/></manifest><spine><itemref idref="p"/></spine></package>"#),
                    ("text.xhtml", b"<html><body>First chapter</body></html>"),
                ])
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap()).parse().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, service).await });
        let sources = Sources {
            providers: vec![("fixture".into(), Provider::new(url, Secret::new("fixture")).unwrap())],
            ..Default::default()
        };
        let (worker, _) = Worker::start(store, dir.path(), sources).await.unwrap();
        let result = worker.run(intent).await.unwrap();
        task.abort();
        let db = sqlx::SqlitePool::connect(path.to_str().unwrap()).await.unwrap();
        let pending: i64 = sqlx::query_scalar("SELECT count(*) FROM pending_publications")
            .fetch_one(&db)
            .await
            .unwrap();
        if matches!(filename, "Dune.epub" | "Dune (Unabridged).epub") {
            assert_eq!(result.state, State::Imported, "{filename}");
            assert_eq!(pending, 1, "{:?}", result.state);
        } else {
            assert_eq!(result.state, State::NeedsManual, "{filename}");
            assert_eq!(pending, 0, "{filename}");
        }
    }
}

async fn write_private(app: &Instance, person: &Member, id: &str) {
    let who = person.who();
    let ops = json!({"ops":[
        {"opId":"position","editionId":id,"type":"progress","op":{"eventId":"position","epoch":1,"kind":"passive","locator":{"fraction":0.4,"canonical":"p:2"}}},
        {"opId":"mark","editionId":id,"type":"annotation","op":{"kind":"upsert","id":"0b6b7a4e-6f0e-4a55-9d2b-6f1f7f1c2a10","baseRevision":0,"anchor":"cfi","quote":"One","body":"Private highlight"}}
    ]});
    assert_eq!(app.send("POST", "/api/sync/ops", &who, Some(ops)).await.status, 200);
    let note = json!({"ops":[{"opId":"ask","expectedHead":0,"thread":{"id":"thread","editionId":id,"generation":1,
        "anchor":{"format":"epub","editionHash":"hash","quote":"One"},
        "turns":[{"turnId":"turn","seq":1,"question":"What happened?","answer":"Private answer",
        "pastLimit":false,"citedPages":[],"createdAt":100,"evidenceFraction":0.4}]}}]});
    assert_eq!(
        app.send("POST", "/api/companion/ops", &who, Some(note)).await.status,
        200
    );
    read_private(app, person).await;
}

async fn read_private(app: &Instance, person: &Member) {
    let who = person.who();
    assert_eq!(app.json("/api/account", &who).await["account_id"], person.id);
    let state = app.json("/api/sync/state", &who).await;
    assert_eq!(state["progress"][0]["resumeLocator"]["fraction"], 0.4);
    assert_eq!(state["annotations"][0]["body"], "Private highlight");
    let notes = app.json("/api/companion/state", &who).await;
    assert_eq!(notes["threads"][0]["turns"][0]["answer"], "Private answer");
}

#[tokio::test]
async fn friends_are_isolated_and_revocation_closes_every_door() {
    let app = Instance::friends(&[
        "--opds-enabled",
        "--acquire-enabled",
        "--request-webhook-url",
        "http://127.0.0.1:9/",
    ])
    .await;
    let owner = app.owner().await;
    let a = app.friend(&owner, "Test Ada").await;
    let b = app.friend(&owner, "Test Ben").await;
    let id = app.add("sea.epub", &fixtures::epub("Sea", "en", "ltr")).await;
    write_private(&app, &a, &id).await;
    for query in ["".to_string(), format!("?edition_id={id}")] {
        let state = app.json(&format!("/api/sync/state{query}"), &b.who()).await;
        assert_eq!(state["annotations"], json!([]));
        assert_eq!(state["progress"], json!([]));
        assert_eq!(
            app.json(&format!("/api/companion/state{query}"), &b.who()).await["threads"],
            json!([])
        );
    }
    let opds = app
        .grant(&a, Protocol::Opds, &[Scope::Browse, Scope::Download], &["epub"])
        .await;
    let ko = app.grant(&a, Protocol::Koreader, &[Scope::Progress], &["epub"]).await;
    let api = app
        .grant(&a, Protocol::Api, &[Scope::Browse, Scope::Download], &["epub"])
        .await;
    let file = format!("/api/editions/{id}/file");
    // Sign-in and invite redemption are public by design. Every protected
    // application route must reject the request before parsing its body.
    let routes = [
        ("GET", "/api/account"),
        ("POST", "/api/account/name"),
        ("POST", "/api/account/logout"),
        ("POST", "/api/account/password"),
        ("POST", "/api/account/add-device"),
        ("GET", "/api/account/devices"),
        ("DELETE", "/api/account/devices/fixture"),
        ("POST", "/api/account/devices/fixture/link"),
        ("GET", "/api/account/passkeys"),
        ("DELETE", "/api/account/passkeys/fixture"),
        ("GET", "/api/account/grants"),
        ("POST", "/api/account/grants"),
        ("DELETE", "/api/account/grants/fixture"),
        ("GET", "/api/account/push"),
        ("POST", "/api/account/push"),
        ("PATCH", "/api/account/push"),
        ("DELETE", "/api/account/push"),
        ("GET", "/api/owner/accounts"),
        ("POST", "/api/owner/accounts/fixture/limit"),
        ("POST", "/api/owner/accounts/fixture/role"),
        ("POST", "/api/owner/accounts/fixture/revoke"),
        ("POST", "/api/owner/accounts/fixture/recovery"),
        ("GET", "/api/owner/accounts/fixture/devices"),
        ("DELETE", "/api/owner/accounts/fixture/devices/fixture"),
        ("GET", "/api/owner/invites"),
        ("POST", "/api/owner/invites"),
        ("DELETE", "/api/owner/invites/fixture"),
        ("GET", "/api/capabilities"),
        ("GET", "/api/library"),
        ("GET", "/api/library/series/fixture"),
        ("POST", &format!("/api/editions/{id}/completion")),
        ("POST", &format!("/api/editions/{id}/hide")),
        ("PATCH", &format!("/api/library/editions/{id}")),
        ("DELETE", &format!("/api/library/editions/{id}")),
        ("PATCH", &format!("/api/owner/editions/{id}")),
        ("DELETE", &format!("/api/owner/editions/{id}")),
        ("DELETE", "/api/owner/series/fixture"),
        ("GET", &format!("/api/editions/{id}/manifest")),
        ("GET", &format!("/api/editions/{id}/cover")),
        ("GET", &format!("/api/editions/{id}/pages/0")),
        ("GET", &format!("/api/editions/{id}/file")),
        ("GET", "/api/sync/state"),
        ("POST", "/api/sync/ops"),
        ("POST", "/api/owner/import-now"),
        ("GET", "/koreader/users/auth"),
        ("PUT", "/koreader/syncs/progress"),
        ("GET", "/koreader/syncs/progress/00000000000000000000000000000000"),
        ("GET", "/api/requests"),
        ("POST", "/api/requests"),
        ("PATCH", "/api/requests/fixture"),
        ("GET", "/opds"),
        ("GET", "/opds/new"),
        ("GET", "/opds/shelves/fixture"),
        ("GET", "/opds/search"),
        ("GET", "/opds/search.xml"),
        ("GET", &format!("/opds/editions/{id}")),
        ("GET", &format!("/opds/editions/{id}/cover")),
        ("GET", &format!("/opds/editions/{id}/file")),
        ("GET", "/api/acquire/search"),
        ("GET", "/api/acquire/canonical/fixture"),
        ("GET", "/api/acquire/covers/fixture"),
        ("POST", &format!("/api/library/editions/{id}/replace")),
        ("GET", "/api/discover"),
        ("GET", "/api/discover/work/fixture"),
        ("GET", "/api/discover/cover/fixture"),
        ("GET", "/api/discover/fixture/fixture"),
        ("GET", "/api/discover/work/fixture/fixture"),
        ("GET", "/api/acquire/requests/events"),
        ("GET", "/api/acquire/requests/fixture/candidates"),
        ("POST", "/api/acquire/requests/fixture/grab"),
        ("POST", &format!("/api/owner/editions/{id}/replace")),
        ("GET", "/api/acquire/requests"),
        ("POST", "/api/acquire/requests"),
        ("DELETE", "/api/acquire/requests/fixture"),
        ("POST", "/api/acquire/requests/fixture/approve"),
        ("POST", "/api/acquire/requests/fixture/decline"),
        ("POST", "/api/acquire/requests/fixture/retry"),
        ("GET", "/api/acquire/follows"),
        ("POST", "/api/acquire/follows"),
        ("PATCH", "/api/acquire/follows/fixture"),
        ("DELETE", "/api/acquire/follows/fixture"),
        ("GET", "/api/account/companion/status"),
        ("GET", "/api/companion/status"),
        ("POST", "/api/account/companion/connect"),
        ("POST", "/api/account/companion/device/start"),
        ("GET", "/api/account/companion/device/poll/fixture"),
        ("POST", "/api/account/companion/device/complete"),
        ("PUT", "/api/account/companion/model"),
        ("DELETE", "/api/account/companion/connection"),
        ("GET", "/api/owner/companion/friends"),
        ("PUT", "/api/owner/companion/friends/fixture"),
        ("PUT", "/api/owner/companion/sharing"),
        ("GET", "/api/companion/state"),
        ("POST", "/api/companion/ops"),
        ("POST", "/api/companion/ask"),
    ];
    for (path, who) in [
        ("/api/library", a.who()),
        (&file, api.who()),
        ("/opds", opds.who()),
        ("/koreader/users/auth", ko.who()),
    ] {
        assert_eq!(app.get(path, &who).await.status, 200, "{path}");
    }
    for revoked in [false, true] {
        if revoked {
            app.server
                .auth
                .revoke_account(&app.identity(&owner).await, &a.id)
                .await
                .unwrap();
        }
        for (method, path) in routes {
            let who = if path.starts_with("/opds") {
                opds.who()
            } else if path.starts_with("/koreader") {
                ko.who()
            } else {
                a.who()
            };
            let reply = app.send(method, path, if revoked { &who } else { &[] }, None).await;
            assert_eq!(reply.status, 401, "{method} {path}, revoked={revoked}");
        }
    }
    assert_eq!(app.get(&file, &api.who()).await.status, 401);
    assert_eq!(app.get(&file, &b.who()).await.status, 200);
}

fn copy_files(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let dest = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_files(&entry.path(), &dest);
        } else if entry.file_type().unwrap().is_file() {
            fs::copy(entry.path(), dest).unwrap();
        }
    }
}

#[tokio::test]
async fn live_snapshots_reopen_with_accounts_progress_highlights_and_ask() {
    let options = ["--mode", "friends", "--acquire-enabled"];
    let app = Instance::local(&options).await;
    let owner = app.owner().await;
    let reader = app.friend(&owner, "Test reader").await;
    let id = app.add("sea.epub", &fixtures::epub("Sea", "en", "ltr")).await;
    write_private(&app, &reader, &id).await;
    let dir = tempfile::tempdir().unwrap();
    let src = app.dir.path().join("data");
    let dest = dir.path().join("data");
    copy_files(&src.join("library"), &dest.join("library"));
    for file in ["auth.db", "acquire.db", "library.db"] {
        let db = sqlx::SqlitePool::connect(src.join(file).to_str().unwrap())
            .await
            .unwrap();
        sqlx::query("VACUUM INTO ?")
            .bind(dest.join(file).to_str().unwrap())
            .execute(&db)
            .await
            .unwrap();
        db.close().await;
    }
    for entry in fs::read_dir(&src).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|ext| ext == "key") {
            fs::copy(&path, dest.join(path.file_name().unwrap())).unwrap();
        }
    }
    assert!(dest.join("companion.key").is_file());
    drop(app);
    let restored = Instance::new(dir, &options).await;
    // Restoring to a different absolute path requires the normal library scan.
    restored.server.app.scan_library().await.unwrap();
    read_private(&restored, &reader).await;
    assert_eq!(
        restored.json("/api/account", &owner.who()).await["account_id"],
        owner.id
    );
    assert_eq!(
        restored
            .get(&format!("/api/editions/{id}/file"), &reader.who())
            .await
            .status,
        200
    );
}
