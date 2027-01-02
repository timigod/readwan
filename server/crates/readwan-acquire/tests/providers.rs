//! Each provider against a server that answers the way the real one does.

mod common;

use std::{sync::Arc, time::Duration};

use common::{DAY, ManualClock, Reply, Seen, Server, store};
use readwan_acquire::{
    Clock, SystemClock,
    db::FollowSettings,
    metadata::{
        Limit, MetadataError, MetadataProvider, MetadataRouter, Pacer, SearchQuery, Secret,
        WorkDetails, WorkRecord, comic_vine::ComicVine, gcd::Gcd, hardcover::Hardcover,
        mangaupdates::MangaUpdates, metron::Metron, open_library::OpenLibrary,
    },
    types::*,
};
use serde_json::{Value, json};
use tempfile::TempDir;

const TOKEN: &str = "s3cret-t0ken";

fn make(provider: Provider, server: &Server) -> Box<dyn MetadataProvider> {
    let (to, secret) = (server.connection(), Secret::new(TOKEN));
    match provider {
        Provider::AppleBooks => {
            Box::new(readwan_acquire::metadata::apple_books::AppleBooks::at(to).unwrap())
        }
        Provider::MangaDex => {
            Box::new(readwan_acquire::metadata::mangadex::MangaDex::at(to).unwrap())
        }
        Provider::OpenLibrary => Box::new(OpenLibrary::at(to).unwrap()),
        Provider::Hardcover => Box::new(Hardcover::at(to, &secret).unwrap()),
        Provider::AniList => Box::new(readwan_acquire::metadata::anilist::AniList::at(to).unwrap()),
        Provider::MangaUpdates => Box::new(MangaUpdates::at(to).unwrap()),
        Provider::Metron => Box::new(Metron::at(to, &secret).unwrap()),
        Provider::Gcd => Box::new(Gcd::at(to).unwrap()),
        Provider::ComicVine => Box::new(ComicVine::at(to, secret).unwrap()),
    }
}

fn query(family: FormatFamily, text: &str) -> SearchQuery {
    SearchQuery {
        categories: Default::default(),
        language: Some("en".into()),
        family,
        text: text.into(),
        year: None,
        limit: 10,
    }
}

/// A search each provider can be asked.
fn any_query(provider: &dyn MetadataProvider) -> SearchQuery {
    query(provider.families()[0], "Saga")
}

/// What each provider sends when it knows nothing.
fn nothing(provider: Provider) -> Value {
    match provider {
        Provider::AppleBooks => json!({"results":[]}),
        Provider::MangaDex => json!({"result":"ok","data":[],"total":0}),
        Provider::OpenLibrary => json!({ "docs": [] }),
        Provider::Hardcover => json!({ "data": { "search": { "results": { "hits": [] } } } }),
        Provider::AniList => json!({"data":{"Page":{"media":[]}}}),
        Provider::MangaUpdates => json!({ "results": [] }),
        Provider::Metron => json!({ "count": 0, "next": null, "results": [] }),
        Provider::Gcd => json!({"results":[]}),
        Provider::ComicVine => json!({ "status_code": 1, "error": "OK", "results": [] }),
    }
}

fn is_credited(details: &WorkDetails, site: &str) {
    assert!(
        details.work.attribution_url.starts_with(site),
        "{}",
        details.work.attribution_url
    );
    for edition in &details.editions {
        assert!(
            edition.attribution_url.starts_with(site),
            "{}",
            edition.attribution_url
        );
    }
}

fn dune_doc() -> Value {
    json!({
        "key": "/works/OL893414W", "title": "Dune", "author_name": ["Frank Herbert"],
        "first_publish_year": 1965, "cover_i": 11481354, "language": ["eng"]
    })
}

fn open_library(seen: &Seen) -> Reply {
    match seen.path.as_str() {
        "/base/search.json" => Reply::ok(
            json!({ "numFound": 2, "docs": [dune_doc(), { "key": "/works/../x", "title": "Odd" }] }),
        ),
        "/base/works/OL1W.json" => Reply::ok(
            json!({ "key": "/works/OL1W", "location": "/works/OL893414W", "type": { "key": "/type/redirect" } }),
        ),
        "/base/works/OL2W.json" => {
            Reply::ok(json!({ "key": "/works/OL2W", "type": { "key": "/type/delete" } }))
        }
        "/base/works/OL3W.json" => Reply::ok(
            json!({ "key": "/works/OL3W", "location": "/works/OL3W", "type": { "key": "/type/redirect" } }),
        ),
        "/base/works/OL893414W.json" => Reply::ok(json!({
            "key": "/works/OL893414W", "title": "Dune", "type": { "key": "/type/work" },
            "description": { "type": "/type/text", "value": "Set on the desert planet Arrakis." }
        })),
        "/base/works/OL893414W/editions.json" => Reply::ok(json!({ "size": 500, "entries": [
            {
                "key": "/books/OL7525895M", "title": "Dune", "isbn_10": ["0441172717"], "isbn_13": ["9780441172719"],
                "publishers": ["Ace"], "publish_date": "September 1, 1990", "languages": [{ "key": "/languages/eng" }]
            },
            { "key": "/books/OL2M", "publish_date": "19??", "languages": [{ "key": "/languages/heb" }] }
        ] })),
        path => Reply::status(
            404,
            format!("{{\"error\":\"notfound\",\"key\":\"{path}\"}}"),
        ),
    }
}

#[tokio::test]
async fn open_library_finds_books() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| open_library(seen)).await;
    let provider = make(Provider::OpenLibrary, &server);
    let works = provider
        .search(&query(FormatFamily::Book, "dune & messiah"))
        .await
        .unwrap();
    assert_eq!(works.len(), 1, "a key that is not a work is passed over");
    let WorkRecord {
        external_id,
        title,
        creators,
        first_year,
        cover_url,
        ..
    } = &works[0];
    assert_eq!(
        (external_id.as_str(), title.as_str(), *first_year),
        ("OL893414W", "Dune", Some(1965))
    );
    assert_eq!(creators, &["Frank Herbert"]);
    assert_eq!(
        cover_url.as_deref(),
        Some("https://covers.openlibrary.org/b/id/11481354-L.jpg")
    );

    let seen = &server.seen()[0];
    assert_eq!(
        (seen.param("q"), seen.param("limit")),
        (Some("dune & messiah"), Some("10"))
    );
    let agent = format!(
        "Readwan/{} (+https://readwan.org)",
        env!("CARGO_PKG_VERSION")
    );
    assert_eq!(seen.header("user-agent"), Some(agent.as_str()));

    // A merged work is followed to the one it became.
    let details = provider.fetch("OL1W").await.unwrap();
    assert!(
        !details.partial,
        "a capped edition list loaded successfully"
    );
    assert_eq!(details.work.external_id, "OL893414W");
    assert_eq!(
        details.work.attribution_url,
        "https://openlibrary.org/works/OL893414W"
    );
    assert_eq!(
        details.work.description.as_deref(),
        Some("Set on the desert planet Arrakis.")
    );
    let [first, second] = &details.editions[..] else {
        panic!("two editions")
    };
    assert_eq!(
        (first.isbn.as_deref(), first.language.as_deref()),
        (Some("9780441172719"), Some("en"))
    );
    assert_eq!(
        (first.publisher.as_deref(), first.release_date.as_deref()),
        (Some("Ace"), Some("1990"))
    );
    assert_eq!(
        (second.language.as_deref(), &second.release_date),
        (Some("heb"), &None)
    );
    is_credited(&details, "https://openlibrary.org/");

    let missing = Err(MetadataError::NotFound(Provider::OpenLibrary));
    for id in [
        "OL2W",
        "OL3W",
        "OL404W",
        "../admin",
        "OL893414W/../../x",
        "",
    ] {
        assert_eq!(provider.fetch(id).await, missing, "{id}");
    }
    assert!(
        server
            .seen()
            .iter()
            .all(|seen| !seen.path.contains("admin") && !seen.path.contains('x'))
    );
}

fn hardcover_book() -> Value {
    json!({
        "id": 312460, "slug": "dune", "title": "Dune", "subtitle": "Deluxe", "description": " Arrakis. ", "release_year": 1965,
        "users_count": 42,
        "image": { "url": "https://assets.hardcover.app/dune.jpg" }
    })
}

#[tokio::test]
async fn hardcover_finds_books_and_leaves_audio_out() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| {
        if seen.json()["query"].as_str().unwrap().contains("search(") {
            let mut found = hardcover_book();
            found["id"] = json!("312460");
            found["author_names"] = json!(["Frank Herbert"]);
            return Reply::ok(json!({ "data": { "search": { "results": { "found": 1, "hits": [{ "document": found }] } } } }));
        }
        assert!(seen.json()["query"].as_str().unwrap().contains("release_year users_count"));
        let mut book = hardcover_book();
        book["contributions"] = json!([{ "author": { "name": "Frank Herbert" } }]);
        book["editions"] = json!([
            {
                "title": "Dune", "isbn_13": "9780441172719", "isbn_10": "0441172717", "release_date": "1990-09-01",
                "reading_format_id": 1, "publisher": { "name": "Ace" }, "language": { "code2": "en" }
            },
            { "title": "Dune", "isbn_13": null, "isbn_10": null, "reading_format_id": 2, "publisher": null, "language": null }
        ]);
        let found = seen.json()["variables"]["id"] == 312460;
        Reply::ok(json!({ "data": { "books": if found { vec![book] } else { vec![] } } }))
    })
    .await;
    // Pasted the way their settings page shows it.
    let provider = Hardcover::at(
        server.connection(),
        &Secret::new(format!(" Bearer {TOKEN}\n")),
    )
    .unwrap();
    let works = provider
        .search(&query(FormatFamily::Book, "dune"))
        .await
        .unwrap();
    assert_eq!(
        (works[0].external_id.as_str(), &works[0].creators[..]),
        ("312460", &["Frank Herbert".to_owned()][..])
    );
    assert_eq!(works[0].evidence.popularity, 42);
    assert_eq!(works[0].aliases, ["Dune: Deluxe"]);
    let details = provider.fetch("312460").await.unwrap();
    assert_eq!(details.work.description.as_deref(), Some("Arrakis."));
    assert_eq!(details.work.creators, ["Frank Herbert"]);
    assert_eq!(details.editions.len(), 1);
    assert_eq!(details.editions[0].isbn.as_deref(), Some("9780441172719"));
    assert_eq!(details.work.evidence.popularity, 42);
    assert_eq!(details.work.evidence.isbns, ["9780441172719", "0441172717"]);
    is_credited(&details, "https://hardcover.app/books/dune");
    assert_eq!(
        provider.fetch("7").await,
        Err(MetadataError::NotFound(Provider::Hardcover))
    );
    assert_eq!(
        provider.fetch("7) { id } }").await,
        Err(MetadataError::NotFound(Provider::Hardcover))
    );
    let seen = server.seen();
    assert_eq!(seen.len(), 3);
    for request in seen {
        assert_eq!(
            (request.method.as_str(), request.path.as_str()),
            ("POST", "/base/graphql")
        );
        assert_eq!(request.header("authorization"), Some("Bearer s3cret-t0ken"));
        assert_eq!(request.header("content-type"), Some("application/json"));
    }
}

#[tokio::test]
async fn hardcover_errors_do_not_repeat_the_question() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| {
        Reply::ok(json!({ "errors": [{ "message": seen.header("authorization") }] }))
    })
    .await;
    let provider = make(Provider::Hardcover, &server);
    let error = provider.fetch("1").await.unwrap_err();
    assert_eq!(error, MetadataError::Malformed(Provider::Hardcover));
    assert_eq!(error.to_string(), "hardcover sent something unreadable");
}

