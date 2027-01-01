//! A PDF is still the identity of the edition even when its pages can be served as a comic.
#[allow(dead_code)]
#[path = "server/common.rs"]
mod common;

use common::Instance;
use lopdf::{Document, Object, Stream, dictionary};
use sha2::{Digest, Sha256};

fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn scans(last: &str, png: bool) -> (Vec<u8>, Vec<u8>) {
    let mut doc = Document::with_version("1.7");
    let root = doc.new_object_id();
    let mut kids = Vec::new();
    let image = image::GrayImage::from_fn(400, 600, |x, y| {
        image::Luma([if (50..550).contains(&y) && (50..350).contains(&x) {
            42
        } else {
            255
        }])
    });
    let mut jpeg = vec![];
    image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
        .encode_image(&image)
        .unwrap();
    let mut picture = Stream::new(
        dictionary! {"Type"=>"XObject","Subtype"=>"Image","Width"=>400,"Height"=>600,
        "BitsPerComponent"=>8,"ColorSpace"=>"DeviceGray"},
        image.into_raw(),
    );
    if png {
        picture.compress().unwrap()
    } else {
        picture.dict.set("Filter", "DCTDecode");
        picture.set_content(jpeg.clone());
    }
    let object = doc.add_object(picture);
    for suffix in ["", last] {
        let ink = format!("q 400 0 0 600 0 0 cm /Page Do Q {suffix}");
        let contents = doc.add_object(Stream::new(dictionary! {}, ink.into_bytes()));
        let page = doc.add_object(dictionary! {"Type"=>"Page","Parent"=>root,"Contents"=>contents});
        kids.push(Object::Reference(page));
    }
    doc.set_object(root,dictionary!{"Type"=>"Pages","Kids"=>kids,"Count"=>2,
        "MediaBox"=>vec![0.into(),0.into(),400.into(),600.into()],"Resources"=>dictionary!{"XObject"=>dictionary!{"Page"=>object}}});
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>root});
    doc.trailer.set("Root", catalog);
    let mut bytes = vec![];
    doc.save_to(&mut bytes).unwrap();
    (bytes, jpeg)
}

