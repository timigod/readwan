use std::{fs, time::Duration};

use axum::http::StatusCode;
use serde_json::{Value, json};

use crate::{common::*, fixtures};

const VALIDATE: &str = "import { validatePublicationManifest } from './packages/core/capabilities-contract.ts';
    console.log(JSON.stringify(validatePublicationManifest(input)));";

fn assert_valid(manifest: &Value) {
    if let Some(verdict) = typescript(VALIDATE, manifest) {
        assert_eq!(verdict, json!({ "valid": true, "errors": [] }));
    }
}

#[tokio::test]
async fn a_comic_goes_from_folder_to_page() {
    let app = Instance::local(&[]).await;
    let info = "<ComicInfo><Title>First Light</Title><Series>Harbour</Series><Writer>Ada</Writer>\
                <LanguageISO>ja</LanguageISO><Manga>YesAndRightToLeft</Manga></ComicInfo>";
    let bytes = fixtures::comic(3, 40, Some(info));
    let id = app.add("Harbour/v1.cbz", &bytes).await;
    assert_eq!(fs::read(app.library().join("Harbour/v1.cbz")).unwrap(), bytes);
    assert!(!app.incoming("ready").join("Harbour/v1.cbz").exists());

    let list = app.json("/api/library", &[]).await;
    let item = &list["items"][0];
    for (field, expected) in [
        ("editionId", json!(id)),
        ("title", json!("First Light")),
        ("series", json!("Harbour")),
        ("creator", json!("Ada")),
        ("language", json!("ja")),
        ("format", json!("manga")),
        ("libraryId", json!("manga")),
        ("defaultDirection", json!("rtl")),
        ("pageCount", json!(3)),
        ("byteLength", json!(bytes.len())),
        ("hasCover", json!(true)),
        ("progress", Value::Null),
    ] {
        assert_eq!(item[field], expected, "{field}");
    }

    let manifest = app.json(&format!("/api/editions/{id}/manifest"), &[]).await;
    assert_valid(&manifest);
    assert_eq!(manifest["editionId"], id.as_str());
    assert_eq!(manifest["contentHash"].as_str().unwrap().len(), 64);
    assert_eq!(manifest["manifestRevision"], 1);
    let pages = manifest["chapters"][0]["pages"].as_array().unwrap();
    assert_eq!(pages.len(), 3);
    assert_eq!((&pages[1]["index"], &pages[1]["width"], &pages[1]["height"]), (&json!(1), &json!(400), &json!(600)));
    assert_eq!(pages[0]["isGreyscale"], true);
    assert_eq!(pages[0]["isSpread"], false);
    // Two panels, read from the right.
    let panels = pages[0]["panels"].as_array().unwrap();
    assert_eq!(panels.len(), 2);
    let first = panels.iter().find(|p| p["id"] == pages[0]["readingOrder"][0]).unwrap();
    assert!(first["rect"]["x"].as_f64().unwrap() > 0.4);
    assert!(pages[0]["orderConfidence"].is_number());

    let page = format!("/api/editions/{id}/pages/1");
    let whole = app.get(&page, &[]).await;
    assert_eq!(whole.status, StatusCode::OK);
    assert_eq!(whole.body, fixtures::page(400, 600, 41));
    assert_eq!(whole.header("content-type"), "image/png");
    assert_eq!(whole.header("content-length"), whole.body.len().to_string());
    assert!(
        whole.header("cache-control").starts_with("private") && whole.header("cache-control").contains("immutable")
    );
    let again = app.get(&page, &[("if-none-match", whole.header("etag"))]).await;
    assert_eq!((again.status, again.body.len()), (StatusCode::NOT_MODIFIED, 0));

    let small = app.get(&format!("{page}?max_width=100"), &[]).await;
    assert_eq!(small.header("content-type"), "image/jpeg");
    assert_ne!(small.header("etag"), whole.header("etag"));
    let small = image::load_from_memory(&small.body).unwrap();
    assert_eq!((small.width(), small.height()), (100, 150));
    let not_enlarged = app.get(&format!("{page}?max_width=4000"), &[]).await;
    assert_eq!(not_enlarged.body, whole.body);

    let cover = app.get(&format!("/api/editions/{id}/cover"), &[]).await;
    assert_eq!(cover.header("cache-control"), "private, max-age=3600");
    assert!(!cover.header("etag").is_empty());
    assert_eq!(image::load_from_memory(&cover.body).unwrap().width(), 400);

    for missing in ["pages/3", "pages/x", "nothing"] {
        let status = app.get(&format!("/api/editions/{id}/{missing}"), &[]).await.status;
        assert!(status.is_client_error(), "{missing}: {status}");
    }
    assert_eq!(app.get("/api/editions/nope/manifest", &[]).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn split_spreads_and_webtoons_are_recognised() {
    let app = Instance::local(&[]).await;
    let strip = fixtures::page(200, 1200, 30);
    let plain = fixtures::zip(&[("1.png", &strip), ("2.png", &strip)]);
    app.add("tower.zip", &plain).await;
    app.add("Webtoons/short.cbz", &fixtures::comic(1, 5, None)).await;
    app.add("comics/saga.cbz", &fixtures::comic(1, 6, None)).await;
    let list = app.json("/api/library", &[]).await;
    let found: Vec<_> =
        list["items"].as_array().unwrap().iter().map(|i| [&i["title"], &i["format"], &i["defaultDirection"]]).collect();
    assert_eq!(
        json!(found),
        json!([["saga", "comic", "ltr"], ["short", "comic", "ltr"], ["tower", "webtoon", "ltr"]])
    );

    // One wide drawing cut down the middle, after a cover.
    let wide = image::GrayImage::from_fn(1600, 1200, |x, y| {
        let (x, y) = (x as f32, y as f32);
        image::Luma([(127.0 + (y * 0.05 + x * 0.01).sin() * 60.0 + (y * 0.017 + x * 0.004).cos() * 60.0) as u8])
    });
    let half = |x| fixtures::png(image::imageops::crop_imm(&wide, x, 0, 800, 1200).to_image().into());
    let (left, right) = (half(0), half(800));
    let cover = fixtures::page(800, 1200, 10);
    let info = b"<ComicInfo><Manga>No</Manga></ComicInfo>";
    let id = app
        .add(
            "spread.cbz",
            &fixtures::zip(&[("1.png", &cover), ("2.png", &left), ("3.png", &right), ("ComicInfo.xml", info)]),
        )
        .await;
    let manifest = app.json(&format!("/api/editions/{id}/manifest"), &[]).await;
    assert_valid(&manifest);
    let paired: Vec<_> =
        manifest["chapters"][0]["pages"].as_array().unwrap().iter().map(|p| p["pairedWithNext"] == true).collect();
    assert_eq!(paired, [false, true, false]);
}

#[tokio::test]
async fn an_epub_describes_itself() {
    let app = Instance::local(&[]).await;
    let id = app.add("whatever.epub", &fixtures::epub("Letters &amp; Lines", "en-GB", "ltr")).await;
    let item = app.json("/api/library", &[]).await["items"][0].clone();
    assert_eq!(item["title"], "Letters & Lines");
    assert_eq!(item["creator"], "Ada & Olu");
    assert_eq!(item["language"], "en-GB");
    assert_eq!((&item["format"], &item["defaultDirection"]), (&json!("epub"), &json!("ltr")));
    let manifest = app.json(&format!("/api/editions/{id}/manifest"), &[]).await;
    assert_valid(&manifest);
    let chapters: Vec<_> = manifest["chapters"].as_array().unwrap().iter().map(|c| c["title"].clone()).collect();
    assert_eq!(chapters, ["The Start", "Section 2"]);
    let cover = app.get(&format!("/api/editions/{id}/cover"), &[]).await;
    assert_eq!(cover.header("content-type"), "image/jpeg");

    app.add("tate.epub", &fixtures::epub("Vertical", "ja", "rtl")).await;
    let vertical = app.json("/api/library?q=vertical", &[]).await;
    assert_eq!(vertical["items"][0]["defaultDirection"], "vertical-rl");
    // Nothing was unpacked.
    let files = fs::read_dir(app.library()).unwrap().count();
    assert_eq!(files, 2);
}

#[tokio::test]
async fn whole_files_answer_ranges() {
    let app = Instance::local(&[]).await;
    let bytes = fixtures::pdf();
    let id = app.add("Field Guide.pdf", &bytes).await;
    assert_valid(&app.json(&format!("/api/editions/{id}/manifest"), &[]).await);
    assert_eq!(app.get(&format!("/api/editions/{id}/cover"), &[]).await.status, StatusCode::OK);
    let path = format!("/api/editions/{id}/file");
    let total = bytes.len();

    let whole = app.get(&path, &[]).await;
    assert_eq!((whole.status, whole.header("accept-ranges")), (StatusCode::OK, "bytes"));
    assert_eq!(whole.header("content-type"), "application/pdf");
    assert_eq!(whole.header("content-disposition"), "attachment; filename*=UTF-8''Field%20Guide.pdf");
    assert!(whole.body == bytes);
    let etag = whole.header("etag").to_owned();

    for (range, from, to) in
        [("bytes=0-99", 0, 99), ("bytes=150000-", 150_000, total - 1), ("bytes=-7", total - 7, total - 1)]
    {
        let part = app.get(&path, &[("range", range)]).await;
        assert_eq!(part.status, StatusCode::PARTIAL_CONTENT, "{range}");
        assert_eq!(part.header("content-range"), format!("bytes {from}-{to}/{total}"));
        assert_eq!(part.header("content-length"), (to - from + 1).to_string());
        assert!(part.body == bytes[from..=to], "{range}");
        assert_eq!(part.header("etag"), etag);
    }
    let outside = app.get(&path, &[("range", "bytes=9999999-")]).await;
    assert_eq!(outside.status, StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(outside.header("content-range"), format!("bytes */{total}"));
    let same = [("range", "bytes=0-9"), ("if-range", etag.as_str())];
    assert_eq!(app.get(&path, &same).await.body.len(), 10);
    let older = [("range", "bytes=0-9"), ("if-range", "\"older\"")];
    assert_eq!(app.get(&path, &older).await.status, StatusCode::OK);
    assert_eq!(app.get(&path, &[("if-none-match", etag.as_str())]).await.status, StatusCode::NOT_MODIFIED);
    let head = app.send("HEAD", &path, &[("range", "bytes=0-9")], None).await;
    assert_eq!((head.status, head.header("content-length")), (StatusCode::OK, &*total.to_string()));
    assert!(head.body.is_empty());

    // A file replaced on disk is never served as the old book.
    fs::write(app.library().join("Field Guide.pdf"), b"%PDF- other %%EOF").unwrap();
    assert_eq!(app.get(&path, &[]).await.status, StatusCode::GONE);
}

#[tokio::test]
async fn the_list_searches_filters_sorts_and_pages() {
    let app = Instance::local(&[]).await;
    for (shade, name) in [(1, "Harbour 10"), (2, "Harbour 2"), (3, "Élan")] {
        app.add(&format!("{name}.cbz"), &fixtures::comic(1, shade, None)).await;
    }
    app.add("notes.pdf", &fixtures::pdf()).await;
    let titles = async |query: &str| -> Vec<String> {
        let list = app.json(&format!("/api/library{query}"), &[]).await;
        list["items"].as_array().unwrap().iter().map(|i| i["title"].as_str().unwrap().to_owned()).collect()
    };
    assert_eq!(titles("").await, ["Harbour 2", "Harbour 10", "notes", "Élan"]);
    assert_eq!(titles("?q=10%20harb").await, ["Harbour 10"]);
    assert_eq!(titles("?q=%C3%89LAN").await, ["Élan"]);
    assert_eq!(titles("?q=%25").await, [""; 0]);
    assert_eq!(titles("?format=pdf").await, ["notes"]);
    assert_eq!(titles("?sort=added&limit=1").await, ["notes"]);
    assert_eq!(titles("?limit=2&offset=1").await, ["Harbour 10", "notes"]);
    assert_eq!(app.json("/api/library?limit=1", &[]).await["total"], 4);
    assert_eq!(app.get("/api/library?format=scroll", &[]).await.status, StatusCode::BAD_REQUEST);
}

/// Claims to be 2 MiB of zeros and packs into almost nothing.
fn bomb() -> Vec<u8> {
    fixtures::zip(&[("1.jpg", &vec![0u8; 2 << 20])])
}

// Stored RAR4 and RAR5 archives. Each contains one 32 by 48 grayscale PNG named 1.png.
const RAR4: &str = "UmFyIRoHAM+QcwAADQAAAAAAAAAY3nQAgCUAVAAAAFQAAAACIRqDgQAAAAAUMAUAIAAAADEucG5niVBORw0KGgoAAAANSUhEUgAAACAAAAAwCAAAAABVxyezAAAAG0lEQVR4nGPQIAAYRhWMKhhVMKpgVMGoAg0NALGq8AHtNPU5AAAAAElFTkSuQmCCBLB7AAAHAA==";
const RAR5: &str = "UmFyIRoHAQDFGjMyAwEAADitGAcSAgJUBFQAOwgFCQABBTEucG5niVBORw0KGgoAAAANSUhEUgAAACAAAAAwCAAAAABVxyezAAAAG0lEQVR4nGMIJQAYRhWMKhhVMKpgVMGogtBQADKm/hCb4uOZAAAAAElFTkSuQmCCGbI6NQMFAAA=";

fn rar(encoded: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(encoded).unwrap()
}

#[tokio::test]
async fn incoming_repackages_rar_comics_and_serves_their_actual_pages_and_covers() {
    let app = Instance::local(&[]).await;
    for (name, encoded, shade) in [("First.CBR", RAR4, 40), ("Second.cbz", RAR5, 85)] {
        let source = format!("Comics/{name}");
        let bytes = rar(encoded);
        let id = app.add(&source, &bytes).await;
        let path = app.library().join(&source).with_extension("cbz");
        assert!(fs::read(path).unwrap().starts_with(b"PK\x03\x04"));
        assert!(!app.incoming("ready").join(&source).exists());
        for route in ["pages/0", "cover"] {
            let reply = app.get(&format!("/api/editions/{id}/{route}"), &[]).await;
            let image = image::load_from_memory(&reply.body).unwrap().to_luma8();
            assert_eq!(image.dimensions(), (32, 48));
            assert!(image[(10, 10)][0].abs_diff(shade) <= 2);
        }
        app.put("Comics/again.cbr", &bytes);
        let report = app.server.import_incoming_once().await.unwrap();
        assert_eq!(report.already_known[0].edition_id, id);
        assert!(!app.incoming("ready").join("Comics/again.cbr").exists());
    }
    let list = app.json("/api/library", &[]).await;
    assert_eq!(list["total"], 2);
    for item in list["items"].as_array().unwrap() {
        assert_eq!(item["format"], "comic");
        assert!(matches!(item["title"].as_str(), Some("First" | "Second")));
        assert_eq!(item["pageCount"], 1);
        assert_eq!(item["hasCover"], true);
    }
    assert_eq!(fs::read_dir(app.library().join("Comics")).unwrap().count(), 2);
    assert_eq!(fs::read_dir(app.dir.path().join("data/covers")).unwrap().count(), 2);
}

#[tokio::test]
async fn import_in_place_keeps_rar_sources_and_indexes_only_the_verified_copy() {
    let dir = tempfile::tempdir().unwrap();
    let library = readwan_server::open_library(&settings(dir.path(), &[])).await.unwrap();
    let folder = dir.path().join("Comics");
    fs::create_dir(&folder).unwrap();
    for (name, encoded) in [("First.cbr", RAR5), ("Second.cbz", RAR4)] {
        let src = folder.join(name);
        let bytes = rar(encoded);
        fs::write(&src, &bytes).unwrap();
        for expected in [1, 0] {
            let (added, refused) = readwan_server::import_path(&library, &src).await.unwrap();
            assert!(refused.is_empty(), "{refused:?}");
            assert_eq!(added, expected);
        }
        assert_eq!(fs::read(src).unwrap(), bytes);
    }
    let copies: Vec<(String, String)> = sqlx::query_as(
        "SELECT f.path, e.format FROM server_files f JOIN server_editions e ON e.id=f.edition_id WHERE f.missing=0",
    ).fetch_all(&library.db.read).await.unwrap();
    assert_eq!(copies.len(), 2);
    for (path, format) in copies {
        assert_eq!(format, "comic");
        assert!(path.ends_with(".cbz"));
        assert!(fs::read(path).unwrap().starts_with(b"PK\x03\x04"));
    }
}

#[tokio::test]
async fn owner_delete_removes_the_repacked_copy_but_keeps_the_in_place_rar() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("Comics/First.cbr");
    fs::create_dir(source.parent().unwrap()).unwrap();
    fs::write(&source, rar(RAR5)).unwrap();
    let library = readwan_server::open_library(&settings(dir.path(), &[])).await.unwrap();
    readwan_server::import_path(&library, &source).await.unwrap();
    let (id, path): (String, String) = sqlx::query_as("SELECT edition_id, path FROM server_files")
        .fetch_one(&library.db.read).await.unwrap();
    drop(library);
    let app = Instance::new(dir, &[]).await;
    let copy = std::path::Path::new(&path);
    assert!(copy.is_file());
    let reply = app.send("DELETE", &format!("/api/owner/editions/{id}"), &[], None).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.text());
    assert!(!copy.exists());
    assert_eq!(fs::read(source).unwrap(), rar(RAR5));
}

#[tokio::test]
async fn removed_watched_rars_stay_removed_until_changed_or_explicitly_imported() {
    let app = Instance::local(&[]).await;
    let first = app.library().join("Comic4.cbr");
    let second = app.library().join("Comic5.cbr");
    fs::write(&first, rar(RAR4)).unwrap();
    fs::write(&second, rar(RAR5)).unwrap();
    app.server.app.scan_library().await.unwrap();
    let shelf = app.json("/api/library", &[]).await;
    assert_eq!(shelf["total"], 2);
    for item in shelf["items"].as_array().unwrap() {
        let id = item["editionId"].as_str().unwrap();
        let reply = app.send("DELETE", &format!("/api/owner/editions/{id}"), &[],
            Some(json!({"expectedRevision":item["manifestRevision"]}))).await;
        assert_eq!(reply.status, StatusCode::OK);
    }
    app.server.app.scan_library().await.unwrap();
    assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    let Instance { dir, .. } = app;
    let app = Instance::new(dir, &[]).await;
    assert_eq!(app.send("POST", "/api/owner/import-now", &[], None).await.status, StatusCode::OK);
    assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    assert_eq!(fs::read(&first).unwrap(), rar(RAR4));
    assert_eq!(fs::read(&second).unwrap(), rar(RAR5));
    assert_eq!(fs::read_dir(app.dir.path().join("data/converted")).unwrap().count(), 0);
    fs::write(&first, rar(RAR5)).unwrap();
    app.server.app.scan_library().await.unwrap();
    assert_eq!(app.json("/api/library", &[]).await["total"], 1);
    let library = readwan_server::open_library(&settings(app.dir.path(), &[])).await.unwrap();
    readwan_server::import_path(&library, &second).await.unwrap();
    let removed: i64 = sqlx::query_scalar("SELECT count(*) FROM server_sources WHERE removed AND preserved")
        .fetch_one(&library.db.read).await.unwrap();
    assert_eq!(removed, 0);
}

#[tokio::test]
async fn missing_in_place_conversions_rebuild_or_leave_the_shelf() {
    for encoded in [RAR4, RAR5] {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("Outside.cbr");
        fs::write(&source, rar(encoded)).unwrap();
        let library = readwan_server::open_library(&settings(dir.path(), &[])).await.unwrap();
        readwan_server::import_path(&library, &source).await.unwrap();
        let (id, copy): (String, String) = sqlx::query_as("SELECT edition_id,path FROM server_files")
            .fetch_one(&library.db.read).await.unwrap();
        drop(library);
        fs::remove_file(&copy).unwrap();
        let app = Instance::new(dir, &[]).await;
        app.server.app.scan_library().await.unwrap();
        for part in ["file", "pages/0"] {
            let reply = app.get(&format!("/api/editions/{id}/{part}"), &[]).await;
            assert_eq!(reply.status, StatusCode::OK, "{part}");
        }
        assert_eq!(fs::read(&source).unwrap(), rar(encoded));
        fs::remove_file(&source).unwrap();
        assert_eq!(std::path::Path::new(&copy), app.dir.path().join(format!("data/converted/{id}.cbz")));
        fs::remove_file(&copy).unwrap();
        app.server.app.scan_library().await.unwrap();
        assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    }
}

#[tokio::test]
async fn incoming_quarantines_bad_rar_sources_without_leaving_converted_files() {
    let app = Instance::local(&[]).await;
    for (name, bytes, reason) in [
        ("broken.cbr", b"not a comic".to_vec(), "damaged"),
        ("cut.cbr", rar(RAR5)[..12].to_vec(), "RAR archive"),
        ("text.cbr", rar("UmFyIRoHAM+QcwAADQAAAAAAAACd43QAgCUABAAAAAQAAAACx6eLOwAAAAAUMAUAIAAAADEudHh0dGV4dASwewAABwA="), "no readable comic pages"),
        ("bad-image.cbr", rar("UmFyIRoHAM+QcwAADQAAAAAAAAA7JXQAgCUABgAAAAYAAAACdKyr4gAAAAAUMAUAIAAAADEucG5nYnJva2VuBLB7AAAHAA=="), "corrupt"),
        ("escape.cbr", rar("UmFyIRoHAM+QcwAADQAAAAAAAABnf3QAgCgABAAAAAQAAAACx6eLOwAAAAAUMAgAIAAAAC4uLzEucG5ndGV4dASwewAABwA="), "unsafe"),
        ("locked.cbr", rar("UmFyIRoHAM+QcwAADQAAAAAAAAAgc3QEgCUACQAAAAkAAAAC5E91AwAAAAAUMAUAIAAAADEucG5nbm8gYWNjZXNzBLB7AAAHAA=="), "encrypted"),
    ] {
        app.put(name, &bytes);
        let report = app.server.import_incoming_once().await.unwrap();
        assert_eq!(report.quarantined.len(), 1, "{report:?}");
        assert!(report.quarantined[0].reason.contains(reason), "{report:?}");
        assert_eq!(fs::read(app.incoming("quarantine").join(name)).unwrap(), bytes);
        let note = fs::read_to_string(app.incoming("quarantine").join(format!("{name}.error.txt"))).unwrap();
        assert!(note.contains(reason));
    }
    assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    for folder in [app.library(), app.incoming("ready"), app.dir.path().join("data/covers")] {
        assert_eq!(fs::read_dir(folder).unwrap().count(), 0);
    }
}

#[tokio::test]
async fn incoming_files_are_imported_or_quarantined() {
    let app = Instance::local(&[]).await;
    let good = fixtures::comic(1, 10, None);
    let unfinished = app.incoming("temporary").join("half.cbz");
    fs::write(&unfinished, &good[..100]).unwrap();
    app.put("good.cbz", &good);
    app.put("same.cbz", &good);
    app.put("broken/bad.cbz", b"PK not really");
    app.put("bomb.cbz", &bomb());
    app.put("escape.cbz", &fixtures::zip(&[("../../evil.png", &fixtures::page(40, 60, 0))]));
    app.put("cut.pdf", &fixtures::pdf()[..5000]);
    app.put("empty.epub", &fixtures::zip(&[("a.txt", b"hi")]));
    app.put("song.mp3", b"ID3");
    app.put("renamed.cbz", b"Rar!\x1a\x07\x01\x00rest");
    std::os::unix::fs::symlink("/etc/hostname", app.incoming("ready").join("link.pdf")).unwrap();

    let report = app.server.import_incoming_once().await.unwrap();
    let names = |list: &[readwan_server::incoming::Problem]| list.iter().map(|p| p.file.clone()).collect::<Vec<_>>();
    assert_eq!(report.imported.iter().map(|i| i.file.as_str()).collect::<Vec<_>>(), ["good.cbz"]);
    assert_eq!(report.already_known.iter().map(|i| i.file.as_str()).collect::<Vec<_>>(), ["same.cbz"]);
    let bad =
        ["bomb.cbz", "broken/bad.cbz", "cut.pdf", "empty.epub", "escape.cbz", "link.pdf", "renamed.cbz", "song.mp3"];
    assert_eq!(names(&report.quarantined), bad);
    assert!(report.postponed.is_empty(), "{report:?}");

    for file in bad {
        let kept = app.incoming("quarantine").join(file);
        assert!(kept.symlink_metadata().is_ok(), "{file}");
        let note = fs::read_to_string(format!("{}.error.txt", kept.display())).unwrap();
        assert!(note.len() > 5, "{file}: {note}");
        assert!(!app.library().join(file).exists());
    }
    for (file, reason) in [
        ("bomb.cbz", "compressed more than 100 to 1"),
        ("escape.cbz", "unsafe entry path"),
        ("renamed.cbz", "RAR archive"),
        ("cut.pdf", "cut short"),
        ("empty.epub", "not an EPUB"),
    ] {
        let note = fs::read_to_string(app.incoming("quarantine").join(format!("{file}.error.txt"))).unwrap();
        assert!(note.contains(reason), "{file}: {note}");
    }
    assert!(unfinished.exists());
    assert_eq!(app.json("/api/library", &[]).await["total"], 1);
    assert_eq!(fs::read_dir(app.library()).unwrap().count(), 1);

    // A different book under a taken name is kept beside it.
    app.add("good.cbz", &fixtures::comic(1, 99, None)).await;
    assert!(app.library().join("good (2).cbz").exists());
    assert_eq!(fs::read(app.library().join("good.cbz")).unwrap(), good);
}

#[tokio::test]
async fn owners_can_import_now_and_friends_cannot() {
    let app = Instance::friends(&[]).await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    app.put("a.cbz", &fixtures::comic(1, 10, None));
    let refused = app.send("POST", "/api/owner/import-now", &ada.who(), None).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN);
    let me = app.identity(&owner).await;
    app.server.auth.set_role(&me, &ada.id, readwan_auth::Role::Admin).await.unwrap();
    let refused = app.send("POST", "/api/owner/import-now", &ada.who(), None).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "admins are not owners");
    let done = app.send("POST", "/api/owner/import-now", &owner.who(), None).await;
    assert_eq!(done.json()["imported"][0]["file"], "a.cbz");

    let dropped = app.library().join("Books/b.cbz");
    fs::create_dir_all(dropped.parent().unwrap()).unwrap();
    fs::write(&dropped, fixtures::comic(2, 20, None)).unwrap();
    let scanned = app.send("POST", "/api/owner/import-now", &owner.who(), None).await;
    assert_eq!(scanned.json()["imported"][0]["file"], "Books/b.cbz");
}