fn mangaupdates(seen: &Seen) -> Reply {
    let berserk = json!({
        "series_id": 51239621230_u64, "title": "Berserk", "url": "https://www.mangaupdates.com/series/njeqwry/berserk",
        "description": "Guts.", "image": { "url": { "original": "https://cdn.mangaupdates.com/b.jpg" } },
        "type": "Manga", "year": "1989"
    });
    if seen.path.ends_with("/search") {
        let other = |id: u64, title: &str, kind: &str| json!({ "record": { "series_id": id, "title": title, "type": kind } });
        return Reply::ok(json!({ "total_hits": 3, "results": [
            { "record": berserk }, other(2, "Berserk of Gluttony", "Novel"), other(3, "Tower of God", "Manhwa")
        ] }));
    }
    let mut full = berserk;
    full["associated"] = json!([{ "title": "\u{30d9}\u{30eb}\u{30bb}\u{30eb}\u{30af}" }]);
    full["status"] = json!("43 Volumes (Ongoing)\n\nNow by Studio Gaga");
    full["latest_chapter"] = json!(380);
    full["authors"] = json!([{ "name": "MIURA Kentaro", "type": "Author" }, { "name": "MIURA Kentaro", "type": "Artist" }]);
    full["publishers"] = json!([
        { "publisher_name": "Hakusensha", "type": "Original" }, { "publisher_name": "Dark Horse", "type": "English" }
    ]);
    match seen.path.as_str() {
        "/base/series/51239621230" => Reply::ok(full),
        "/base/series/3" => Reply::ok(json!({
            "series_id": 3, "title": "Tower of God", "type": "Manhwa", "status": "3 Seasons (Hiatus)", "latest_chapter": 550
        })),
        _ => Reply::status(404, "{}"),
    }
}

#[tokio::test]
async fn mangaupdates_finds_manga_and_webtoons_apart() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| mangaupdates(seen)).await;
    let provider = make(Provider::MangaUpdates, &server);
    let titles = async |family, limit| {
        let works = provider
            .search(&SearchQuery {
                limit,
                ..query(family, "berserk")
            })
            .await
            .unwrap();
        works.into_iter().map(|work| work.title).collect::<Vec<_>>()
    };
    assert_eq!(titles(FormatFamily::Manga, 1).await, ["Berserk"]);
    assert_eq!(titles(FormatFamily::Webtoon, 10).await, ["Tower of God"]);
    assert_eq!(
        server.seen()[0].json(),
        json!({ "search": "berserk", "perpage": 5 })
    );
    let manga = provider.fetch("51239621230").await.unwrap();
    assert_eq!(
        (manga.work.latest_unit, manga.work.status),
        (Some(43.0), WorkStatus::Ongoing)
    );
    assert_eq!(
        (manga.work.first_year, manga.work.publisher.as_deref()),
        (Some(1989), Some("Dark Horse"))
    );
    assert_eq!(manga.work.creators, ["MIURA Kentaro"]);
    assert_eq!(manga.work.aliases.len(), 1);
    is_credited(
        &manga,
        "https://www.mangaupdates.com/series/njeqwry/berserk",
    );
    let webtoon = provider.fetch("3").await.unwrap();
    assert_eq!(
        (webtoon.work.latest_unit, webtoon.work.status),
        (Some(550.0), WorkStatus::Hiatus)
    );
    assert_eq!(
        webtoon.work.attribution_url,
        "https://www.mangaupdates.com/series/3"
    );
}

fn metron(seen: &Seen) -> Reply {
    match (seen.path.as_str(), seen.param("page")) {
        ("/base/series/", _) => Reply::ok(json!({ "count": 1, "next": null, "results": [{
            "id": 8143, "series": "Batman (2016)", "year_began": 2016, "volume": 3, "issue_count": 163,
            "publisher": { "id": 2, "name": "DC Comics" }, "series_type": { "id": 13, "name": "Single Issue" }
        }] })),
        ("/base/series/8143/", _) => Reply::ok(json!({
            "id": 8143, "name": "Batman", "alt_names": ["The Batman"], "language": "en", "volume": 3,
            "series_type": { "id": 13, "name": "Single Issue" }, "status": "Completed",
            "publisher": { "id": 2, "name": "DC Comics" }, "year_began": 2016, "desc": "Rebirth.", "issue_count": 163,
            "resource_url": "https://metron.cloud/series/batman-2016/",
            "attribution": [{ "source": "Grand Comics Database", "url": "https://www.comics.org/series/1/" }]
        })),
        ("/base/series/8143/issue_list/", Some("1")) => Reply::ok(
            json!({ "next": "https://metron.cloud/x?page=2", "results": [
            {
                "id": 1, "number": "1", "issue": "Batman (2016) #1", "cover_date": "2016-08-01", "store_date": "2016-06-15",
                "image": "https://static.metron.cloud/1.jpg"
            },
            { "id": 2, "number": "1.MU", "issue": "Batman (2016) #1.MU", "cover_date": "2017-01-01" }
        ] }),
        ),
        ("/base/series/8143/issue_list/", Some("2")) => {
            Reply::ok(json!({ "next": null, "results": [
            { "id": 3, "number": "163", "issue": "Batman (2016) #163", "cover_date": "2025-09-01", "store_date": null }
        ] }))
        }
        ("/base/series/9/", _) => Reply::ok(json!({
            "id": 9, "name": "Saga", "series_type": { "name": "Trade Paperback" }, "status": "Ongoing", "year_began": 2012
        })),
        ("/base/series/9/issue_list/", _) => {
            Reply::ok(json!({ "next": null, "results": [{ "id": 90, "number": "2" }] }))
        }
        _ => Reply::status(404, "{}"),
    }
}

#[tokio::test]
async fn metron_finds_comics_run_by_run() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| metron(seen)).await;
    let provider = make(Provider::Metron, &server);
    let asked = SearchQuery {
        year: Some(2016),
        ..query(FormatFamily::Comic, "batman")
    };
    let works = provider.search(&asked).await.unwrap();
    assert_eq!(
        (
            works[0].title.as_str(),
            works[0].first_year,
            works[0].series_volume
        ),
        ("Batman", Some(2016), Some(3))
    );
    let seen = &server.seen()[0];
    assert_eq!(
        (seen.param("q"), seen.param("year_began")),
        (Some("batman"), Some("2016"))
    );
    assert_eq!(seen.header("authorization"), Some("Bearer s3cret-t0ken"));

    assert_eq!(works[0].unit_kind, Some(UnitKind::Issue));
    let batman = provider.fetch("8143").await.unwrap();
    assert_eq!(batman.work.unit_kind, Some(UnitKind::Issue));
    assert_eq!(
        (batman.work.latest_unit, batman.work.status),
        (None, WorkStatus::Completed)
    );
    assert!(batman.partial);
    assert_eq!(batman.observed_latest(), Some(163.0));
    assert_eq!(
        batman.work.cover_url.as_deref(),
        Some("https://static.metron.cloud/1.jpg")
    );
    assert_eq!(batman.work.credits[0].name, "Grand Comics Database");
    assert_eq!(
        batman.work.attribution_url,
        "https://metron.cloud/series/batman-2016/"
    );
    let issues: Vec<_> = batman
        .editions
        .iter()
        .map(|e| (e.kind, e.span.start(), e.release_date.as_deref()))
        .collect();
    let single = EditionKind::Issue;
    assert_eq!(
        issues,
        [
            (single, 1.0, Some("2016-06-15")),
            (single, 163.0, Some("2025-09-01"))
        ]
    );
    is_credited(&batman, "https://metron.cloud/");

    let books = provider.fetch("9").await.unwrap();
    assert_eq!(books.work.unit_kind, Some(UnitKind::Volume));
    assert_eq!(books.work.publisher.as_deref(), None);
    assert_eq!(
        (books.editions[0].kind, books.editions[0].span.kind()),
        (EditionKind::Tpb, UnitKind::Volume)
    );
    assert_eq!(books.work.attribution_url, "https://metron.cloud/series/9/");
}

#[tokio::test]
async fn metron_search_labels_collections_and_keeps_unknown_units_optional() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| {
        Reply::ok(json!({"results":[
            {"id":1,"series":"Saga","series_type":{"name":"Trade Paperback"},"publisher":{"name":"Image Comics"}},
            {"id":2,"series":"Saga","series_type":{"name":"Hardcover"}},
            {"id":3,"series":"Saga","series_type":{"name":"Omnibus"}},
            {"id":4,"series":"Saga"}
        ]}))
    }).await;
    let hits = make(Provider::Metron, &server)
        .search(&query(FormatFamily::Comic, "Saga"))
        .await
        .unwrap();
    assert_eq!(hits.len(), 4);
    for (work, label) in hits.iter().zip([Some("Image Comics"), None, None]) {
        assert_eq!(work.unit_kind, Some(UnitKind::Volume));
        assert_eq!(work.publisher.as_deref(), label);
    }
    assert_eq!(hits[3].unit_kind, None);
    let old = serde_json::to_value(&hits[3]).unwrap();
    assert!(old.get("unit_kind").is_none());
    assert_eq!(serde_json::from_value::<WorkRecord>(old).unwrap(), hits[3]);
}

#[tokio::test]
async fn metron_is_left_alone_once_its_allowance_is_used_up() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, before| {
        let reset = (common::START + 12_000) / 1000;
        let left = if before == 0 { 0 } else { 19 };
        Reply::ok(nothing(Provider::Metron))
            .with("x-ratelimit-burst-remaining", left)
            .with("x-ratelimit-burst-reset", reset)
    })
    .await;
    let provider = make(Provider::Metron, &server);
    let asked = query(FormatFamily::Comic, "saga");
    provider.search(&asked).await.unwrap();
    provider.search(&asked).await.unwrap();
    assert_eq!(server.seen()[1].at, 12_000);
}

fn comic_vine(seen: &Seen) -> Reply {
    let volume = json!({
        "id": 91273, "name": "Batman", "aliases": "The Batman\r\nBatman Rebirth", "start_year": "2016",
        "publisher": { "name": "DC Comics" }, "image": { "super_url": "https://comicvine.gamespot.com/a/b.jpg" },
        "site_detail_url": "https://comicvine.gamespot.com/batman/4050-91273/", "count_of_issues": 2,
        "description": "<p>By <a href=\"/tom\">Tom King</a> &amp; others.</p>"
    });
    let results = match seen.path.as_str() {
        "/base/search/" => json!([volume]),
        "/base/volume/4050-91273/" => volume,
        "/base/issues/" => json!([
            {
                "issue_number": "1", "name": "I Am Gotham", "cover_date": "2016-08-31", "store_date": "2016-06-15",
                "site_detail_url": "https://comicvine.gamespot.com/batman-1/4000-1/"
            },
            { "issue_number": "50", "name": null, "cover_date": "2018-09-01", "site_detail_url": "https://evil.example/" }
        ]),
        _ => {
            return Reply::ok(
                json!({ "status_code": 101, "error": "Object Not Found", "results": [] }),
            );
        }
    };
    Reply::ok(json!({ "status_code": 1, "error": "OK", "results": results }))
}

#[tokio::test]
async fn comic_vine_finds_comics() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| comic_vine(seen)).await;
    let provider = make(Provider::ComicVine, &server);
    let works = provider
        .search(&query(FormatFamily::Comic, "batman"))
        .await
        .unwrap();
    assert_eq!(
        (works[0].first_year, works[0].latest_unit),
        (Some(2016), None)
    );
    assert_eq!(works[0].aliases, ["The Batman", "Batman Rebirth"]);
    let details = provider.fetch("91273").await.unwrap();
    assert_eq!(
        details.work.description.as_deref(),
        Some("By Tom King & others.")
    );
    assert_eq!(details.work.latest_unit, Some(50.0));
    assert_eq!(
        details.editions[1].attribution_url,
        "https://comicvine.gamespot.com"
    );
    is_credited(&details, "https://comicvine.gamespot.com");
    assert_eq!(
        provider.fetch("1").await,
        Err(MetadataError::NotFound(Provider::ComicVine))
    );
    for seen in server.seen() {
        assert_eq!(
            (seen.param("api_key"), seen.param("format")),
            (Some(TOKEN), Some("json"))
        );
    }
    assert_eq!(server.seen()[2].param("filter"), Some("volume:91273"));
}

