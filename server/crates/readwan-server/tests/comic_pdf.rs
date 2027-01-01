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
    raster(last, png, None)
}

fn profile_bytes(n: i64) -> Vec<u8> {
    let mut profile = vec![0; 132];
    profile[..4].copy_from_slice(&132u32.to_be_bytes());
    profile[16..20].copy_from_slice(if n == 1 { b"GRAY" } else { b"RGB " });
    profile[36..40].copy_from_slice(b"acsp");
    profile
}

fn raster(last: &str, png: bool, channels: Option<i64>) -> (Vec<u8>, Vec<u8>) {
    let mut doc = Document::with_version("1.7");
    let root = doc.new_object_id();
    let mut kids = Vec::new();
    let page = image::load_from_memory(&fixtures::page(400, 600, 42)).unwrap();
    let image = if channels == Some(3) {
        image::DynamicImage::ImageRgb8(page.to_rgb8())
    } else {
        image::DynamicImage::ImageLuma8(page.to_luma8())
    };
    let color = if let Some(n) = channels {
        let alternate = match n {
            1 => "DeviceGray",
            3 => "DeviceRGB",
            _ => "DeviceCMYK",
        };
        let profile = doc.add_object(Stream::new(
            dictionary! {"N"=>n, "Alternate"=>alternate},
            profile_bytes(n),
        ));
        Object::Array(vec!["ICCBased".into(), profile.into()])
    } else {
        Object::Name(b"DeviceGray".to_vec())
    };
    let mut jpeg = vec![];
    image::codecs::jpeg::JpegEncoder::new(&mut jpeg)
        .encode(
            image.as_bytes(),
            image.width(),
            image.height(),
            image.color().into(),
        )
        .unwrap();
    let mut picture = Stream::new(
        dictionary! {"Type"=>"XObject","Subtype"=>"Image","Width"=>400,"Height"=>600,
        "BitsPerComponent"=>8,"ColorSpace"=>color},
        image.into_bytes(),
    );
    if png {
        picture.compress().unwrap()
    } else {
        picture.dict.set("Filter", "DCTDecode");
        picture.set_content(jpeg.clone());
    }
    for key in [
        "Width",
        "Height",
        "BitsPerComponent",
        "ColorSpace",
        "Filter",
    ] {
        let mut value = picture.dict.remove(key.as_bytes()).unwrap();
        if key == "Filter" {
            value = Object::Array(vec![doc.add_object(value).into()]);
        }
        picture.dict.set(key, doc.add_object(value));
    }
    let object = doc.add_object(picture);
    let annots = doc.add_object(Object::Array(vec![]));
    let rotate = doc.add_object(0);
    let height = doc.add_object(420);
    let media = doc.add_object(Object::Array(vec![
        0.into(),
        0.into(),
        280.into(),
        height.into(),
    ]));
    let crop = doc.add_object(Object::Array(vec![
        0.into(),
        0.into(),
        280.into(),
        419.999.into(),
    ]));
    let resources = doc.add_object(dictionary! {"XObject"=>dictionary!{"Im0"=>object}});
    for suffix in ["", last] {
        let ink = format!("q 280 0 0 420 0 0 cm /Im0 Do Q {suffix}");
        let contents = doc.add_object(Stream::new(dictionary! {}, ink.into_bytes()));
        let page = doc.add_object(
            dictionary! {"Type"=>"Page","Parent"=>root,"Contents"=>contents,"Annots"=>annots},
        );
        kids.push(Object::Reference(page));
    }
    doc.set_object(
        root,
        dictionary! {"Type"=>"Pages","Kids"=>kids,"Count"=>2,
        "MediaBox"=>media,"CropBox"=>crop,"Rotate"=>rotate,"Resources"=>resources},
    );
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>root});
    doc.trailer.set("Root", catalog);
    let mut bytes = vec![];
    doc.save_to(&mut bytes).unwrap();
    (bytes, jpeg)
}

#[tokio::test]
async fn local_pdf_folders_set_the_family_without_changing_the_container() {
    let app = Instance::local(&[]).await;
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap();
    for (path, family) in [
        ("Comics/foo.pdf", "comic"),
        ("Manga/Series/foo.PDF", "manga"),
        ("webtoons/foo.pdf", "webtoon"),
        ("Books/foo.pdf", "book"),
        ("foo.pdf", "book"),
    ] {
        let pdf = scans(&format!("BT ({path}) Tj ET"), false).0;
        let id = app.add(path, &pdf).await;
        let stored: String = sqlx::query_scalar("SELECT format_family FROM server_editions WHERE id=?")
            .bind(&id)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(stored, family, "{path}");
        let list = app.json("/api/library", &[]).await;
        let row = list["items"].as_array().unwrap().iter().find(|r| r["editionId"] == id).unwrap();
        assert_eq!(row["format"], "pdf", "{path}");
        assert_eq!(row["formatFamily"], family, "{path}");
    }
}