#[tokio::test]
async fn the_library_folder_is_followed_too() {
    let app = Instance::local(&[]).await;
    let file = app.library().join("Shelf/a.cbz");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, fixtures::comic(1, 10, None)).unwrap();
    fs::write(app.library().join("junk.cbz"), b"junk").unwrap();
    let total = async || app.json("/api/library", &[]).await["total"].clone();
    app.server.app.scan_library().await.unwrap();
    assert_eq!(total().await, 1);
    assert!(app.library().join("junk.cbz").exists(), "files already in the library are never moved");

    let id = app.json("/api/library", &[]).await["items"][0]["editionId"].as_str().unwrap().to_owned();
    let away = app.dir.path().join("a.cbz");
    fs::rename(&file, &away).unwrap();
    app.server.app.scan_library().await.unwrap();
    assert_eq!(total().await, 0);
    assert_eq!(app.get(&format!("/api/editions/{id}/pages/0"), &[]).await.status, StatusCode::NOT_FOUND);
    fs::rename(&away, &file).unwrap();
    app.server.app.scan_library().await.unwrap();
    assert_eq!(total().await, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_watcher_imports_by_itself() {
    let app = Instance::local(&[]).await;
    app.put("a.cbz", &fixtures::comic(1, 10, None));
    let tasks = app.server.start_background();
    let mut total = Value::Null;
    for _ in 0..150 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        total = app.json("/api/library", &[]).await["total"].clone();
        if total == 1 {
            break;
        }
    }
    tasks.iter().for_each(|task| task.abort());
    assert_eq!(total, 1);
}

