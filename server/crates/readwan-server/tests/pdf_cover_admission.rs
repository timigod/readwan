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

fn painted(program: &str) -> Vec<u8> {
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >> /Contents 4 0 R >>".to_owned(),
        format!("<< /Length {} >>\nstream\n{program}\nendstream", program.len()),
    ];
    let mut data = "%PDF-1.7\n".to_owned();
    let mut rows = String::new();
    for (i, object) in objects.iter().enumerate() {
        rows.push_str(&format!("{:010} 00000 n \n", data.len()));
        data.push_str(&format!("{} 0 obj\n{object}\nendobj\n", i + 1));
    }
    let offset = data.len();
    format!("{data}xref\n0 5\n0000000000 65535 f \n{rows}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{offset}\n%%EOF\n").into_bytes()
}

fn pdf(name: &str) -> Vec<u8> {
    match name {
        "EmptyPath" => return painted("q S Q"),
        "Zero" => return painted("0 0 0 0 re f"),
        "White" => return painted("1 g 0 0 300 400 re f"),
        "MissingImage" => return painted("q /Im0 Do Q"),
        "BlackRect" => return painted("0 0 40 40 re f"),
        _ => {}
    }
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
            ("Null", 1) | ("AllBlank", _) => page.set("Contents", Object::Null),
            ("IndirectNull", 1) => page.set("Contents", doc.add_object(Object::Null)),
            ("EmptyArray", 1) => page.set("Contents", Object::Array(vec![])),
            ("NullMember", 1) => page.set("Contents", vec![Object::Reference(doc.add_object(Object::Null))]),
            ("BrokenReference", 1) => page.set("Contents", Object::Reference((999, 0))),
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
        "EmptyPath",
        "Zero",
        "White",
        "MissingImage",
        "BlackRect",
        "First",
        "Later",
        "All",
        "Checksum",
        "Array",
        "Indirect",
        "Missing",
        "Blank",
        "ValidArray",
        "Null",
        "IndirectNull",
        "EmptyArray",
        "AllBlank",
        "NullMember",
        "BrokenReference",
    ] {
        let bytes = pdf(name);
        let valid = matches!(name, "Good" | "BlackRect" | "Blank" | "ValidArray" | "Null" | "IndirectNull" | "EmptyArray");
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

// Replay the exact same bytes as Browser Open and all standalone bake modes.
// The optional directory also lets a panel replay its original PDF artifacts.
#[tokio::test]
async fn composited_pages_agree_at_staging_and_import() {
    let generated = tempfile::tempdir().unwrap();
    let cases = if let Some(path) = std::env::var_os("READWAN_PDF_CASES") {
        std::path::PathBuf::from(path)
    } else {
        let result = Command::new("node")
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../web/app/test"))
            .args(["--input-type=module", "-e", r#"
                import { admittedPaint, rejectedPaint } from './pdf-fixtures.mjs';
                import { mkdirSync, writeFileSync } from 'node:fs';
                for (const [dir, cases] of [['accept', admittedPaint], ['reject', rejectedPaint]]) {
                    const target = process.argv[1] + '/' + dir;
                    mkdirSync(target);
                    for (const [name, bytes] of cases) writeFileSync(target + '/' + name, bytes);
                }
            "#])
            .arg(generated.path())
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
        generated.path().to_owned()
    };
    let app = Instance::local(&[]).await;
    let staging = tempfile::tempdir().unwrap();
    let mut admitted = 0;
    for (dir, accept) in [("accept", true), ("reject", false)] {
        let mut paths: Vec<_> = fs::read_dir(cases.join(dir)).unwrap()
            .map(|entry| entry.unwrap().path()).collect();
        assert!(!paths.is_empty());
        paths.sort();
        for (index, path) in paths.iter().enumerate() {
            let name = path.file_name().unwrap().to_str().unwrap();
            let bytes = fs::read(path).unwrap();
            let stage = Stage::new(staging.path(), &format!("{dir}{index}")).unwrap();
            fs::write(stage.file(), &bytes).unwrap();
            let result = stage.finish(name, Book, Some(Format::Pdf)).unwrap();
            assert_eq!(matches!(result, Outcome::Imported(_)), accept, "{name}: {result:?}");
            app.put(name, &bytes);
            let report = app.server.import_incoming_once().await.unwrap();
            assert_eq!(report.imported.len(), usize::from(accept), "{name}: {report:?}");
            assert_eq!(report.quarantined.len(), usize::from(!accept), "{name}: {report:?}");
            admitted += usize::from(accept);
            assert_eq!(app.json("/api/library", &[]).await["total"], admitted, "{name}");
            assert_eq!(fs::read_dir(staging.path().join("library")).unwrap().count(), admitted, "{name}");
            println!("{dir} {name} at both gates");
        }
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
    // An owner-supplied cover may have no equivalent inside the book.
    // Even a file with both JPEG markers must be decoded before serving.
    for broken in [&[][..], &b"unrelated data"[..], &b"\xff\xd8\xff\xe0broken\xff\xd9"[..]] {
        fs::write(&custom, broken).unwrap();
        let shelf = app.json("/api/library", &owner.who()).await;
        let row = shelf["items"].as_array().unwrap().iter().find(|i| i["editionId"] == plain).unwrap();
        assert_eq!(row["hasCover"], false);
        assert!(!custom.exists());
        for path in ["/opds/new".to_owned(), entry(&plain)] {
            fs::write(&custom, broken).unwrap();
            let reply = app.get(&path, &who).await;
            assert_eq!(reply.status, StatusCode::OK);
            assert!(!reply.text().contains(&link(&plain)));
            assert!(!custom.exists());
        }
        for (base, auth) in [("/api", owner.who()), ("/opds", who)] {
            fs::write(&custom, broken).unwrap();
            let response = app.get(&format!("{base}/editions/{plain}/cover"), &auth).await;
            assert_eq!(response.status, StatusCode::NOT_FOUND);
            assert!(!custom.exists());
        }
        fs::write(&custom, broken).unwrap();
        app.server.app.scan_library().await.unwrap();
        assert!(!custom.exists());
    }
}

#[tokio::test]
async fn filenames_supply_only_the_title_on_import_and_rescan() {
    use readwan_acquire::{types::FormatFamily, verifier::inspect_book};
    let app = Instance::local(&[]).await;
    let epub = fixtures::zip(&[
        ("mimetype", b"application/epub+zip"),
        ("META-INF/container.xml", br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
        ("book.opf", br#"<package><metadata/><manifest><item id="p" href="text.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="p"/></spine></package>"#),
        ("text.xhtml", b"<html><body><p>The moon was shining over the lake.</p></body></html>"),
    ]);
    let mut expected = Vec::new();
    for (name, data, format) in [
        ("Blue Lock - Volume 2.pdf", fixtures::pdf(), "pdf"),
        ("Star Wars - Heir to the Empire.pdf", fixtures::pdf_page(30, 50), "pdf"),
        ("Harry Potter - Chamber of Secrets.epub", epub, "epub"),
        ("One Piece - Volume 1.cbz", fixtures::comic(1, 1, None), "manga"),
        ("The Hobbit - An Unexpected Journey.cbz", fixtures::comic(1, 2, None), "manga"),
        ("History of Manga - Part 1.cbz", fixtures::comic(1, 3, None), "manga"),
        ("History of Webtoon - Part 2.cbz", fixtures::comic(1, 4, None), "manga"),
        ("海 - 第二巻.zip", fixtures::comic(1, 5, None), "comic"),
        ("History of Manga - Part 2.zip", fixtures::comic(1, 6, None), "comic"),
    ] {
        let id = app.add(name, &data).await;
        let title = name.rsplit_once('.').unwrap().0;
        let family = if matches!(format, "pdf" | "epub") { Book } else { FormatFamily::Comic };
        let (_, details) = inspect_book(&app.library().join(name), family, None).unwrap();
        assert_eq!(details.title, title);
        assert_eq!(details.author, None);
        expected.push((id, title, format));
    }
    app.server.app.scan_library().await.unwrap();
    let shelf = app.json("/api/library", &[]).await;
    for (id, title, format) in expected {
        let item = shelf["items"].as_array().unwrap().iter().find(|i| i["editionId"] == id).unwrap();
        assert_eq!(item["title"], title);
        assert!(item["creator"].is_null());
        assert_eq!(item["format"], format);
    }
}

#[tokio::test]
async fn calculus_counts_all_leaves_in_both_pdf_readers() {
    let Some(path) = std::env::var_os("READWAN_CALCULUS_PDF") else { return };
    let app = Instance::local(&[]).await;
    let name = "Calculus Made Easy.pdf";
    app.add(name, &fs::read(path).unwrap()).await;
    let shelf = app.json("/api/library", &[]).await;
    assert_eq!(shelf["items"][0]["pageCount"], 292);
    let (_, book) = readwan_acquire::verifier::inspect_book(
        &app.library().join(name), Book, Some(Format::Pdf),
    ).unwrap();
    assert_eq!(book.quality.pages, 292);
}

#[tokio::test]
async fn original_null_leaf_counts_in_both_pdf_readers() {
    let Some(path) = std::env::var_os("READWAN_NULL_PDF") else { return };
    let bytes = fs::read(path).unwrap();
    let app = Instance::local(&[]).await;
    app.add("Blue Lock - Volume 2.pdf", &bytes).await;
    let item = &app.json("/api/library", &[]).await["items"][0];
    assert_eq!(item["pageCount"], 2);
    assert_eq!(item["title"], "Blue Lock - Volume 2");
    assert!(item["creator"].is_null());
    let (_, book) = readwan_acquire::verifier::inspect_book(
        &app.library().join("Blue Lock - Volume 2.pdf"), Book, Some(Format::Pdf),
    ).unwrap();
    assert_eq!(book.quality.pages, 2);
}

#[tokio::test]
async fn damaged_art_is_repaired_independently_by_every_surface_for_every_format() {
    let mut app = Instance::friends(&["--opds-enabled"]).await;
    let owner = app.owner().await;
    let formats = ["epub", "pdf", "manga", "comic", "webtoon"];
    let reader = app.grant(&owner, Protocol::Opds, &[Scope::Browse], &formats).await;
    let who = reader.who();
    let ids = [
        app.add("Letters.epub", &fixtures::epub("Letters", "en", "ltr")).await,
        app.add("Sketch.pdf", &fixtures::pdf_page(15, 0)).await,
        app.add("Story.cbz", &fixtures::zip(&[("1.png", &fixtures::page(64, 100, 4))])).await,
        app.add("Saga.cbz", &fixtures::zip(&[
            ("1.png", &fixtures::page(64, 100, 9)),
            ("ComicInfo.xml", b"<ComicInfo><Manga>No</Manga><Title>Sea</Title><Writer>Jo Park</Writer></ComicInfo>"),
        ])).await,
        app.add("Tower.cbz", &fixtures::zip(&[("1.png", &fixtures::page(64, 320, 8))])).await,
    ];
    let covers = app.dir.path().join("data/covers");
    let cached = |id: &str| covers.join(format!("{id}.jpg"));
    let original = fs::read(cached(&ids[0])).unwrap();
    let list = app.json("/api/library", &owner.who()).await;
    for (id, format) in ids.iter().zip(formats) {
        let row = list["items"].as_array().unwrap().iter().find(|i| i["editionId"] == *id).unwrap();
        assert_eq!(row["format"], format);
        if format == "comic" {
            assert_eq!(row["title"], "Sea");
            assert_eq!(row["creator"], "Jo Park");
        }
    }
    for damage in [None, Some(&[][..]), Some(&original[..12]), Some(&b"broken"[..])] {
        let break_all = || {
            for id in &ids {
                match damage {
                    None => fs::remove_file(cached(id)).unwrap(),
                    Some(bytes) => fs::write(cached(id), bytes).unwrap(),
                }
            }
        };
        let check_all = || {
            for id in &ids {
                image::load_from_memory(&fs::read(cached(id)).unwrap()).unwrap();
            }
        };
        break_all();
        app.server.app.scan_library().await.unwrap();
        check_all();
        break_all();
        assert_eq!(app.json("/api/library", &owner.who()).await, list);
        check_all();
        break_all();
        let feed = app.get("/opds/new", &who).await;
        for id in &ids {
            assert!(feed.text().contains(&format!("/opds/editions/{id}/cover")));
        }
        check_all();
        break_all();
        for id in &ids {
            let item = app.get(&format!("/opds/editions/{id}"), &who).await;
            assert!(item.text().contains(&format!("/opds/editions/{id}/cover")));
        }
        check_all();
        for (base, auth) in [("/api", owner.who()), ("/opds", who)] {
            break_all();
            for id in &ids {
                let response = app.get(&format!("{base}/editions/{id}/cover"), &auth).await;
                assert_eq!(response.status, StatusCode::OK);
                image::load_from_memory(&response.body).unwrap();
                assert_eq!(response.body, fs::read(cached(id)).unwrap());
            }
        }
        break_all();
        let Instance { dir, server, web, .. } = app;
        drop((server, web));
        app = Instance::new(dir, &["--mode", "friends", "--opds-enabled"]).await;
        assert_eq!(app.json("/api/library", &owner.who()).await, list);
        check_all();
    }
    // An owner's good replacement differs from the original jacket.
    fs::write(cached(&ids[2]), &original).unwrap();
    app.server.app.scan_library().await.unwrap();
    let response = app.get(&format!("/api/editions/{}/cover", ids[2]), &owner.who()).await;
    assert_eq!(response.body, original);
}