#[tokio::test]
async fn visual_folder_allows_a_single_scanned_page() {
    let mut doc = Document::load_mem(&scans("", false).0).unwrap();
    doc.delete_pages(&[2]);
    let mut pdf = vec![];
    doc.save_to(&mut pdf).unwrap();
    for (path, format) in [("Books/page.pdf", "pdf"), ("Comics/page.pdf", "comic")] {
        let app = Instance::local(&[]).await;
        app.add(path, &pdf).await;
        let list = app.json("/api/library", &[]).await;
        assert_eq!(list["items"][0]["format"], format, "{path}");
    }
}

#[tokio::test]
async fn lossless_archive_and_rescan_preserve_the_shelf_entry() {
    let app = Instance::local(&[]).await;
    let (pdf, jpeg) = raster("", false, Some(3));
    let id = app.add("Pictures.pdf", &pdf).await;
    let url = format!("/api/editions/{id}");
    let tagged = app.get(&format!("{url}/pages/1"), &[]).await.body;
    let mut raw = tagged.to_vec();
    let marker = raw.windows(12).position(|b| b == b"ICC_PROFILE\0").unwrap();
    assert_eq!(&raw[marker + 14..marker + 146], profile_bytes(3));
    raw.drain(marker - 4..marker + 146);
    assert_eq!(raw, jpeg);
    let resized = app
        .get(&format!("{url}/pages/1?max_width=200"), &[])
        .await
        .body;
    let mut small = image::codecs::jpeg::JpegDecoder::new(std::io::Cursor::new(&resized)).unwrap();
    use image::ImageDecoder;
    assert_eq!(small.dimensions(), (200, 300));
    assert_eq!(small.icc_profile().unwrap(), Some(profile_bytes(3)));
    let jpeg = tagged.to_vec();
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
    assert_eq!(row["formatFamily"], "comic");
    assert_eq!(row["unitKind"], "issue");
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
    sqlx::query("UPDATE server_editions SET format='pdf',content_hash=?,byte_length=?,archive_edition=NULL,display_version=4,title='Custom',series='Shelf'")
        .bind(hash(&pdf)).bind(pdf.len() as i64).execute(&db).await.unwrap();
    sqlx::query(
        "INSERT INTO server_progress VALUES('reader',?,1,0.5,'p:1','event',1,0.5,'p:1',0,1,0)",
    )
    .bind(&id)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO server_annotations VALUES('reader','bookmark',?,'p:1','','','',NULL,1,NULL,1,0,'[]')").bind(&id).execute(&db).await.unwrap();
    let cover = app.get(&format!("{url}/cover"), &[]).await.body;
    std::fs::remove_file(app.dir.path().join(format!("data/converted/{id}.cbz"))).unwrap();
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
    assert_eq!(app.get(&format!("{url}/cover"), &[]).await.body, cover);
    let cbz = app.get(&format!("{url}/file"), &[]).await;
    assert_eq!(cbz.header("content-type"), "application/vnd.comicbook+zip");
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(cbz.body)).unwrap();
    for i in 0..2 {
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut archive.by_index(i).unwrap(), &mut bytes).unwrap();
        assert_eq!(bytes, jpeg);
    }
    let panels: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pages p JOIN server_editions e ON p.edition_id=e.archive_edition
         WHERE e.id=? AND e.display_version>5 AND json_extract(geometry,'$.detector_version')='readwan-cv-3'
         AND json_array_length(geometry,'$.panels')=2"
    ).bind(&id).fetch_one(&db).await.unwrap();
    assert_eq!(panels, 2);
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
    let reply = app
        .send("DELETE", &format!("/api/owner/editions/{id}"), &[], None)
        .await;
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

    let library = readwan_server::open_library(&common::settings(app.dir.path(), &[]))
        .await
        .unwrap();
    assert!(
        readwan_server::import_path(&library, &alias)
            .await
            .unwrap()
            .1
            .is_empty()
    );
    app.server.app.scan_library().await.unwrap();
    assert_eq!(
        app.get(&format!("/api/editions/{id}/file"), &[]).await.body,
        served
    );
    assert_eq!(
        app.get(&format!("/api/editions/{id}/pages/0"), &[])
            .await
            .status,
        axum::http::StatusCode::OK
    );
    assert!(
        !converted.exists(),
        "re-adding the alias must not re-add the PDF"
    );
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
    for (i, extra) in ["BT (real words) Tj ET", "0 0 5 5 re f", "/Im0 Do"]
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
        ("?w=390", 600),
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