fn gutenberg_pdf(title: Option<&str>, xmp: Option<&str>, indirect: bool) -> Vec<u8> {
    use lopdf::{Document, Object, Stream, dictionary};
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let font = doc.add_object(dictionary! {"Type"=>"Font", "Subtype"=>"Type1", "BaseFont"=>"Helvetica"});
    let root = doc.new_object_id();
    if let Some(title) = title {
        let info = doc.new_object_id();
        let text = Object::string_literal(title);
        let value = if indirect { Object::Reference(doc.add_object(text)) } else { text };
        doc.objects.insert(info, Object::Dictionary(dictionary! {"Title"=>value}));
        doc.trailer.set("Info", info);
    }
    let mut kids = Vec::new();
    for words in ["The Project Gutenberg eBook of Sea", "Notes", "Sea", "Imprint", "Sea: Poems", "Chapter One"] {
        let color = if words == "Sea: Poems" { "0 0 1" } else { "1 0 0" };
        let data = format!("{color} rg 0 0 300 400 re f BT /F1 12 Tf 10 370 Td 0 g ({words}) Tj ET");
        let stream = doc.add_object(Stream::new(dictionary! {}, data.into_bytes()));
        let page = doc.add_object(dictionary! {
            "Type"=>"Page", "Parent"=>pages, "Contents"=>stream,
            "Resources"=>dictionary! {"Font"=>dictionary! {"F1"=>font}},
            "MediaBox"=>vec![0.into(),0.into(),300.into(),400.into()]
        });
        kids.push(page.into());
    }
    doc.objects.insert(pages, Object::Dictionary(dictionary! {"Type"=>"Pages","Kids"=>kids,"Count"=>6}));
    let mut catalog = dictionary! {"Type"=>"Catalog","Pages"=>pages};
    if let Some(title) = xmp {
        let xml = format!(
            r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
          <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
            <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">
              <dc:title><rdf:Alt><rdf:li xml:lang="x-default">{title}</rdf:li></rdf:Alt></dc:title>
            </rdf:Description>
          </rdf:RDF></x:xmpmeta>"#
        );
        let metadata = Stream::new(dictionary! {"Type"=>"Metadata","Subtype"=>"XML"}, xml.into_bytes());
        catalog.set("Metadata", doc.add_object(metadata));
    }
    doc.objects.insert(root, Object::Dictionary(catalog));
    doc.trailer.set("Root", root);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}