#[tokio::test]
async fn comic_totals_count_distinct_numbers_only_after_the_last_page() {
    for source in [Provider::ComicVine, Provider::Metron] {
        for complete in [true, false] {
            let Fixture {
                _folder,
                clock,
                store,
            } = fixture().await;
            let server = Server::start(&clock, move |seen, _| {
                let numbers = ["7", "8", "8", "9"];
                let total = if complete { 4 } else { 30 };
                let series = json!({"id": 1, "name": "Harbour"});
                let body = if seen.path.ends_with("issue_list/") {
                    let rows: Vec<_> = numbers
                        .iter()
                        .enumerate()
                        .map(|(id, n)| json!({"id":id,"number":n}))
                        .collect();
                    json!({"results":rows,"count":total, "next":(!complete).then_some("more")})
                } else if seen.path.ends_with("issues/") {
                    let rows: Vec<_> = numbers.iter().map(|n| json!({"issue_number":n})).collect();
                    json!({"status_code":1,"results":rows,"number_of_total_results":total})
                } else if source == Provider::ComicVine {
                    json!({"status_code":1,"results":series})
                } else {
                    series
                };
                Reply::ok(body)
            })
            .await;
            let router = MetadataRouter::new(store.clone(), vec![make(source, &server)]);
            let result = router.fetch(source, "1").await.unwrap();
            let calls = server.seen().len();
            let cached = router.fetch(source, "1").await.unwrap();
            assert_eq!(cached.partial, !complete);
            assert_eq!(cached.work.latest_unit, complete.then_some(9.));
            assert_eq!(cached.observed_latest(), Some(9.));
            assert_eq!(server.seen().len(), calls);
            assert_eq!(result.editions.len(), 3);
            assert_eq!(result.work.latest_unit, complete.then_some(9.));
            assert_eq!(result.partial, !complete);
            assert_eq!(result.observed_latest(), Some(9.));
            assert_eq!(result.work.unit_count, complete.then_some(3));
            let work = router.adopt(source, "1").await.unwrap();
            router.adopt(source, "1").await.unwrap();
            assert_eq!(store.editions(&work.id).await.unwrap().len(), 3);
        }
    }
}

#[tokio::test]
async fn comic_vine_says_no_inside_a_good_answer() {
    for (code, expected) in [
        (100, MetadataError::Refused(Provider::ComicVine)),
        (
            107,
            MetadataError::Busy {
                provider: Provider::ComicVine,
                retry_after: Duration::from_secs(3600),
            },
        ),
        (999, MetadataError::Malformed(Provider::ComicVine)),
    ] {
        let clock = ManualClock::new();
        let server = Server::start(&clock, move |_, _| {
            Reply::ok(json!({ "status_code": code, "error": TOKEN }))
        })
        .await;
        let provider = make(Provider::ComicVine, &server);
        assert_eq!(provider.fetch("1").await.unwrap_err(), expected);
        if code == 107 {
            assert!(matches!(
                provider.fetch("1").await,
                Err(MetadataError::Busy { .. })
            ));
            assert_eq!(
                server.seen().len(),
                1,
                "it is not asked again within the hour"
            );
        }
    }
}

// Shared transport and provider-specific request budgets.

#[tokio::test]
async fn a_429_is_waited_out_for_as_long_as_it_says() {
    for provider in Provider::ALL {
        let clock = ManualClock::new();
        let server = Server::start(&clock, |_, before| match before {
            0 => Reply::status(429, "slow down").with("retry-after", 7),
            _ => Reply::ok(nothing(*provider)),
        })
        .await;
        let client = make(*provider, &server);
        assert_eq!(
            client.search(&any_query(&*client)).await,
            Ok(vec![]),
            "{provider:?}"
        );
        let seen = server.seen();
        assert_eq!(seen.len(), 2, "{provider:?}");
        assert_eq!(seen[1].at - seen[0].at, 7000, "{provider:?}");
        assert_eq!(
            seen[0].body, seen[1].body,
            "the same question is asked again"
        );
    }
}

#[tokio::test]
async fn a_long_429_is_reported_and_respected() {
    for provider in Provider::ALL {
        let clock = ManualClock::new();
        let server = Server::start(&clock, |_, before| match before {
            0 => Reply::status(429, "").with("retry-after", 300),
            _ => Reply::ok(nothing(*provider)),
        })
        .await;
        let client = make(*provider, &server);
        let asked = any_query(&*client);
        let busy = |seconds| {
            Err(MetadataError::Busy {
                provider: *provider,
                retry_after: Duration::from_secs(seconds),
            })
        };
        assert_eq!(client.search(&asked).await, busy(300));
        clock.advance(100_000);
        assert_eq!(client.search(&asked).await, busy(200));
        assert_eq!(
            server.seen().len(),
            1,
            "{provider:?} is not asked while it is closed"
        );
        clock.advance(200_000);
        assert_eq!(client.search(&asked).await, Ok(vec![]));
    }
}

#[tokio::test]
async fn every_catalogue_retries_a_transient_503_on_the_first_page() {
    for &source in Provider::ALL {
        let clock = ManualClock::new();
        let server = Server::start(&clock, move |_, n| match n {
            0 | 1 => Reply::status(503, "busy"),
            _ => Reply::ok(search_batch(source, 1..=1, false)),
        })
        .await;
        let client = make(source, &server);
        let rows = client.search(&any_query(&*client)).await.unwrap();
        assert_eq!(rows.len(), 1, "{source:?}");
        assert_eq!(server.seen().len(), 3, "{source:?}");
    }
}

#[tokio::test]
async fn a_503_obeys_each_providers_retry_budget() {
    for provider in Provider::ALL {
        let clock = ManualClock::new();
        let server = Server::start(&clock, |_, _| Reply::status(503, "<html>down</html>")).await;
        let client = make(*provider, &server);
        let answer = client.search(&any_query(&*client)).await;
        assert_eq!(
            answer,
            Err(MetadataError::Busy {
                provider: *provider,
                retry_after: Duration::from_secs(8)
            })
        );
        let at: Vec<_> = server.seen().iter().map(|seen| seen.at).collect();
        assert_eq!(at, [0, 2000, 6000], "{provider:?}");
    }
}

#[tokio::test]
async fn unreadable_answers_are_errors_and_not_panics() {
    let odd = [
        "",
        "{",
        "[]",
        "null",
        "{\"docs\":7}",
        "{\"results\":{}}",
        "{\"data\":[]}",
        "<html>Maintenance</html>",
        "\u{0}",
    ];
    for provider in Provider::ALL {
        for body in odd {
            let clock = ManualClock::new();
            let server = Server::start(&clock, move |_, _| Reply::ok(body)).await;
            let client = make(*provider, &server);
            if *provider == Provider::Gcd && body == "[]" {
                // An empty array is a valid unpaginated answer.
                assert_eq!(client.search(&any_query(&*client)).await, Ok(vec![]));
                continue;
            }
            let malformed = MetadataError::Malformed(*provider);
            assert_eq!(
                client.search(&any_query(&*client)).await,
                Err(malformed.clone()),
                "{provider:?} {body}"
            );
            let id = if *provider == Provider::MangaDex {
                "00000000-0000-0000-0000-000000000001"
            } else if *provider == Provider::OpenLibrary {
                "OL1W"
            } else {
                "1"
            };
            assert_eq!(
                client.fetch(id).await,
                Err(malformed),
                "{provider:?} {body}"
            );
            assert_eq!(server.seen().len(), 2, "asking again would not help");
        }
    }
}

#[tokio::test]
async fn an_endless_answer_is_cut_off() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| Reply::ok(" ".repeat((8 << 20) + 1))).await;
    let client = make(Provider::OpenLibrary, &server);
    assert_eq!(
        client.search(&any_query(&*client)).await,
        Err(MetadataError::Malformed(Provider::OpenLibrary))
    );
}

#[tokio::test]
async fn keys_are_never_in_an_error_or_a_printout() {
    for provider in Provider::ALL {
        for status in [302, 400, 401, 403, 404, 429, 500, 503] {
            let clock = ManualClock::new();
            // The worst kind of server: it repeats the key, and points elsewhere.
            let server = Server::start(&clock, move |seen, _| {
                let elsewhere = format!("http://{}/stolen", seen.header("host").unwrap());
                Reply::status(status, format!("{:?}", seen))
                    .with("location", elsewhere)
                    .with("retry-after", 999)
            })
            .await;
            let client = make(*provider, &server);
            let error = client.search(&any_query(&*client)).await.unwrap_err();
            for printed in [
                format!("{error}"),
                format!("{error:?}"),
                format!("{error:#?}"),
            ] {
                assert!(
                    !printed.contains(TOKEN) && !printed.contains("127.0.0.1"),
                    "{provider:?} {status}: {printed}"
                );
            }
            if status == 401 || status == 403 {
                assert_eq!(error, MetadataError::Refused(*provider));
            }
            assert!(
                server.seen().iter().all(|seen| seen.path != "/stolen"),
                "redirects are not followed"
            );
        }
        // Nobody listens here, and the address in the underlying error has the key in it.
        let clock = ManualClock::new();
        let mut server = Server::start(&clock, |_, _| Reply::ok("")).await;
        server.base = "http://127.0.0.1:1/".parse().unwrap();
        let client = make(*provider, &server);
        let error = client.search(&any_query(&*client)).await.unwrap_err();
        assert_eq!(error, MetadataError::Unreachable(*provider));
        assert!(!format!("{error} {error:?}").contains(TOKEN));
    }
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| Reply::ok("")).await;
    let secret = Secret::new(TOKEN);
    let printed = format!(
        "{:?} {:?} {:?} {secret:?}",
        Hardcover::at(server.connection(), &secret).unwrap(),
        Metron::at(server.connection(), &secret).unwrap(),
        ComicVine::at(server.connection(), secret.clone()).unwrap(),
    );
    assert!(!printed.contains(TOKEN), "{printed}");
}

#[tokio::test]
async fn unusable_keys_are_refused_without_being_repeated() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| Reply::ok("")).await;
    let broken = Secret::new("new\nline");
    let error = Metron::at(server.connection(), &broken).unwrap_err();
    assert_eq!(error, MetadataError::BadSettings(Provider::Metron));
    assert!(!format!("{error:?} {error}").contains("line"));
    let empty = ComicVine::at(server.connection(), Secret::new("  ")).unwrap_err();
    assert_eq!(empty, MetadataError::BadSettings(Provider::ComicVine));
}

#[tokio::test]
async fn nobody_is_asked_faster_than_they_allow() {
    for provider in Provider::ALL {
        let (most, window) = match provider {
            Provider::OpenLibrary | Provider::ComicVine => (1, 1000),
            Provider::MangaUpdates | Provider::Gcd => (2, 1000),
            Provider::AniList | Provider::Hardcover => (60, 60_000),
            Provider::Metron | Provider::AppleBooks => (20, 60_000),
            Provider::MangaDex => (4, 1000),
        };
        let clock = ManualClock::new();
        let server = Server::start(&clock, |_, _| Reply::ok(nothing(*provider))).await;
        let client = make(*provider, &server);
        // Stay within the separate hourly allowances.
        let requests = match provider {
            Provider::ComicVine => 45,
            Provider::Gcd => 12,
            _ => 80,
        };
        for _ in 0..requests {
            client.search(&any_query(&*client)).await.unwrap();
        }
        let at: Vec<_> = server.seen().iter().map(|seen| seen.at).collect();
        assert_eq!(at.len(), requests);
        // Never more, and no more than one short of it.
        assert!(
            (most - 1..=most).contains(&busiest(&at, window)),
            "{provider:?}"
        );
    }
}

/// The most of `at` that lie in any stretch of `window`.
fn busiest(at: &[i64], window: i64) -> usize {
    at.iter()
        .map(|from| {
            at.iter()
                .filter(|t| (*from..from + window).contains(t))
                .count()
        })
        .max()
        .unwrap()
}

#[tokio::test]
async fn many_at_once_take_turns() {
    let minute = Duration::from_secs(60);
    for limit in [
        Limit::spaced(1, Duration::from_secs(1)),
        Limit::spaced(2, Duration::from_secs(1)),
        Limit {
            requests: 20,
            window: minute,
            burst: 8,
        },
        Limit {
            requests: 60,
            window: minute,
            burst: 10,
        },
    ] {
        let clock = ManualClock::new();
        let pacer = Arc::new(Pacer::new(clock.clone(), Duration::MAX, &[limit]));
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..100 {
            let (pacer, clock) = (pacer.clone(), clock.clone());
            tasks.spawn(async move {
                pacer.turn().await.unwrap();
                clock.now()
            });
        }
        let at = tasks.join_all().await;
        let (most, busiest) = (
            limit.requests as usize,
            busiest(&at, limit.window.as_millis() as i64),
        );
        assert!((most - 1..=most).contains(&busiest), "{limit:?}: {busiest}");
    }
}