#[tokio::test]
async fn icc_gray_and_rgb_keep_pixels_while_cmyk_keeps_the_pdf() {
    let app = Instance::local(&[]).await;
    for n in [1, 3, 4] {
        let (pdf, _) = raster("", true, Some(n));
        let id = app.add(&format!("Flate{n}.pdf"), &pdf).await;
        let url = format!("/api/editions/{id}");
        if n == 4 {
            assert_eq!(app.get(&format!("{url}/file"), &[]).await.body, pdf);
        } else {
            let bytes = app.get(&format!("{url}/pages/1"), &[]).await.body;
            use image::ImageDecoder;
            let mut png =
                image::codecs::png::PngDecoder::new(std::io::Cursor::new(&bytes)).unwrap();
            assert_eq!(png.icc_profile().unwrap(), Some(profile_bytes(n)));
            let image = image::load_from_memory(&bytes).unwrap();
            assert_eq!(image.color().channel_count(), n as u8);
            assert_eq!(image.to_luma8().get_pixel(123, 123).0, [42]);
        }
    }
    let (pdf, _) = raster("", false, Some(4));
    let id = app.add("Four.pdf", &pdf).await;
    assert_eq!(
        app.get(&format!("/api/editions/{id}/file"), &[]).await.body,
        pdf
    );
}

#[tokio::test]
async fn wrong_components_stretch_crop_and_annotations_keep_the_original() {
    let app = Instance::local(&[]).await;
    for case in [
        "components",
        "stretch",
        "crop",
        "annotation",
        "rotate",
        "profile",
    ] {
        let mut doc = Document::load_mem(&raster("", false, Some(3)).0).unwrap();
        for obj in doc.objects.values_mut() {
            match obj {
                Object::Stream(s) if s.dict.has_type(b"XObject") && case == "components" => {
                    s.dict.set("ColorSpace", "DeviceGray")
                }
                Object::Stream(s) if s.dict.has(b"N") && case == "profile" => {
                    s.set_content(vec![0; 132])
                }
                Object::Stream(s)
                    if !s.dict.has(b"Filter") && !s.dict.has(b"N") && case == "stretch" =>
                {
                    s.set_content(b"q 400 0 0 300 0 0 cm /Im0 Do Q".to_vec())
                }
                Object::Dictionary(d) if d.has_type(b"Pages") => match case {
                    "stretch" => {
                        d.set("MediaBox", vec![0.into(), 0.into(), 400.into(), 300.into()]);
                        d.remove(b"CropBox");
                    }
                    "crop" => d.set("CropBox", vec![0.into(), 0.into(), 280.into(), 419.into()]),
                    "rotate" => d.set("Rotate", 90),
                    _ => (),
                },
                Object::Dictionary(d) if d.has_type(b"Page") && case == "annotation" => d.set(
                    "Annots",
                    vec![Object::Dictionary(dictionary! {"Subtype"=>"Text"})],
                ),
                _ => (),
            }
        }
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        let id = app.add(&format!("{case}.pdf"), &bytes).await;
        assert_eq!(
            app.get(&format!("/api/editions/{id}/file"), &[]).await.body,
            bytes,
            "{case}"
        );
    }
}

fn mixed() -> Vec<u8> {
    let mut doc = Document::with_version("1.4");
    let root = doc.new_object_id();
    let font =
        doc.add_object(dictionary! {"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica"});
    let mut kids = Vec::new();
    for i in 0..50 {
        let ink = format!("BT /F1 12 Tf 20 40 Td (Witness {i}) Tj ET");
        let stream = doc.add_object(Stream::new(dictionary! {}, ink.into_bytes()));
        let page = doc.add_object(dictionary!{"Type"=>"Page","Parent"=>root,"Contents"=>stream,
            "MediaBox"=>vec![0.into(),0.into(),400.into(),600.into()],
            "Resources"=>dictionary!{"Font"=>dictionary!{"F1"=>font}},
            "Annots"=>vec![Object::Dictionary(dictionary!{"Subtype"=>"Text","Contents"=>Object::string_literal("Note")})]});
        kids.push(Object::Reference(page));
    }
    let dest = vec![kids[49].clone(), "Fit".into()];
    let outline =
        doc.add_object(dictionary! {"Title"=>Object::string_literal("End"),"Dest"=>dest.clone()});
    let outlines = doc
        .add_object(dictionary! {"Type"=>"Outlines","First"=>outline,"Last"=>outline,"Count"=>1});
    doc.set_object(root, dictionary! {"Type"=>"Pages","Kids"=>kids,"Count"=>50});
    let catalog = doc.add_object(
        dictionary! {"Type"=>"Catalog","Pages"=>root,"Outlines"=>outlines,
        "Dests"=>dictionary!{"End"=>dest}},
    );
    doc.trailer.set("Root", catalog);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}

