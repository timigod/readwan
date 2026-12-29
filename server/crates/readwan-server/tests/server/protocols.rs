use axum::http::StatusCode;
use readwan_auth::{Protocol, Scope};
use serde_json::{Value, json};

use crate::{common::*, fixtures};

/// Every `href` on a link with this `rel`.
fn hrefs(xml: &str, rel: &str) -> Vec<String> {
    let doc = roxmltree::Document::parse(xml).unwrap_or_else(|e| panic!("{e}: {xml}"));
    doc.descendants()
        .filter(|n| n.tag_name().name() == "link" && n.attribute("rel") == Some(rel))
        .map(|n| n.attribute("href").unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn an_opds_reader_can_walk_from_the_root_to_a_book() {
    let app = Instance::friends(&["--opds-enabled", "--instance-name", "Ada & Co"]).await;
    let bytes = fixtures::epub("Letters &lt;1&gt;", "en", "ltr");
    app.add("b.epub", &bytes).await;
    app.add("a.cbz", &fixtures::comic(1, 10, None)).await;
    let owner = app.owner().await;
    let reader = app.grant(&owner, Protocol::Opds, &[Scope::Browse, Scope::Download], &["epub"]).await;

    let unsigned = app.get("/opds", &[]).await;
    assert_eq!(unsigned.status, StatusCode::UNAUTHORIZED);
    assert!(unsigned.header("www-authenticate").starts_with("Basic"));
    // The web sign-in is not an app password.
    assert_eq!(app.get("/opds", &owner.who()).await.status, StatusCode::UNAUTHORIZED);

    let root = app.get("/opds", &reader.who()).await;
    assert_eq!(root.header("content-type"), "application/atom+xml;profile=opds-catalog;kind=navigation");
    let shelves = hrefs(&root.text(), "subsection");
    assert_eq!(shelves, ["/opds/shelves/epub"], "only shelves this password may see");
    let shelf = app.get(&shelves[0], &reader.who()).await.text();
    let doc = roxmltree::Document::parse(&shelf).unwrap();
    let title = doc.descendants().filter(|n| n.tag_name().name() == "title").nth(1).unwrap();
    assert_eq!(title.text(), Some("Letters <1>"));

    let file = &hrefs(&shelf, "http://opds-spec.org/acquisition")[0];
    let whole = app.get(file, &reader.who()).await;
    assert_eq!(whole.header("content-type"), "application/epub+zip");
    assert!(whole.body == bytes);
    let mut part = reader.who().to_vec();
    part.push(("range", "bytes=0-3"));
    assert_eq!(app.get(file, &part).await.body, bytes[..4]);
    let cover = app.get(&hrefs(&shelf, "http://opds-spec.org/image")[0], &reader.who()).await;
    assert_eq!(cover.header("content-type"), "image/jpeg");
    let entry = app.get(&hrefs(&shelf, "alternate")[0], &reader.who()).await;
    assert_eq!(&hrefs(&entry.text(), "http://opds-spec.org/acquisition")[0], file);

    let search = hrefs(&root.text(), "search");
    assert!(app.get(&search[0], &reader.who()).await.text().contains("/opds/search?q={searchTerms}"));
    let found = app.get("/opds/search?q=letters", &reader.who()).await.text();
    assert_eq!(hrefs(&found, "http://opds-spec.org/acquisition").len(), 1);
    let none = app.get("/opds/search?q=%3Cscript%3E%26", &reader.who()).await.text();
    assert!(hrefs(&none, "http://opds-spec.org/acquisition").is_empty());
}

#[tokio::test]
async fn long_shelves_have_pages() {
    let app = Instance::friends(&["--opds-enabled"]).await;
    for i in 0..51u8 {
        app.put(&format!("{i}.pdf"), &[format!("%PDF-{i}").as_bytes(), b"%%EOF"].concat());
    }
    assert_eq!(app.server.import_incoming_once().await.unwrap().imported.len(), 51);
    let owner = app.owner().await;
    let reader = app.grant(&owner, Protocol::Opds, &[Scope::Browse], &["pdf"]).await;
    let first = app.get("/opds/shelves/pdf", &reader.who()).await.text();
    assert_eq!(hrefs(&first, "alternate").len(), 50);
    let next = hrefs(&first, "next");
    let second = app.get(&next[0], &reader.who()).await.text();
    assert_eq!(hrefs(&second, "alternate").len(), 1);
    assert!(hrefs(&second, "next").is_empty());
    assert_eq!(hrefs(&second, "previous").len(), 1);
}

#[tokio::test]
async fn opds_is_absent_until_turned_on() {
    let app = Instance::friends(&[]).await;
    let owner = app.owner().await;
    let reader = app.grant(&owner, Protocol::Opds, &[Scope::Browse], &["manga"]).await;
    assert_eq!(app.get("/opds", &reader.who()).await.status, StatusCode::NOT_FOUND);
}

fn koreader_hash(bytes: &[u8]) -> String {
    use md5::{Digest, Md5};
    let mut hasher = Md5::new();
    for offset in std::iter::once(0).chain((0..=10).map(|i| 1024usize << (2 * i))).take_while(|&o| o < bytes.len()) {
        hasher.update(&bytes[offset..bytes.len().min(offset + 1024)]);
    }
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

#[tokio::test]
async fn koreader_and_the_web_app_share_one_place() {
    let app = Instance::friends(&[]).await;
    let bytes = fixtures::epub("Letters", "en", "ltr");
    let id = app.add("b.epub", &bytes).await;
    let hash = koreader_hash(&bytes);
    let owner = app.owner().await;
    let kobo = app.grant(&owner, Protocol::Koreader, &[Scope::Progress], &["epub"]).await;
    let path = format!("/koreader/syncs/progress/{hash}");
    assert_eq!(app.json("/koreader/users/auth", &kobo.who()).await["authorized"], "OK");
    assert_eq!(app.json(&path, &kobo.who()).await, json!({}));

    let put = |place: Value, percentage: f64| {
        json!({ "document": hash, "progress": place, "percentage": percentage, "device": "Libra", "device_id": "L1" })
    };
    let xpointer = "/body/DocFragment[2]/body/p[3]/text().0";
    let saved = app.send("PUT", "/koreader/syncs/progress", &kobo.who(), Some(put(json!(xpointer), 0.4))).await;
    assert_eq!((saved.status, &saved.json()["document"]), (StatusCode::OK, &json!(hash)));
    let back = app.json(&path, &kobo.who()).await;
    assert_eq!((&back["progress"], &back["percentage"]), (&json!(xpointer), &json!(0.4)));
    assert_eq!((&back["device"], &back["device_id"]), (&json!("Libra"), &json!("L1")));
    assert!(back["timestamp"].is_i64());

    let web = app.json("/api/sync/state", &owner.who()).await;
    assert_eq!(web["progress"][0]["editionId"], id.as_str());
    assert_eq!(web["progress"][0]["furthestLocator"]["fraction"], 0.4);

    // Going back on the web moves KOReader too, and the furthest place is kept.
    let op = json!({ "ops": [{ "opId": "z", "editionId": id, "type": "progress", "op": { "epoch": 1,
        "kind": "explicit_resume", "locator": { "fraction": 0.01, "canonical": "epubcfi(/6/2)" } } }] });
    let moved = app.send("POST", "/api/sync/ops", &owner.who(), Some(op)).await.json();
    assert_eq!(moved["progress"][0]["resumeEventId"], "z", "the operation's own id by default");
    let back = app.json(&path, &kobo.who()).await;
    assert_eq!((&back["progress"], &back["device"]), (&json!("/body/DocFragment[1].0"), &json!("Readwan")));
    let web = app.json("/api/sync/state", &owner.who()).await;
    assert_eq!(web["progress"][0]["furthestLocator"]["fraction"], 0.4);

    let unknown = "00000000000000000000000000000000";
    assert_eq!(app.get(&format!("/koreader/syncs/progress/{unknown}"), &kobo.who()).await.status, StatusCode::NOT_FOUND);
    let elsewhere = app.grant(&owner, Protocol::Koreader, &[Scope::Progress], &["manga"]).await;
    assert_eq!(app.get(&path, &elsewhere.who()).await.status, StatusCode::FORBIDDEN);
    let refused = app.send("PUT", "/koreader/syncs/progress", &elsewhere.who(), Some(put(json!("1"), 0.9))).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn koreader_moves_the_place_after_someone_turned_back_on_the_web() {
    let app = Instance::friends(&[]).await;
    let bytes = fixtures::epub("Letters", "en", "ltr");
    let id = app.add("b.epub", &bytes).await;
    let hash = koreader_hash(&bytes);
    let owner = app.owner().await;
    let kobo = app.grant(&owner, Protocol::Koreader, &[Scope::Progress], &["epub"]).await;
    let path = format!("/koreader/syncs/progress/{hash}");
    let web = async |event: &str, kind: &str, fraction: f64| {
        let op = json!({ "ops": [{ "opId": event, "editionId": id, "type": "progress", "op": { "eventId": event,
            "epoch": 1, "kind": kind, "locator": { "fraction": fraction, "canonical": "epubcfi(/6/2)" } } }] });
        app.send("POST", "/api/sync/ops", &owner.who(), Some(op)).await.json()["progress"][0].clone()
    };
    let read = async |percentage: f64| {
        let place = format!("/body/DocFragment[1]/body/p[{}]/text().0", (percentage * 100.0) as u32);
        let body = json!({ "document": hash, "progress": place, "percentage": percentage, "device": "Libra", "device_id": "L1" });
        let saved = app.send("PUT", "/koreader/syncs/progress", &kobo.who(), Some(body)).await;
        assert_eq!(saved.status, StatusCode::OK);
        let back = app.json(&path, &kobo.who()).await;
        assert_eq!((&back["progress"], &back["percentage"]), (&json!(place), &json!(percentage)));
        assert_eq!(back["device"], "Libra");
        let state = app.json("/api/sync/state", &owner.who()).await["progress"][0].clone();
        assert_eq!(state["resumeLocator"]["fraction"], percentage);
        state
    };
    web("00000000001-web", "passive", 0.3).await;
    web("00000000002-web", "explicit_resume", 0.25).await;
    let state = read(0.8).await;
    assert_eq!(state["furthestLocator"]["fraction"], 0.8);
    // Further on, back again, and on once more.
    for percentage in [0.9, 0.4, 0.5] {
        assert_eq!(read(percentage).await["furthestLocator"]["fraction"], 0.9);
    }
    // The web app counts on from the last id it saw, and the place it chooses next is kept.
    let last = app.json("/api/sync/state", &owner.who()).await["progress"][0]["resumeEventId"].clone();
    let last = last.as_str().unwrap();
    assert!(last.starts_with("00000000006-"), "{last}");
    assert_eq!(web("00000000007-web", "explicit_resume", 0.1).await["resumeLocator"]["fraction"], 0.1);
    read(0.05).await;
}

#[tokio::test]
async fn koreader_can_go_back_over_its_own_reading() {
    let app = Instance::friends(&[]).await;
    let bytes = fixtures::comic(4, 10, None);
    app.add("a.cbz", &bytes).await;
    let hash = koreader_hash(&bytes);
    let owner = app.owner().await;
    let reader = app.grant(&owner, Protocol::Koreader, &[Scope::Progress], &["manga"]).await;
    for page in [3, 4, 2] {
        let body = json!({ "document": hash, "progress": page, "percentage": f64::from(page) / 4.0 });
        app.send("PUT", "/koreader/syncs/progress", &reader.who(), Some(body)).await;
        let back = app.json(&format!("/koreader/syncs/progress/{hash}"), &reader.who()).await;
        assert_eq!(back["progress"], page.to_string());
    }
    let web = app.json("/api/sync/state", &owner.who()).await;
    assert_eq!(web["progress"][0]["furthestLocator"]["canonical"], "p:3");
}

#[tokio::test]
async fn koreader_page_numbers_become_pages() {
    let app = Instance::friends(&[]).await;
    let bytes = fixtures::comic(4, 10, None);
    app.add("a.cbz", &bytes).await;
    let owner = app.owner().await;
    let reader = app.grant(&owner, Protocol::Koreader, &[Scope::Progress], &["manga"]).await;
    let body = json!({ "document": koreader_hash(&bytes), "progress": 3, "percentage": 0.75, "device": "K", "device_id": "k" });
    assert_eq!(app.send("PUT", "/koreader/syncs/progress", &reader.who(), Some(body)).await.status, StatusCode::OK);
    let web = app.json("/api/sync/state", &owner.who()).await;
    assert_eq!(web["progress"][0]["resumeLocator"]["canonical"], "p:2");
    let back = app.json(&format!("/koreader/syncs/progress/{}", koreader_hash(&bytes)), &reader.who()).await;
    assert_eq!(back["progress"], "3");
}

#[tokio::test]
async fn pending_progress_survives_delivery_failure_and_preserves_app_authority() {
    use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
    let app = Instance::friends(&["--acquire-enabled"]).await;
    let owner = app.owner().await;
    let bytes = fixtures::comic(2, 55, None);
    let id = app.add("test.cbz", &bytes).await;
    let db = SqlitePool::connect_with(SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")))
        .await
        .unwrap();
    sqlx::query(
        "CREATE TRIGGER fail_ack BEFORE DELETE ON server_follow_progress BEGIN SELECT RAISE(FAIL,'interrupted'); END",
    )
    .execute(&db)
    .await
    .unwrap();
    let body = json!({"ops":[{"opId":"at-1","editionId":id,"type":"progress","op":{"epoch":1,"kind":"passive","locator":{"fraction":0.3,"canonical":"p:0"}}}]});
    assert_eq!(app.send("POST", "/api/sync/ops", &owner.who(), Some(body)).await.status, StatusCode::OK);
    let pending = async || {
        sqlx::query_as::<_,(i64,bool,i64)>("SELECT revision,person,sync_revision FROM server_follow_progress JOIN server_progress USING(account_id,edition_id)").fetch_one(&db).await.unwrap()
    };
    let (first, person, saved) = pending().await;
    assert!(person);
    assert_eq!(first, saved);
    let reader = app.grant(&owner, Protocol::Koreader, &[Scope::Progress], &["manga"]).await;
    let body = json!({"document":koreader_hash(&bytes),"progress":2,"percentage":0.8,"device":"K","device_id":"k"});
    assert_eq!(app.send("PUT", "/koreader/syncs/progress", &reader.who(), Some(body)).await.status, StatusCode::OK);
    let (next, person, saved) = pending().await;
    assert!(!person);
    assert!(next > first);
    assert_eq!(next, saved);
    sqlx::query("DROP TRIGGER fail_ack").execute(&db).await.unwrap();
    let tasks = app.server.start_background();
    tokio::time::timeout(std::time::Duration::from_secs(12), async {
        while sqlx::query_scalar::<_, i64>("SELECT count(*) FROM server_follow_progress").fetch_one(&db).await.unwrap()
            > 0
        {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    for task in tasks {
        task.abort();
    }
}