#[tokio::test]
async fn time_spent_in_the_queue_counts_as_waiting() {
    let clock = ManualClock::new();
    let limit = Limit::spaced(1, Duration::from_secs(1));
    let pacer = Arc::new(Pacer::new(clock, Duration::from_secs(20), &[limit]));
    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..100 {
        let pacer = pacer.clone();
        tasks.spawn(async move { pacer.turn().await });
    }
    let answers = tasks.join_all().await;
    // One at once and one for each second of patience. The clock may move while they line up.
    let served = answers.iter().filter(|a| a.is_ok()).count();
    assert!((21..=22).contains(&served), "{served}");
    assert!(answers.contains(&Err(Duration::from_secs(1))));
}

#[test]
fn the_real_providers_can_be_made() {
    let clock = || -> Arc<dyn Clock> { Arc::new(SystemClock::default()) };
    let secret = Secret::new(TOKEN);
    Gcd::new(clock()).unwrap();
    OpenLibrary::new(clock()).unwrap();
    Hardcover::new(&secret, clock()).unwrap();
    MangaUpdates::new(clock()).unwrap();
    Metron::new(&secret, clock()).unwrap();
    ComicVine::new(secret, clock()).unwrap();
}

#[tokio::test]
async fn the_real_clock_moves() {
    let clock = SystemClock::default();
    let before = clock.now();
    clock.sleep(Duration::from_millis(20)).await;
    assert!(before > 1_700_000_000_000);
    assert!(clock.now() - before >= 19);
}

#[tokio::test]
async fn comic_vine_gets_200_an_hour_for_each_resource() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| comic_vine(seen)).await;
    let client = make(Provider::ComicVine, &server);
    let asked = query(FormatFamily::Comic, "batman");
    let mut busy = 0;
    while clock.elapsed() < 3_600_000 {
        if client.search(&asked).await.is_err() {
            busy += 1;
            clock.advance(5000);
        }
    }
    let within = server
        .seen()
        .iter()
        .filter(|seen| seen.at < 3_600_000)
        .count();
    assert!((150..=200).contains(&within), "{within} in the first hour");
    assert!(busy > 0, "a wait too long to sit through is reported");
    assert!(
        client.fetch("91273").await.is_ok(),
        "other resources have an allowance of their own"
    );
}

// The router.

struct Fixture {
    _folder: TempDir,
    clock: Arc<ManualClock>,
    store: readwan_acquire::Store,
}

async fn fixture() -> Fixture {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    Fixture {
        _folder: folder,
        clock,
        store,
    }
}

#[tokio::test]
async fn catalogue_display_is_consistent_across_search_details_and_cache() {
    let Fixture {
        clock,
        store,
        _folder,
    } = fixture().await;
    let server = Server::start(&clock, |seen, _| {
        let mut book = hardcover_book();
        book["title"] = json!("Dune : a novel");
        if seen.json()["query"].as_str().unwrap().contains("search(") {
            book["author_names"] = json!([" Frank Herbert ", "FRANK  HERBERT"]);
            Reply::ok(json!({"data":{"search":{"results":{"found":1,"hits":[{"document":book}]}}}}))
        } else {
            book["contributions"] = json!([
                {"author":{"name":"Frank  Herbert "}},
                {"author":{"name":"frank herbert"}}
            ]);
            book["editions"] = json!([]);
            Reply::ok(json!({"data":{"books":[book]}}))
        }
    })
    .await;
    let router = MetadataRouter::new(store, vec![make(Provider::Hardcover, &server)]);
    let asked = query(FormatFamily::Book, "Dune");
    for _ in 0..2 {
        let results = router.search(&asked).await.unwrap();
        let details = router.fetch(Provider::Hardcover, "312460").await.unwrap();
        for work in [&results.works[0], &details.work] {
            assert_eq!(work.title, "Dune: A novel");
            assert_eq!(work.aliases, ["Dune: A novel: Deluxe"]);
            assert_eq!(work.creators, ["Frank Herbert"]);
        }
    }
    assert_eq!(server.seen().len(), 2);
}

#[tokio::test]
async fn answers_are_kept_and_asked_for_again_when_old() {
    let Fixture {
        clock,
        store,
        _folder,
    } = fixture().await;
    let server = Server::start(&clock, |seen, _| open_library(seen)).await;
    let router = MetadataRouter::new(store.clone(), vec![make(Provider::OpenLibrary, &server)]);
    let asked = query(FormatFamily::Book, "Dune");
    let first = router.search(&asked).await.unwrap();
    assert_eq!(
        first,
        router
            .search(&query(FormatFamily::Book, " dune! "))
            .await
            .unwrap()
    );
    assert_eq!(server.seen().len(), 1);
    let details = router
        .fetch(Provider::OpenLibrary, "OL893414W")
        .await
        .unwrap();
    let after_fetch = server.seen().len();
    assert_eq!(
        router
            .fetch(Provider::OpenLibrary, "OL893414W")
            .await
            .unwrap(),
        details
    );
    assert_eq!(server.seen().len(), after_fetch);
    clock.advance(DAY);
    router.search(&asked).await.unwrap();
    assert_eq!(
        server.seen().len(),
        after_fetch + 1,
        "a search is kept for a day"
    );
    assert_eq!(
        router
            .fetch(Provider::OpenLibrary, "OL893414W")
            .await
            .unwrap(),
        details
    );
    assert_eq!(
        server.seen().len(),
        after_fetch + 1,
        "a record is kept for a week"
    );
    store
        .purge_provider_cache(Provider::OpenLibrary)
        .await
        .unwrap();
    router.search(&asked).await.unwrap();
    assert_eq!(server.seen().len(), after_fetch + 2);
}

#[tokio::test]
async fn formats_nobody_is_set_up_for_say_so() {
    let Fixture {
        clock,
        store,
        _folder,
    } = fixture().await;
    let server = Server::start(&clock, |seen, _| open_library(seen)).await;
    let router = MetadataRouter::new(
        store,
        vec![
            make(Provider::OpenLibrary, &server),
            make(Provider::MangaUpdates, &server),
        ],
    );
    assert_eq!(
        router.families(),
        [
            FormatFamily::Book,
            FormatFamily::Manga,
            FormatFamily::Webtoon
        ]
    );
    let comics = router
        .search(&query(FormatFamily::Comic, "Batman"))
        .await
        .unwrap_err();
    assert_eq!(comics, MetadataError::NotConfigured(FormatFamily::Comic));
    assert_eq!(comics.to_string(), "no metadata source is set up for comic");
    assert_eq!(
        router.fetch(Provider::Metron, "1").await,
        Err(MetadataError::BadSettings(Provider::Metron))
    );
    assert_eq!(server.seen().len(), 0);
    assert_eq!(
        router
            .search(&query(FormatFamily::Book, " ... "))
            .await
            .unwrap()
            .works,
        []
    );
    assert_eq!(server.seen().len(), 0, "nothing is not looked for");
}

#[tokio::test]
async fn the_second_choice_answers_when_the_first_cannot() {
    for first in [
        Reply::status(401, ""),
        Reply::ok(nothing(Provider::Metron)),
        Reply::status(500, ""),
    ] {
        let Fixture {
            clock,
            store,
            _folder,
        } = fixture().await;
        let failed = first.status != 200;
        let (status, body) = (first.status, first.body);
        let one = Server::start(&clock, move |_, _| Reply::status(status, body.clone())).await;
        let two = Server::start(&clock, |seen, _| comic_vine(seen)).await;
        let router = MetadataRouter::new(
            store,
            vec![
                make(Provider::Metron, &one),
                make(Provider::ComicVine, &two),
            ],
        );
        let found = router
            .search(&query(FormatFamily::Comic, "Batman"))
            .await
            .unwrap();
        assert_eq!(found.works[0].provider, Provider::ComicVine);
        assert_eq!(found.failed.len(), usize::from(failed));
        assert!(!found.partial, "a complete comic source answered");
    }
    let Fixture {
        clock,
        store,
        _folder,
    } = fixture().await;
    let down = Server::start(&clock, |_, _| Reply::status(500, "")).await;
    let router = MetadataRouter::new(
        store.clone(),
        vec![
            make(Provider::Metron, &down),
            make(Provider::ComicVine, &down),
        ],
    );
    let error = MetadataError::Status {
        provider: Provider::Metron,
        status: 500,
    };
    assert_eq!(
        router.search(&query(FormatFamily::Comic, "Batman")).await,
        Err(error)
    );
    // The first choice answers, so the second is not asked.
    let good = Server::start(&clock, |seen, _| metron(seen)).await;
    let idle = Server::start(&clock, |seen, _| comic_vine(seen)).await;
    let router = MetadataRouter::new(
        store,
        vec![
            make(Provider::Metron, &good),
            make(Provider::ComicVine, &idle),
        ],
    );
    assert_eq!(
        router
            .search(&query(FormatFamily::Comic, "Batman"))
            .await
            .unwrap()
            .works[0]
            .provider,
        Provider::Metron
    );
    assert_eq!(idle.seen().len(), 1);
}

#[tokio::test]
async fn the_year_asked_for_comes_first() {
    let Fixture {
        clock,
        store,
        _folder,
    } = fixture().await;
    let server = Server::start(&clock, |_, _| {
        let run = |id: u64, year: &str| json!({ "id": id, "name": "The Amazing Spider-Man", "start_year": year });
        Reply::ok(json!({ "status_code": 1, "results": [run(1, "1963"), run(2, "1999"), run(3, "2018")] }))
    })
    .await;
    let router = MetadataRouter::new(store, vec![make(Provider::ComicVine, &server)]);
    let years = async |year| {
        let asked = SearchQuery {
            year,
            ..query(FormatFamily::Comic, "Spider-Man")
        };
        router
            .search(&asked)
            .await
            .unwrap()
            .works
            .iter()
            .map(|w| w.first_year.unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(years(Some(2018)).await, [2018, 1963, 1999]);
    assert_eq!(
        years(Some(2018)).await,
        [2018, 1963, 1999],
        "also from the cache"
    );
    assert_eq!(years(None).await, [1963, 1999, 2018]);
}

#[tokio::test]
async fn a_record_becomes_a_work_once() {
    let Fixture {
        clock,
        store,
        _folder,
    } = fixture().await;
    let server = Server::start(&clock, |seen, _| metron(seen)).await;
    let router = MetadataRouter::new(store.clone(), vec![make(Provider::Metron, &server)]);
    let work = router.adopt(Provider::Metron, "8143").await.unwrap();
    assert_eq!(
        (
            work.canonical_title.as_str(),
            work.first_year,
            work.series_volume
        ),
        ("Batman", Some(2016), Some(3))
    );
    assert_eq!(
        (work.details_provider, work.latest_unit),
        (Some(Provider::Metron), None)
    );
    assert_eq!(store.editions(&work.id).await.unwrap().len(), 2);
    assert_eq!(
        store.refs_of(&work.id).await.unwrap()[0].attribution_url,
        "https://metron.cloud/series/batman-2016/"
    );
    let follow = store
        .follow(&work.id, None, &FollowSettings::default())
        .await
        .unwrap();
    assert_eq!(
        router.adopt(Provider::Metron, "8143").await.unwrap().id,
        work.id
    );
    store.purge_provider_cache(Provider::Metron).await.unwrap();
    let again = router.adopt(Provider::Metron, "8143").await.unwrap();
    assert_eq!(
        (again.id.as_str(), again.description.as_deref()),
        (work.id.as_str(), Some("Rebirth."))
    );
    assert_eq!(store.follows_of(&work.id).await.unwrap(), [follow]);
    assert!(matches!(
        router.adopt(Provider::Metron, "404").await,
        Err(MetadataError::NotFound(Provider::Metron))
    ));
}

fn absolute_batman() -> Value {
    json!({
        "api_url": "https://www.comics.org/api/series/226633/?format=json",
        "name": "Absolute Batman", "year_began": 2025, "language": "en", "country": "us",
        "publisher": "https://www.comics.org/api/publisher/54/?format=json",
        "publishing_format": "collected edition", "binding": "trade paperback",
        "issue_descriptors": ["1 - The Zoo", "2 - Abomination", "3 - Devil's Workshop"],
        "active_issues": ["https://www.comics.org/api/issue/81/?format=json", "/api/issue/82/", "/api/issue/83/"]
    })
}

#[tokio::test]
async fn gcd_keeps_overlapping_runs_and_collapses_identical_editions_within_a_binding() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| {
        let mut hc = absolute_batman();
        hc["id"] = json!(226632);
        hc["binding"] = json!("hardcover");
        hc["issue_descriptors"] = json!(["1", "2", "7"]);
        let mut duplicate = hc.clone();
        duplicate["id"] = json!(226634);
        let mut separate = hc.clone();
        separate["id"] = json!(42);
        separate["issue_descriptors"] = json!(["4"]);
        let mut foreign = hc.clone();
        foreign["id"] = json!(43);
        foreign["language"] = json!("fr");
        Reply::ok(json!({"results":[
            foreign, hc, separate, duplicate,
            {"id":44, "name":"Absolute Batman","language":"en","publishing_format":"promotional giveaway"},
            {"id":45, "name":"Making Absolute Batman","language":"en"},
            {"id":46, "name":"Absolute Batman Annual","language":"en"},
            {"id":216143, "name":"Absolute Batman","language":"en","year_began":2024,
             "publishing_format":"ongoing series","binding":"saddle-stitched",
             "publisher":"/api/publisher/54/", "issue_descriptors":["1", "1 [Lee]", "25"]},
            absolute_batman()
        ], "next":"https://example.org/more"}))
    }).await;
    let client = make(Provider::Gcd, &server);
    assert_eq!(client.families(), &[FormatFamily::Comic]);
    let hits = client
        .search(&query(FormatFamily::Comic, "Absolute Batman"))
        .await
        .unwrap();
    let ids: Vec<_> = hits.iter().map(|w| w.external_id.as_str()).collect();
    assert_eq!(
        ids,
        ["226633", "226632", "42", "216143", "46", "45", "44", "43"]
    );
    assert_eq!(hits[0].publisher.as_deref(), Some("DC Comics"));
    assert_eq!(hits[0].title, "Absolute Batman");
    assert_eq!(hits[1].publisher.as_deref(), Some("DC Comics"));
    assert_eq!(hits[1].latest_unit, Some(7.));
    assert_eq!(hits[3].publisher.as_deref(), Some("DC Comics"));
    assert_eq!(hits[0].unit_kind, Some(UnitKind::Volume));
    assert_eq!(hits[1].unit_kind, Some(UnitKind::Volume));
    assert_eq!(hits[3].unit_kind, Some(UnitKind::Issue));
    assert_eq!(hits[3].latest_unit, Some(25.));
    assert_eq!(hits[3].status, WorkStatus::Ongoing);
    let seen = server.seen();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].path, "/base/series/name/Absolute%20Batman/");
    assert_eq!(seen[0].param("format"), Some("json"));
    assert!(seen[0].header("authorization").is_none());
}