#[tokio::test]
async fn lossless_archive_and_rescan_preserve_the_shelf_entry() {
    let app = Instance::local(&[]).await;
    let (pdf, jpeg) = scans("", false);
    let id = app.add("Pictures.pdf", &pdf).await;
    let url = format!("/api/editions/{id}");
    assert_eq!(app.get(&format!("{url}/pages/1"), &[]).await.body, jpeg);
    let file = app.get(&format!("{url}/file"), &[]).await;
    assert_eq!(file.header("content-type"), "application/vnd.comicbook+zip");
    assert_eq!(
        zip::ZipArchive::new(std::io::Cursor::new(&file.body))
            .unwrap()
            .len(),
        2
    );
    let list = app.json("/api/library", &[]).await;
    let row = &list["items"][0];
    assert_eq!(row["format"], "comic");
    assert_eq!(row["hasCover"], true);
    assert_eq!(row["contentHash"], hash(&file.body));
    assert_eq!(row["byteLength"], file.body.len());
    assert_eq!(
        std::fs::read(app.library().join("Pictures.pdf")).unwrap(),
        pdf
    );
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE server_editions SET format='pdf',content_hash=?,byte_length=?,archive_edition=NULL,display_version=3,title='Custom',series='Shelf'")
        .bind(hash(&pdf)).bind(pdf.len() as i64).execute(&db).await.unwrap();
    sqlx::query(
        "INSERT INTO server_progress VALUES('reader',?,1,0.5,'p:1','event',1,0.5,'p:1',0,1,0)",
    )
    .bind(&id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO server_annotations VALUES('reader','bookmark',?,'p:1','','','',NULL,1,NULL,1,0,'[]')").bind(&id).execute(&db).await.unwrap();
    for _ in 0..2 {
        app.server.app.scan_library().await.unwrap();
    }
    let list = app.json("/api/library", &[]).await;
    assert_eq!(list["total"], 1);
    let upgraded = &list["items"][0];
    for key in [
        "editionId",
        "workId",
        "contentHash",
        "format",
        "pageCount",
        "byteLength",
    ] {
        assert_eq!(upgraded[key], row[key], "{key}");
    }
    assert_eq!(upgraded["title"], "Custom");
    assert_eq!(upgraded["series"], "Shelf");
    assert_eq!(upgraded["manifestRevision"], 2);
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM server_progress p JOIN server_annotations a USING(edition_id) WHERE p.edition_id=? AND p.resume_canonical=a.anchor").bind(id).fetch_one(&db).await.unwrap(),1);
}

#[tokio::test]
async fn a_linked_cbz_can_serve_a_converted_edition_without_the_pdf_or_derivative() {
    let app = Instance::local(&[]).await;
    let (pdf, jpeg) = scans("", false);
    let id = app.add("Pictures.pdf", &pdf).await;
    let converted = app.dir.path().join(format!("data/converted/{id}.cbz"));
    let served = std::fs::read(&converted).unwrap();
    std::fs::write(app.library().join("Copy.cbz"), &served).unwrap();
    app.server.app.scan_library().await.unwrap();
    std::fs::remove_file(app.library().join("Pictures.pdf")).unwrap();
    std::fs::remove_file(converted).unwrap();
    app.server.app.scan_library().await.unwrap();
    let url = format!("/api/editions/{id}");
    assert_eq!(app.get(&format!("{url}/file"), &[]).await.body, served);
    assert_eq!(app.get(&format!("{url}/pages/0"), &[]).await.body, jpeg);
}

#[tokio::test]
async fn owner_delete_removes_the_source_and_converted_comic() {
    let app = Instance::local(&[]).await;
    let id = app.add("Pictures.pdf", &scans("", false).0).await;
    let converted = app.dir.path().join(format!("data/converted/{id}.cbz"));
    let alias = app.library().join("Copy.cbz");
    let served = std::fs::read(&converted).unwrap();
    std::fs::write(&alias, &served).unwrap();
    app.server.app.scan_library().await.unwrap();
    assert_eq!(app.json("/api/library", &[]).await["total"], 1);
    assert!(converted.is_file());
    let reply = app.send("DELETE", &format!("/api/owner/editions/{id}"), &[], None).await;
    assert_eq!(reply.status, axum::http::StatusCode::OK, "{}", reply.text());
    assert!(!converted.exists());
    let source = app.library().join("Pictures.pdf");
    assert!(!source.exists());
    assert!(!alias.exists());
    // Even a restore of both old watched files must not reverse removal.
    std::fs::write(&source, scans("", false).0).unwrap();
    std::fs::write(&alias, &served).unwrap();
    app.server.app.scan_library().await.unwrap();
    assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    let Instance { dir, .. } = app;
    let app = Instance::new(dir, &[]).await;
    let reply = app.send("POST", "/api/owner/import-now", &[], None).await;
    assert_eq!(reply.status, axum::http::StatusCode::OK);
    assert_eq!(app.json("/api/library", &[]).await["total"], 0);
    assert!(!converted.exists());

    let library = readwan_server::open_library(&common::settings(app.dir.path(), &[])).await.unwrap();
    assert!(readwan_server::import_path(&library, &alias).await.unwrap().1.is_empty());
    app.server.app.scan_library().await.unwrap();
    assert_eq!(app.get(&format!("/api/editions/{id}/file"), &[]).await.body, served);
    assert_eq!(app.get(&format!("/api/editions/{id}/pages/0"), &[]).await.status, axum::http::StatusCode::OK);
    assert!(!converted.exists(), "re-adding the alias must not re-add the PDF");
    assert_eq!(library.files(&id).await.unwrap().len(), 1);
}

#[tokio::test]
async fn lossless_flate_and_refusal_of_any_overlay() {
    let app = Instance::local(&[]).await;
    let id = app.add("Raster.pdf", &scans("", true).0).await;
    let image = app.get(&format!("/api/editions/{id}/pages/0"), &[]).await;
    assert_eq!(image.header("content-type"), "image/png");
    assert_eq!(
        image::load_from_memory(&image.body)
            .unwrap()
            .to_luma8()
            .get_pixel(123, 123)
            .0,
        [42]
    );
    for (i, extra) in ["BT (real words) Tj ET", "0 0 5 5 re f", "/Page Do"]
        .iter()
        .enumerate()
    {
        let pdf = scans(extra, false).0;
        let id = app.add(&format!("Comics/Example{i}.pdf"), &pdf).await;
        let file = app.get(&format!("/api/editions/{id}/file"), &[]).await;
        assert_eq!(file.header("content-type"), "application/pdf");
        assert_eq!(file.body, pdf);
    }
}

#[allow(dead_code)]
#[path = "server/fixtures.rs"]
mod fixtures;

#[tokio::test]
async fn display_width_rounds_up_and_keeps_original_and_legacy_routes() {
    let app = Instance::local(&[]).await;
    let original = fixtures::page(1988, 240, 40);
    let id = app
        .add("Example.cbz", &fixtures::zip(&[("1.png", &original)]))
        .await;
    let url = format!("/api/editions/{id}/pages/0");
    let get = |suffix: &str| format!("{url}{suffix}");
    let first = app.get(&get("?w=1179"), &[]).await;
    let again = app.get(&get("?w=1200"), &[]).await;
    assert_eq!(first.header("content-type"), "image/jpeg");
    assert_eq!(first.body, again.body);
    assert_eq!(first.header("etag"), again.header("etag"));
    assert_eq!(
        app.get(&get("?w=1199"), &[("if-none-match", first.header("etag"))])
            .await
            .status,
        304
    );
    for (url, width) in [
        ("?w=1179", 1200),
        ("?w=1640", 1800),
        ("?max_width=777", 777),
    ] {
        let page = app.get(&get(url), &[]).await;
        assert_eq!(image::load_from_memory(&page.body).unwrap().width(), width);
    }
    for suffix in ["", "?w=1900", "?w=9999"] {
        assert_eq!(app.get(&get(suffix), &[]).await.body, original);
    }
    std::fs::write(app.library().join("Example.cbz"), b"changed").unwrap();
    assert!(!app.get(&get("?w=1179"), &[]).await.status.is_success());
}
