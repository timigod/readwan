//! Byte-level admission and derived covers across import, restart and rescan.
#[allow(dead_code)]
#[path = "server/common.rs"]
mod common;
#[allow(dead_code)]
#[path = "server/fixtures.rs"]
mod fixtures;

use axum::http::StatusCode;
use common::Instance;
use lopdf::{Document, Object, Stream, dictionary};
use readwan_acquire::{
    types::FormatFamily::Book,
    verifier::{Failure, Format, Outcome, Stage},
};
use readwan_auth::{Protocol, Scope};
use std::{fs, process::Command};

fn pdf(name: &str) -> Vec<u8> {
    let mut doc = Document::with_version("1.7");
    let pages = doc.new_object_id();
    let mut kids = Vec::new();
    for n in 0..4 {
        let mut page = dictionary! {
            "Type"=>"Page", "Parent"=>pages, "MediaBox"=>vec![0.into(),0.into(),200.into(),300.into()]
        };
        let mut ink = Stream::new(dictionary! {}, b"0 0 40 40 re f\n".repeat(16));
        ink.compress().unwrap();
        assert!(ink.dict.has(b"Filter"));
        if name == "All" || name == "First" && n == 0 || name == "Later" && n > 0 {
            ink.content.fill(0);
        }
        if name == "Checksum" && n == 3 {
            *ink.content.last_mut().unwrap() ^= 1;
        }
        let id = doc.add_object(ink);
        match (name, n) {
            ("Blank", 0) => (),
            ("Blank", 2 | 3) => {
                let blank = if n == 2 { Vec::new() } else { b" \n\t".to_vec() };
                page.set("Contents", doc.add_object(Stream::new(dictionary! {}, blank)));
            }
            ("Array" | "Indirect" | "Missing" | "ValidArray", 2) => {
                let tail = match name {
                    "Missing" => (999, 0),
                    "ValidArray" => doc.add_object(Stream::new(dictionary! {}, Vec::new())),
                    _ => doc.add_object(Stream::new(dictionary! {"Filter"=>"FlateDecode"}, vec![0; 10])),
                };
                let array = Object::Array(vec![id.into(), tail.into()]);
                if name == "Indirect" {
                    page.set("Contents", doc.add_object(array));
                } else {
                    page.set("Contents", array);
                }
            }
            _ => page.set("Contents", id),
        }
        kids.push(Object::Reference(doc.add_object(page)));
    }
    doc.set_object(pages, dictionary! {"Type"=>"Pages","Kids"=>kids,"Count"=>4});
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
    doc.trailer.set("Root", catalog);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}

#[tokio::test]
async fn every_stream_must_decode_before_import_or_acquisition_publication() {
    let app = Instance::local(&[]).await;
    let staging = tempfile::tempdir().unwrap();
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap();
    let mut accepted = 0;
    for name in [
        "Good",
        "First",
        "Later",
        "All",
        "Checksum",
        "Array",
        "Indirect",
        "Missing",
        "Blank",
        "ValidArray",
    ] {
        let bytes = pdf(name);
        let valid = matches!(name, "Good" | "Blank" | "ValidArray");
        let stage = Stage::new(staging.path(), name).unwrap();
        fs::write(stage.file(), &bytes).unwrap();
        let verdict = stage.finish(name, Book, Some(Format::Pdf)).unwrap();
        if valid {
            accepted += 1;
            let Outcome::Imported(path) = verdict else {
                panic!("{name}: {verdict:?}")
            };
            assert_eq!(fs::read(path).unwrap(), bytes);
        } else {
            assert!(
                matches!(
                    verdict,
                    Outcome::Quarantined {
                        reason: Failure::Pdf,
                        ..
                    }
                ),
                "{name}: {verdict:?}"
            );
        }
        assert_eq!(fs::read_dir(staging.path().join("library")).unwrap().count(), accepted);

        let path = app.library().join(format!("{name}.pdf"));
        fs::write(&path, &bytes).unwrap();
        let result = Command::new(env!("CARGO_BIN_EXE_readwan"))
            .arg("import")
            .arg(&path)
            .arg("--data-dir")
            .arg(app.dir.path().join("data"))
            .env("TOKIO_WORKER_THREADS", "2")
            .output()
            .unwrap();
        if valid {
            assert!(result.status.success(), "{name}: {result:?}");
        } else {
            assert!(!result.status.success(), "{name}: {result:?}");
            // An in-place import must leave the owner's original alone.
            assert_eq!(fs::read(&path).unwrap(), bytes);
            fs::remove_file(&path).unwrap();
            app.put(&format!("{name}.pdf"), &bytes);
            let report = app.server.import_incoming_once().await.unwrap();
            assert_eq!(report.quarantined.len(), 1, "{name}: {report:?}");
            assert!(!path.exists());
        }
        let counts: (i64, i64) =
            sqlx::query_as("SELECT (SELECT count(*) FROM server_editions), (SELECT count(*) FROM server_files)")
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(counts, (accepted as i64, accepted as i64), "{name}");
        assert_eq!(app.json("/api/library", &[]).await["total"], accepted);
        assert_eq!(fs::read_dir(app.library()).unwrap().count(), accepted);
    }
}