#[tokio::test]
async fn gcd_labels_bindings_and_major_publishers_without_following_any_links() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_,_| {
        let results:Vec<_> = [(78,"limited series"),(709,"tpb"),(273,"hardback"),(2651,"omnibus"),
            (630,"compendium"),(5855,"absolute"),(109,"graphic novel"),(1729,"collected edition"),
            (942,"one-shot"), (99999,"trade paperback")].into_iter().map(|(id,binding)| json!({
                "id":id, "name": if id==78 {"Ultimate Spider-Man"} else {"Ultimate Spider-Man Special"},
                "language":"en","binding":binding,"publisher":format!("/api/publisher/{id}/")
            })).rev().collect();
        Reply::ok(json!(results))
    }).await;
    let hits = make(Provider::Gcd, &server)
        .search(&query(FormatFamily::Comic, "Ultimate Spider-Man"))
        .await
        .unwrap();
    assert_eq!(hits[0].external_id, "78");
    for (id, label) in [
        ("78", "Marvel"),
        ("709", "Image Comics"),
        ("273", "Dark Horse Comics"),
        ("2651", "IDW Publishing"),
        ("630", "Vertigo"),
        ("5855", "BOOM! Studios"),
        ("109", "Dynamite Entertainment"),
        ("1729", "Valiant"),
        ("942", "Oni Press"),
        ("99999", ""),
    ] {
        assert_eq!(
            hits.iter()
                .find(|r| r.external_id == id)
                .unwrap()
                .publisher
                .as_deref(),
            (!label.is_empty()).then_some(label)
        );
    }
    assert_eq!(server.seen().len(), 1);
}

#[tokio::test]
async fn gcd_collects_volume_subtitles_and_enriches_only_the_first() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen,_| match seen.path.as_str() {
        "/base/series/226633/" => {
            let mut series = absolute_batman();
            series["publisher"] = json!("/api/publisher/99999/");
            Reply::ok(series)
        }
        "/base/issue/81/" => Reply::ok(json!({
            "cover":"https://example.org/zoo.jpg", "isbn":"9780000000000", "on_sale_date":"2025-08-05",
            "indicia_publisher":"DC Comics", "notes":"<p>The Zoo.</p>"
        })),
        _ => Reply::status(404,""),
    }).await;
    let details = make(Provider::Gcd, &server).fetch("226633").await.unwrap();
    is_credited(&details, "https://www.comics.org/");
    let work = &details.work;
    assert_eq!(
        work.attribution_url,
        "https://www.comics.org/series/226633/"
    );
    assert_eq!(work.credits.len(), 1);
    assert_eq!(work.credits[0].name, "Grand Comics Database");
    assert_eq!(work.credits[0].url, "https://www.comics.org/");
    assert_eq!(work.publisher.as_deref(), Some("DC Comics"));
    assert_eq!(
        work.cover_url.as_deref(),
        Some("https://example.org/zoo.jpg")
    );
    assert_eq!(work.description.as_deref(), Some("The Zoo."));
    assert_eq!(work.latest_unit, Some(3.0));
    assert_eq!(details.editions.len(), 3);
    for (i, title) in ["The Zoo", "Abomination", "Devil's Workshop"]
        .iter()
        .enumerate()
    {
        let e = &details.editions[i];
        assert_eq!(e.kind, EditionKind::Tpb);
        assert_eq!(e.span.kind(), UnitKind::Volume);
        assert_eq!(e.span.start(), (i + 1) as f64);
        assert_eq!(e.title.as_ref().unwrap(), title);
        assert_eq!(e.language.as_deref(), Some("en"));
        assert_eq!(e.publisher.as_deref(), Some("DC Comics"));
        assert_eq!(e.isbn.as_deref(), (i == 0).then_some("9780000000000"));
        assert_eq!(e.release_date.as_deref(), (i == 0).then_some("2025-08-05"));
    }
    let seen = server.seen();
    assert_eq!(seen.len(), 2);
    assert!(seen.iter().all(|s| s.param("format") == Some("json")));
    assert_eq!(seen[1].at - seen[0].at, 0);
}

#[tokio::test]
async fn gcd_uses_primary_descriptors_and_keeps_every_number_on_a_cover_throttle() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen,_| match seen.path.as_str() {
        "/base/series/216143/" => {
            let mut names = vec!["nn".to_owned(),"Annual".into(),"1 [2nd Printing]".into(),"1".into()];
            for n in 1..=25 {
                for cover in 0..12 {
                    names.push(format!("{n} [Cover {cover}]"));
                }
            }
            let links:Vec<_> = (0..names.len()).map(|i| format!("/api/issue/{i}/")).collect();
            Reply::ok(json!({"id":216143,"name":"Absolute Batman","year_began":2024,"language":"en",
                "publishing_format":"ongoing series","binding":"saddle-stitched","publisher":"/api/publisher/54/",
                "issue_descriptors":names,"active_issues":links}))
        }
        "/base/issue/3/" => Reply::status(429,"").with("retry-after", 7),
        _ => Reply::status(404,""),
    }).await;
    let client = make(Provider::Gcd, &server);
    let details = client.fetch("216143").await.unwrap();
    assert_eq!(details.work.latest_unit, Some(25.));
    assert_eq!(details.work.cover_url, None);
    assert_eq!(details.work.unit_kind, Some(UnitKind::Issue));
    assert_eq!(details.work.publisher.as_deref(), Some("DC Comics"));
    assert_eq!(details.editions.len(), 25);
    for (i, e) in details.editions.iter().enumerate() {
        assert_eq!(e.span.kind(), UnitKind::Issue);
        assert_eq!(e.kind, EditionKind::Issue);
        assert_eq!(e.span.start(), (i + 1) as f64);
        assert_eq!(e.title, None);
    }
    assert_eq!(
        details.editions[0].attribution_url,
        "https://www.comics.org/issue/3/"
    );
    assert_eq!(
        details.editions[1].attribution_url,
        "https://www.comics.org/issue/16/"
    );
    assert_eq!(server.seen().len(), 2);
    assert_eq!(server.seen()[1].path, "/base/issue/3/");
    assert_eq!(
        client.fetch("44").await,
        Err(MetadataError::NotFound(Provider::Gcd))
    );
    assert_eq!(server.seen()[2].at - server.seen()[1].at, 7000);
}

#[tokio::test]
async fn gcd_keeps_zero_and_half_issues_even_without_a_cover() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_,i| if i==0 {
        Reply::ok(json!({"name":"Ultimate Spider-Man","id":1,"publisher":"/api/publisher/78/",
            "issue_descriptors":["0","1/2","1 [Nick Dragotta Cover]","1 [Jim Lee Variant]","nn","-1","Annual","1/0"],
            "active_issues":["https://example.org/api/issue/45/"]}))
    } else { Reply::status(404,"") }).await;
    let client = make(Provider::Gcd, &server);
    let details = client.fetch("1").await.unwrap();
    assert_eq!(details.work.unit_count, Some(3));
    assert_eq!(details.work.latest_unit, Some(1.));
    assert_eq!(details.work.publisher.as_deref(), Some("Marvel"));
    assert_eq!(
        details
            .editions
            .iter()
            .map(|e| e.span.start())
            .collect::<Vec<_>>(),
        [0., 0.5, 1.]
    );
    assert_eq!(
        client.fetch("../1").await,
        Err(MetadataError::NotFound(Provider::Gcd))
    );
    assert_eq!(
        server.seen().len(),
        1,
        "unaligned links must not select an issue"
    );
}

#[tokio::test]
async fn gcd_auth_is_optional_and_its_hourly_allowance_is_shared() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| Reply::status(404, TOKEN)).await;
    let client = Gcd::at(server.connection())
        .unwrap()
        .with_basic_auth(Secret::new("reader"), Secret::new(TOKEN))
        .unwrap();
    for i in 1..=25 {
        let err = client.fetch(&i.to_string()).await.unwrap_err();
        assert_eq!(err, MetadataError::NotFound(Provider::Gcd));
        let printed = format!("{err} {client:?}");
        assert!(!printed.contains(TOKEN) && !printed.contains("reader"));
    }
    assert!(matches!(
        client.fetch("26").await,
        Err(MetadataError::Busy { .. })
    ));
    // Details stop at the old burst. Search can use the rest of the shared allowance.
    for _ in 25..60 {
        assert_eq!(
            client.search(&any_query(&client)).await,
            Err(MetadataError::NotFound(Provider::Gcd))
        );
    }
    assert!(matches!(
        client.search(&any_query(&client)).await,
        Err(MetadataError::Busy { .. })
    ));
    assert_eq!(server.seen().len(), 60);
    assert!(server.seen().iter().all(|r| {
        r.header("authorization")
            .is_some_and(|s| s.starts_with("Basic "))
    }));
}

#[tokio::test]
async fn gcd_answers_twenty_distinct_comic_searches_in_a_row() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |r, _| {
        let name = r
            .path
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or("Comic");
        Reply::ok(json!({
            "results": [{"id": 42, "name": name, "language": "en", "year_began": 2024}]
        }))
    })
    .await;
    let client = Gcd::at(server.connection()).unwrap();
    for i in 1..=20 {
        let q = query(FormatFamily::Comic, &format!("Series {i}"));
        let found = client.search(&q).await.unwrap();
        assert_eq!(found.len(), 1);
        clock.advance(1_000);
    }
    assert_eq!(server.seen().len(), 20);
}