#[tokio::test]
async fn pdf_cover_uses_the_resolved_title_and_skips_the_half_title() {
    use readwan_acquire::{types::FormatFamily, verifier::inspect_book};
    let assert_page_five = |bytes: &[u8], name: &str| {
        let image = image::load_from_memory(bytes).unwrap().to_rgb8();
        let pixel = image.get_pixel(100, 100);
        assert!(pixel[2] > 230 && pixel[0] < 20, "{name}: only Page 5 is blue");
    };
    for (name, title, xmp, indirect) in [
        ("Book.pdf", Some("The Project Gutenberg eBook of Sea"), Some("River"), false),
        ("Sea.pdf", None, None, false),
        ("Jo Park - Sea (2013).pdf", Some("Sea"), None, false),
        ("River.pdf", None, Some("Sea"), false),
        ("River.pdf", Some(""), Some("Sea"), false),
        ("River.pdf", Some("Untitled"), Some("Sea"), false),
        ("River.pdf", Some("Unknown"), Some("Sea"), false),
        ("River.pdf", Some("Document"), Some("Sea"), false),
        ("River.pdf", Some("Microsoft Word - Sea.docx"), Some("Sea"), false),
        ("River.pdf", Some("Sea.pdf"), Some("Sea"), false),
        ("River.pdf", Some("River"), Some("Sea"), false),
        ("River.pdf", Some("Sea"), Some("Sea"), true),
        ("River.pdf", Some("Sea"), Some("Lake"), true),
        ("Sea.pdf", Some("Untitled"), Some("Document"), false),
    ] {
        let app = Instance::local(&[]).await;
        let id = app.add(name, &gutenberg_pdf(title, xmp, indirect)).await;
        let case = format!("{name} Info={title:?} XMP={xmp:?} indirect={indirect}");
        let list = app.json("/api/library", &[]).await;
        assert_eq!(list["items"][0]["title"], "Sea", "{case}");
        let cover = app.get(&format!("/api/editions/{id}/cover"), &[]).await;
        assert_page_five(&cover.body, &case);
        let (_, details) = inspect_book(&app.library().join(name), FormatFamily::Book, None).unwrap();
        assert_eq!(details.title, "Sea", "{case}");
        assert_page_five(&details.cover_png.unwrap(), &case);
    }
}

