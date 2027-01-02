mod common;
use common::{ManualClock, Reply, Server};
use readwan_acquire::{
    Error, Store,
    db::{FollowSettings, NewEdition, NewWork},
    feeds::{self, CATEGORIES, Indexer, Query},
    metadata::{Limit, Secret},
    rules::containment::Span,
    source_provider::{self, Provider, Search},
    state::{Admission, Intent, Move, NewIntent},
    transfers::{
        Priority,
        sabnzbd::{Client, Nzb},
        torbox,
    },
    types::{EditionKind, FormatFamily::*, State::*, UnitKind},
    verifier::{Failure, Format, Outcome, Stage, inspect, inspect_book},
    worker::{Sources, Worker, on_account_progress, on_reading_progress},
};
use serde_json::json;
use std::{
    fs,
    io::{Cursor, Write},
    path::Path,
    time::Duration,
};
use tempfile::tempdir;
use zip::{ZipWriter, write::SimpleFileOptions};

const KEY: &str = "fixture-sensitive-value";
const RSS: &str = r#"<rss xmlns:newznab="urn:newznab" xmlns:torznab="urn:torznab"><channel>
    <item><guid>video</guid><title>Land &amp; Sea</title><newznab:attr name="category" value="5070"/></item>
    <item><guid>movie</guid><title>Land &amp; Sea</title><category>2040</category></item>
    <item><guid>audio</guid><title>Land &amp; Sea</title><torznab:attr name="category" value="3030"/></item>
    <item><guid>book-1</guid><title>Land &amp; Sea</title>
    <enclosure url="https://example.test/book?id=one&amp;apikey=fixture-sensitive-value" length="567"/>
    <newznab:attr name="category" value="7020"/></item>
    <item><title><![CDATA[Picture 001.cbz]]></title><link>magnet:?xt=urn:btih:abcdef&amp;dn=book</link>
    <torznab:attr name="infohash" value="abcdef"/><torznab:attr name="category" value="7030"/>
    <torznab:attr name="size" value="1234"/></item></channel></rss>"#;

#[tokio::test]
async fn discovery_streaming_backoff_and_redaction() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, i| match i {
        0 => Reply::status(429, KEY).with("retry-after", "4"),
        1 => Reply::status(503, KEY),
        2 => Reply::ok(r#"<caps><searching><search available="yes"/><book-search available="no"/></searching><categories><category id="7000"><subcat id="7060"/></category></categories></caps>"#),
        3 => Reply::ok(RSS),
        _ => Reply::status(403, KEY),
    }).await;
    let client = Indexer::paced(
        "sample".into(),
        server.base.clone(),
        Secret::new(KEY),
        clock.clone(),
        Limit::spaced(2, Duration::from_secs(1)),
    )
    .unwrap();
    assert!(matches!(client.caps().await, Err(Error::Busy)));
    assert!(matches!(client.caps().await, Err(Error::Busy)));
    assert_eq!(server.seen().len(), 1);
    assert_eq!(clock.elapsed(), 0);
    clock.advance(4000);
    assert!(matches!(client.caps().await, Err(Error::Busy)));
    clock.advance(2000);
    let caps = client.caps().await.unwrap();
    assert!(caps.search && !caps.book_search);
    assert_eq!(caps.categories, [7000, 7060]);
    let hits = client
        .search(&Query {
            text: "Land & Sea",
            categories: CATEGORIES,
            limit: 10,
        })
        .await
        .unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].candidate.name, "Land & Sea");
    assert_eq!(hits[0].candidate.bytes, Some(567));
    assert_eq!(hits[0].candidate.categories, vec![7020]);
    assert_eq!(hits[0].categories, [7020]);
    assert_eq!(hits[0].indexer_id, "sample");
    assert!(
        hits[0]
            .download
            .as_ref()
            .unwrap()
            .url()
            .as_str()
            .contains(KEY)
    );
    assert_eq!(hits[1].candidate.name, "Picture 001.cbz");
    assert_eq!(hits[1].candidate.bytes, Some(1234));
    assert_eq!(hits[1].infohash.as_deref(), Some("abcdef"));
    assert_eq!(hits[1].magnet.as_ref().unwrap().url().scheme(), "magnet");
    let err = client.caps().await.unwrap_err();
    assert!(!format!("{:?}", hits[0].download).contains(KEY));
    assert!(!format!("{hits:?} {err} {err:?}").contains(KEY));
    let seen = server.seen();
    assert_eq!(
        seen.iter().map(|r| r.at).collect::<Vec<_>>(),
        [0, 4000, 6000, 6500, 7000]
    );
    assert_eq!(seen[0].param("t"), Some("caps"));
    assert_eq!(seen[3].param("cat"), Some("7000,7020,7030,7060"));
    assert_eq!(seen[3].param("q"), Some("Land & Sea"));
    assert_eq!(seen[3].param("apikey"), Some(KEY));
}

#[tokio::test]
async fn malformed_entities_and_oversize_xml_fail_closed() {
    for bad in [
        "<rss>",
        "<rss><item></rss>",
        "<rss/><rss/>",
        "",
        "<rss>&bogus;</rss>",
        "<!DOCTYPE rss [<!ENTITY x SYSTEM 'file:///never'>]><rss>&x;</rss>",
        "<error code='101'/>",
        "<rss><item><title>ok</title><guid>id</guid></item><broken></rss>",
    ] {
        assert!(
            feeds::parse(bad.as_bytes(), "x", false).await.is_err(),
            "{bad}"
        );
    }
    let large = format!("<rss>{}</rss>", " ".repeat(feeds::MAX_BYTES as usize));
    assert!(matches!(
        feeds::parse(large.as_bytes(), "x", false).await,
        Err(Error::Oversize)
    ));
}

#[tokio::test]
async fn disk_floor_priority_url_upload_and_history() {
    let server = Server::start(&ManualClock::new(), |r, i| match (r.param("mode"), i) {
        (Some("queue"), 0) => Reply::ok(json!({"queue":{"diskspace1":"101","diskspace2":"99.99"}})),
        (Some("queue"), _) if r.param("nzo_ids").is_none() => Reply::ok(json!({"queue":{"diskspace1":"101"}})),
        (Some("addurl"), _) | (None, _) => Reply::ok(json!({"status":true,"nzo_ids":["job"]})),
        (Some("queue"), 5) => Reply::ok(json!({"queue":{"slots":[{"nzo_id":"job","status":"Downloading"}]}})),
        (Some("queue"), _) => Reply::ok(json!({"queue":{"slots":[]}})),
        _ => Reply::ok(json!({"history":{"slots":[{"nzo_id":"job","status":"Completed","storage":"incoming/book.cbz"}]}})),
    }).await;
    let client = Client::new(server.base.clone(), Secret::new(KEY)).unwrap();
    let url = "https://example.test/book.nzb".parse().unwrap();
    assert!(matches!(
        client.submit(Nzb::Url(&url), Priority::Low, 0).await,
        Err(Error::DiskFloor)
    ));
    assert_eq!(
        client
            .submit(Nzb::Url(&url), Priority::High, 1 << 30)
            .await
            .unwrap(),
        "job"
    );
    assert_eq!(
        client
            .submit(Nzb::Bytes(b"<nzb/>".to_vec()), Priority::Low, 0)
            .await
            .unwrap(),
        "job"
    );
    assert!(client.poll("job").await.unwrap().is_none());
    assert_eq!(
        client.poll("job").await.unwrap().unwrap(),
        Path::new("incoming/book.cbz")
    );
    let seen = server.seen();
    assert_eq!(seen[2].param("priority"), Some("1"));
    assert_eq!(seen[2].param("name"), Some(url.as_str()));
    assert_eq!(seen[4].method, "POST");
    for part in ["nzbfile", "<nzb/>", "addfile", "-1"] {
        assert!(seen[4].body.contains(part));
    }
    assert!(client.poll("all").await.is_err());
}

#[tokio::test]
async fn cleanup_requires_the_requested_failed_job_with_failure_data() {
    for (mode, status, message, delete) in [
        ("history", "Completed", "", false),
        ("history", "Completed", "stale failure", false),
        ("queue", "Queued", "failure", false),
        ("queue", "Downloading", "failure", false),
        ("queue", "Paused", "failure", false),
        ("history", "Aborted", "failure", false),
        ("history", "Failed", "  ", false),
        ("history", "Failed", "not encrypted", true),
        ("queue", "Failed", "missing segments", true),
    ] {
        let server = Server::start(&ManualClock::new(), move |r, _| {
            if r.param("name") == Some("delete") {
                return Reply::ok(json!({"status":true}));
            }
            if r.param("mode") != Some(mode) {
                return Reply::ok(json!({"queue":{"slots":[]}}));
            }
            Reply::ok(json!({(mode):{"slots":[
                {"nzo_id":"other","status":"Failed","fail_message":"failure"},
                {"nzo_id":"job","status":status,"storage":"book.cbz","fail_message":message,
                 "labels":["not encrypted","incomplete metadata"],"password":"fixture"}
            ]}}))
        })
        .await;
        let client = Client::new(server.base.clone(), Secret::new(KEY)).unwrap();
        let outcome = client.poll("job").await;
        match status {
            "Completed" => assert_eq!(outcome.unwrap().unwrap(), std::path::Path::new("book.cbz")),
            "Failed" => assert!(matches!(outcome, Err(Error::Failed))),
            _ => assert!(outcome.unwrap().is_none()),
        }
        let seen = server.seen();
        let deletes: Vec<_> = seen
            .iter()
            .filter(|r| r.param("name") == Some("delete") || r.param("del_files").is_some())
            .collect();
        assert_eq!(deletes.len(), usize::from(delete), "{mode} {status}");
        if delete {
            assert_eq!(deletes[0].param("mode"), Some(mode));
            assert_eq!(deletes[0].param("name"), Some("delete"));
            assert_eq!(deletes[0].param("value"), Some("job"));
            assert_eq!(deletes[0].param("del_files"), Some("1"));
        }
    }
}

#[tokio::test]
async fn signed_search_and_stream_then_ready_path_cannot_escape() {
    let server = Server::start(&ManualClock::new(), |r, i| {
        let ts = r.header("x-readwan-timestamp").unwrap().parse().unwrap();
        assert!(source_provider::verify(KEY.as_bytes(), ts, r.body.as_bytes(), r.header("x-readwan-signature-256").unwrap()));
        match i {
            0 => Reply::ok(json!([{"id":"one","name":"Book","bytes":3,"quality_hints":["digital"],"format_hint":"epub","token":"opaque"}])),
            1 => Reply::ok("abc"),
            _ => Reply::ok(json!({"ready_path":if i == 2 {"book.epub"} else {"../other/book.epub"}})).with("content-type", "application/json; charset=utf-8"),
        }
    }).await;
    let client = Provider::new(server.base.clone(), Secret::new(KEY)).unwrap();
    let found = client
        .search(&Search {
            title: "Book".into(),
            work_id: "w".into(),
            format: Book,
            binding: None,
            edition: Span::BOOK,
        })
        .await
        .unwrap();
    let root = tempdir().unwrap();
    let stage = Stage::new(root.path(), "one").unwrap();
    assert_eq!(
        fs::read(client.fetch(&found[0], &stage).await.unwrap()).unwrap(),
        b"abc"
    );
    let other = Stage::new(root.path(), "two").unwrap();
    let ready = root.path().join("incoming/ready/two");
    fs::create_dir_all(&ready).unwrap();
    fs::write(ready.join("book.epub"), b"contents").unwrap();
    assert_eq!(
        fs::read(client.fetch(&found[0], &other).await.unwrap()).unwrap(),
        b"contents"
    );
    assert!(matches!(
        client.fetch(&found[0], &other).await,
        Err(Error::UnsafePath)
    ));
    assert_eq!(other.verify(Book, None).unwrap(), Err(Failure::Unknown));
    let seen = server.seen();
    assert_eq!(seen[0].path, "/base/v1/search");
    assert_eq!(seen[1].path, "/base/v1/fetch");
    assert_eq!(seen[1].json(), json!({"job_id":"one","token":"opaque"}));
    assert!(
        seen.iter()
            .all(|r| r.method == "POST" && !r.body.contains(KEY))
    );
    assert!(torbox::Client::new(server.base.clone(), Secret::new(KEY)).is_err());
}

fn zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = ZipWriter::new(Cursor::new(vec![]));
    for (name, data) in entries {
        out.start_file(
            *name,
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated),
        )
        .unwrap();
        out.write_all(data).unwrap();
    }
    out.finish().unwrap().into_inner()
}
fn png(width: u32, height: u32) -> Vec<u8> {
    let mut png = Cursor::new(vec![]);
    image::GrayImage::new(width, height)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    png.into_inner()
}
fn comic() -> Vec<u8> {
    let names: Vec<_> = (1..=60).map(|n| format!("page{n}.png")).collect();
    let page = png(40, 80);
    zip(&names
        .iter()
        .map(|n| (n.as_str(), page.as_slice()))
        .collect::<Vec<_>>())
}
fn epub() -> Vec<u8> {
    epub_with_metadata("")
}