#[tokio::test]
async fn gcd_numbered_omnibuses_are_requestable_as_their_own_volumes() {
    use readwan_acquire::rules::scoring::{Candidate, judge};
    let Fixture {
        _folder,
        clock,
        store,
    } = fixture().await;
    let server = Server::start(&clock, |_, _| {
        Reply::ok(json!({
            "id":10, "name":"Saga", "language":"en", "binding":"hardcover",
            "publishing_format":"omnibus", "issue_descriptors":["1", "2"]
        }))
    })
    .await;
    let router = MetadataRouter::new(store.clone(), vec![make(Provider::Gcd, &server)]);
    let work = router.adopt(Provider::Gcd, "10").await.unwrap();
    let editions = store.editions(&work.id).await.unwrap();
    assert_eq!(editions[1].kind, EditionKind::Omnibus);
    assert_eq!(editions[1].holds.span.kind(), UnitKind::Volume);
    let wanted = store
        .wanted(&work.id, editions[1].holds.span, None)
        .await
        .unwrap();
    let matches = |n| {
        judge(
            &wanted,
            &Candidate {
                categories: vec![],
                id: "a".into(),
                name: format!("Saga Omnibus {n}.cbz"),
                bytes: None,
            },
        )
    };
    assert!(matches(2).is_ok());
    assert!(matches(1).is_err());
    assert_eq!(server.seen().len(), 1);
}

#[tokio::test]
async fn a_failed_second_page_keeps_the_run_and_does_not_cache_a_partial_answer() {
    let Fixture {
        _folder,
        clock,
        store,
    } = fixture().await;
    let server=Server::start(&clock, |r,n| {
        if r.param("page")==Some("2"){
            if n==1{return Reply::status(500,"unavailable")}
            return Reply::ok(json!({"results":[{"id":2,"name":"Wave","language":"en","year_began":2024}]}));
        }
        Reply::ok(json!({"next":"https://example.org/?page=2","results":[{"id":1,"name":"Wave","language":"en","year_began":2000}]}))
    }).await;
    let router = MetadataRouter::new(store, vec![make(Provider::Gcd, &server)]);
    let q = query(FormatFamily::Comic, "Wave");
    let first = router.search(&q).await.unwrap();
    assert_eq!(first.works.len(), 1);
    assert!(first.partial);
    assert!(first.failed.is_empty(), "this catalogue did answer");
    assert_eq!(clock.elapsed(), 0);
    let second = router.search(&q).await.unwrap();
    assert_eq!(second.works.len(), 2);
    assert!(!second.partial);
    assert!(second.failed.is_empty());
    assert_eq!(server.seen().len(), 4);
}

#[tokio::test]
async fn continuation_and_language_precede_the_result_limit_and_cache() {
    let Fixture {
        _folder,
        clock,
        store,
    } = fixture().await;
    let server=Server::start(&clock,|r,_|match r.param("cursor"){
        None=>Reply::ok(json!({"next":"?cursor=second","results":(1..=25).map(|id|json!({"id":id,"name":format!("Wave {id}"),"language":"en"})).collect::<Vec<_>>()})),
        Some("second")=>Reply::ok(json!({"next":"?cursor=last","results":[{"name":"Wave"}]})),
        Some("last")=>Reply::ok(json!({"results":[{"id":99,"name":"Wave","language":"fr"}]})),
        _=>unreachable!()
    }).await;
    let router = MetadataRouter::new(store, vec![make(Provider::Gcd, &server)]);
    let mut q = query(FormatFamily::Comic, "Wave");
    assert_ne!(router.search(&q).await.unwrap().works[0].external_id, "99");
    q.language = Some("fr".into());
    for _ in 0..2 {
        let found = router.search(&q).await.unwrap();
        assert!(found.failed.is_empty());
        assert_eq!(found.works[0].external_id, "99");
    }
    // English was full on page one. The French search needed both continuations.
    assert_eq!(server.seen().len(), 4);
}

#[tokio::test]
async fn mixed_catalogue_pages_are_filtered_after_pagination() {
    for source in [Provider::AniList, Provider::MangaUpdates] {
        let Fixture {
            _folder,
            clock,
            store,
        } = fixture().await;
        let server=Server::start(&clock,move |r,i| {
            let first=i==0;
            if source==Provider::AniList {
                assert!(r.json()["query"].as_str().unwrap().contains("isAdult: false"));
                assert_eq!(r.json()["variables"]["page"],i+1);
                Reply::ok(json!({"data":{"Page":{"pageInfo":{"hasNextPage":first},"media":[{
                    "id":i+1,"title":{"english":"Wave"},"siteUrl":"https://anilist.co/manga/1",
                    "format":if first {"NOVEL"}else{"MANGA"},"countryOfOrigin":"JP"
                }]}}}))
            } else {
                if !first {assert_eq!(r.json()["page"],2);}
                Reply::ok(json!({"total_hits":2,"results":[{"record":{"series_id":i+1,"title":"Wave","type":if first {"Webtoon"}else{"Manga"}}}]}))
            }
        }).await;
        let router = MetadataRouter::new(store.clone(), vec![make(source, &server)]);
        let found = router
            .search(&query(FormatFamily::Manga, "Wave"))
            .await
            .unwrap();
        assert_eq!(found.works[0].external_id, "2");
        assert!(found.failed.is_empty());
    }
}

#[tokio::test]
async fn explicit_genres_require_an_explicit_search_and_a_cap_is_not_an_outage() {
    let Fixture {
        _folder,
        clock,
        store,
    } = fixture().await;
    let server = Server::start(&clock, |_, _| Reply::ok(json!({"total_hits":999, "results":[
        {"record":{"series_id":1,"title":"Whale","type":"Manga","genres":[{"genre":"Adult"}]}},
        {"record":{"series_id":2,"title":"Whale","type":"Manga","genres":["Hentai"]}},
        {"record":{"series_id":3,"title":"Whale","type":"Manga","genres":[{"genre":"Adventure"}]}}
    ]}))).await;
    let router = MetadataRouter::new(store, vec![make(Provider::MangaUpdates, &server)]);
    for (title, adult, total) in [
        ("Whale", false, 1),
        ("Whale Adult", false, 1),
        ("Whale Hentai", false, 1),
        ("Whale", true, 3),
    ] {
        let mut request = query(FormatFamily::Manga, title);
        request.categories.adult = adult;
        let result = router.search(&request).await.unwrap();
        assert!(result.failed.is_empty());
        assert!(!result.partial, "{title}");
        assert_eq!(router.search(&request).await.unwrap(), result);
        let ids: std::collections::HashSet<_> =
            result.works.iter().map(|r| &r.external_id).collect();
        assert_eq!(ids.len(), total);
    }
    // Each filtered search reads five pages. The opt-in reads four.
    assert_eq!(server.seen().len(), 3 * 5 + 4);
}

#[tokio::test]
async fn every_catalogue_caches_a_search_ending_on_an_empty_page_despite_more_results() {
    for &source in Provider::ALL {
        // The ebook endpoint returns a single bounded window with no continuation.
        if source == Provider::AppleBooks {
            continue;
        }
        let Fixture {
            _folder,
            clock,
            store,
        } = fixture().await;
        let server = Server::start(&clock, move |_, n| match n {
            0 => Reply::ok(search_batch(source, 1..=1, true)),
            1 => Reply::ok(search_batch(source, (n + 1)..=n, true)),
            _ => Reply::status(503, "past end"),
        })
        .await;
        let provider = make(source, &server);
        let q = any_query(provider.as_ref());
        let router = MetadataRouter::new(store, vec![provider]);
        for _ in 0..2 {
            let result = router.search(&q).await.unwrap();
            assert_eq!(result.works.len(), 1, "{source:?}");
            assert!(!result.partial, "{source:?}");
            assert!(result.failed.is_empty());
            assert_eq!(server.seen().len(), 2, "{source:?}");
        }
    }
}

#[tokio::test]
async fn interrupted_strip_searches_stay_partial_after_family_filtering() {
    for source in [Provider::AniList, Provider::MangaUpdates] {
        let Fixture {
            _folder,
            clock,
            store,
        } = fixture().await;
        let server = Server::start(&clock, move |_, i| {
            if i > 0 {
                return Reply::status(503, "unavailable");
            }
            match source {
                Provider::AniList => Reply::ok(json!({"data":{"Page":{
                    "pageInfo":{"hasNextPage":true}, "media":[{"format":"NOVEL"}]
                }}})),
                _ => Reply::ok(json!({"total_hits":2, "results":[
                    {"record":{"series_id":1,"title":"Wave","type":"Webtoon"}}
                ]})),
            }
        })
        .await;
        let router = MetadataRouter::new(store, vec![make(source, &server)]);
        let found = router
            .search(&query(FormatFamily::Manga, "Wave"))
            .await
            .unwrap();
        assert!(server.seen().len() >= 2);
        assert!(found.works.is_empty());
        assert!(found.failed.is_empty());
        assert!(found.partial, "{source:?}");
    }
}

fn search_batch(source: Provider, ids: std::ops::RangeInclusive<usize>, more: bool) -> Value {
    let total = *ids.end() + usize::from(more);
    let next = more.then_some("https://mirror.invalid/elsewhere?q=ignored&page=2");
    let rows = ids.map(|id| {
        let title = format!("Saga {id}");
        match source {
            Provider::AppleBooks => json!({"kind":"ebook","trackId":id,"trackName":title,"artistName":"Writer","genreIds":["38"]}),
            Provider::MangaDex => json!({"id":format!("00000000-0000-0000-0000-{id:012}"),"attributes":{"title":{"en":title},"contentRating":"safe","tags":[]}}),
            Provider::OpenLibrary => json!({"key":format!("/works/OL{id}W"),"title":title}),
            Provider::Hardcover => json!({"document":{"id":id,"title":title,"slug":format!("saga-{id}")}}),
            Provider::MangaUpdates => json!({"record":{"series_id":id,"title":title,"type":"Manga"}}),
            Provider::AniList => json!({"id":id,"title":{"english":title},"format":"MANGA","countryOfOrigin":"JP","siteUrl":format!("https://anilist.co/manga/{id}")}),
            Provider::Metron => json!({"id":id,"series":title}),
            Provider::Gcd | Provider::ComicVine => json!({"id":id,"name":title,"language":"en"}),
        }
    }).collect::<Vec<_>>();
    match source {
        Provider::AppleBooks => json!({"resultCount":rows.len(),"results":rows}),
        Provider::MangaDex => json!({"result":"ok","data":rows,"total":total}),
        Provider::OpenLibrary => json!({"numFound":total,"num_found":total,"docs":rows}),
        Provider::Hardcover => json!({"data":{"search":{"results":{"found":total,"hits":rows}}}}),
        Provider::MangaUpdates => json!({"total_hits":total,"results":rows}),
        Provider::AniList => {
            json!({"data":{"Page":{"pageInfo":{"hasNextPage":more},"media":rows}}})
        }
        Provider::Metron | Provider::Gcd => json!({"next":next,"results":rows}),
        Provider::ComicVine => {
            json!({"status_code":1,"number_of_total_results":total,"results":rows})
        }
    }
}

#[tokio::test]
async fn every_catalogue_stops_at_the_limit_and_retries_interrupted_windows() {
    for &source in Provider::ALL {
        // The ebook endpoint returns a single bounded window with no continuation.
        if source == Provider::AppleBooks {
            continue;
        }
        let Fixture {
            _folder,
            clock,
            store,
        } = fixture().await;
        let server = Server::start(&clock, move |r, n| {
            let page = match source {
                Provider::Hardcover | Provider::AniList => r.json()["variables"]["page"].as_u64(),
                Provider::MangaUpdates => r.json()["page"].as_u64(),
                Provider::MangaDex => Some(if r.param("offset") == Some("0") { 1 } else { 2 }),
                _ => r.param("page").map(|s| s.parse::<u64>().unwrap()),
            }
            .unwrap_or(1);
            assert_eq!(page, if matches!(n, 1 | 3) { 2 } else { 1 }, "{source:?}");
            if source == Provider::Metron {
                assert_eq!(r.param("q"), Some("Saga"));
                assert_eq!(r.path, "/base/series/");
            }
            match n {
                0 | 2 => Reply::ok(search_batch(source, 1..=2, true)),
                1 => Reply::status(503, "interrupted"),
                3 => Reply::ok(search_batch(source, 3..=3, false)),
                4 => Reply::ok(search_batch(source, 1..=10, true)),
                _ => panic!("unnecessary continuation for {source:?}"),
            }
        })
        .await;
        let provider = make(source, &server);
        let q = any_query(provider.as_ref());
        let router = MetadataRouter::new(store, vec![provider]);
        let interrupted = router.search(&q).await.unwrap();
        assert!(
            interrupted.partial && interrupted.failed.is_empty(),
            "{source:?}"
        );
        assert_eq!(interrupted.works.len(), 2, "{source:?}");
        for _ in 0..2 {
            let complete = router.search(&q).await.unwrap();
            assert!(!complete.partial, "{source:?}");
            assert_eq!(complete.works.len(), 3, "{source:?}");
        }
        let capped = router
            .search_page(&q, Duration::from_secs(7), true)
            .await
            .unwrap();
        assert!(!capped.partial, "{source:?}");
        assert_eq!(capped.works.len(), 10, "{source:?}");
        assert_eq!(router.search(&q).await.unwrap(), capped);
        assert_eq!(server.seen().len(), 5, "{source:?}");
    }
}