fn no_cover() -> Vec<u8> {
    fixtures::zip(&[
        ("mimetype", b"application/epub+zip"),
        ("META-INF/container.xml", br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
        ("book.opf", br#"<package><metadata><title>Plain</title></metadata><manifest><item id="p" href="text.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="p"/></spine></package>"#),
        ("text.xhtml", b"<html><body><p>The moon was shining.</p></body></html>"),
    ])
}

#[tokio::test]
async fn missing_covers_rebuild_on_restart_listing_direct_fetch_and_scan() {
    let app = Instance::local(&[]).await;
    let plain = app.add("Plain.epub", &no_cover()).await;
    let ids = [
        app.add("Letters.epub", &fixtures::epub("Letters", "en", "ltr")).await,
        app.add("Panels.cbz", &fixtures::comic(2, 64, None)).await,
        app.add("Sketch.pdf", &fixtures::pdf()).await,
    ];
    let covers = app.dir.path().join("data/covers");
    let cached = |id: &str| covers.join(format!("{id}.jpg"));
    for id in &ids {
        fs::remove_file(cached(id)).unwrap();
    }
    let Instance { dir, .. } = app;
    let app = Instance::new(dir, &[]).await;
    let shelf = app.json("/api/library", &[]).await;
    let items = shelf["items"].as_array().unwrap();
    assert_eq!(items.len(), 4);
    for item in items {
        let id = item["editionId"].as_str().unwrap();
        assert_eq!(item["hasCover"], id != plain, "{item}");
        if id == plain {
            continue;
        }
        assert!(cached(id).is_file());
        let url = format!("/api/editions/{id}/cover?v=1");
        for _ in 0..2 {
            let res = app.get(&url, &[]).await;
            assert_eq!(res.status, StatusCode::OK);
            assert_eq!(res.header("content-type"), "image/jpeg");
            image::load_from_memory(&res.body).unwrap();
            assert_eq!(fs::read(cached(id)).unwrap(), res.body);
            fs::remove_file(cached(id)).unwrap();
        }
    }
    app.server.app.scan_library().await.unwrap();
    for id in ids {
        image::load_from_memory(&fs::read(cached(&id)).unwrap()).unwrap();
    }
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap();
    // Acquisitions can supply a first illustration without a declared jacket.
    let illustrated = fixtures::zip(&[
        ("mimetype", b"application/epub+zip"),
        ("META-INF/container.xml", br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
        ("book.opf", br#"<package><metadata><title>At sea</title></metadata><manifest>
        <item id="p" href="text.xhtml" media-type="application/xhtml+xml"/>
        <item id="art" href="art.png" media-type="image/png"/></manifest><spine><itemref idref="p"/></spine></package>"#),
        ("text.xhtml", br#"<html><body><img src="art.png"/><p>There was a lighthouse out at sea.</p></body></html>"#),
        ("art.png", &fixtures::page(400, 600, 35)),
    ]);
    let art = app.add("At sea.epub", &illustrated).await;
    sqlx::query("UPDATE server_editions SET has_cover=1 WHERE id IN (?,?)")
        .bind(&art)
        .bind(&plain)
        .execute(&db)
        .await
        .unwrap();
    let shelf = app.json("/api/library", &[]).await;
    image::load_from_memory(&fs::read(cached(&art)).unwrap()).unwrap();
    let item = shelf["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["editionId"] == plain)
        .unwrap();
    assert_eq!(item["hasCover"], false);
}

#[tokio::test]
async fn opds_links_only_to_covers_it_can_serve() {
    let app = Instance::friends(&["--opds-enabled"]).await;
    let owner = app.owner().await;
    let reader = app.grant(&owner, Protocol::Opds, &[Scope::Browse], &["epub"]).await;
    let who = reader.who();
    let plain = app.add("Plain.epub", &no_cover()).await;
    let book = app.add("Letters.epub", &fixtures::epub("Letters", "en", "ltr")).await;
    let covers = app.dir.path().join("data/covers");
    let cached = covers.join(format!("{book}.jpg"));
    let custom = covers.join(format!("{plain}.jpg"));
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap();
    fs::copy(&cached, &custom).unwrap();
    sqlx::query("UPDATE server_editions SET has_cover=1 WHERE id=?")
        .bind(&plain)
        .execute(&db)
        .await
        .unwrap();
    let entry = |id: &str| format!("/opds/editions/{id}");
    let link = |id: &str| format!("href=\"{}/cover\"", entry(id));
    let initial = app.get("/opds/new", &who).await;
    assert_eq!(initial.status, StatusCode::OK);
    assert!(initial.text().contains(&link(&plain)));
    fs::remove_file(&custom).unwrap();
    for path in ["/opds/new".to_owned(), entry(&book)] {
        fs::remove_file(&cached).unwrap();
        let response = app.get(&path, &who).await;
        assert_eq!(response.status, StatusCode::OK);
        let xml = response.text();
        assert!(!xml.contains(&link(&plain)));
        for rel in ["image", "image/thumbnail"] {
            assert!(xml.contains(&format!("rel=\"http://opds-spec.org/{rel}\" {}", link(&book))));
        }
        let bytes = fs::read(&cached).unwrap();
        image::load_from_memory(&bytes).unwrap();
        let cover = app.get(&format!("{}/cover", entry(&book)), &who).await;
        assert_eq!(cover.status, StatusCode::OK);
        assert_eq!(cover.body, bytes);
    }
    let response = app.get(&entry(&plain), &who).await;
    assert_eq!(response.status, StatusCode::OK);
    assert!(!response.text().contains("http://opds-spec.org/image"));
    assert!(!custom.exists());
}