#[tokio::test]
async fn pdf_import_counts_pages_cleans_filename_and_caches_rendered_cover() {
    use lopdf::{Document, Object, Stream, dictionary};
    let app = Instance::local(&[]).await;
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let mut kids = Vec::new();
    for color in ["1 0 0", "0 0 1"] {
        let data = format!("{color} rg 0 0 200 300 re f");
        let stream = doc.add_object(Stream::new(dictionary! {}, data.into_bytes()));
        let page = doc.add_object(dictionary! {
            "Type"=>"Page", "Parent"=>pages, "Contents"=>stream,
            "MediaBox"=>vec![0.into(),0.into(),200.into(),300.into()]
        });
        kids.push(page.into());
    }
    doc.objects.insert(pages, Object::Dictionary(dictionary! {"Type"=>"Pages","Kids"=>kids,"Count"=>2}));
    let root = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages,"Lang"=>Object::string_literal("en")});
    doc.trailer.set("Root", root);
    let mut bytes = vec![];
    doc.save_to(&mut bytes).unwrap();
    let name = "Robin Wall Kimmerer - Braiding Sweetgrass_ Indigenous Wisdom (2013, Milkweed Editions) - libgen.li.pdf";
    let id = app.add(name, &bytes).await;
    let list = app.json("/api/library?q=kimmerer", &[]).await;
    let item = &list["items"][0];
    assert_eq!(item["title"], "Robin Wall Kimmerer - Braiding Sweetgrass Indigenous Wisdom");
    assert!(item["creator"].is_null());
    assert_eq!(item["language"], "en");
    assert_eq!(item["pageCount"], 2);
    assert_eq!(item["hasCover"], true);
    let url = format!("/api/editions/{id}/cover");
    let cover = app.get(&url, &[]).await;
    assert_eq!(cover.header("content-type"), "image/jpeg");
    let picture = image::load_from_memory(&cover.body).unwrap().to_rgb8();
    assert!(picture.height() <= 640);
    let red = picture.get_pixel(100, 100);
    assert!(red[0] > 230 && red[2] < 20);
    assert_eq!(cover.body, fs::read(app.dir.path().join(format!("data/covers/{id}.jpg"))).unwrap());
    assert_eq!(app.get(&url, &[("if-none-match", cover.header("etag"))]).await.status, StatusCode::NOT_MODIFIED);

    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE server_editions SET display_version=0, title='Old name', has_cover=0, page_count=NULL")
        .execute(&db)
        .await
        .unwrap();
    app.server.app.scan_library().await.unwrap();
    let mut refreshed = app.json("/api/library", &[]).await["items"][0].clone();
    assert_eq!(refreshed["coverRevision"], item["coverRevision"].as_i64().unwrap() + 1);
    assert_eq!(refreshed["manifestRevision"], refreshed["coverRevision"]);
    refreshed["manifestRevision"] = item["manifestRevision"].clone();
    refreshed["coverRevision"] = item["coverRevision"].clone();
    assert_eq!(refreshed, *item);
}