#[tokio::test]
async fn cursor_search_distinguishes_empty_and_filtered_first_pages() {
    for provider in [Provider::Gcd, Provider::Metron] {
        for empty in [true, false] {
            let Fixture {
                _folder,
                clock,
                store,
            } = fixture().await;
            let server = Server::start(&clock, move |r, _| {
                if r.param("page") == Some("2") {
                    return Reply::ok(json!({"results":[{"id":1,"name":"Wave","series":"Wave"}]}));
                }
                let rows = if empty {
                    vec![]
                } else {
                    vec![json!({"id":2,"name":""})]
                };
                Reply::ok(json!({"results":rows,"next":"?page=2"}))
            })
            .await;
            let router = MetadataRouter::new(store, vec![make(provider, &server)]);
            for _ in 0..2 {
                let found = router
                    .search(&query(FormatFamily::Comic, "Wave"))
                    .await
                    .unwrap();
                assert!(!found.partial, "{provider:?}");
                assert_eq!(found.works.len(), usize::from(!empty));
                assert!(found.failed.is_empty());
                assert_eq!(
                    server.seen().len(),
                    if empty { 1 } else { 2 },
                    "{provider:?}"
                );
            }
        }
    }
}

#[tokio::test]
async fn book_art_uses_the_local_edition_with_matching_title_and_lead() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| {
        assert_eq!(seen.param("lang"), Some("en"));
        assert!(seen.param("fields").unwrap().contains("editions.cover_i"));
        let mut doc = dune_doc();
        doc["language"] = json!(["fre", "eng"]);
        doc["editions"] = json!({"docs":[
            {"title":"Dune","author_name":["Frank Herbert"],"language":["fre"],"cover_i":11},
            {"title":"Dune","author_name":["Another Writer","Frank Herbert"],"language":["eng"],"cover_i":12},
            {"title":"Another Book","author_name":["Frank Herbert"],"language":["eng"],"cover_i":13},
            {"title":"Dune","author_name":["Herbert, Frank"],"language":["eng"],"cover_i":14}
        ]});
        let mut other = doc.clone();
        other["key"] = json!("/works/OL2W");
        other["editions"]["docs"].as_array_mut().unwrap().pop();
        let mut same_language = other.clone();
        same_language["key"] = json!("/works/OL3W");
        same_language["language"] = json!(["eng"]);
        Reply::ok(json!({"docs":[doc,other,same_language]}))
    }).await;
    let rows = make(Provider::OpenLibrary, &server)
        .search(&query(FormatFamily::Book, "Dune"))
        .await
        .unwrap();
    assert_eq!(
        rows[0].cover_url.as_deref(),
        Some("https://covers.openlibrary.org/b/id/14-L.jpg")
    );
    assert_eq!(rows[1].cover_url, None);
    assert_eq!(rows[2].cover_url, None);
}

#[tokio::test]
async fn short_local_editions_keep_the_work_title_as_an_alias_and_their_own_art() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| {
        Reply::ok(json!({"docs":[
            {"key":"/works/OL450063W","title":"Frankenstein; or, The Modern Prometheus",
             "author_name":["Mary Shelley"],"first_publish_year":1818,"edition_count":2000,
             "editions":{"docs":[
                {"title":"Frankenstein","language":["fre"],"author_name":["Mary Shelley"],"cover_i":10},
                {"title":"Frankenstein","language":["eng"],"author_name":["Another Writer"],"cover_i":11},
                {"title":"Frankenstein","language":["eng"],"author_name":["Mary Shelley"],"cover_i":12513880}
             ]}},
            {"key":"/works/OL3W","title":"High-Tide: A Novel","author_key":["OL4A"],"cover_i":15,
             "editions":{"docs":[{"title":"High Tide","author_key":["OL4A"],"language":["eng"],"cover_i":15}]}}
        ]}))
    }).await;
    let provider = make(Provider::OpenLibrary, &server);
    let queries = [
        "Mary Shelley's Frankenstein",
        "Mary Shelley’s Frankenstein",
        "Frankenstein by Mary Shelley",
        "Mary Shelley Frankenstein",
        "Mary Shelley",
    ];
    for text in queries {
        let rows = provider
            .search(&query(FormatFamily::Book, text))
            .await
            .unwrap();
        let novel = &rows[0];
        assert_eq!(novel.external_id, "OL450063W");
        assert_eq!(novel.title, "Frankenstein", "{text}");
        assert_eq!(novel.aliases, ["Frankenstein; or, The Modern Prometheus"]);
        assert_eq!(
            novel.cover_url.as_deref(),
            Some("https://covers.openlibrary.org/b/id/12513880-L.jpg")
        );
        assert_eq!(rows[1].title, "High Tide");
        assert_eq!(rows[1].aliases, ["High-Tide: A Novel"]);
    }
    // A work lookup could replace the matching edition with a different cover.
    assert_eq!(server.seen().len(), queries.len());
}

#[tokio::test]
async fn a_translated_edition_needs_the_requested_title_and_credit() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| {
        let work = |id, title, creator| json!({
            "key":format!("/works/OL{id}W"), "title":title, "author_name":[creator],
            "editions":{"docs":[{"title":"High Tide","author_name":[creator],"language":["eng"],"cover_i":50}]}
        });
        Reply::ok(json!({"docs":[
            work(1, "High Tide Vol. 2", "A. Writer"),
            work(2, "満潮", "Other Writer"),
            work(3, "満潮", "A. Writer")
        ]}))
    }).await;
    let provider = make(Provider::OpenLibrary, &server);
    for text in [
        "High-Tide by A. Writer",
        "A. Writer’s High Tide",
        "A. Writer High Tide",
    ] {
        let rows = provider
            .search(&query(FormatFamily::Book, text))
            .await
            .unwrap();
        assert_eq!(rows[0].title, "High Tide Vol. 2");
        assert_eq!(rows[0].cover_url, None);
        assert_eq!(rows[1].title, "満潮");
        assert_eq!(rows[1].cover_url, None);
        assert_eq!(rows[2].title, "High Tide", "{text}");
        assert_eq!(rows[2].aliases, ["満潮"]);
        assert_eq!(
            rows[2].cover_url.as_deref(),
            Some("https://covers.openlibrary.org/b/id/50-L.jpg")
        );
    }
}

#[tokio::test]
async fn byline_art_is_chosen_by_work_id_independently_of_the_query() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| {
        let mut doc = dune_doc();
        let image = match seen.param("q") {
            Some("Dune by Frank Herbert") => 11,
            Some("key:\"/works/OL893414W\"") => 22,
            query => panic!("unexpected lookup {query:?}"),
        };
        doc["editions"] = json!({"docs":[
            {"title":"Dune","author_name":["Frank Herbert"],"language":["eng"],"cover_i":image}
        ]});
        Reply::ok(json!({"docs":[doc]}))
    })
    .await;
    let rows = make(Provider::OpenLibrary, &server)
        .search(&query(FormatFamily::Book, "Dune by Frank Herbert"))
        .await
        .unwrap();
    assert_eq!(
        rows[0].cover_url.as_deref(),
        Some("https://covers.openlibrary.org/b/id/22-L.jpg")
    );
}

#[tokio::test]
async fn gcd_sequential_misses_are_complete_cached_and_respect_retry_after() {
    let Fixture {
        _folder,
        clock,
        store,
    } = fixture().await;
    let server = Server::start(&clock, |_, n| match n {
        0 => Reply::status(429, "").with("retry-after", 300),
        _ => Reply::ok(json!({"count":0,"next":null,"results":[]})),
    })
    .await;
    let router = MetadataRouter::new(store, vec![make(Provider::Gcd, &server)]);
    let miss = |i| query(FormatFamily::Comic, &format!("Unknown {i}"));
    for i in 0..2 {
        assert!(matches!(
            router.search(&miss(i)).await,
            Err(MetadataError::Busy { .. })
        ));
    }
    assert_eq!(server.seen().len(), 1);
    clock.advance(300_000);
    for _ in 0..2 {
        for i in 0..40 {
            let found = router.search(&miss(i)).await.unwrap();
            assert!(found.works.is_empty() && !found.partial);
        }
    }
    assert_eq!(server.seen().len(), 41);
}

#[tokio::test]
async fn abbreviated_volume_keeps_only_its_own_confirmed_edition_art() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| {
        let volume = |id, cover| json!({
            "key":format!("/works/OL{id}W"), "title":format!("High Tide Vol. {id}"),
            "author_key":["OL4A"], "cover_i":id,
            "editions":{"docs":[{"title":"High Tide","author_key":["OL4A"],"language":["eng"],"cover_i":cover}]}
        });
        Reply::ok(json!({"docs":[volume(1,1),volume(2,1)]}))
    }).await;
    let rows = make(Provider::OpenLibrary, &server)
        .search(&query(FormatFamily::Book, "High Tide"))
        .await
        .unwrap();
    assert_eq!(rows[0].title, "High Tide Vol. 1");
    assert_eq!(
        rows[0].cover_url.as_deref(),
        Some("https://covers.openlibrary.org/b/id/1-L.jpg")
    );
    assert_eq!(rows[1].cover_url, None);
}

#[tokio::test]
async fn shortened_open_library_titles_keep_their_subtitles_after_a_cache_upgrade() {
    let clock = ManualClock::new();
    let root = TempDir::new().unwrap();
    let store = store(root.path(), &clock).await;
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(root.path().join("acquire.db")),
    )
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO metadata_searches(provider,query,external_ids_json,expires_at)
                 VALUES ('open_library','v9|en|book|0|10|batman','[]',?)",
    )
    .bind(common::START + DAY)
    .execute(&db)
    .await
    .unwrap();
    let server = Server::start(&clock, |r, _| {
        assert!(r.param("fields").unwrap().split(',').any(|f| f == "editions.subtitle"));
        let docs: Vec<_> = ["BATMAN: Hush", "Batman; Hush"].iter().enumerate().map(|(i,title)| {
            json!({"key":format!("/works/OL{}W", i+1),"title":title,"author_name":["Jeph Loeb"],
                   "editions":{"docs":[{"title":"Batman","author_name":["Jeph Loeb"],"language":["eng"]}]}})
        }).collect();
        Reply::ok(json!({"docs":docs}))
    }).await;
    let router = MetadataRouter::new(store, vec![make(Provider::OpenLibrary, &server)]);
    for _ in 0..2 {
        let found = router
            .search(&query(FormatFamily::Book, "Batman"))
            .await
            .unwrap();
        assert_eq!(found.works.len(), 2);
        for row in found.works {
            assert_eq!(row.title, "Batman");
            assert_eq!(row.subtitle(), Some("Hush"));
        }
    }
    assert_eq!(server.seen().len(), 1);
}