fn epub_with_metadata(metadata: &str) -> Vec<u8> {
    let opf = format!(r#"<package>{metadata}<manifest><item id="p" href="text.xhtml"/></manifest><spine><itemref idref="p"/></spine></package>"#);
    zip(&[("mimetype",b"application/epub+zip"),
        ("META-INF/container.xml",br#"<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>"#),
        ("OEBPS/book.opf",opf.as_bytes()),
        ("OEBPS/text.xhtml",b"<html><body>First chapter</body></html>")])
}

#[test]
fn zip_sniffing_quarantine_and_atomic_no_clobber() {
    let root = tempdir().unwrap();
    let stage = Stage::new(root.path(), "first").unwrap();
    assert!(Stage::new(root.path(), "../escape").is_err());
    fs::write(stage.file(), comic()).unwrap();
    assert_eq!(stage.verify(Comic, None).unwrap(), Ok(Format::Cbz));
    assert_eq!(
        stage.verify(Book, Some(Format::Epub)).unwrap(),
        Err(Failure::Mismatch)
    );
    let Outcome::Imported(path) = stage.finish("../../Title", Comic, None).unwrap() else {
        panic!()
    };
    assert_eq!(path.parent().unwrap(), root.path().join("library"));
    assert!(!stage.file().exists());
    assert_eq!(path.extension().unwrap(), "cbz");
    fs::write(stage.file(), comic()).unwrap();
    assert!(stage.finish("../../Title", Comic, None).is_err());
    assert!(stage.file().exists());
    fs::write(stage.file(), epub()).unwrap();
    assert_eq!(stage.verify(Book, None).unwrap(), Ok(Format::Epub));
    let Outcome::Quarantined { path, reason } =
        stage.finish("Book", Book, Some(Format::Pdf)).unwrap()
    else {
        panic!()
    };
    assert_eq!(reason, Failure::Mismatch);
    assert!(path.ends_with("incoming/quarantine/first/download"));
    assert_eq!(
        fs::read_to_string(path.with_file_name("download.error.txt")).unwrap(),
        reason.to_string()
    );
    assert!(path.is_file() && !stage.file().exists());
}

#[test]
fn rejects_unsafe_protected_empty_and_corrupt_payloads() {
    let root = tempdir().unwrap();
    let file = root.path().join("bare.zip");
    let mut locked = comic();
    let cd = locked.windows(4).position(|s| s == b"PK\x01\x02").unwrap();
    locked[cd + 8] |= 1;
    locked[6] |= 1;
    for (data, reason) in [
        (b"MZ".to_vec(), Failure::Executable),
        (b"\x7fELF".to_vec(), Failure::Executable),
        (vec![], Failure::Unknown),
        (b"%PDF-1.7\n%%EOF".to_vec(), Failure::Pdf),
        (locked, Failure::Protected),
        (zip(&[("junk", b"text")]), Failure::NoPages),
        (zip(&[("other.zip", &comic())]), Failure::Nested),
        (zip(&[("book.jpg", b"bad")]), Failure::Image),
        (zip(&[("../bad.png", b"bad")]), Failure::Unsafe),
        (zip(&[("book.png", &vec![0; 2 << 20])]), Failure::Bomb),
        (zip(&[("META-INF/rights.xml", b"locked")]), Failure::Drm),
        (zip(&[("META-INF/encryption.xml", b"locked")]), Failure::Drm),
        (zip(&[("META-INF/license.lcpl", b"locked")]), Failure::Drm),
        (
            zip(&[("META-INF/container.xml", b"<container/>")]),
            Failure::Package,
        ),
        (zip(&[("evil.exe", b"bad")]), Failure::Executable),
        (zip(&[("book.txt", b"PK\x03\x04...")]), Failure::Nested),
        (b"PK\x03\x04broken".to_vec(), Failure::Archive),
    ] {
        fs::write(&file, data).unwrap();
        assert_eq!(inspect(&file, Book, None), Err(reason), "{reason}");
    }
}

fn pdf(locked: bool, contents: &[u8]) -> Vec<u8> {
    use lopdf::{
        Document, EncryptionState, EncryptionVersion, Object, Permissions, Stream, dictionary,
    };
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let stream = doc.add_object(Stream::new(dictionary! {}, contents.to_vec()));
    let page = doc.add_object(dictionary!{"Type"=>"Page","Parent"=>pages,"Contents"=>stream,"MediaBox"=>vec![0.into(),0.into(),200.into(),300.into()]});
    doc.objects.insert(
        pages,
        Object::Dictionary(dictionary! {"Type"=>"Pages","Kids"=>vec![page.into()],"Count"=>1}),
    );
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
    doc.trailer.set("Root", catalog);
    if locked {
        doc.trailer.set(
            "ID",
            vec![
                Object::string_literal("test-document-id"),
                Object::string_literal("test-document-id"),
            ],
        );
        let state = EncryptionState::try_from(EncryptionVersion::V1 {
            document: &doc,
            owner_password: "fixture",
            user_password: "locked",
            permissions: Permissions::all(),
        })
        .unwrap();
        doc.encrypt(&state).unwrap();
    }
    let mut bytes = vec![];
    doc.save_to(&mut bytes).unwrap();
    bytes
}

#[test]
fn requires_a_readable_unencrypted_pdf_with_page_content() {
    let root = tempdir().unwrap();
    let path = root.path().join("download");
    fs::write(&path, pdf(false, b"q 0 0 10 10 re f Q")).unwrap();
    assert_eq!(inspect(&path, Book, None), Ok(Format::Pdf));
    fs::write(&path, pdf(false, b"")).unwrap();
    assert_eq!(inspect(&path, Book, None), Err(Failure::Pdf));
    for bad in [b"q Q".as_slice(), b"junk", b"BT (unterminated"] {
        fs::write(&path, pdf(false, bad)).unwrap();
        assert_eq!(inspect(&path, Book, None), Err(Failure::Pdf));
    }
    fs::write(&path, pdf(true, b"q Q")).unwrap();
    assert_eq!(inspect(&path, Book, None), Err(Failure::EncryptedPdf));
}

#[test]
fn filenames_supply_fallback_titles_but_only_metadata_supplies_credits() {
    let root = tempdir().unwrap();
    let stem = "Jo_Park_-_The_Wind_(2013,_Press)_[retail]_-_books.example";
    for (ext, family, bytes) in [
        ("cbz", Comic, comic()),
        ("pdf", Book, pdf(false, b"0 0 40 40 re f")),
        ("epub", Book, epub()),
    ] {
        let path = root.path().join(format!("{stem}.{ext}"));
        fs::write(&path, bytes).unwrap();
        let (_, info) = inspect_book(&path, family, None).unwrap();
        assert_eq!(info.title, "Jo Park - The Wind", "{ext}");
        assert_eq!(info.author, None, "{ext}");
        assert_eq!(info.cover_png.is_some(), ext != "epub");
    }
    let path = root.path().join(format!("{stem}.cbz"));
    fs::write(
        &path,
        zip(&[
            (
                "ComicInfo.xml",
                br#"<ComicInfo><Title>Sea &amp; Sky</Title>
           <Pages><Page Image="1" Type="FrontCover"/></Pages></ComicInfo>"#,
            ),
            ("2.png", &png(60, 30)),
            ("1.png", &png(30, 60)),
        ]),
    )
    .unwrap();
    let (_, info) = inspect_book(&path, Comic, None).unwrap();
    assert_eq!(info.title, "Sea & Sky");
    assert_eq!(info.author, None);
    let front = image::load_from_memory(&info.cover_png.unwrap()).unwrap();
    assert_eq!((front.width(), front.height()), (640, 320));
}

#[test]
fn pdf_uses_info_and_renders_the_actual_page() {
    use lopdf::{Document, Object, dictionary};
    let root = tempdir().unwrap();
    let path = root.path().join("Not_the_title.pdf");
    let mut doc = Document::load_mem(&pdf(false, b"0 0 100 300 re f")).unwrap();
    let id = doc.add_object(dictionary! {
        "Title" => Object::string_literal(" A   Selection "),
        "Author" => Object::string_literal("Anne Green"),
    });
    doc.trailer.set("Info", id);
    doc.save(&path).unwrap();
    let (_, info) = inspect_book(&path, Book, None).unwrap();
    assert_eq!(info.title, "A Selection");
    assert_eq!(info.author.as_deref(), Some("Anne Green"));
    let cover = image::load_from_memory(&info.cover_png.unwrap())
        .unwrap()
        .to_rgb8();
    assert_eq!(cover.height(), 640);
    assert_eq!(cover.get_pixel(20, 20).0, [0; 3]);
    assert_eq!(cover.get_pixel(400, 20).0, [255; 3]);
}

#[test]
fn epub_prefers_the_declared_art_and_ignores_external_svg_references() {
    let root = tempdir().unwrap();
    let path = root.path().join("Draft.epub");
    let inspect_art = |legacy: &str, properties: &str, ext: &str, art: &[u8]| {
        let opf = format!(
            r#"<package xmlns="http://www.idpf.org/2007/opf">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>The Tide</dc:title><dc:creator>Éva</dc:creator>
            <dc:creator role="edt">An Editor</dc:creator><dc:creator role="aut">Jo</dc:creator>{legacy}
          </metadata><manifest>
            <item id="p" href="p.xhtml"/><item id="cover" href="cover.png"/>
            <item id="front" href="../art/front%20page.{ext}" {properties}/>
          </manifest><spine><itemref idref="p"/></spine></package>"#
        );
        fs::write(&path, zip(&[
            ("META-INF/container.xml",br#"<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>"#),
            ("OPS/book.opf",opf.as_bytes()),
            ("OPS/p.xhtml",b"<html><body>A very short story.</body></html>"),
            ("OPS/cover.png",&png(12,12)),
            (&format!("art/front page.{ext}"),art),
        ])).unwrap();
        let (_, info) = inspect_book(&path, Book, None).unwrap();
        assert_eq!(info.title, "The Tide");
        assert_eq!(info.author.as_deref(), Some("Éva, Jo"));
        info.cover_png
            .map(|bytes| image::load_from_memory(&bytes).unwrap())
    };
    let legacy = r#"<meta name="cover" content="front"/>"#;
    let front = inspect_art(legacy, "", "png", &png(10, 20)).unwrap();
    assert_eq!((front.width(), front.height()), (320, 640));
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="90" height="30"><rect width="90" height="30" fill="red"/></svg>"#;
    let prop = r#"properties="other cover-image""#;
    let front = inspect_art(r#"<meta name="cover" content="cover"/>"#, prop, "svg", svg).unwrap();
    assert_eq!((front.width(), front.height()), (640, 213));
    assert_eq!(front.to_rgb8().get_pixel(1, 1).0, [255, 0, 0]);
    let local = root.path().join("private.png");
    fs::write(&local, png(30, 30)).unwrap();
    let external = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="80" height="90"><image width="80" height="90" xlink:href="{}"/></svg>"#,
        local.display()
    );
    assert!(inspect_art("", prop, "svg", external.as_bytes()).is_none());
    assert!(inspect_art("", prop, "svg", b"<!DOCTYPE svg><svg/>").is_none());
    assert!(inspect_art("", prop, "png", b"garbage").is_none());
}

async fn request(store: &Store, work: &str, span: Span) -> Intent {
    let outcome = store
        .request(&NewIntent {
            work_id: work,
            account_id: "reader",
            follow_id: None,
            span,
            approved: true,
            cap: Some(1),
        })
        .await
        .unwrap();
    let Admission::Created(intent) = outcome else {
        panic!("{outcome:?}")
    };
    intent
}

#[tokio::test]
async fn download_error_then_quarantine_then_success_using_real_ranker() {
    let root = tempdir().unwrap();
    let clock = ManualClock::new();
    let store = common::store(root.path(), &clock).await;
    let work = store
        .add_work(&NewWork::new(Comic, "Seabird"))
        .await
        .unwrap();
    let intent = request(&store, &work.id, Span::one(UnitKind::Issue, 1.).unwrap()).await;
    let folder = root.path().to_owned();
    let server = Server::start(&clock, move |r, _| {
        if r.path.ends_with("search") {
            return Reply::ok(json!([
                {"id":"ok","name":"Seabird 001","bytes":123,"format_hint":"cbz","quality_hints":["scan"],"token":"opaque-ok"},
                {"id":"bad","name":"Seabird 001","bytes":456,"format_hint":"cbz","quality_hints":["digital"],"token":"opaque-bad"},
                {"id":"best","name":"Seabird 001","bytes":789,"format_hint":"cbz","quality_hints":["digital-hd","acbf"],"token":"opaque-best"},
                {"id":"wrong","name":"Seabird 002","bytes":789,"format_hint":"cbz","quality_hints":["acbf"],"token":"opaque-wrong"}
            ]));
        }
        let data = r.json();
        match data["token"].as_str().unwrap() {
            "opaque-best" => Reply::status(503, KEY),
            "opaque-bad" => Reply::ok("MZ invalid").with("content-disposition", r#"attachment; filename="Seabird 001.cbz""#),
            "opaque-ok" => {
                let dir = folder.join("incoming/ready").join(data["job_id"].as_str().unwrap());
                fs::create_dir_all(&dir).unwrap();
                fs::write(dir.join("verified.cbz"), comic()).unwrap();
                Reply::ok(json!({"ready_path":"verified.cbz"})).with("content-type", "application/json")
            }
            _ => panic!("wrong issue"),
        }
    }).await;
    let sources = Sources {
        providers: vec![(
            "example".into(),
            Provider::new(server.base.clone(), Secret::new(KEY)).unwrap(),
        )],
        ..Default::default()
    };
    let (worker, _) = Worker::start(store.clone(), root.path(), sources)
        .await
        .unwrap();
    let result = worker.run(intent.clone()).await.unwrap();
    let jobs = store.jobs_of(&intent.id).await.unwrap();
    assert_eq!(result.state, Imported, "{jobs:?}");
    assert_eq!(
        jobs.iter().map(|j| j.outcome.unwrap()).collect::<Vec<_>>(),
        [FailedRetryable, Quarantined, Imported]
    );
    assert!(jobs[1].note.as_ref().unwrap().contains("executable"));
    assert!(
        root.path()
            .join("incoming/quarantine")
            .join(&jobs[1].id)
            .join("download.error.txt")
            .exists()
    );
    assert!(store.held(&work.id).await.unwrap().is_empty());
    assert_eq!(store.on_the_way(&work.id).await.unwrap(), [intent.span]);
    assert!(!format!("{jobs:?}").contains("opaque"));
    assert!(matches!(worker.run(intent).await, Err(Error::Stale { .. })));
    assert_eq!(server.seen().len(), 4);
    let edition = store.editions(&work.id).await.unwrap().remove(0);
    let details = store.file_details(&edition.id).await.unwrap().unwrap();
    assert_eq!(details.title, "Seabird");
    assert_eq!(edition.title.as_deref(), Some("Seabird"));
    assert!(image::load_from_memory(&details.cover_png.unwrap()).is_ok());
    assert!(edition.owned_library_edition_id.is_none());
}

#[tokio::test]
async fn restart_rechecks_staged_bytes_without_fetching_and_fences_stale_workers() {
    let root = tempdir().unwrap();
    let store = common::store(root.path(), &ManualClock::new()).await;
    let work = store.add_work(&NewWork::new(Book, "Island")).await.unwrap();
    let mut current = request(&store, &work.id, Span::BOOK).await;
    for state in [Searching, Queued, Downloading, Verifying] {
        current = store
            .transition(&current.id, current.generation, &Move::to(state))
            .await
            .unwrap();
    }
    let job = &store.jobs_of(&current.id).await.unwrap()[0];
    let stage = Stage::new(root.path(), &job.id).unwrap();
    fs::write(stage.file(), epub()).unwrap();
    let (worker, recovery) = Worker::start(store.clone(), root.path(), Sources::default())
        .await
        .unwrap();
    assert_eq!(recovery.resumed, 1);
    let recovered = store.intent(&current.id).await.unwrap();
    assert_eq!(recovered.state, Downloading);
    assert!(matches!(
        worker.run(current).await,
        Err(Error::Stale { .. })
    ));
    assert_eq!(worker.run(recovered).await.unwrap().state, Imported);
    assert!(!stage.file().exists());
    assert_eq!(
        fs::read_dir(root.path().join("library")).unwrap().count(),
        1
    );
}

#[tokio::test]
async fn failed_feed_job_is_evicted_then_exhaustion_goes_manual() {
    let root = tempdir().unwrap();
    let clock = ManualClock::new();
    let store = common::store(root.path(), &clock).await;
    let work = store.add_work(&NewWork::new(Book, "Island")).await.unwrap();
    let intent = request(&store, &work.id, Span::BOOK).await;
    let server = Server::start(&clock, |r, _| match r.param("mode") {
        None => Reply::ok("<rss><channel><item><title>Island.epub</title><guid>1</guid><link>https://example.test/file</link></item></channel></rss>"),
        Some("addurl") => Reply::ok(json!({"status":true,"nzo_ids":["one"]})),
        Some("queue") if r.param("name") == Some("delete") => Reply::ok(json!({"status":true})),
        Some("queue") if r.param("nzo_ids") == Some("one") => Reply::ok(json!({"queue":{"slots":[{"status":"Failed","fail_message":"failure","nzo_id":"one"}]}})),
        _ => Reply::ok(json!({"queue":{"diskspace1":"200"}})),
    }).await;
    let sources = Sources {
        indexers: vec![Indexer::new("test".into(), server.base.clone(), Secret::new(KEY)).unwrap()],
        sab: Some((
            Client::new(server.base.clone(), Secret::new(KEY)).unwrap(),
            root.path().into(),
        )),
        ..Default::default()
    };
    let (worker, _) = Worker::start(store.clone(), root.path(), sources)
        .await
        .unwrap();
    let result = worker.run(intent).await.unwrap();
    assert_eq!(result.state, NeedsManual);
    let jobs = store.jobs_of(&result.id).await.unwrap();
    assert_eq!(jobs[0].outcome, Some(FailedRetryable));
    assert!(jobs[0].note.as_ref().unwrap().contains("failed"));
    assert_eq!(server.seen().last().unwrap().param("name"), Some("delete"));
}

#[tokio::test]
async fn progress_frees_the_right_slot_and_schedules_only_the_next_unowned_unit() {
    let root = tempdir().unwrap();
    let store = common::store(root.path(), &ManualClock::new()).await;
    // The catalogue lists five volumes. The shelf already covers the first four.
    let work = store
        .add_work(&NewWork {
            latest_unit: Some(5.),
            ..NewWork::new(Manga, "Hills")
        })
        .await
        .unwrap();
    let span = Span::one(UnitKind::Volume, 1.).unwrap();
    let mut i = request(&store, &work.id, span).await;
    for state in [Searching, Queued, Downloading, Verifying, Imported] {
        i = store
            .transition(&i.id, i.generation, &Move::to(state))
            .await
            .unwrap();
    }
    let owned = store
        .add_edition(
            &work.id,
            &NewEdition::new(EditionKind::Volume, span).owned_as("first"),
        )
        .await
        .unwrap();
    store
        .add_edition(
            &work.id,
            &NewEdition::new(
                EditionKind::Omnibus,
                Span::new(UnitKind::Volume, 2., 4.).unwrap(),
            )
            .owned_as("set"),
        )
        .await
        .unwrap();
    store
        .follow(&work.id, Some("reader"), &FollowSettings::default())
        .await
        .unwrap();
    assert!(
        on_reading_progress(&store, &work.id, &owned.id, 0.59)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .intent(&i.id)
            .await
            .unwrap()
            .reading_started_at
            .is_some()
    );
    let result = on_account_progress(&store, "reader", &work.id, "first", 0.60, Some(1))
        .await
        .unwrap();
    let [Admission::Created(next)] = result.as_slice() else {
        panic!("{result:?}")
    };
    assert_eq!(next.span, Span::one(UnitKind::Volume, 5.).unwrap());
    assert_eq!(next.state, Approved);
    assert!(
        on_reading_progress(&store, &work.id, &owned.id, 0.9)
            .await
            .unwrap()
            .is_empty()
    );
    store
        .follow(&work.id, Some("other"), &FollowSettings::default())
        .await
        .unwrap();
    assert!(matches!(
        on_reading_progress(&store, &work.id, &owned.id, 0.9).await,
        Err(Error::ReaderRequired)
    ));
    assert!(
        on_account_progress(&store, "other", &work.id, "first", f64::NAN, None)
            .await
            .is_err()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn ready_paths_and_completed_jobs_cannot_follow_links_out_of_the_spool() {
    use std::os::unix::fs::symlink;
    let root = tempdir().unwrap();
    let stage = Stage::new(root.path(), "job").unwrap();
    let ready = root.path().join("incoming/ready/job");
    fs::create_dir_all(&ready).unwrap();
    let outside = root.path().join("outside.epub");
    fs::write(&outside, epub()).unwrap();
    symlink(&outside, ready.join("symlink.epub")).unwrap();
    fs::hard_link(&outside, ready.join("hardlink.epub")).unwrap();
    for name in ["symlink.epub", "hardlink.epub", "../outside.epub"] {
        assert!(matches!(stage.ready(name).await, Err(Error::UnsafePath)));
    }
    let client = Client::new("http://example.test/api".parse().unwrap(), Secret::new(KEY)).unwrap();
    assert!(matches!(
        client
            .collect(&ready.join("symlink.epub"), &ready, &stage)
            .await,
        Err(Error::UnsafePath)
    ));
    assert!(!stage.file().exists());
    symlink(&outside, stage.file()).unwrap();
    assert!(matches!(
        stage.finish("Island", Book, None),
        Err(Error::UnsafePath)
    ));
}

#[tokio::test]
async fn cancellation_during_fetch_fences_the_worker_and_never_publishes() {
    use std::sync::Arc;
    use tokio::sync::Notify;
    let root = tempdir().unwrap();
    let store = common::store(root.path(), &ManualClock::new()).await;
    let work = store.add_work(&NewWork::new(Book, "Island")).await.unwrap();
    let intent = request(&store, &work.id, Span::BOOK).await;
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (signal, wait) = (started.clone(), release.clone());
    let app = axum::Router::new()
        .route(
            "/v1/search",
            axum::routing::post(|| async {
                axum::Json(json!([{"id":"one","name":"Island.epub","token":"first"},
                {"id":"two","name":"Island.epub","token":"second"}]))
            }),
        )
        .route(
            "/v1/fetch",
            axum::routing::post(move || async move {
                signal.notify_one();
                wait.notified().await;
                epub()
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    let sources = Sources {
        providers: vec![(
            "test".into(),
            Provider::new(base, Secret::new(KEY)).unwrap(),
        )],
        ..Default::default()
    };
    let (worker, _) = Worker::start(store.clone(), root.path(), sources)
        .await
        .unwrap();
    let cancel = async {
        started.notified().await;
        let pending = store.intent(&intent.id).await.unwrap();
        assert_eq!(pending.state, Downloading);
        assert!(matches!(
            worker.run(pending.clone()).await,
            Err(Error::Busy)
        ));
        store
            .transition(&intent.id, pending.generation, &Move::to(Cancelled))
            .await
            .unwrap();
        release.notify_one();
    };
    let (result, _) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(worker.run(intent.clone()), cancel)
    })
    .await
    .unwrap();
    assert!(matches!(
        result,
        Err(Error::Stale {
            state: Cancelled,
            ..
        })
    ));
    assert_eq!(store.jobs_of(&intent.id).await.unwrap().len(), 1);
    assert!(store.held(&work.id).await.unwrap().is_empty());
    assert!(!root.path().join("library").exists());
}

#[tokio::test]
async fn restart_polls_the_saved_sab_job_without_resubmitting() {
    let root = tempdir().unwrap();
    let clock = ManualClock::new();
    let store = common::store(root.path(), &clock).await;
    let work = store.add_work(&NewWork::new(Book, "Island")).await.unwrap();
    let intent = request(&store, &work.id, Span::BOOK).await;
    let spool = root.path().join("spool");
    let dir = spool.join("job");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("island.zip"), epub()).unwrap();
    let server = Server::start(&clock, move |r, i| match (r.param("mode"), i.saturating_sub(1)) {
        (None,_) if r.param("t")==Some("caps")=>Reply::ok("<caps/>"),
        (None, 0) => Reply::ok("<rss><channel><item><title>Island.epub</title><guid>1</guid><link>https://example.test/file</link></item></channel></rss>"),
        (Some("queue"), 1) => Reply::ok(json!({"queue":{"diskspace1":"200"}})),
        (Some("addurl"), 2) => Reply::ok(json!({"status":true,"nzo_ids":["one"]})),
        (Some("queue"), 3) => Reply::ok(json!({"queue":{"slots":[{"nzo_id":"one","status":"Downloading"}]}})),
        (Some("queue"), 4) => Reply::ok(json!({"queue":{"slots":[]}})),
        (Some("history"), 5) => Reply::ok(json!({"history":{"slots":[{"nzo_id":"one","status":"Completed","storage":dir}]}})),
        _ => Reply::status(400, KEY),
    }).await;
    let sources = || Sources {
        indexers: vec![Indexer::new("test".into(), server.base.clone(), Secret::new(KEY)).unwrap()],
        sab: Some((
            Client::new(server.base.clone(), Secret::new(KEY)).unwrap(),
            spool.clone(),
        )),
        ..Default::default()
    };
    let (worker, _) = Worker::start(store.clone(), root.path(), sources())
        .await
        .unwrap();
    let pending = worker.run(intent).await.unwrap();
    assert_eq!(pending.state, Downloading);
    drop(worker);
    let (worker, _) = Worker::start(store.clone(), root.path(), sources())
        .await
        .unwrap();
    let result = worker.run(pending).await.unwrap();
    assert_eq!(result.state, Imported);
    assert_eq!(store.jobs_of(&result.id).await.unwrap().len(), 1);
    assert_eq!(server.seen().len(), 7);
    assert_eq!(server.seen()[6].param("nzo_ids"), Some("one"));
}

#[tokio::test]
async fn restart_after_publication_reconciles_both_destinations() {
    for good in [true, false] {
        let root = tempdir().unwrap();
        let store = common::store(root.path(), &ManualClock::new()).await;
        let work = store.add_work(&NewWork::new(Book, "Island")).await.unwrap();
        let mut intent = request(&store, &work.id, Span::BOOK).await;
        for state in [Searching, Queued, Downloading, Verifying] {
            intent = store
                .transition(&intent.id, intent.generation, &Move::to(state))
                .await
                .unwrap();
        }
        let job = &store.jobs_of(&intent.id).await.unwrap()[0];
        let stage = Stage::new(root.path(), &job.id).unwrap();
        fs::write(stage.file(), if good { epub() } else { b"MZ".to_vec() }).unwrap();
        stage.finish("Island", Book, None).unwrap();
        let (worker, _) = Worker::start(store.clone(), root.path(), Sources::default())
            .await
            .unwrap();
        let current = store.intent(&intent.id).await.unwrap();
        let result = worker.run(current).await.unwrap();
        assert_eq!(result.state, if good { Imported } else { NeedsManual });
        let jobs = store.jobs_of(&intent.id).await.unwrap();
        assert_eq!(
            jobs[0].outcome,
            Some(if good { Imported } else { Quarantined })
        );
        assert!(store.held(&work.id).await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn one_requested_issue_imports_a_trade_then_prefetches_the_first_issue_beyond_it() {
    let root = tempdir().unwrap();
    let clock = ManualClock::new();
    let store = common::store(root.path(), &clock).await;
    let work = store
        .add_work(&NewWork {
            latest_unit: Some(7.),
            ..NewWork::new(Comic, "Seabird")
        })
        .await
        .unwrap();
    let trade = store
        .add_edition(
            &work.id,
            &NewEdition::new(EditionKind::Tpb, Span::one(UnitKind::Volume, 1.).unwrap())
                .holding(vec![Span::new(UnitKind::Issue, 1., 6.).unwrap()]),
        )
        .await
        .unwrap();
    let intent = request(&store, &work.id, Span::one(UnitKind::Issue, 3.).unwrap()).await;
    let folder = root.path().to_owned();
    let server = Server::start(&clock, move |r, _| {
        if r.path.ends_with("search") {
            return Reply::ok(json!([{"id":"trade","name":"Seabird TPB 1.cbz","token":"one"}]));
        }
        let data = r.json();
        let dir = folder
            .join("incoming/ready")
            .join(data["job_id"].as_str().unwrap());
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("trade.cbz"), comic()).unwrap();
        Reply::ok(json!({"ready_path":"trade.cbz"})).with("content-type", "application/json")
    })
    .await;
    let sources = Sources {
        providers: vec![(
            "test".into(),
            Provider::new(server.base.clone(), Secret::new(KEY)).unwrap(),
        )],
        ..Default::default()
    };
    let (worker, _) = Worker::start(store.clone(), root.path(), sources)
        .await
        .unwrap();
    let imported = worker.run(intent).await.unwrap();
    assert_eq!(imported.state, Imported);
    assert_eq!(store.editions(&work.id).await.unwrap().len(), 1);
    store
        .follow(&work.id, Some("reader"), &FollowSettings::default())
        .await
        .unwrap();
    // Complete the server half of the handoff before opening the book.
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(root.path().join("acquire.db")),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE editions SET owned_library_edition_id='shelf' WHERE id=?")
        .bind(&trade.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("DELETE FROM pending_publications WHERE edition_id=?")
        .bind(&trade.id)
        .execute(&db)
        .await
        .unwrap();
    let result = on_reading_progress(&store, &work.id, &trade.id, 0.6)
        .await
        .unwrap();
    let [Admission::Created(next)] = result.as_slice() else {
        panic!("{result:?}")
    };
    assert_eq!(next.span, Span::one(UnitKind::Issue, 7.).unwrap());
    assert!(
        store
            .intent(&imported.id)
            .await
            .unwrap()
            .reading_started_at
            .is_some()
    );
}

#[tokio::test]
async fn completed_comic_jobs_must_contain_exactly_one_book_within_four_levels() {
    let root = tempdir().unwrap();
    let client = Client::new("https://example.org/api".parse().unwrap(), Secret::new(KEY)).unwrap();
    let spool = root.path().join("spool");
    let job = spool.join("job");
    let nested = job.join("Absolute Batman Vol 02");
    fs::create_dir_all(&nested).unwrap();
    fs::write(nested.join("readme.txt"), b"notes").unwrap();
    let stage = Stage::new(root.path(), "nested").unwrap();
    assert!(matches!(
        client.collect(&job, &spool, &stage).await,
        Err(Error::Failed)
    ));
    fs::write(nested.join("book.CBZ"), comic()).unwrap();
    let copy = client.collect(&job, &spool, &stage).await.unwrap();
    assert_eq!(fs::read(copy).unwrap(), comic());
    let second = job.join("other/subdir");
    fs::create_dir_all(&second).unwrap();
    fs::write(second.join("extra.pdf"), b"another").unwrap();
    let stage = Stage::new(root.path(), "multiple").unwrap();
    assert!(matches!(
        client.collect(&job, &spool, &stage).await,
        Err(Error::Failed)
    ));
    assert!(!stage.file().exists());
    let deep = spool.join("deep");
    fs::create_dir_all(deep.join("a/b/c/d/e")).unwrap();
    fs::write(deep.join("a/b/c/d/e/hidden.cbz"), b"hidden").unwrap();
    assert!(matches!(
        client.collect(&deep, &spool, &stage).await,
        Err(Error::Failed)
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn nested_links_are_refused_even_beside_a_regular_book() {
    use std::os::unix::fs::symlink;
    let root = tempdir().unwrap();
    let client = Client::new("https://example.org/api".parse().unwrap(), Secret::new(KEY)).unwrap();
    let spool = root.path().join("spool");
    let job = spool.join("job");
    fs::create_dir_all(job.join("sub")).unwrap();
    fs::write(job.join("book.cbz"), comic()).unwrap();
    symlink(root.path(), job.join("sub/link")).unwrap();
    let stage = Stage::new(root.path(), "link").unwrap();
    assert!(matches!(
        client.collect(&job, &spool, &stage).await,
        Err(Error::UnsafePath)
    ));
    assert!(!stage.file().exists());
}

#[tokio::test]
async fn worker_checks_catalogue_publishers_on_listings_and_delivered_files() {
    use readwan_acquire::{
        metadata::{MetadataRouter, mangaupdates::MangaUpdates},
        rules::scoring::Rejection,
        types::Provider as Catalogue,
    };
    for (title, name, credit, accepted) in [
        ("Saga", "Image-Saga 001.cbz", Some("Image Comics"), true),
        ("Saga", "Image-Saga 001.cbz", None, false),
        ("Saga", "Image-Saga 001.cbz", Some("Other"), false),
        ("Saga", "Other-Saga 001.cbz", Some("Image Comics"), false),
        (
            "Solo Leveling",
            "Yen Press - Solo Leveling Vol. 01.cbz",
            Some("Yen Press"),
            true,
        ),
    ] {
        let root = tempdir().unwrap();
        let clock = ManualClock::new();
        let store = common::store(root.path(), &clock).await;
        let db = sqlx::SqlitePool::connect_with(
            sqlx::sqlite::SqliteConnectOptions::new().filename(root.path().join("acquire.db")),
        )
        .await
        .unwrap();
        let (work, unit) = if title == "Saga" {
            let work = store.add_work(&NewWork::new(Comic, title)).await.unwrap();
            // A linked canonical member can outlive the provider cache.
            sqlx::query("INSERT INTO canonical_works VALUES ('saga')")
                .execute(&db)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO canonical_members(provider,external_id,work_key,work_id,record)
                         VALUES ('gcd','1','saga',?,?), ('metron','2','saga',NULL,?)",
            )
            .bind(&work.id)
            .bind(json!({"publisher": credit}).to_string())
            .bind(json!({"publisher": "Image Comics"}).to_string())
            .execute(&db)
            .await
            .unwrap();
            (work, UnitKind::Issue)
        } else {
            let catalogue = Server::start(&clock, move |_, _| {
                Reply::ok(json!({"series_id":1, "type":"Webtoon", "title":title, "status":"2 Volumes (Ongoing)",
                    "publishers":[{"type":"English", "publisher_name":credit}]}))
            }).await;
            let provider = MangaUpdates::at(catalogue.connection()).unwrap();
            let router = MetadataRouter::new(store.clone(), vec![Box::new(provider)]);
            let work = router.adopt(Catalogue::MangaUpdates, "1").await.unwrap();
            (work, UnitKind::Volume)
        };
        let folder = root.path().join("incoming/ready");
        let server = Server::start(&clock, move |r, _| {
            if r.path.ends_with("search") {
                return Reply::ok(json!([{"id":"one","name":name,"token":"one"}]));
            }
            let dir = folder.join(r.json()["job_id"].as_str().unwrap());
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join(name), comic()).unwrap();
            Reply::ok(json!({"ready_path":name})).with("content-type", "application/json")
        })
        .await;
        let sources = Sources {
            providers: vec![(
                "example".into(),
                Provider::new(server.base.clone(), Secret::new(KEY)).unwrap(),
            )],
            ..Default::default()
        };
        let (worker, _) = Worker::start(store.clone(), root.path(), sources)
            .await
            .unwrap();
        let intent = request(&store, &work.id, Span::one(unit, 1.).unwrap()).await;
        let result = worker.run(intent).await.unwrap();
        assert_eq!(
            result.state,
            if accepted { Imported } else { NeedsManual },
            "{name} {credit:?}"
        );
        let snapshot: String =
            sqlx::query_scalar("SELECT snapshot FROM candidate_snapshots WHERE intent_id=?")
                .bind(&result.id)
                .fetch_one(&db)
                .await
                .unwrap();
        let snapshot: serde_json::Value = serde_json::from_str(&snapshot).unwrap();
        // After import the chosen file is current and cannot be picked again.
        assert_eq!(snapshot["current"], accepted, "{name} {credit:?}");
        assert_eq!(snapshot["eligible"], false);
        if accepted {
            assert!(snapshot["rejectReason"].is_null());
        } else {
            assert_eq!(snapshot["rejectReason"], Rejection::WrongTitle.to_string());
            let jobs = store.jobs_of(&result.id).await.unwrap();
            assert_eq!(jobs.len(), 1);
            assert!(jobs[0].transfer_ref.is_none());
            assert_eq!(server.seen().len(), 1);
        }
    }
}

#[tokio::test]
async fn targeted_index_queries_find_older_volumes_behind_recent_single_issues() {
    let root = tempdir().unwrap();
    let clock = ManualClock::new();
    let store = common::store(root.path(), &clock).await;
    let work = store
        .add_work(&NewWork {
            first_year: Some(2025),
            ..NewWork::new(Comic, "Absolute Batman")
        })
        .await
        .unwrap();
    let spool = root.path().join("spool");
    let job = spool.join("job");
    fs::create_dir_all(job.join("books")).unwrap();
    fs::write(job.join("books/book.cbz"), comic()).unwrap();
    let server = Server::start(&clock, move |r, _| match r.param("mode") {
        None if r.param("t")==Some("caps")=>Reply::ok("<caps/>"),
        None => {
            let item = |id:&str, name:&str| format!("<item><guid>{id}</guid><title>{name}</title><link>https://example.test/{id}</link></item>");
            let items = match r.param("q").unwrap() {
                "Absolute Batman v01" | "Absolute Batman The Zoo" => item("zoo", "Absolute Batman v01-The Zoo [2025] [digital]"),
                "Absolute Batman Vol 02" => item("abomination", "DC.Comics-Absolute.Batman.Vol.02.Abomination.2026.HYBRID.COMIC"),
                "Absolute Batman" => (15..=25).map(|n| item(&format!("issue-{n}"),&format!("Absolute Batman {n:03} [2026] [digital]"))).collect(),
                "Absolute Batman v02" => return Reply::status(403,""),
                _ => String::new(),
            };
            Reply::ok(format!("<rss><channel>{items}</channel></rss>"))
        }
        Some("queue") if r.param("nzo_ids").is_none() => Reply::ok(json!({"queue":{"diskspace1":"200"}})),
        Some("addurl") => Reply::ok(json!({"status":true,"nzo_ids":["one"]})),
        Some("queue") => Reply::ok(json!({"queue":{"slots":[]}})),
        _ => Reply::ok(json!({"history":{"slots":[{"nzo_id":"one","status":"Completed","storage":job}]}})),
    }).await;
    let sources = Sources {
        indexers: vec![
            Indexer::paced(
                "test".into(),
                server.base.clone(),
                Secret::new(KEY),
                clock,
                Limit::spaced(1, Duration::from_secs(1)),
            )
            .unwrap(),
        ],
        sab: Some((
            Client::new(server.base.clone(), Secret::new(KEY)).unwrap(),
            spool,
        )),
        ..Default::default()
    };
    let (worker, _) = Worker::start(store.clone(), root.path(), sources)
        .await
        .unwrap();
    for (n, title) in [(1., "The Zoo"), (2., "Abomination")] {
        let span = Span::one(UnitKind::Volume, n).unwrap();
        store
            .add_edition(
                &work.id,
                &NewEdition {
                    title: Some(title.into()),
                    publisher: Some("DC Comics".into()),
                    ..NewEdition::new(EditionKind::Tpb, span)
                },
            )
            .await
            .unwrap();
        let wanted = store.wanted(&work.id, span, None).await.unwrap();
        assert_eq!(wanted.edition_title.as_deref(), Some(title));
        let intent = request(&store, &work.id, span).await;
        let result = worker.run(intent).await.unwrap();
        assert_eq!(result.state, Imported);
        assert_eq!(
            store
                .note_reading("reader", &work.id, UnitKind::Volume, n)
                .await
                .unwrap(),
            1
        );
        assert_eq!(store.jobs_of(&result.id).await.unwrap().len(), 1);
    }
    let seen = server.seen();
    let queries: Vec<_> = seen.iter().filter_map(|r| r.param("q")).collect();
    assert_eq!(
        queries,
        [
            "Absolute Batman Vol 01",
            "Absolute Batman v01",
            "Absolute Batman The Zoo",
            "Absolute Batman",
            "Absolute Batman Vol 02",
            "Absolute Batman v02",
            "Absolute Batman Abomination",
            "Absolute Batman"
        ]
    );
    let urls: Vec<_> = seen
        .iter()
        .filter(|r| r.param("mode") == Some("addurl"))
        .filter_map(|r| r.param("name"))
        .collect();
    assert_eq!(
        urls,
        [
            "https://example.test/zoo",
            "https://example.test/abomination"
        ]
    );
}

#[tokio::test]
async fn only_three_distinct_accepted_issue_hits_suppress_the_fallback() {
    for count in [0, 2, 3] {
        let root = tempdir().unwrap();
        let clock = ManualClock::new();
        let store = common::store(root.path(), &clock).await;
        let work = store
            .add_work(&NewWork::new(Comic, "Ultimate Spider-Man"))
            .await
            .unwrap();
        let span = Span::one(UnitKind::Issue, 1.).unwrap();
        store
            .add_edition(
                &work.id,
                &NewEdition {
                    publisher: Some("Marvel".into()),
                    ..NewEdition::new(EditionKind::Issue, span)
                },
            )
            .await
            .unwrap();
        let server = Server::start(&clock, move |r, _| match r.param("q") {
            Some("Ultimate Spider-Man 001" | "Ultimate Spider-Man 1") if count > 0 => {
                let items: String = (0..count).map(|n| format!(
                    "<item><guid>{n}</guid><title>Marvel-Ultimate.Spider-Man.001.cbz</title><link>https://example.org/{n}</link></item>"
                )).collect();
                Reply::ok(format!("<rss><channel>{items}<item><guid>wrong</guid><title>Ultimate Spider-Man 002.cbz</title><link>https://example.org/wrong</link></item></channel></rss>"))
            }
            Some(_) => Reply::status(403, ""),
            None if r.param("mode") == Some("addurl") => Reply::ok(json!({"status":true,"nzo_ids":["one"]})),
            None if r.param("nzo_ids").is_some() => Reply::ok(json!({"queue":{"slots":[{"nzo_id":"one","status":"Downloading"}]}})),
            None => Reply::ok(json!({"queue":{"diskspace1":"200"}})),
        }).await;
        let sources = Sources {
            indexers: vec![
                Indexer::paced(
                    "test".into(),
                    server.base.clone(),
                    Secret::new(KEY),
                    clock,
                    Limit::spaced(1, Duration::from_secs(1)),
                )
                .unwrap(),
            ],
            sab: Some((
                Client::new(server.base.clone(), Secret::new(KEY)).unwrap(),
                root.path().into(),
            )),
            ..Default::default()
        };
        let (worker, _) = Worker::start(store.clone(), root.path(), sources)
            .await
            .unwrap();
        let intent = request(&store, &work.id, span).await;
        let result = worker.run(intent).await.unwrap();
        assert_eq!(
            result.state,
            if count == 0 {
                FailedRetryable
            } else {
                Downloading
            }
        );
        let seen = server.seen();
        let queries: Vec<_> = seen.iter().filter_map(|r| r.param("q")).collect();
        let mut expected = vec!["Ultimate Spider-Man 001"];
        if count < 3 {
            expected.push("Ultimate Spider-Man 1");
        }
        if count < 3 {
            expected.push("Ultimate Spider-Man");
        }
        assert_eq!(queries, expected);
    }
}

#[test]
fn stage_uses_spine_structure_and_never_guesses_the_meaning_of_prose() {
    let root = tempdir().unwrap();
    let mut published = 0;
    for (i, (body, properties, valid)) in [
        ("<p>No part of this island belonged to him.</p>", "", true),
        ("<p>He carved © into the wood at dawn.</p>", "", true),
        ("<p>夜が明けると海の向こうに島が見えた。</p>", "", true),
        ("<p>Copyright was the name of her cat.</p>", "", true),
        (r#"<section epub:type="copyright-page">All rights reserved.</section><p>He took the boat home.</p>"#, "", true),
        (r#"<p epub:type="copyright-page">All rights reserved.</p>"#, "", false),
        (r#"<section epub:type="frontmatter titlepage"><p>A title and its subtitle</p></section>"#, "", false),
        (r#"<p epub:type="colophon">The press and publisher</p>"#, "", false),
        (r#"<section epub:type="toc">Chapter one and chapter two</section>"#, "", false),
        ("<p>Chapter one and chapter two</p>", "nav", false),
        ("<nav>Chapter one and chapter two</nav>", "", false),
        ("<p>The Island Story</p>", "", false),
        ("<p>  </p>", "", false),
        ("", "", false),
    ].into_iter().enumerate() {
        let job = format!("story{i}");
        let stage = Stage::new(root.path(), &job).unwrap();
        let spine = if body.is_empty() { "" } else { r#"<itemref idref="p"/>"# };
        let opf = format!(r#"<package><metadata><title>The Island Story</title></metadata>
            <manifest><item id="p" href="text.xhtml" properties="{properties}"/></manifest>
            <spine>{spine}</spine></package>"#);
        let page = format!(r#"<html xmlns:epub="http://www.idpf.org/2007/ops"><head><title>The Island Story</title></head><body>{body}</body></html>"#);
        let bytes = zip(&[
            ("mimetype", b"application/epub+zip"),
            ("META-INF/container.xml", br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
            ("book.opf", opf.as_bytes()),
            ("text.xhtml", page.as_bytes()),
        ]);
        fs::write(stage.file(), &bytes).unwrap();
        let outcome = stage.finish(&job, Book, Some(Format::Epub)).unwrap();
        match outcome {
            Outcome::Imported(path) if valid => {
                assert_eq!(fs::read(path).unwrap(), bytes);
                published += 1;
            }
            Outcome::Quarantined { reason: Failure::Package, path } if !valid => {
                assert_eq!(fs::read(path).unwrap(), bytes);
            }
            other => panic!("{body}: {other:?}"),
        }
        assert_eq!(fs::read_dir(root.path().join("library")).unwrap().count(), published);
    }
}

#[test]
fn title_stubs_and_broken_spines_are_rejected_but_illustrated_stories_retain_art() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("Story.epub");
    let inspect = |guide: &str, body: &str, extra: &str| {
        let opf = format!(
            r#"<package><metadata><title>A Rather Long Book Title</title></metadata><manifest><item id="s" href="story.xhtml"/><item id="front" href="art.xhtml"/></manifest><spine><itemref idref="s"/>{extra}</spine>{guide}</package>"#
        );
        fs::write(&path,zip(&[
 ("META-INF/container.xml",br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
 ("book.opf",opf.as_bytes()),("art.xhtml",br#"<html><body><img src="picture.png"/></body></html>"#),("picture.png",&png(32,48)),("story.xhtml",body.as_bytes())])).unwrap();
        inspect_book(&path, Book, None)
    };
    for stub in [
        "<html><body><h1>A Rather Long Book Title</h1></body></html>",
        "<html><body><p>A Rather Long Book Title</p></body></html>",
        "<html><body><p>Broken</body></html>",
        r#"<html xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="copyright-page"><p>Copyright 2026. All rights reserved.</p></body></html>"#,
        r#"<html xmlns:epub="http://www.idpf.org/2007/ops"><body><p>A Rather Long Book Title</p><section epub:type="colophon"><p>Printed in 2026.</p><p>Another short imprint line</p></section></body></html>"#,
    ] {
        assert!(inspect("", stub, "").is_err())
    }
    let story = "<html><body><p>There was a lighthouse out at sea.</p></body></html>";
    assert!(inspect("", story, r#"<itemref idref="missing"/>"#).is_err());
    let guide = r#"<guide><reference type="cover" href="art.xhtml"/></guide>"#;
    assert!(inspect(guide, story, "").unwrap().1.cover_png.is_some());
    assert!(inspect("",r#"<html><body><img src="picture.png"/><p>There was a lighthouse out at sea.</p></body></html>"#,"").unwrap().1.cover_png.is_some());
}

#[test]
fn declared_pages_and_navigation_are_checked_against_the_archive() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("archive.zip");
    for family in [Comic, Manga, Webtoon] {
        for expected in [1, 2] {
            let info = format!(
                "<ComicInfo><PageCount>{expected}</PageCount><LanguageISO>ENG</LanguageISO></ComicInfo>"
            );
            fs::write(
                &path,
                zip(&[
                    ("ComicInfo.xml", info.as_bytes()),
                    ("page.png", &png(90, 240)),
                ]),
            )
            .unwrap();
            let result = inspect_book(&path, family, None);
            if expected == 1 {
                assert_eq!(result.unwrap().1.language.as_deref(), Some("en"));
            } else {
                assert!(matches!(result, Err(Failure::Mismatch)));
            }
        }
    }
    for href in ["story.xhtml#first", "missing.xhtml"] {
        let nav = format!(r#"<html><body><nav><a href="{href}">Start</a></nav></body></html>"#);
        fs::write(&path, zip(&[
            ("META-INF/container.xml", br#"<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>"#),
            ("book.opf", br#"<package><manifest><item id="nav" properties="nav" href="nav.xhtml"/><item id="p" href="story.xhtml"/></manifest><spine><itemref idref="p"/></spine></package>"#),
            ("nav.xhtml", nav.as_bytes()),
            ("story.xhtml", br#"<html><body><p id="first">A very short story.</p></body></html>"#),
        ])).unwrap();
        assert_eq!(
            inspect_book(&path, Book, None)
                .unwrap()
                .1
                .quality
                .navigation,
            href.starts_with("story")
        );
    }
}

#[test]
fn pdf_requires_text_on_seventy_percent_of_nonblank_pages() {
    use lopdf::{Document, Object, Stream, dictionary};
    let dir = tempdir().unwrap();
    let path = dir.path().join("text.pdf");
    for text_pages in [6, 7] {
        let mut doc = Document::with_version("1.5");
        let pages = doc.new_object_id();
        let font =
            doc.add_object(dictionary! {"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica"});
        let mut kids = vec![];
        for i in 0..12 {
            let bytes: &[u8] = if i < text_pages {
                b"BT /F1 10 Tf 10 10 Td (The lighthouse at sea) Tj ET"
            } else if i < 10 {
                b"0 0 100 100 re f"
            } else {
                b"q Q"
            };
            let contents = doc.add_object(Stream::new(dictionary! {}, bytes.to_vec()));
            let id = doc.add_object(dictionary! {
                "Type"=>"Page", "Parent"=>pages, "Contents"=>contents,
                "Resources"=>dictionary!{"Font"=>dictionary!{"F1"=>font}},
                "MediaBox"=>vec![0.into(),0.into(),200.into(),300.into()]
            });
            kids.push(Object::Reference(id));
        }
        doc.objects.insert(
            pages,
            Object::Dictionary(dictionary! {"Type"=>"Pages","Count"=>12,"Kids"=>kids}),
        );
        let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
        doc.trailer.set("Root", catalog);
        doc.save(&path).unwrap();
        let info = inspect_book(&path, Book, None).unwrap().1;
        assert_eq!(info.quality.searchable, text_pages == 7);
    }
}

#[tokio::test]
async fn keep_a_verified_lower_grade_when_two_better_predictions_fail() {
    let root = tempdir().unwrap();
    let clock = ManualClock::new();
    let store = common::store(root.path(), &clock).await;
    let work = store.add_work(&NewWork::new(Book, "Island")).await.unwrap();
    let intent = request(&store, &work.id, Span::BOOK).await;
    let folder = root.path().to_owned();
    let server = Server::start(&clock,move |r, i| {
        if r.path.ends_with("search") {
            return Reply::ok(json!((1..=4).map(|n|json!({"id":format!("copy{n}"),"name":"Island (Retail)","format_hint":"epub","token":format!("copy{n}")})).collect::<Vec<_>>()));
        }
        if i==1 {
            let data = r.json();
            let dir = folder.join("incoming/ready").join(data["job_id"].as_str().unwrap());
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("story.epub"), epub()).unwrap();
            return Reply::ok(json!({"ready_path":"story.epub"})).with("content-type","application/json");
        }
        Reply::ok("MZ invalid")
    }).await;
    let sources = Sources {
        providers: vec![(
            "example".into(),
            Provider::new(server.base.clone(), Secret::new(KEY)).unwrap(),
        )],
        ..Default::default()
    };
    let (worker, _) = Worker::start(store.clone(), root.path(), sources)
        .await
        .unwrap();
    let done = worker.run(intent).await.unwrap();
    assert_eq!(done.state, Imported);
    assert_eq!(server.seen().len(), 4);
    let edition = store.editions(&work.id).await.unwrap().remove(0);
    assert!(edition.owned_library_edition_id.is_none());
    assert_eq!(
        fs::read(
            fs::read_dir(root.path().join("library"))
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path()
        )
        .unwrap(),
        epub()
    );
}

#[tokio::test]
async fn a_single_verified_volume_is_copied_and_an_ambiguous_pack_is_refused() {
    let root = tempdir().unwrap();
    let store = common::store(root.path(), &ManualClock::new()).await;
    let work = store
        .add_work(&NewWork {
            latest_unit: Some(14.),
            ..NewWork::new(Webtoon, "Solo Leveling")
        })
        .await
        .unwrap();
    let unit = Span::one(UnitKind::Volume, 1.).unwrap();
    let wanted = store.wanted(&work.id, unit, Some("en")).await.unwrap();
    let client = Client::new("https://example.org/api".parse().unwrap(), Secret::new(KEY)).unwrap();
    let spool = root.path().join("spool");
    assert!(!wanted.standalone);
    let job = spool.join("Solo Leveling Vol 1-14");
    fs::create_dir_all(&job).unwrap();
    let check = async |id: &str| {
        let stage = Stage::new(root.path(), id).unwrap();
        let result = client
            .collect_for(&job, &spool, &stage, Some(&wanted))
            .await;
        (stage, result)
    };
    fs::write(job.join("Solo Leveling Vol. 02.cbz"), b"two").unwrap();
    fs::write(job.join("Solo Leveling Vol. 03.cbz"), b"three").unwrap();
    assert!(matches!(
        check("missing").await.1,
        Err(Error::AmbiguousPack)
    ));
    fs::write(job.join("Solo Leveling Vol. 01.cbz"), comic()).unwrap();
    let (stage, result) = check("exact").await;
    assert_eq!(fs::read(result.unwrap()).unwrap(), comic());
    assert_eq!(stage.verify(Webtoon, None).unwrap(), Ok(Format::Cbz));
    fs::write(job.join("Solo Leveling v01.cbz"), b"duplicate").unwrap();
    let (stage, result) = check("ambiguous").await;
    assert!(matches!(result, Err(Error::AmbiguousPack)));
    assert!(!stage.file().exists());
}

#[tokio::test]
async fn caps_and_rate_limits_are_local_to_each_indexer() {
    let root = tempdir().unwrap();
    let clock = ManualClock::new();
    let store = common::store(root.path(), &clock).await;
    let good = Server::start(&clock, |r, _| match r.param("t") {
        Some("caps") => Reply::ok(r#"<caps><category id="5000"/></caps>"#),
        _ => Reply::ok("<rss><channel/></rss>"),
    })
    .await;
    let books = Server::start(&clock, |r, _| match r.param("t") {
        Some("caps") => Reply::ok(
            r#"<caps><category id="7000"><subcat id="7020"/><subcat id="7030"/></category></caps>"#,
        ),
        _ => Reply::ok("<rss><channel/></rss>"),
    })
    .await;
    let busy = Server::start(&clock, |_, _| {
        Reply::status(429, "").with("retry-after", 600)
    })
    .await;
    let indexers = [&good, &books, &busy]
        .iter()
        .enumerate()
        .map(|(n, server)| {
            Indexer::paced(
                n.to_string(),
                server.base.clone(),
                Secret::new(KEY),
                clock.clone(),
                Limit::spaced(1, Duration::from_secs(1)),
            )
            .unwrap()
        })
        .collect();
    let (worker, _) = Worker::start(
        store.clone(),
        root.path(),
        Sources {
            indexers,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    for (family, name, span, expected) in [
        (Book, "Island", Span::BOOK, "7020,7000"),
        (
            Comic,
            "Harbour",
            Span::one(UnitKind::Issue, 1.).unwrap(),
            "7030,7000",
        ),
    ] {
        let work = store.add_work(&NewWork::new(family, name)).await.unwrap();
        let result = worker
            .run(request(&store, &work.id, span).await)
            .await
            .unwrap();
        assert_eq!(result.state, NeedsManual);
        assert_eq!(
            result.note.as_deref(),
            Some(readwan_acquire::rules::stages::CONFIGURATION)
        );
        assert_eq!(books.seen().last().unwrap().param("cat"), Some(expected));
        store
            .transition(&result.id, result.generation, &Move::to(Cancelled))
            .await
            .unwrap();
    }
    assert_eq!(
        good.seen()
            .iter()
            .filter(|r| r.param("t") == Some("caps"))
            .count(),
        1
    );
    assert!(good.seen().iter().all(|r| r.param("cat").is_none()));
    assert_eq!(busy.seen().len(), 1);
}

#[tokio::test]
async fn staged_book_metadata_distinguishes_subtitles_and_series_from_other_books() {
    use lopdf::{Document, Object, dictionary};
    for (format, title, author, expected) in [
        (
            Format::Epub,
            "Us Against You: A Novel",
            "Fredrik Backman",
            Imported,
        ),
        (
            Format::Epub,
            "Us Against You (Beartown #2)",
            "Backman, Fredrik",
            Imported,
        ),
        (
            Format::Pdf,
            "Us Against You: A Novel",
            "Fredrik Backman",
            Imported,
        ),
        (Format::Epub, "Beartown", "Fredrik Backman", NeedsManual),
        (
            Format::Epub,
            "Us Against You: A Novel",
            "Other Writer",
            NeedsManual,
        ),
        (
            Format::Pdf,
            "Us Against You (Beartown #2)",
            "Other Writer",
            NeedsManual,
        ),
        (
            Format::Epub,
            "Us Against You: Box Set",
            "Fredrik Backman",
            NeedsManual,
        ),
    ] {
        let root = tempdir().unwrap();
        let store = common::store(root.path(), &ManualClock::new()).await;
        let mut book = NewWork::new(Book, "Us Against You");
        book.creators = vec!["Fredrik Backman".into()];
        let work = store.add_work(&book).await.unwrap();
        let (worker, _) = Worker::start(store.clone(), root.path(), Sources::default())
            .await
            .unwrap();
        let mut intent = request(&store, &work.id, Span::BOOK).await;
        for state in [Searching, Queued, Downloading] {
            intent = store
                .transition(&intent.id, intent.generation, &Move::to(state))
                .await
                .unwrap();
        }
        let job = &store.jobs_of(&intent.id).await.unwrap()[0];
        let stage = Stage::new(root.path(), &job.id).unwrap();
        if format == Format::Epub {
            let metadata = format!(
                r#"<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                <dc:title>{title}</dc:title><dc:creator>{author}</dc:creator>
                <meta name="calibre:series" content="Beartown"/>
                <meta name="calibre:series_index" content="2"/>
            </metadata>"#
            );
            fs::write(stage.file(), epub_with_metadata(&metadata)).unwrap();
        } else {
            let mut doc = Document::load_mem(&pdf(false, b"0 0 100 300 re f")).unwrap();
            let info = doc.add_object(dictionary! {
                "Title" => Object::string_literal(title),
                "Author" => Object::string_literal(author),
            });
            doc.trailer.set("Info", info);
            doc.save(stage.file()).unwrap();
        }
        let (_, details) = inspect_book(&stage.file(), Book, Some(format)).unwrap();
        assert_eq!(details.title, title);
        assert_eq!(details.author.as_deref(), Some(author));
        assert_eq!(details.number, None);
        let result = worker.run(intent).await.unwrap();
        assert_eq!(result.state, expected, "{format:?}: {title} by {author}");
        let editions = store.editions(&work.id).await.unwrap();
        if expected == Imported {
            assert_eq!(editions.len(), 1);
            assert_eq!(editions[0].holds.span, Span::BOOK);
            assert_eq!(
                store
                    .file_details(&editions[0].id)
                    .await
                    .unwrap()
                    .unwrap()
                    .title,
                title
            );
        } else {
            assert_eq!(
                result.note.as_deref(),
                Some(readwan_acquire::rules::stages::IDENTITY)
            );
            assert!(editions.is_empty());
            assert!(
                root.path()
                    .join("incoming/quarantine")
                    .join(&job.id)
                    .join("download")
                    .exists()
            );
        }
    }
}

#[tokio::test]
async fn staged_single_files_and_selected_pack_members_must_match_embedded_identity() {
    for (series, writer, packed) in [("Another", "Ada", false), ("Harbour", "Other", true)] {
        let root = tempdir().unwrap();
        let store = common::store(root.path(), &ManualClock::new()).await;
        let mut book = NewWork::new(Manga, "Harbour");
        book.creators = vec!["Ada".into()];
        let work = store.add_work(&book).await.unwrap();
        let mut current = request(&store, &work.id, Span::one(UnitKind::Volume, 1.).unwrap()).await;
        for state in [Searching, Queued, Downloading] {
            current = store
                .transition(&current.id, current.generation, &Move::to(state))
                .await
                .unwrap();
        }
        let job = &store.jobs_of(&current.id).await.unwrap()[0];
        let stage = Stage::new(root.path(), &job.id).unwrap();
        let info = format!(
            "<ComicInfo><Series>{series}</Series><Writer>{writer}</Writer><Number>1</Number></ComicInfo>"
        );
        let bytes = zip(&[
            ("page.png", &png(64, 96)),
            ("ComicInfo.xml", info.as_bytes()),
        ]);
        let spool = root.path().join("spool");
        let folder = spool.join("Harbour");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("Harbour v01.cbz"), bytes).unwrap();
        if packed {
            fs::write(folder.join("Harbour v02.cbz"), comic()).unwrap();
        }
        let wanted = store.wanted(&work.id, current.span, None).await.unwrap();
        let client =
            Client::new("https://example.org/api".parse().unwrap(), Secret::new(KEY)).unwrap();
        client
            .collect_for(&folder, &spool, &stage, Some(&wanted))
            .await
            .unwrap();
        let (worker, _) = Worker::start(store.clone(), root.path(), Sources::default())
            .await
            .unwrap();
        let result = worker.run(current).await.unwrap();
        assert_eq!(result.state, NeedsManual);
        assert!(!stage.file().exists());
        assert!(
            root.path()
                .join("incoming/quarantine")
                .join(&job.id)
                .join("download")
                .exists()
        );
        assert!(store.held(&work.id).await.unwrap().is_empty());
        assert!(store.editions(&work.id).await.unwrap().is_empty());
    }
}

#[test]
fn declared_short_comics_are_complete_unless_pages_are_missing() {
    let root = tempdir().unwrap();
    let path = root.path().join("short.cbz");
    let page = png(32, 48);
    for n in [8, 48] {
        let names: Vec<_> = (1..=n).map(|n| format!("{n}.png")).collect();
        for expected in [n, n + 1] {
            let xml = format!("<ComicInfo><PageCount>{expected}</PageCount></ComicInfo>");
            let mut entries: Vec<_> = names
                .iter()
                .map(|s| (s.as_str(), page.as_slice()))
                .collect();
            entries.push(("ComicInfo.xml", xml.as_bytes()));
            fs::write(&path, zip(&entries)).unwrap();
            assert_eq!(inspect(&path, Comic, None).is_ok(), n == expected);
        }
    }
}

#[tokio::test]
async fn standalone_deliveries_refuse_collection_names_before_staging() {
    use readwan_acquire::rules::pack::{member_conflicts, select_pack_member};
    let root = tempdir().unwrap();
    let store = common::store(root.path(), &ManualClock::new()).await;
    let work = store.add_work(&NewWork::new(Book, "Island")).await.unwrap();
    let wanted = store
        .wanted(&work.id, Span::BOOK, Some("en"))
        .await
        .unwrap();
    let client = Client::new("https://example.org/api".parse().unwrap(), Secret::new(KEY)).unwrap();
    // This local directory is not evidence about the delivered book.
    let spool = root.path().join("Island Box Set");
    fs::create_dir_all(&spool).unwrap();
    for (i, name) in [
        "Island [01-03].epub",
        "Island (1-6).epub",
        "Island {Vol 1-3}.epub",
        "Island Box Set.epub",
        "Island 3-in-1.epub",
    ]
    .iter()
    .enumerate()
    {
        let file = spool.join(name);
        fs::write(&file, epub()).unwrap();
        let stage = Stage::new(root.path(), &format!("job{i}")).unwrap();
        assert!(matches!(
            client
                .collect_for(&file, &spool, &stage, Some(&wanted))
                .await,
            Err(Error::AmbiguousPack)
        ));
        assert!(!stage.file().exists());
        for ext in ["epub", "pdf", "zip"] {
            let path = format!("folder/{}.{}", name.trim_end_matches(".epub"), ext);
            assert!(member_conflicts(&wanted, &path));
            assert_eq!(select_pack_member(&wanted, &[&path, "notes.txt"]), None);
            assert_eq!(
                select_pack_member(&wanted, &[&path, "Island.epub"]),
                Some(1)
            );
        }
    }
    for (n, (path, valid)) in [
        ("Island [01-03]/book.epub", false),
        ("delivery/Island Box Set/files/Island.epub", false),
        ("Box Set/Island.epub", false),
        ("01-03/Island.epub", false),
        ("Island (Unabridged)/Island.epub", true),
        ("New Downloads/Island (Unabridged).epub", true),
    ]
    .iter()
    .enumerate()
    {
        let file = spool.join(path);
        let job = file.parent().unwrap();
        fs::create_dir_all(job).unwrap();
        fs::write(&file, epub()).unwrap();
        let stage = Stage::new(root.path(), &format!("folder{n}")).unwrap();
        let result = client.collect_for(job, &spool, &stage, Some(&wanted)).await;
        if *valid {
            assert_eq!(fs::read(result.unwrap()).unwrap(), epub());
        } else {
            assert!(matches!(result, Err(Error::AmbiguousPack)), "{path}");
            assert_eq!(fs::read_dir(stage.directory()).unwrap().count(), 0);
            assert_eq!(select_pack_member(&wanted, &[path, "other.epub"]), None);
        }
    }
    let stage = Stage::new(root.path(), "multi").unwrap();
    let job = spool.join("pack");
    fs::create_dir(&job).unwrap();
    fs::write(job.join("Island Box Set.epub"), b"wrong").unwrap();
    fs::write(job.join("Island (Unabridged).epub"), epub()).unwrap();
    let chosen = client
        .collect_for(&job, &spool, &stage, Some(&wanted))
        .await
        .unwrap();
    assert_eq!(fs::read(chosen).unwrap(), epub());
}

fn standalone(family: readwan_acquire::types::FormatFamily) -> (NewWork, Span, &'static str) {
    let (unit, ext) = if family == Book {
        (UnitKind::Book, "epub")
    } else {
        (UnitKind::Volume, "cbz")
    };
    let mut work = NewWork::new(family, "Island");
    work.status = readwan_acquire::types::WorkStatus::Completed;
    work.unit_kind = Some(unit);
    work.latest_unit = Some(1.);
    (work, Span::one(unit, 1.).unwrap(), ext)
}

#[tokio::test]
async fn completed_single_volumes_refuse_collections_at_the_spool_boundary() {
    let root = tempdir().unwrap();
    let store = common::store(root.path(), &ManualClock::new()).await;
    let client = Client::new("https://example.org/api".parse().unwrap(), Secret::new(KEY)).unwrap();
    for family in [Book, Manga, Webtoon, Comic] {
        let (model, span, ext) = standalone(family);
        let work = store.add_work(&model).await.unwrap();
        let wanted = store.wanted(&work.id, span, None).await.unwrap();
        assert!(wanted.standalone);
        let spool = root.path().join(family.as_str());
        let bytes = if family == Book { epub() } else { comic() };
        for (i, label) in [
            "Island",
            "Island (Unabridged)",
            "Island [01-03]",
            "Island (1-6)",
            "Island {Vol 1-3}",
            "Island Box Set",
            "Island 3-in-1",
            "Box Set/book",
            "Island Box Set/book",
        ]
        .iter()
        .enumerate()
        {
            let file = spool.join(format!("{label}.{ext}"));
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, &bytes).unwrap();
            let stage = Stage::new(root.path(), &format!("{}{i}", family.as_str())).unwrap();
            let result = client
                .collect_for(&file, &spool, &stage, Some(&wanted))
                .await;
            if i < 2 {
                assert_eq!(fs::read(result.unwrap()).unwrap(), bytes);
            } else {
                assert!(
                    matches!(result, Err(Error::AmbiguousPack)),
                    "{family:?}: {label}"
                );
                assert_eq!(fs::read_dir(stage.directory()).unwrap().count(), 0);
            }
        }
    }
}

#[tokio::test]
async fn recovered_jobs_reject_embedded_sets_and_old_multi_volume_coverage() {
    for (title, number, end, staged) in [
        ("Island Box Set", "1", 1., true),
        ("Island", "1-3", 1., true),
        ("Island", "1", 3., true),
        ("Island", "1", 3., false),
    ] {
        let root = tempdir().unwrap();
        let store = common::store(root.path(), &ManualClock::new()).await;
        let (model, span, _) = standalone(Manga);
        let work = store.add_work(&model).await.unwrap();
        let mut current = request(&store, &work.id, span).await;
        let reference = json!({"key":"copy", "ticket":"Direct",
            "coverage":{"span":{"kind":"volume","start":1.,"end":end},"contents":[]}})
        .to_string();
        for state in [Searching, Queued, Downloading, Verifying] {
            current = store
                .transition(
                    &current.id,
                    current.generation,
                    &Move::to(state).transfer(&reference),
                )
                .await
                .unwrap();
        }
        let job = &store.jobs_of(&current.id).await.unwrap()[0];
        let stage = Stage::new(root.path(), &job.id).unwrap();
        let info = format!(
            "<ComicInfo><Series>Island</Series><Title>{title}</Title><Number>{number}</Number></ComicInfo>"
        );
        if staged {
            fs::write(
                stage.file(),
                zip(&[
                    ("page.png", &png(64, 96)),
                    ("ComicInfo.xml", info.as_bytes()),
                ]),
            )
            .unwrap();
        }
        let (worker, recovery) = Worker::start(store.clone(), root.path(), Sources::default())
            .await
            .unwrap();
        assert_eq!(recovery.resumed, 1);
        let result = worker
            .run(store.intent(&current.id).await.unwrap())
            .await
            .unwrap();
        assert_eq!(result.state, NeedsManual, "{title}, {number}, {end}");
        assert_eq!(
            result.note.as_deref(),
            Some(readwan_acquire::rules::stages::IDENTITY),
            "{title}, {number}, {end}, staged={staged}"
        );
        assert!(!stage.file().exists());
        assert!(store.editions(&work.id).await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn signed_listing_and_delivery_must_both_match_before_staging() {
    let ready = [
        ("Island", "Island.epub", true),
        ("Island (Unabridged)", "Island.epub", true),
        ("Island", "Island (Unabridged).epub", true),
        ("Island [1-3]", "Island.epub", false),
        ("Island [01-03]", "Island.epub", false),
        ("Island (1-6)", "Island.epub", false),
        ("Island {Vol 1-3}", "Island.epub", false),
        ("Island Box Set", "Island.epub", false),
        ("Island 3-in-1", "Island.epub", false),
        ("Island", "Island [01-03].epub", false),
        ("Island", "Island (1-6).epub", false),
        ("Island", "Island {Vol 1-3}.epub", false),
        ("Island", "Island Box Set.epub", false),
        ("Island", "Island 3-in-1.epub", false),
        ("Island", "Island [01-03]/book.epub", false),
        ("Island", "Box Set/book.epub", false),
        ("Island", "Island Box Set/sub/Island.epub", false),
    ];
    let binary = [
        r#"attachment; filename="Island Box Set.epub""#,
        "attachment; filename=Island.3-in-1.epub",
        "attachment; filename=Island.epub; filename*=UTF-8''Island%20%5B01-03%5D.epub",
        "attachment; FILENAME*=utf-8'en'Island%20Box%20Set%2Fbook.epub",
        r#"attachment; other="x;y"; filename="Island; Box Set.epub""#,
    ];
    let cases = ready
        .into_iter()
        .map(|(o, m, a)| (o, m, a, false))
        .chain(binary.into_iter().map(|h| ("Island", h, false, true)));
    for (family, (offer, member, accept, stream)) in [Book, Manga, Webtoon, Comic]
        .into_iter()
        .flat_map(|family| cases.clone().map(move |case| (family, case)))
    {
        let root = tempdir().unwrap();
        let clock = ManualClock::new();
        let store = common::store(root.path(), &clock).await;
        let (model, span, ext) = standalone(family);
        let work = store.add_work(&model).await.unwrap();
        let intent = request(&store, &work.id, span).await;
        let member = member.replace(".epub", &format!(".{ext}"));
        let delivery = member.clone();
        let folder = root.path().to_owned();
        let server = Server::start(&clock, move |r, _| {
            let member = delivery.as_str();
            let payload = || if family == Book { epub() } else { comic() };
            if r.path.ends_with("search") {
                return Reply::ok(
                    json!([{"id":"copy","name":offer,"format_hint":ext,"token":"copy"}]),
                );
            }
            if stream {
                return Reply::ok("binary").with("content-disposition", member);
            }
            let dir = folder
                .join("incoming/ready")
                .join(r.json()["job_id"].as_str().unwrap());
            fs::create_dir_all(&dir).unwrap();
            // Another file in the same directory is not the selected delivery.
            fs::write(
                dir.join(if accept {
                    format!("Island Box Set.{ext}")
                } else {
                    format!("Island.{ext}")
                }),
                payload(),
            )
            .unwrap();
            fs::create_dir_all(dir.join(member).parent().unwrap()).unwrap();
            fs::write(dir.join(member), payload()).unwrap();
            Reply::ok(json!({"ready_path":member})).with("content-type", "application/json")
        })
        .await;
        let sources = Sources {
            providers: vec![(
                "example".into(),
                Provider::new(server.base.clone(), Secret::new(KEY)).unwrap(),
            )],
            ..Default::default()
        };
        let (worker, _) = Worker::start(store.clone(), root.path(), sources)
            .await
            .unwrap();
        let done = worker.run(intent).await.unwrap();
        let pool = sqlx::SqlitePool::connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(root.path().join("acquire.db"))
                .read_only(true),
        )
        .await
        .unwrap();
        let pending: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM pending_publications")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            done.state,
            if accept { Imported } else { NeedsManual },
            "{offer}: {member}"
        );
        assert_eq!(pending, i64::from(accept), "{offer}: {member}");
        assert_eq!(
            server.seen().len(),
            if accept || offer == "Island" { 2 } else { 1 }
        );
        if !accept {
            if offer == "Island" {
                assert_eq!(
                    done.note.as_deref(),
                    Some(readwan_acquire::rules::stages::PACK),
                    "{member}"
                );
            }
            for job in store.jobs_of(&done.id).await.unwrap() {
                let stage = Stage::new(root.path(), &job.id).unwrap();
                assert_eq!(fs::read_dir(stage.directory()).unwrap().count(), 0);
            }
        }
    }
}

#[tokio::test]
async fn range_shares_one_remote_job_and_verifies_each_member() {
    let root = tempdir().unwrap();
    let clock = ManualClock::new();
    let store = common::store(root.path(), &clock).await;
    let work = store
        .add_work(&NewWork {
            latest_unit: Some(3.),
            unit_kind: Some(UnitKind::Volume),
            ..NewWork::new(Manga, "Tide")
        })
        .await
        .unwrap();
    let spool = root.path().join("spool");
    let dir = spool.join("Tide Vol 1-3");
    fs::create_dir_all(&dir).unwrap();
    for (name, bytes) in [
        ("v01.cbz", comic()),
        ("v02.cbz", b"MZ invalid".to_vec()),
        ("v03.cbz", comic()),
    ] {
        fs::write(dir.join(name), bytes).unwrap();
    }
    let server=Server::start(&clock,move|r,_|match r.param("mode"){
        None if r.param("t")==Some("caps")=>Reply::ok("<caps/>"),
        None=>Reply::ok("<rss><channel><item><title>Tide v01-03</title><guid>pack</guid><category>7030</category><link>https://example.test/file</link></item></channel></rss>"),
        Some("queue")=>Reply::ok(json!({"queue":{"diskspace1":"200","slots":[]}})),
        Some("addurl")=>Reply::ok(json!({"status":true,"nzo_ids":["one"]})),
        Some("history")=>Reply::ok(json!({"history":{"slots":[{"nzo_id":"one","status":"Completed","storage":dir}]}})),
        _=>Reply::status(400,""),
    }).await;
    let sources = Sources {
        indexers: vec![
            Indexer::paced(
                "test".into(),
                server.base.clone(),
                Secret::new(KEY),
                clock.clone(),
                Limit::spaced(100, Duration::from_secs(1)),
            )
            .unwrap(),
        ],
        sab: Some((
            Client::new(server.base.clone(), Secret::new(KEY)).unwrap(),
            spool,
        )),
        ..Default::default()
    };
    let (worker, _) = Worker::start(store.clone(), root.path(), sources)
        .await
        .unwrap();
    let mut intents = vec![];
    for n in 1..=3 {
        let Admission::Created(i) = store
            .request(&NewIntent {
                work_id: &work.id,
                account_id: "reader",
                span: Span::one(UnitKind::Volume, n.into()).unwrap(),
                follow_id: None,
                approved: true,
                cap: None,
            })
            .await
            .unwrap()
        else {
            panic!()
        };
        intents.push(i);
    }
    for i in intents {
        let out = worker.run(i).await.unwrap();
        let jobs = store.jobs_of(&out.id).await.unwrap();
        if out.span.start() == 2. {
            assert_ne!(out.state, Imported);
            continue;
        }
        assert_eq!(out.state, Imported, "{jobs:?}");
        let saved: serde_json::Value =
            serde_json::from_str(jobs[0].transfer_ref.as_deref().unwrap()).unwrap();
        assert_eq!(saved["categories"], json!([7030]));
        assert_eq!(saved["coverage"]["span"], json!(out.span));
    }
    assert_eq!(
        server
            .seen()
            .iter()
            .filter(|r| r.param("mode") == Some("addurl"))
            .count(),
        1
    );
}

#[tokio::test]
async fn resolved_identity_survives_the_snapshot_and_reaches_verification() {
    use readwan_acquire::{
        clock::BoxFuture,
        selector::{CandidateSelector, Scope},
    };
    struct Connected;
    impl CandidateSelector for Connected {
        fn scope<'a>(&'a self, account: &'a str) -> BoxFuture<'a, Option<Scope>> {
            assert_eq!(account, "reader");
            Box::pin(async {
                Some(Scope {
                    revision: "1".into(),
                    model: "test".into(),
                })
            })
        }
        fn pick<'a>(
            &'a self,
            _: &'a str,
            _: &'a Scope,
            input: serde_json::Value,
        ) -> BoxFuture<'a, Option<String>> {
            assert_eq!(input["candidates"].as_array().unwrap().len(), 1);
            assert!(!input.to_string().contains("opaque"));
            Box::pin(async { Some(r#"{"pick":"c01"}"#.into()) })
        }
    }
    let root = tempdir().unwrap();
    let clock = ManualClock::new();
    let store = common::store(root.path(), &clock).await;
    let work = store
        .add_work(&NewWork {
            latest_unit: Some(3.),
            ..NewWork::new(Manga, "Tide")
        })
        .await
        .unwrap();
    let intent = request(&store, &work.id, Span::one(UnitKind::Volume, 1.).unwrap()).await;
    let folder = root.path().to_owned();
    let server=Server::start(&clock,move|r,_|{
        if r.path.ends_with("search"){
            return Reply::ok(json!([
                {"id":"one","name":"Juniper House - Tide v01","format_hint":"cbz","quality_hints":[],"token":"opaque"},
                {"id":"two","name":"Tide v01.mkv","format_hint":"cbz","quality_hints":[],"token":"bad"}
            ]));
        }
        assert_eq!(r.json()["token"],"opaque");
        let req=r.json();
        let dir=folder.join("incoming/ready").join(req["job_id"].as_str().unwrap());
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("Juniper House - Tide v01.cbz"),comic()).unwrap();
        Reply::ok(json!({"ready_path":"Juniper House - Tide v01.cbz"})).with("content-type","application/json")
    }).await;
    let (mut worker, _) = Worker::start(
        store.clone(),
        root.path(),
        Sources {
            providers: vec![(
                "example".into(),
                Provider::new(server.base.clone(), Secret::new(KEY)).unwrap(),
            )],
            ..Default::default()
        },
    )
    .await
    .unwrap();
    worker.set_selector(Box::new(Connected));
    let out = worker.run(intent).await.unwrap();
    assert_eq!(
        out.state,
        Imported,
        "{:?}",
        store.jobs_of(&out.id).await.unwrap()
    );
    let db = sqlx::SqlitePool::connect(root.path().join("acquire.db").to_str().unwrap())
        .await
        .unwrap();
    let count:i64=sqlx::query_scalar("SELECT count(*) FROM candidate_snapshots WHERE json_extract(snapshot,'$.current') AND json_extract(snapshot,'$.identityResolved')").fetch_one(&db).await.unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
async fn misleading_feed_containers_never_reach_the_selector_or_downloader() {
    use readwan_acquire::{
        clock::BoxFuture,
        selector::{CandidateSelector, Scope},
    };
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    struct CountingSelector(Arc<AtomicUsize>);
    impl CandidateSelector for CountingSelector {
        fn scope<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Option<Scope>> {
            Box::pin(async {
                Some(Scope {
                    revision: "1".into(),
                    model: "test".into(),
                })
            })
        }
        fn pick<'a>(
            &'a self,
            _: &'a str,
            _: &'a Scope,
            _: serde_json::Value,
        ) -> BoxFuture<'a, Option<String>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Some(r#"{"pick":"c01"}"#.into()) })
        }
    }

    let mut cases = vec![
        ("Tide", Manga, None),
        ("Batman", Comic, None),
        ("Breakwater", Webtoon, None),
        ("Tide", Manga, Some("Tide v01.cbz".to_owned())),
        ("Tide", Manga, Some("Tide v01".to_owned())),
        ("Tide", Manga, Some("Tide v01 - Born to Run.cbz".to_owned())),
        (
            "Tide",
            Manga,
            Some("Juniper House - Tide v01.cbz".to_owned()),
        ),
        ("Tide", Book, Some("Tide.epub".to_owned())),
    ];
    for title in [
        "The Bell Jar",
        "Born to Run",
        "The Bat",
        "The Fifth Wave",
        "Dune",
        "Jar",
        "Bat",
    ] {
        cases.push((title, Book, None));
        if title.contains(' ') {
            cases.push((
                title,
                Book,
                Some(format!("{}.epub", title.replace(' ', "."))),
            ));
            cases.push((title, Book, Some(title.to_owned())));
        }
        cases.push((title, Book, Some(format!("{title}.epub"))));
    }
    for (title, family, offer) in cases {
        let book = family == Book;
        let control = offer.as_deref();
        let root = tempdir().unwrap();
        let clock = ManualClock::new();
        let store = common::store(root.path(), &clock).await;
        let work = store.add_work(&NewWork::new(family, title)).await.unwrap();
        let span = match family {
            Book => Span::BOOK,
            Comic => Span::one(UnitKind::Issue, 1.).unwrap(),
            Manga | Webtoon => Span::one(UnitKind::Volume, 1.).unwrap(),
        };
        let intent = request(&store, &work.id, span).await;
        let spool = root.path().join("spool");
        let job = spool.join("job");
        fs::create_dir_all(&job).unwrap();
        if book {
            fs::write(job.join(format!("{title}.epub")), epub()).unwrap();
        } else {
            fs::write(job.join("Tide v01.cbz"), comic()).unwrap();
        }
        let mut items = Vec::new();
        let mut add = |name: &str, category: &str| {
            let id = items.len();
            items.push(format!("<item><guid>item-{id}</guid><title>{name}</title>{category}<link>https://example.test/{id}</link></item>"));
        };
        for category in ["", "<category>7020</category>"] {
            for ext in [
                "WebM", "M4A", "ogg", "wAv", "Opus", "flac", "mpeg", "flv", "MKV", "mp4", "mp3",
                "m4b", "par2", "exe",
            ] {
                add(&format!("Tide v01.{ext}"), category);
                add(&format!("Juniper House - Tide v01 [{ext}].cbz"), category);
            }
        }
        if book {
            for suffix in [
                ".jar (2020).epub",
                ".bat [Retail].epub",
                ".jar (1963).epub",
                ".jar.epub",
                ".bat.epub",
                ".wav.epub",
                ".bat.cbz",
                ".jar",
                ".bat",
                ".wav",
                " [JAR].epub",
                " (WAV).epub",
                ".jar.rar",
                ".jar.zip",
                ".exe.zip",
                ".wav.zip",
            ] {
                add(&format!("{title}{suffix}"), "<category>7020</category>");
            }
            if title.contains(' ') {
                let dotted = title.replace(' ', ".");
                for suffix in [".jar.epub", ".jar"] {
                    add(&format!("{dotted}{suffix}"), "<category>7020</category>");
                }
            }
        } else {
            for name in [
                "Tide.v01.2020.Digital.JAR-GROUP.cbz",
                "Batman.2016.001.Digital.BAT-Empire.cbz",
                "Tide v01 - Prologue.bat (2020).cbz",
                "Tide TPB 1 BAT.cbz",
                "Batman (2016) 001.jar.cbz",
                "Batman (2016) 001.bat.cbz",
                "Batman (2016) 001.wav.cbz",
                "Batman (2016) 001 BAT.cbz",
                "Batman (2016) 001 WAV.cbz",
                "Tide v01 2020.jar.cbz",
                "Tide v01 (2020) JAR.cbz",
                "Tide v01 (2020) WAV.cbz",
                "Tide v01 Digital.bat.cbz",
                "Tide v01 Digital.jar.cbz",
                "Tide v01 Digital BAT.cbz",
                "Breakwater v01 (2020).wav.epub",
            ] {
                add(name, "<category>7030</category>");
            }
        }
        if let Some(name) = control {
            add(name, "<category>7020</category>");
        }
        let count = items.len();
        let feed = format!("<rss><channel>{}</channel></rss>", items.concat());
        let server = Server::start(&clock, move |r, _| match r.param("mode") {
            None if r.param("t") == Some("caps") => Reply::ok("<caps/>"),
            None => Reply::ok(feed.clone()),
            Some("queue") => Reply::ok(json!({"queue":{"diskspace1":"200","slots":[]}})),
            Some("addurl") => Reply::ok(json!({"status":true,"nzo_ids":["one"]})),
            Some("history") => Reply::ok(
                json!({"history":{"slots":[{"nzo_id":"one","status":"Completed","storage":job}]}}),
            ),
            _ => Reply::status(400, ""),
        })
        .await;
        let sources = Sources {
            indexers: vec![
                Indexer::paced(
                    "test".into(),
                    server.base.clone(),
                    Secret::new(KEY),
                    clock,
                    Limit::spaced(100, Duration::from_secs(1)),
                )
                .unwrap(),
            ],
            sab: Some((
                Client::new(server.base.clone(), Secret::new(KEY)).unwrap(),
                spool,
            )),
            ..Default::default()
        };
        let (mut worker, _) = Worker::start(store.clone(), root.path(), sources)
            .await
            .unwrap();
        let picks = Arc::new(AtomicUsize::new(0));
        worker.set_selector(Box::new(CountingSelector(picks.clone())));
        let out = worker.run(intent).await.unwrap();
        assert_eq!(
            picks.load(Ordering::SeqCst),
            usize::from(control == Some("Juniper House - Tide v01.cbz")),
            "{control:?}"
        );
        let seen = server.seen();
        let calls: Vec<_> = seen.iter().filter(|r| r.param("mode").is_some()).collect();
        if control.is_none() {
            assert!(calls.is_empty(), "{title}");
            assert_eq!(out.state, NeedsManual, "{title}");
            let db = sqlx::SqlitePool::connect(root.path().join("acquire.db").to_str().unwrap())
                .await
                .unwrap();
            let rejected: i64 = sqlx::query_scalar("SELECT count(*) FROM candidate_snapshots WHERE json_extract(snapshot,'$.eligible')=0").fetch_one(&db).await.unwrap();
            assert_eq!(rejected, count as i64);
        } else {
            let urls: Vec<_> = calls
                .iter()
                .filter(|r| r.param("mode") == Some("addurl"))
                .map(|r| r.param("name").unwrap())
                .collect();
            assert_eq!(urls, [format!("https://example.test/{}", count - 1)]);
            assert_eq!(out.state, Imported, "{control:?}");
        }
    }
}