#[tokio::test]
async fn svg_cover_print_page_list_and_comic_front_cover_are_respected() {
    let app = Instance::local(&[]).await;
    let epub = fixtures::zip(&[
        (
            "META-INF/container.xml",
            br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#,
        ),
        (
            "book.opf",
            br#"<package><metadata><title>Unknown</title><creator>Unknown Author</creator></metadata>
            <manifest><item id="front" properties="cover-image" href="front.svg" media-type="image/svg+xml"/>
            <item id="body" properties="nav" href="body.xhtml" media-type="application/xhtml+xml"/></manifest>
            <spine><itemref idref="body"/></spine></package>"#,
        ),
        ("body.xhtml", br#"<html><nav type="page-list"><a>1</a><a>2</a><a>3</a></nav></html>"#),
        (
            "front.svg",
            br#"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="160">
            <rect width="100" height="160" fill="blue"/></svg>"#,
        ),
    ]);
    let id = app.add("Ada Lake - Winter_Stars (2020, Books) [Retail].epub", &epub).await;
    let item = &app.json("/api/library", &[]).await["items"][0];
    assert_eq!(item["pageCount"], 3);
    assert_eq!(item["title"], "Ada Lake - Winter Stars");
    assert!(item["creator"].is_null());
    let cover = app.get(&format!("/api/editions/{id}/cover"), &[]).await;
    let pixels = image::load_from_memory(&cover.body).unwrap().to_rgb8();
    assert!(pixels.get_pixel(10, 10)[2] > 230);
    let comic = fixtures::zip(&[
        ("1.png", &fixtures::page(100, 200, 15)),
        ("2.png", &fixtures::page(220, 330, 20)),
        (
            "ComicInfo.xml",
            br#"<ComicInfo><Series>North</Series><Number>2</Number><Author>Ada</Author>
            <Pages><Page Type="FrontCover" Image="1"/></Pages></ComicInfo>"#,
        ),
    ]);
    let id = app.add("scan.cbz", &comic).await;
    let item = &app.json("/api/library?format=manga", &[]).await["items"][0];
    assert_eq!(item["title"], "North #2");
    assert_eq!(item["creator"], "Ada");
    let front = app.get(&format!("/api/editions/{id}/cover"), &[]).await;
    assert_eq!(image::load_from_memory(&front.body).unwrap().width(), 220);
}

#[tokio::test]
async fn epub_two_uses_the_ncx_print_pages_instead_of_the_spine_length() {
    let app = Instance::local(&[]).await;
    let epub = fixtures::zip(&[
        (
            "META-INF/container.xml",
            br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#,
        ),
        (
            "book.opf",
            br#"<package><metadata><title>Sunrise</title><creator>Ada</creator></metadata>
            <manifest><item id="toc" href="book.ncx" media-type="application/x-dtbncx+xml"/>
            <item id="body" href="body.xhtml" media-type="application/xhtml+xml"/></manifest>
            <spine toc="toc"><itemref idref="body"/></spine></package>"#,
        ),
        ("body.xhtml", br#"<html><body>Text</body></html>"#),
        ("book.ncx", br#"<ncx><pageList><pageTarget value="1"/><pageTarget value="2"/></pageList></ncx>"#),
    ]);
    app.add("sunrise.epub", &epub).await;
    assert_eq!(app.json("/api/library", &[]).await["items"][0]["pageCount"], 2);
}

#[tokio::test]
async fn status_paging_and_long_search_do_not_lose_constraints_or_invent_volume_years() {
    let app = Instance::local(&[]).await;
    let first = app
        .add(
            "one.cbz",
            &fixtures::comic(1, 10, Some("<ComicInfo><Series>Annual</Series><Title>Annual 2024</Title></ComicInfo>")),
        )
        .await;
    app.add(
        "two.cbz",
        &fixtures::comic(1, 20, Some("<ComicInfo><Series>Annual</Series><Title>Annual 2025</Title></ComicInfo>")),
    )
    .await;
    let page = app.json("/api/library?group=series&limit=1", &[]).await;
    assert_eq!(page["total"], 2);
    assert_eq!(page["stacks"][0]["totalOwned"], 2);
    assert!(page["items"][0]["unitLabel"].is_null());
    assert!(page["items"][0]["nextEditionId"].is_null());
    let path = format!("/api/editions/{first}/completion");
    assert_eq!(app.send("POST", &path, &[], Some(json!({"completed":true}))).await.status, StatusCode::OK);
    let unread = app.json("/api/library?status=unread&limit=1", &[]).await;
    assert_eq!(unread["total"], 1);
    assert_eq!(unread["items"][0]["title"], "Annual 2025");
    assert_eq!(app.json(&format!("/api/library?q={}absent", "Annual+".repeat(16)), &[]).await["total"], 0);
}

#[tokio::test]
async fn font_obfuscation_is_readable_across_all_epub_paths() {
    use readwan_acquire::{
        types::FormatFamily,
        verifier::{inspect_book, local_epub},
    };
    let app = Instance::local(&[]).await;
    for (i, (algorithm, target, allowed)) in [
        ("http://www.idpf.org/2008/embedding", "font.otf", true),
        ("http://ns.adobe.com/pdf/enc#RC", "font.otf", true),
        ("http://www.idpf.org/2008/embedding", "story.xhtml", false),
        ("unknown", "font.otf", false),
    ]
    .iter()
    .enumerate()
    {
        let descriptor = format!(
            "<encryption><EncryptedData><EncryptionMethod Algorithm='{algorithm}'/><CipherData><CipherReference URI='{target}'/></CipherData></EncryptedData></encryption>"
        );
        let bytes=fixtures::zip(&[
            ("mimetype",b"application/epub+zip"),
            ("META-INF/container.xml",br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
            ("META-INF/encryption.xml",descriptor.as_bytes()),
            ("book.opf",br#"<package><metadata><title>Waves</title></metadata><manifest><item id="s" href="story.xhtml" media-type="application/xhtml+xml"/><item id="f" href="font.otf" media-type="font/otf"/></manifest><spine><itemref idref="s"/></spine></package>"#),
            ("font.otf",b"masked font"),("story.xhtml",b"<html><body><p>A lighthouse shines across the sea.</p></body></html>")
        ]);
        let path = app.put(&format!("publisher-{i}.epub"), &bytes);
        assert_eq!(inspect_book(&path, FormatFamily::Book, None).is_ok(), *allowed);
        assert_eq!(local_epub(&path).is_ok(), *allowed);
        let result = app.server.import_incoming_once().await.unwrap();
        assert_eq!(!result.imported.is_empty(), *allowed, "{result:?}");
    }
}

fn scanned_pdf(indirect: bool, damaged: Option<usize>, wrapped: bool) -> Vec<u8> {
    use lopdf::{Document, Object, Stream, dictionary};
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let mut kids = vec![];
    let mut jpeg = vec![];
    let image = image::RgbImage::from_fn(96, 128, |x, y| image::Rgb([x as u8, y as u8, 40]));
    image::codecs::jpeg::JpegEncoder::new(&mut jpeg).encode_image(&image).unwrap();
    for index in 0..3 {
        let mut data = jpeg.clone();
        if damaged == Some(index) {
            if index == 0 {
                data.truncate(data.len() - 2);
            } else {
                data.truncate(data.len() * 3 / 4);
                data.extend([0xff, 0xd9]);
            }
        }
        let mut dimension = |n: i32| if indirect { Object::Reference(doc.add_object(n)) } else { n.into() };
        let mut scan = Stream::new(
            dictionary! {
                "Type"=>"XObject", "Subtype"=>"Image", "ColorSpace"=>"DeviceRGB", "BitsPerComponent"=>8,
                "Width"=>dimension(96), "Height"=>dimension(128)
            },
            data,
        );
        if wrapped {
            scan.compress().unwrap();
            assert!(scan.dict.has(b"Filter"));
            scan.dict.set("Filter", vec![Object::from("FlateDecode"), Object::from("DCTDecode")]);
        } else {
            scan.dict.set("Filter", "DCTDecode");
        }
        let id = doc.add_object(scan);
        let content = doc.add_object(Stream::new(dictionary! {}, b"q 96 0 0 128 0 0 cm /Scan Do Q".to_vec()));
        kids.push(Object::Reference(doc.add_object(dictionary! {
            "Type"=>"Page", "Parent"=>pages, "Contents"=>content,
            "Resources"=>dictionary!{"XObject"=>dictionary!{"Scan"=>id}},
            "MediaBox"=>vec![0.into(),0.into(),96.into(),128.into()]
        })));
    }
    doc.set_object(pages, dictionary! {"Type"=>"Pages","Kids"=>kids,"Count"=>3});
    let root = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>pages});
    doc.trailer.set("Root", root);
    let mut bytes = vec![];
    doc.save_to(&mut bytes).unwrap();
    bytes
}

#[tokio::test]
async fn incomplete_scans_never_reach_either_library() {
    use readwan_acquire::{
        types::FormatFamily::Book,
        verifier::{Failure, Format, Outcome, Stage},
    };
    for (indirect, wrapped) in [(false, false), (true, false), (true, true)] {
        let app = Instance::local(&[]).await;
        for damaged in [Some(0), Some(1), None] {
            let bytes = scanned_pdf(indirect, damaged, wrapped);
            let temp = tempfile::tempdir().unwrap();
            let stage = Stage::new(temp.path(), "scan").unwrap();
            fs::write(stage.file(), &bytes).unwrap();
            let outcome = stage.finish("Scan", Book, Some(Format::Pdf)).unwrap();
            app.put("Scan.pdf", &bytes);
            let report = app.server.import_incoming_once().await.unwrap();
            if damaged.is_some() {
                assert!(matches!(outcome, Outcome::Quarantined { reason: Failure::Pdf, .. }));
                assert_eq!(report.quarantined.len(), 1, "{report:?}");
                assert_eq!(app.json("/api/library", &[]).await["items"], json!([]));
                assert!(!app.library().join("Scan.pdf").exists());
            } else {
                let Outcome::Imported(path) = outcome else { panic!("complete scan refused") };
                assert_eq!(fs::read(path).unwrap(), bytes);
                assert_eq!(report.imported.len(), 1, "{report:?}");
                assert_eq!(fs::read(app.library().join("Scan.pdf")).unwrap(), bytes);
            }
        }
    }
}