#[tokio::test]
async fn strip_search_filters_structured_categories_and_preserves_matched_aliases() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |_, _| Reply::ok(json!({"results":[
        {"record":{"series_id":1,"title":"Original","type":"Manga"},"hit_title":"Wave"},
        {"record":{"series_id":2,"title":"Wave","type":"Doujinshi"}},
        {"record":{"series_id":3,"title":"Wave","type":"Manga","adult":true}},
        {"record":{"series_id":4,"title":"Wave","type":"Manhwa","genres":[{"genre":"Doujinshi"}]}}
    ]}))).await;
    let mu = make(Provider::MangaUpdates, &server);
    let rows = mu
        .search(&query(FormatFamily::Manga, "Wave"))
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].aliases, ["Wave"]);
    assert!(
        mu.search(&query(FormatFamily::Webtoon, "Wave"))
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        mu.search(&SearchQuery {
            categories: readwan_acquire::metadata::SearchCategories {
                doujinshi: true,
                adult: false
            },
            ..query(FormatFamily::Manga, "Wave")
        })
        .await
        .unwrap()
        .len(),
        2
    );
    let server = Server::start(&clock, |_, _| {
        let row = |id| json!({"id":id,"format":"MANGA","title":{"english":"Wave"},"countryOfOrigin":"JP",
            "siteUrl":"https://anilist.co/manga/1","isAdult":id==2,"genres":if id==3 {vec!["Hentai"]} else {vec![]},
            "tags":[{"name":if id==4 {"Doujinshi"} else {"Travel"}}]});
        Reply::ok(json!({"data":{"Page":{"media":[row(1),row(2),row(3),row(4)]}}}))
    }).await;
    let ani = make(Provider::AniList, &server);
    for title in [
        "Young Adult Matters",
        "How to Be an Adult",
        "Wave Doujinshi",
        "Hentai",
        "Adult",
        "Wave",
    ] {
        for (adult, doujinshi, total) in [
            (false, false, 1),
            (true, false, 3),
            (false, true, 2),
            (true, true, 4),
        ] {
            let mut q = query(FormatFamily::Manga, title);
            q.categories = readwan_acquire::metadata::SearchCategories { adult, doujinshi };
            let rows = ani.search(&q).await.unwrap();
            assert_eq!(rows.len(), total);
            assert_eq!(
                server.seen().last().unwrap().json()["query"]
                    .as_str()
                    .unwrap()
                    .contains("isAdult: false"),
                !adult
            );
            assert_eq!(
                mu.search(&q).await.unwrap().len(),
                1 + usize::from(adult) + usize::from(doujinshi)
            );
        }
    }
}

#[tokio::test]
async fn exact_titles_prefer_designated_work_art_over_a_conflicting_scan() {
    let clock = ManualClock::new();
    let server = Server::start(&clock, |seen, _| {
        assert!(seen.param("fields").unwrap().contains("cover_edition_key"));
        Reply::ok(json!({"docs":[
            {"key":"/works/OL1W","title":"Travels","author_key":["OL1A"],"cover_edition_key":"OL5M","cover_i":11,
             "editions":{"docs":[{"title":"Travels","author_key":["OL1A"],"language":["eng"],"cover_i":12}]}},
            {"key":"/works/OL2W","title":"Travels","subtitle":"Home","author_key":["OL1A"],"cover_i":21,
             "editions":{"docs":[{"title":"Travels","subtitle":"Away","author_key":["OL1A"],"language":["eng"],"cover_i":22}]}},
            {"key":"/works/OL3W","title":"Travels","author_key":["OL1A"],"cover_edition_key":"OL7M","cover_i":31,
             "editions":{"docs":[{"title":"Travels","author_key":["OL1A"],"language":["eng"],"cover_i":32,"ia":["travels0000auth"]}]}}
        ]}))
    }).await;
    let rows = make(Provider::OpenLibrary, &server)
        .search(&query(FormatFamily::Book, "Travels"))
        .await
        .unwrap();
    assert_eq!(
        rows[0].cover_url.as_deref(),
        Some("https://covers.openlibrary.org/b/id/11-L.jpg")
    );
    assert_eq!(
        rows[2].cover_url.as_deref(),
        Some("https://covers.openlibrary.org/b/id/32-L.jpg")
    );
    assert_eq!(rows[1].cover_url, None);
}

#[tokio::test]
async fn apple_comic_volume_keeps_the_search_page_and_full_details_during_an_outage() {
    let Fixture { clock, store, _folder } = fixture().await;
    let apple = Server::start(&clock, |seen, before| {
        if before >= 2 {
            return Reply::status(503, "").with("retry-after", 300);
        }
        assert_eq!(seen.path, ["/base/search", "/base/lookup"][before]);
        Reply::ok(json!({"results":[{
            "kind":"ebook", "trackId":11, "trackName":"Absolute Superman Vol. 2",
            "artistName":"Jason Aaron", "genreIds":["9026"], "description":"Second volume"
        }]}))
    })
    .await;
    let provider = Provider::AppleBooks;
    let router = MetadataRouter::new(store, vec![make(provider, &apple)]);
    let query = query(FormatFamily::Comic, "Absolute Superman");
    let page = router.search(&query).await.unwrap();
    assert_eq!(page.works[0].unit_kind, Some(UnitKind::Volume));
    assert_eq!(page.works[0].binding, None);
    let details = router.fetch(provider, "11").await.unwrap();
    assert_eq!(details.work, page.works[0]);
    assert_eq!(details.editions[0].kind, EditionKind::Volume);
    assert_eq!(details.editions[0].span.start(), 2.);
    assert!(!details.partial);
    assert_eq!(router.fetch(provider, "11").await.unwrap(), details);
    clock.advance(DAY - 1);
    assert_eq!(router.search(&query).await.unwrap(), page);
    clock.advance(6 * DAY);
    assert_eq!(router.fetch(provider, "11").await.unwrap(), details);
    assert_eq!(apple.seen().len(), 2, "only the initial search and lookup");
    clock.advance(1);
    assert!(router.fetch(provider, "11").await.is_err());
    assert_eq!(apple.seen()[2].path, "/base/lookup");
}

#[tokio::test]
async fn one_ebook_page_covers_both_families_through_a_comics_outage() {
    for status in [403, 429] {
        let Fixture {
            clock,
            store,
            _folder,
        } = fixture().await;
        let gcd = Server::start(&clock, move |_, _| {
            Reply::status(status, "").with("retry-after", 1219)
        })
        .await;
        let apple=Server::start(&clock, |seen,_| {
            if seen.param("term")==Some("Offline") {return Reply::status(500,"");}
            let listing=|id,name,genres:Vec<&str>|json!({"trackId":id,"kind":"ebook","trackName":name,
                "artistName":"A. Writer & B. Artist","genreIds":genres,"releaseDate":"2024-01-01",
                "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication/100x100bb.jpg"});
            Reply::ok(json!({"results":[listing(7,"Wave (1999-) #8",vec!["9026"]),
                listing(8,"Wave (1999-) #1",vec!["10015"]),listing(9,"Wave",vec!["38"]),
                {"kind":"ebook","trackId":13,"trackName":"Wave (1999-) #73",
                    "artistName":"Another Artist & A. Writer","genreIds":["9026"]},
                listing(10,"Wave",vec!["9026","10016"]),listing(11,"Wave Vol. 1: Sea",vec!["9026"]),
                {"kind":"song","trackId":12,"trackName":"Wave"}]}))
        }).await;
        let router = MetadataRouter::new(
            store,
            vec![
                make(Provider::AppleBooks, &apple),
                make(Provider::Gcd, &gcd),
            ],
        );
        let book = query(FormatFamily::Book, "Wave");
        let comic = query(FormatFamily::Comic, "Wave");
        let (b, c) = tokio::join!(router.search(&book), router.search(&comic));
        let c = c.unwrap();
        assert_eq!(b.unwrap().works.len(), 1);
        assert!(!c.partial);
        assert_eq!(c.failed.len(), 1);
        assert_eq!(c.works.len(), 2);
        let run = &c.works[0];
        assert_eq!(run.title, "Wave");
        assert_eq!(run.first_year, Some(1999));
        assert_eq!(run.creators, ["A. Writer", "B. Artist"]);
        assert_eq!(run.external_id, "8");
        assert_eq!(c.works[1].title, "Wave");
        assert_eq!(c.works[1].unit_kind, Some(UnitKind::Volume));
        assert!(run.cover_url.as_ref().unwrap().ends_with("/600x600bb.jpg"));
        assert_eq!(router.search(&comic).await.unwrap().works, c.works);
        assert_eq!(apple.seen().len(), 1);
        assert_eq!(apple.seen()[0].param("media"), Some("ebook"));
        assert!(
            router
                .search(&query(FormatFamily::Comic, "Offline"))
                .await
                .is_err()
        );
        assert_eq!(gcd.seen().len(), 1);
        assert_eq!(
            router
                .fetch(Provider::AppleBooks, "8")
                .await
                .unwrap()
                .editions[0]
                .span
                .start(),
            1.
        );
    }
}

#[tokio::test]
async fn vertical_format_uses_the_tag_and_explicit_filters_survive_retries_and_cache() {
    let Fixture {
        clock,
        store,
        _folder,
    } = fixture().await;
    let dex=Server::start(&clock, |seen,n|{
        if n.is_multiple_of(2) { return Reply::status(503,""); }
        let entry=|n,rating,tag|json!({"id":format!("00000000-0000-0000-0000-{n:012}"),
            "attributes":{"title":{"en":"Wave"},"contentRating":rating,"tags":[{"id":tag}],"lastChapter":"280","originalLanguage":"en"},
            "relationships":[{"type":"author","attributes":{"name":"Rachel Smythe"}},{"type":"cover_art","attributes":{"fileName":"cover.jpg"}}]});
        let entries = [
            entry(1,"safe","3e2b8dae-350e-4ab8-a8ce-016e844b9f0d"),
            entry(2,"suggestive",""), entry(3,"erotica",""),entry(4,"safe","b13b2a48-c720-44a9-9c77-39c9979373fb")];
        if let Some(id) = seen.path.strip_prefix("/base/manga/") {
            let item = entries.iter().find(|item| item["id"] == id).unwrap();
            return Reply::ok(json!({"result":"ok","data":item}));
        }
        Reply::ok(json!({"result":"ok","total":4,"data":entries}))
    }).await;
    let router = MetadataRouter::new(store, vec![make(Provider::MangaDex, &dex)]);
    for name in [
        "Young Adult Matters",
        "How to Be an Adult",
        "Doujinshi",
        "Hentai",
    ] {
        let mut q = query(FormatFamily::Manga, name);
        assert_eq!(router.search(&q).await.unwrap().works.len(), 1);
        q.family = FormatFamily::Webtoon;
        let rows = router.search(&q).await.unwrap().works;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].creators, ["Rachel Smythe"]);
        assert_eq!(rows[0].unit_count, Some(280));
        assert_eq!(
            rows[0].cover_url.as_deref(),
            Some(
                "https://uploads.mangadex.org/covers/00000000-0000-0000-0000-000000000001/cover.jpg.512.jpg"
            )
        );
        q.family = FormatFamily::Manga;
        q.categories.adult = true;
        q.categories.doujinshi = true;
        assert_eq!(router.search(&q).await.unwrap().works.len(), 3);
        q.categories = Default::default();
        assert_eq!(router.search(&q).await.unwrap().works.len(), 1);
    }
    let calls = dex.seen();
    assert_eq!(calls.len(), 16);
    for (n, call) in calls.iter().enumerate() {
        let values = |key: &str| {
            call.query
                .iter()
                .filter(|(k, _)| k == key)
                .map(|(_, v)| v.as_str())
                .collect::<Vec<_>>()
        };
        assert_eq!(values("includes[]"), ["cover_art", "author"]);
        if n % 4 < 2 {
            assert_eq!(values("contentRating[]"), ["safe", "suggestive"]);
            assert!(call.param("excludedTags[]").is_some());
        } else {
            assert_eq!(values("contentRating[]").len(), 4);
            assert!(call.param("excludedTags[]").is_none());
        }
    }
    // Search rows count as complete details until the search cache expires.
    clock.advance(DAY + 1);
    for n in [3, 4] {
        let id = format!("00000000-0000-0000-0000-{n:012}");
        let details = router.fetch(Provider::MangaDex, &id).await.unwrap();
        assert_eq!(dex.seen().last().unwrap().path, format!("/base/manga/{id}"));
        assert_eq!(details.work.external_id, id);
        assert_eq!(details.work.evidence.doujinshi, n == 4);
    }
}

#[tokio::test]
async fn smart_quotes_are_normalized_for_both_catalogue_queries() {
    let Fixture {
        _folder,
        clock,
        store,
    } = fixture().await;
    let server = Server::start(&clock, |_, _| Reply::ok(json!({"docs":[],"results":[]}))).await;
    let router = MetadataRouter::new(
        store,
        vec![
            make(Provider::AppleBooks, &server),
            make(Provider::OpenLibrary, &server),
        ],
    );
    let q = query(FormatFamily::Book, "  ‘Ender’s Game’  ");
    router
        .search_for(
            &q,
            " “The Hitchhiker’s Guide” ",
            Duration::from_secs(2),
            false,
        )
        .await
        .unwrap();
    let seen = server.seen();
    assert_eq!(seen.len(), 2);
    assert!(
        seen.iter()
            .any(|r| r.param("term") == Some("\"The Hitchhiker's Guide\""))
    );
    assert!(seen.iter().any(|r| r.param("q") == Some("'Ender's Game'")));
}