#[tokio::test]
async fn mixed_repack_preserves_document_identity_range_and_retirement() {
    use axum::http::StatusCode;
    use readwan_auth::{Protocol, Scope};
    let app = Instance::friends(&[]).await;
    let owner = app.owner().await;
    let reader = app
        .grant(&owner, Protocol::Koreader, &[Scope::Progress], &["pdf"])
        .await;
    let source = mixed();
    let id = app.add("Mixed.pdf", &source).await;
    let target = app.dir.path().join(format!("data/converted/{id}.pdf"));
    let served = std::fs::read(&target).unwrap();
    assert_eq!(id, hash(&source)[..32]);
    assert_eq!(
        std::fs::read(app.library().join("Mixed.pdf")).unwrap(),
        source
    );
    let url = format!("/api/editions/{id}/file");
    let part = app
        .get(&url, &[owner.who()[0], ("range", "bytes=0-99")])
        .await;
    assert_eq!(part.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.body, &served[..100]);
    let doc = Document::load_mem(&served).unwrap();
    assert!(doc.xref_recovery.is_none());
    let pages = doc.get_pages();
    assert_eq!(pages.len(), 50);
    assert!(matches!(
        doc.reference_table.get(pages[&50].0),
        Some(lopdf::xref::XrefEntry::Compressed { .. })
    ));
    let catalog = doc.catalog().unwrap();
    let outline = catalog
        .get_deref(b"Outlines", &doc)
        .unwrap()
        .as_dict()
        .unwrap()
        .get_deref(b"First", &doc)
        .unwrap()
        .as_dict()
        .unwrap();
    let dest = catalog
        .get(b"Dests")
        .unwrap()
        .as_dict()
        .unwrap()
        .get(b"End")
        .unwrap();
    assert_eq!(outline.get(b"Dest").unwrap(), dest);
    assert_eq!(dest.as_array().unwrap()[0], Object::Reference(pages[&50]));
    for (n, page) in pages {
        assert_eq!(
            doc.extract_text(&[n]).unwrap().trim(),
            format!("Witness {}", n - 1)
        );
        let leaf = doc.get_dictionary(page).unwrap();
        assert_eq!(leaf.get(b"Annots").unwrap().as_array().unwrap().len(), 1);
        assert_eq!(
            leaf.get(b"MediaBox").unwrap().as_array().unwrap()[3],
            600.into()
        );
    }
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap();
    let hashes: (String, String) =
        sqlx::query_as("SELECT partial_md5,served_partial_md5 FROM server_editions")
            .fetch_one(&db)
            .await
            .unwrap();
    let partial = |bytes: &[u8]| {
        let mut hash = md5::Md5::new();
        for offset in [0, 1024, 4096, 16384, 65536] {
            if offset < bytes.len() {
                hash.update(&bytes[offset..(offset + 1024).min(bytes.len())]);
            }
        }
        hash.finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    };
    assert_ne!(hashes.0, hashes.1);
    assert_eq!(hashes, (partial(&source), partial(&served)));
    let paths = [hashes.0, hashes.1].map(|hash| format!("/koreader/syncs/progress/{hash}"));
    for path in &paths {
        assert_eq!(app.get(path, &reader.who()).await.status, StatusCode::OK);
    }
    sqlx::query("UPDATE server_editions SET format_family='comic',display_version=6,content_hash=?,byte_length=?,converted_mtime_ns=NULL,series='Edited'").bind(hash(&source)).bind(source.len() as i64).execute(&db).await.unwrap();
    sqlx::query("INSERT INTO server_tracks(edition_id,unit_kind,ordinal) VALUES(?,'volume',1)")
        .bind(&id)
        .execute(&db)
        .await
        .unwrap();
    std::fs::remove_file(&target).unwrap();
    for _ in 0..2 {
        app.server.app.scan_library().await.unwrap();
        let shelf = app.json("/api/library", &owner.who()).await;
        let row = &shelf["items"][0];
        assert_eq!(row["format"], "pdf");
        assert_eq!(row["formatFamily"], "comic");
        assert_eq!(row["unitKind"], "volume");
        assert_eq!(row["series"], "Edited");
        assert_eq!(row["contentHash"], hash(&served));
        assert_eq!(row["byteLength"], served.len());
        assert_eq!(app.get(&url, &owner.who()).await.body, served);
    }
    let removed = app
        .send(
            "DELETE",
            &format!("/api/owner/editions/{id}"),
            &owner.who(),
            None,
        )
        .await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.text());
    assert!(!target.exists());
    for path in &paths {
        assert_eq!(
            app.get(path, &reader.who()).await.status,
            StatusCode::NOT_FOUND
        );
    }
}
