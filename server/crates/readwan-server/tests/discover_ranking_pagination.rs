#[allow(dead_code, reason = "only the local HTTP harness is needed")]
#[path = "server/common.rs"]
mod common;

use axum::{
    Json, Router,
    extract::Query,
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
};
use common::Instance;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

async fn catalogue(mirror: Router, extra_provider: Option<&str>) -> Instance {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mirror).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("catalogue.json");
    let mut config = json!({"local_catalogue":true, "gcd_url":base, "open_library_url":base, "mangaupdates_url":base});
    if extra_provider == Some("apple_books_url") {
        config["apple_books_url"] = json!(base);
    } else if let Some(provider) = extra_provider {
        fs::write(dir.path().join("key"), "test").unwrap();
        config[provider] = json!({"url":base,"key_file":"key"});
    }
    fs::write(&path, config.to_string()).unwrap();
    Instance::new(dir, &["--acquire-config", path.to_str().unwrap()]).await
}

#[tokio::test]
async fn exact_book_titles_lead_and_other_authors_keep_their_cards() {
    let mirror = Router::new().route("/search.json", get(|Query(params): Query<HashMap<String,String>>| async move {
        let docs = if params["q"] == "Dune" {
            json!([
                {"key":"/works/OL1W","title":"Study Guide: Dune","author_name":["BookCaps"],"cover_i":77},
                {"key":"/works/OL2W","title":"Dune","author_name":["Frank Herbert"],"edition_count":42,"cover_i":78}
            ])
        } else {
            json!([
                {"key":"/works/OL3W","title":"The Law of Contracts","author_name":["Samuel Williston"],"edition_count":42},
                {"key":"/works/OL4W","title":"A Summary of the Law of Contracts","author_name":["C. C. Langdell"]}
            ])
        };
        Json(json!({"docs":docs}))
    }));
    let app = catalogue(mirror, None).await;
    for (query, author, other) in [
        (
            "A Summary of the Law of Contracts",
            "C. C. Langdell",
            None,
        ),
        ("Dune", "Frank Herbert", Some("BookCaps")),
    ] {
        let path = format!("/api/discover?q={}&format=book", query.replace(' ', "+"));
        let result = app.json(&path, &[]).await;
        let cards = result["works"].as_array().unwrap();
        assert_eq!(cards.len(), 1 + usize::from(other.is_some()));
        assert_eq!(cards[0]["title"], query);
        assert_eq!(cards[0]["creators"][0], author);
        if let Some(other) = other {
            assert_eq!(cards[1]["creators"][0], other);
            assert_ne!(cards[0]["workKey"], cards[1]["workKey"]);
        }
    }
}

#[tokio::test]
async fn empty_cursor_pages_complete_and_cache_but_failed_continuations_retry() {
    for metron in [false, true] {
        for (interrupted, filtered) in [(false, false), (true, false), (false, true)] {
            let requests = Arc::new(AtomicUsize::new(0));
            let calls = requests.clone();
            let pages = get(move |Query(params): Query<HashMap<String, String>>| {
                calls.fetch_add(1, Ordering::SeqCst);
                async move {
                    let wave = json!({"id":71, "series":"Wave","name":"Wave","year_began":2020});
                    let body = match params.get("page").map(String::as_str) {
                        None if filtered => {
                            json!({"results":[{"id":72,"name":""}],"next":"?page=2"})
                        }
                        None => json!({"results":[wave],"next":"?page=2"}),
                        Some("2") if filtered => json!({"results":[wave]}),
                        Some("2") if !interrupted => json!({"results":[],"next":"?page=3"}),
                        _ => return (StatusCode::NOT_FOUND, Json(Value::Null)),
                    };
                    (StatusCode::OK, Json(body))
                }
            });
            let gcd = "/series/name/Wave/";
            let mirror = if metron {
                Router::new()
                    .route(gcd, get(|| async { Json(json!([])) }))
                    .route("/series/", pages)
            } else {
                Router::new().route(gcd, pages)
            };
            let app = catalogue(mirror, metron.then_some("metron")).await;
            for attempt in 1..=2 {
                let result = app.json("/api/discover?q=Wave&format=comic", &[]).await;
                assert_eq!(result["partial"], interrupted, "{result}");
                let families = if interrupted {
                    json!(["comic"])
                } else {
                    json!([])
                };
                assert_eq!(result["partialFamilies"], families);
                assert_eq!(result["failedFamilies"], families);
                assert_eq!(result["works"].as_array().unwrap().len(), 1);
                assert_eq!(result["works"][0]["title"], "Wave");
                assert_eq!(
                    requests.load(Ordering::SeqCst),
                    if interrupted { attempt * 2 } else { 2 }
                );
            }
        }
    }
}

#[tokio::test]
async fn covered_alternatives_lead_missing_art() {
    for covered_exact in [true, false] {
        let mirror = Router::new().route("/search.json", get(move || async move {
            let mut docs = vec![
                json!({"key":"/works/OL1W","title":"Wave","author_name":["  Lee   Ray ", "LEE RAY", " "]}),
                json!({"key":"/works/OL2W","title":"Wave : a story","author_name":["Kay"],"cover_i":2}),
            ];
            if covered_exact {
                docs.push(json!({"key":"/works/OL3W","title":"Wave","author_name":["Kim"],"cover_i":3}));
            }
            Json(json!({"docs":docs}))
        }));
        let app = catalogue(mirror, None).await;
        let url = "/api/discover?q=Wave&format=book";
        let result = app.json(url, &[]).await;
        let order: Vec<_> = result["works"].as_array().unwrap().iter()
            .map(|c| (c["title"].as_str().unwrap(), c["creators"].clone(), c["coverPresent"] == true))
            .collect();
        let exact = ("Wave", json!(["Lee Ray"]), false);
        let alternative = ("Wave: A story", json!(["Kay"]), true);
        if covered_exact {
            assert_eq!(order, [("Wave", json!(["Kim"]), true), alternative, exact]);
        } else {
            assert_eq!(order, [alternative, exact]);
        }
        assert_eq!(app.json(url, &[]).await, result);
    }
}

fn manga(id: u64, title: &str, covered: bool) -> Value {
    let mut record = json!({"series_id":id, "title":title, "type":"Manga"});
    if covered {
        record["image"] = json!({"url":{"original":format!("https://cdn.mangaupdates.com/image/{id}.jpg")}});
    }
    json!({"record":record})
}

async fn manga_search(query: &str, results: Vec<Value>) -> Vec<Value> {
    let mirror = Router::new().route(
        "/series/search",
        post(move || async move { Json(json!({"results":results})) }),
    );
    let app = catalogue(mirror, None).await;
    let result = app.json(&format!("/api/discover?q={query}&format=manga"), &[]).await;
    assert_eq!(result["partial"], false, "{result}");
    result["works"].as_array().unwrap().clone()
}

#[tokio::test]
async fn bare_exact_manga_survives_three_covered_prefix_matches() {
    let cards = manga_search(
        "Moonwake",
        vec![
            manga(1, "Moonwake", false),
            manga(2, "Moonwake Returns", true),
            manga(3, "Moonwake Nights", true),
            manga(4, "Moonwake Dawn", true),
            manga(5, "Moonwake Annual", false),
        ],
    )
    .await;
    assert_eq!(cards.len(), 4, "{cards:?}");
    assert_eq!(cards[3]["title"], "Moonwake");
    assert_eq!(cards[3]["creators"], json!([]));
    assert_eq!(cards[3]["coverPresent"], false);
    assert!(cards[..3].iter().all(|c| c["coverPresent"] == true));
}

#[tokio::test]
async fn bare_exact_year_leads_three_covered_runs_from_other_years() {
    let mirror = Router::new()
        .route(
            "/series/name/Ultimate%20Spider-Man/year/2002/",
            get(|| async {
                Json(json!([{
                    "id":1,"name":"Ultimate Spider-Man","year_began":2002,"issue_descriptors":["1","2"]
                }]))
            }),
        )
        .route(
            "/search/",
            get(|| async {
                let runs = [2000, 2009, 2024].map(|year| {
                    json!({
                        "id":year,"name":"Ultimate Spider-Man","start_year":year.to_string(),"count_of_issues":12,
                        "image":{"super_url":format!("https://comicvine.gamespot.com/{year}.jpg")}
                    })
                });
                Json(json!({"status_code":1,"results":runs}))
            }),
        );
    let app = catalogue(mirror, Some("comicvine")).await;
    let result = app
        .json("/api/discover?q=Ultimate+Spider-Man+2002&format=comic", &[])
        .await;
    assert_eq!(result["partial"], false, "{result}");
    let cards = result["works"].as_array().unwrap();
    assert_eq!(cards.len(), 4, "{result}");
    assert_eq!(cards[0]["firstYear"], 2002);
    assert_eq!(cards[0]["creators"], json!([]));
    assert_eq!(cards[0]["coverPresent"], false);
    assert!(
        cards[1..]
            .iter()
            .all(|c| c["coverPresent"] == true && c["firstYear"] != 2002)
    );
}

#[tokio::test]
async fn covered_exact_alias_promotes_illustrated_alternatives_over_missing_art() {
    let mut alias = manga(1, "Attack on Titan", true);
    alias["record"]["associated"] = json!([{"title":"Shingeki no Kyojin"}]);
    let cards = manga_search(
        "Shingeki+no+Kyojin",
        vec![
            alias,
            manga(2, "Shingeki no Kyojin", false),
            manga(3, "Shingeki no Kyojin Junior High", true),
        ],
    )
    .await;
    let order: Vec<_> = cards.iter().map(|c| c["externalId"].as_str().unwrap()).collect();
    assert_eq!(order, ["1", "3", "2"], "{cards:?}");
}

#[tokio::test]
async fn keyless_find_is_available_on_a_clean_install_and_can_be_disabled() {
    for (args, enabled) in [(&[][..], true), (&["--acquire-enabled=false"][..], false)] {
        let app = Instance::local(args).await;
        let caps = app.json("/api/capabilities", &[]).await;
        assert_eq!(caps["discoverEnabled"], enabled);
        assert_eq!(caps["acquireEnabled"], false);
        assert_eq!(app.dir.path().join("data/acquire.db").exists(), enabled);
    }
}

#[tokio::test]
async fn catalogue_spelling_recovers_the_run_without_showing_the_hint_page() {
    let mirror = Router::new()
        .route("/search.json", get(|Query(params): Query<HashMap<String, String>>| async move {
            let docs = match params["q"].as_str() {
                "Spider-Man" | "ultimate spiderman" | "Ultimate Spider-Man" => json!([
                    {"key":"/works/OL3W","title":"Ultimate Spider-Man Vol. 1","first_publish_year":2001,
                     "author_name":["Brian Michael Bendis"],"cover_i":5},
                    {"key":"/works/OL4W","title":"Spider-Man","author_name":["Other"]}
                ]),
                _ => json!([]),
            };
            Json(json!({"docs":docs}))
        }))
        .route("/series/search", post(|| async { Json(json!({"results":[
            {"record":{"series_id":5,"title":"Happy Spider","type":"Manga"}}
        ]})) }))
        .route("/series/name/{name}/", get(|axum::extract::Path(name): axum::extract::Path<String>| async move {
            Json(match name.as_str() {
                "Ultimate Spider-Man" => json!([{"id":7,"name":"Ultimate Spider-Man","language":"en",
                    "year_began":2000,"country":"us","issue_descriptors":["1","2","3"]}]),
                "ultimate spiderman" => json!([{"id":8,"name":"Ultimate Spiderman","language":"es"}]),
                _ => json!([]),
            })
        }));
    let app = catalogue(mirror, None).await;
    for query in ["Ultimte+Spider-Man", "ultimate+spiderman", "Ultimate+Spider-Man"] {
        let result = app.json(&format!("/api/discover?q={query}"), &[]).await;
        let cards = result["works"].as_array().unwrap();
        assert_eq!(cards.len(), 1, "{query}: {result}");
        assert_eq!(cards[0]["formatFamily"], "comic");
        assert_eq!(cards[0]["firstYear"], 2000);
    }
    assert_eq!(app.json("/api/discover?q=Absent+Words", &[]).await["works"], json!([]));
}

#[tokio::test]
async fn an_exact_work_with_reprints_survives_a_missing_cover() {
    let mirror = Router::new().route("/search.json", get(|| async {
        Json(json!({"docs":[
            {"key":"/works/OL1W","title":"The Stand","author_name":["Stephen King"],
                "first_publish_year":1978,"edition_count":50},
            {"key":"/works/OL2W","title":"The Stand","author_name":["Stephen King"],
                "first_publish_year":1980,"edition_count":2},
            {"key":"/works/OL3W","title":"The Stand","author_name":["Other"],"cover_i":7},
            {"key":"/works/OL4W","title":"The Stand-In","author_name":["Other"],"cover_i":8}
        ]}))
    }));
    let app = catalogue(mirror, None).await;
    let result = app.json("/api/discover?q=The+Stand&format=book", &[]).await;
    let works = result["works"].as_array().unwrap();
    assert_eq!(works.len(), 2);
    assert_eq!(works[1]["firstYear"], 1978);
    assert_eq!(works[1]["coverPresent"], false);
    assert_eq!(works[0]["coverPresent"], true);
}

#[tokio::test]
async fn corrected_book_omits_unrelated_surname_and_both_possessives_use_the_credit() {
    let mirror = Router::new().route("/search.json", get(|Query(params): Query<HashMap<String,String>>| async move {
        let docs = match params["q"].as_str() {
            "Frankenstien" => json!([
                {"key":"/works/OL1W","title":"Frankenstien","author_name":["Mary Shelley"],"edition_count":1},
                {"key":"/works/OL2W","title":"Piano Music","author_name":["A. F. Frankenstien"]},
                {"key":"/works/OL3W","title":"Frankenstein and Friends","author_name":["Another Writer"]}
            ]),
            "Frankenstein" => json!([
                {"key":"/works/OL4W","title":"Frankenstein; or, The Modern Prometheus","author_name":["Mary Shelley"],
                 "first_publish_year":1818,"edition_count":2000,"editions":{"docs":[
                    {"title":"Frankenstein","language":["eng"],"author_name":["Mary Shelley"],"cover_i":42}]}},
                {"key":"/works/OL5W","title":"Frankenstein for Kids","author_name":["Another Writer"]}
            ]),
            _ => json!([
                {"key":"/works/OL6W","title":"Dune","author_name":["Frank Herbert"],"first_publish_year":1965,"edition_count":120,"cover_i":7},
                {"key":"/works/OL7W","title":"Frank Herbert's Dune","author_name":["Other Writer"]}
            ]),
        };
        Json(json!({"docs":docs}))
    }));
    let app = catalogue(mirror, None).await;
    let result = app.json("/api/discover?q=Frankenstien&format=book", &[]).await;
    let cards = result["works"].as_array().unwrap();
    assert_eq!(cards[0]["title"], "Frankenstein");
    assert_eq!(cards[0]["firstYear"], 1818);
    assert!(!cards.iter().any(|w| w["creators"][0] == "A. F. Frankenstien"));
    assert!(!cards.iter().any(|w| w["title"] == "Frankenstein for Kids"));
    for quote in ["%27", "%E2%80%99"] {
        let result = app.json(&format!("/api/discover?q=Frank+Herbert{quote}s+Dune&format=book"), &[]).await;
        assert_eq!(result["works"][0]["title"], "Dune");
        assert_eq!(result["works"][0]["firstYear"], 1965);
    }
}

#[tokio::test]
async fn melville_queries_rank_the_novel_ahead_of_the_study_guide() {
    let mirror = Router::new().route("/search.json", get(|| async {
        Json(json!({"docs":[
            {"key":"/works/OL16062709W","title":"Herman Melville's Moby-Dick",
             "author_name":["Harold Bloom"],"edition_count":6,"cover_i":12},
            {"key":"/works/OL102749W","title":"Moby Dick","author_name":["Herman Melville"],
             "first_publish_year":1851,"edition_count":1200,"cover_i":13}
        ]}))
    }));
    let app = catalogue(mirror, None).await;
    for query in [
        "Herman Melville's Moby-Dick",
        "Herman Melville’s Moby-Dick",
        "Herman Melville Moby-Dick",
        "Moby-Dick by Herman Melville",
    ] {
        let params = url::form_urlencoded::Serializer::new(String::new()).append_pair("q", query).finish();
        let result = app.json(&format!("/api/discover?{params}&format=book"), &[]).await;
        let first = &result["works"][0];
        assert_eq!(first["externalId"], "OL102749W", "{query}: {result}");
        assert_eq!(first["firstYear"], 1851);
        assert_eq!(first["creators"][0], "Herman Melville");
    }
}

#[tokio::test]
async fn shelley_queries_rank_the_covered_original_ahead_of_a_single_edition() {
    let mirror = Router::new().route("/search.json", get(|Query(params): Query<HashMap<String,String>>| async move {
        let mut docs = vec![json!({
            "key":"/works/OL450063W","title":"Frankenstein; or, The Modern Prometheus",
            "author_name":["Mary Shelley"],"first_publish_year":1818,"edition_count":2000,"isbn":["9788594540188"],
            "editions":{"docs":[{"title":"Frankenstein","language":["eng"],
                "author_name":["Mary Shelley"],"cover_i":12513880}]}
        })];
        if params["q"] != "key:\"/works/OL450063W\"" {
            // A possessive search can select a different edition from the work lookup.
            if params["q"].ends_with("s Frankenstein") {
                docs[0]["editions"]["docs"][0]["title"] = json!("Mary Shelley's Mary Shelley's Frankenstein");
                docs[0]["editions"]["docs"][0]["cover_i"] = json!(13665290);
            }
            docs.push(json!({"key":"/works/OL34412196W","title":"Frankenstein",
                "author_name":["Mary Shelley"],"edition_count":1,"first_publish_year":2021}));
            if params["q"] == "Frankenstein" {
                docs.push(json!({"key":"/works/OL41706747W","title":"Frankenstein",
                    "author_name":["Mary Shelley"],"edition_count":8,"first_publish_year":1816}));
            }
            // The later work shares an ISBN and sorts first by catalogue ID.
            docs.push(json!({"key":"/works/OL26860869W","title":"Frankenstein",
                "author_name":["Mary Shelley"],"edition_count":85,"first_publish_year":2017,"isbn":["8594540183"]}));
        }
        Json(json!({"docs":docs}))
    }));
    let app = catalogue(mirror, None).await;
    for query in [
        "Frankenstein",
        "Mary Shelley's Frankenstein",
        "Mary Shelley’s Frankenstein",
        "Mary Shelley Frankenstein",
        "Frankenstein by Mary Shelley",
    ] {
        let params = url::form_urlencoded::Serializer::new(String::new()).append_pair("q", query).finish();
        let result = app.json(&format!("/api/discover?{params}&format=book"), &[]).await;
        let first = &result["works"][0];
        assert_eq!(first["externalId"], "OL450063W", "{query}: {result}");
        assert_eq!(first["title"], "Frankenstein");
        assert_eq!(first["firstYear"], 1818);
        assert_eq!(first["coverPresent"], true);
    }
}

#[tokio::test]
async fn a_translated_edition_with_its_own_cover_leads_sparse_namesakes() {
    let mirror = Router::new().route("/search.json", get(|| async {
        Json(json!({"docs":[
            {"key":"/works/OL1W","title":"The Brothers Karamazov","author_name":["Gary Carey"],"edition_count":1},
            {"key":"/works/OL2W","title":"Братья Карамазовы","author_name":["Фёдор Достоевский"],"author_key":["OL22242A"],
             "edition_count":397,"first_publish_year":1880,"editions":{"docs":[
                {"title":"The Karamazov Brothers","author_key":["OL22242A"],"language":["eng"],"cover_i":15274321}]}},
            {"key":"/works/OL3W","title":"The Brothers Karamazov","author_name":["Fiódor Dostoievski"],"author_key":["OL22242A"],"edition_count":1},
            {"key":"/works/OL4W","title":"Brothers Karamazov","author_name":["Fyodor Dostoyevsky"],"author_key":["OL22242A"],"edition_count":27},
            {"key":"/works/OL5W","title":"The Brothers Karamazov (The Heritage Press)","author_name":["Фёдор Михайлович Достоевский"],
             "author_key":["OL22242A"],"publisher":["Heritage"]},
            {"key":"/works/OL6W","title":"Brothers Karamazov","author_name":["Fyodor Dostoevsky"],"author_key":["OL2A"],"first_publish_year":1880}
        ]}))
    }));
    let app = catalogue(mirror, None).await;
    let result = app.json("/api/discover?q=The+Brothers+Karamazov&format=book", &[]).await;
    let cards = result["works"].as_array().unwrap();
    assert_eq!(cards.len(), 2, "{cards:?}");
    assert_eq!(cards[0]["externalId"], "OL2W");
    assert_eq!(cards[0]["creators"][0], "Fyodor Dostoyevsky");
    assert_eq!(cards[0]["coverPresent"], true);
    assert_eq!(cards[1]["creators"][0], "Gary Carey");
}

#[tokio::test]
async fn one_widely_published_work_outranks_a_namesake_split_across_records() {
    let mirror = Router::new().route("/search.json", get(|| async {
        Json(json!({"docs":[
            {"key":"/works/OL1W","title":"Dune","author_name":["Brian Herbert"],"first_publish_year":2003,
             "edition_count":11,"cover_i":1},
            {"key":"/works/OL2W","title":"Dune","author_name":["Brian Herbert"],"first_publish_year":2001,
             "edition_count":10},
            {"key":"/works/OL3W","title":"Dune","author_name":["Frank Herbert"],"first_publish_year":1965,
             "edition_count":156,"cover_i":3}
        ]}))
    }));
    let app = catalogue(mirror, None).await;
    let result = app.json("/api/discover?q=Dune&format=book", &[]).await;
    let works = result["works"].as_array().unwrap();
    assert_eq!(works.len(), 2);
    assert_eq!(works[0]["firstYear"], 1965);
    assert_eq!(works[1]["creators"][0], "Brian Herbert");
}

#[tokio::test]
async fn format_words_are_part_of_the_title_in_all_and_comics_with_or_without_year() {
    let runs = || async {
        Json(json!([
            {"id":1,"name":"Action","year_began":1976,"issue_descriptors":["1","2","3"]},
            {"id":2,"name":"Action Comics","year_began":1938,"issue_descriptors":["1","2"]}
        ]))
    };
    let mirror = Router::new()
        .route("/series/name/Action%20Comics/", get(runs))
        .route("/series/name/Action%20Comics/year/1938/", get(runs))
        .route("/search.json", get(|| async { Json(json!({"docs":[]})) }))
        .route("/series/search", post(|Json(body): Json<Value>| async move {
            assert_eq!(body["search"], "Action Comics");
            Json(json!({"results":[]}))
        }));
    let app = catalogue(mirror, None).await;
    for tab in ["", "&format=comic"] {
        for year in ["", "+1938", "+(1938)"] {
            let path = format!("/api/discover?q=Action+Comics{year}{tab}");
            let answer = app.json(&path, &[]).await;
            assert_eq!(answer["partial"], false, "{path}: {answer}");
            assert_eq!(answer["works"][0]["title"], "Action Comics", "{path}: {answer}");
            assert_eq!(answer["works"][0]["firstYear"], 1938);
        }
    }
}

#[tokio::test]
async fn manga_title_recovers_a_missing_novel_and_omits_unrelated_surnames() {
    let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
    let searches = calls.clone();
    let mirror = Router::new()
        .route("/search.json", get(move |Query(params): Query<HashMap<String, String>>| async move {
            searches.lock().unwrap().push(params["q"].clone());
            let docs = match params["q"].as_str() {
                "Dracual" => json!([{"key":"/works/OL1W","title":"Piano Music","author_name":["A. F. Dracual"]}]),
                "Dracula" => json!([
                    {"key":"/works/OL2W","title":"Dracula","author_name":["Bram Stoker"],"first_publish_year":1897,"edition_count":900,"cover_i":11},
                    {"key":"/works/OL3W","title":"Dracula for Kids","author_name":["Another Writer"]}
                ]),
                _ => json!([]),
            };
            Json(json!({"docs":docs}))
        }))
        .route("/series/search", post(|| async {
            Json(json!({"results":[manga(1, "Dracula", true), manga(2, "Dracul", true)]}))
        }))
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
    let app = catalogue(mirror, None).await;
    let result = app.json("/api/discover?q=Dracual", &[]).await;
    let works = result["works"].as_array().unwrap();
    assert_eq!(works[0]["title"], "Dracula", "{result}");
    assert_eq!(works[0]["creators"][0], "Bram Stoker", "{result}");
    assert!(!works.iter().any(|w| w["creators"][0] == "A. F. Dracual"));
    assert!(!works.iter().any(|w| w["title"] == "Dracula for Kids"));
    assert_eq!(*calls.lock().unwrap(), ["Dracual", "Dracula"]);
}

#[tokio::test]
async fn distinct_open_library_subtitles_survive_grouping_and_cache() {
    let mirror = Router::new().route("/search.json", get(|| async {
        Json(json!({"docs":[
            {"key":"/works/OL1W","title":"Batman","author_name":["Jeph Loeb"],"editions":{"docs":[
                {"title":"Batman","subtitle":"Hush","author_name":["Jeph Loeb"],"language":["eng"],"cover_i":17}]}},
            {"key":"/works/OL2W","title":"Batman","subtitle":"The Long Halloween","author_name":["Jeph Loeb"],
             "editions":{"docs":[{"title":"Batman","subtitle":"Other edition","author_name":["Jeph Loeb"],"language":["eng"]}]}},
            {"key":"/works/OL3W","title":"Batman","subtitle":"BATMAN","author_name":["Another Writer"],
             "editions":{"docs":[{"title":"Batman","subtitle":"Wrong author","author_name":["Jeph Loeb"],"language":["eng"]}]}}
        ]}))
    }));
    let app = catalogue(mirror, None).await;
    for _ in 0..2 {
        let result = app.json("/api/discover?q=Batman&format=book", &[]).await;
        let works = result["works"].as_array().unwrap();
        assert_eq!(works.len(), 3, "{result}");
        assert!(works.iter().all(|w| w["title"] == "Batman"));
        assert!(works.iter().any(|w| w["subtitle"] == "Hush"));
        assert!(works.iter().any(|w| w["subtitle"] == "The Long Halloween"));
        assert!(works.iter().any(|w| w["subtitle"].is_null()));
    }
}

#[tokio::test]
async fn hardcover_stories_with_the_same_title_and_author_keep_separate_cards() {
    let mirror = Router::new()
        .route("/search.json", get(|| async { Json(json!({"docs":[]})) }))
        .route("/graphql", post(|| async {
            Json(json!({"data":{"search":{"results":{"hits":[
                {"document":{"id":1,"slug":"halloween","title":"Batman","subtitle":"The Long Halloween",
                 "release_year":1996,"author_names":["Jeph Loeb"]}},
                {"document":{"id":2,"slug":"hush","title":"Batman","subtitle":"Hush",
                 "release_year":2002,"author_names":["Jeph Loeb"]}}
            ]}}}}))
        }));
    let app = catalogue(mirror, Some("hardcover")).await;
    for _ in 0..2 {
        let result = app.json("/api/discover?q=Batman&format=book", &[]).await;
        let cards = result["works"].as_array().unwrap();
        assert_eq!(cards.len(), 2, "{result}");
        assert_ne!(cards[0]["workKey"], cards[1]["workKey"]);
        for (year, subtitle) in [(1996, "The Long Halloween"), (2002, "Hush")] {
            let card = cards.iter().find(|c| c["firstYear"] == year).unwrap();
            assert_eq!(card["title"], "Batman");
            assert_eq!(card["subtitle"], subtitle);
        }
    }
}

#[tokio::test]
async fn hardcover_lead_uses_the_subtitle_from_its_open_library_member() {
    let mirror = Router::new()
        .route("/search.json", get(|| async {
            Json(json!({"docs":[{"key":"/works/OL1W","title":"Batman","subtitle":"Hush",
                "author_name":["Jeph Loeb"],"first_publish_year":2002,"isbn":["9780306406157"]}]}))
        }))
        .route("/graphql", post(|| async {
            Json(json!({"data":{"search":{"results":{"hits":[{"document":{
                "id":1,"slug":"hush","title":"Batman","author_names":["Jeph Loeb"],
                "release_year":2002,"users_count":55,"isbns":["9780306406157"]
            }}]}}}}))
        }));
    let app = catalogue(mirror, Some("hardcover")).await;
    for _ in 0..2 {
        let result = app.json("/api/discover?q=Batman&format=book", &[]).await;
        let cards = result["works"].as_array().unwrap();
        assert_eq!(cards.len(), 1, "{result}");
        assert_eq!(cards[0]["provider"], "hardcover", "{result}");
        assert_eq!(cards[0]["sources"].as_array().unwrap().len(), 2);
        assert_eq!(cards[0]["subtitle"], "Hush");
    }
}

#[tokio::test]
async fn every_recovery_reports_errors_and_interrupted_pages_without_losing_other_families() {
    for (query, retry, witness) in [
        ("Dracual", "Dracula", "Dracula"),
        ("Ultimte+Spider-Man", "Spider-Man", "Other"),
        ("Ultimte+Spider+Man", "Ultimate Spider Man", "Ultimate Spider Man"),
    ] {
        for interrupted in [false, true] {
            let mirror = Router::new()
                .route(
                    "/search.json",
                    get(move |Query(p): Query<HashMap<String, String>>| async move {
                        if p["q"] != retry {
                            return (StatusCode::OK, Json(json!({"docs":[]})));
                        }
                        if !interrupted || p.contains_key("page") {
                            return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({})));
                        }
                        (
                            StatusCode::OK,
                            Json(json!({"numFound":2,"docs":[{
                                "key":"/works/OL42W","title":retry,"author_name":["Writer"],"edition_count":40
                            }]})),
                        )
                    }),
                )
                .route(
                    "/series/search",
                    post(move || async move { Json(json!({"results":[manga(1, witness, true)]})) }),
                )
                .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
            let app = catalogue(mirror, None).await;
            let result = app.json(&format!("/api/discover?q={query}"), &[]).await;
            assert_eq!(result["partial"], true, "{query}: {result}");
            assert_eq!(result["failedFamilies"], json!(["book"]), "{query}: {result}");
            let visible = interrupted && retry != "Spider-Man";
            assert_eq!(
                result["unansweredFamilies"],
                if interrupted { json!([]) } else { json!(["book"]) }
            );
            assert_eq!(
                result["partialFamilies"],
                if visible { json!(["book"]) } else { json!([]) },
                "{result}"
            );
            let cards = result["works"].as_array().unwrap();
            assert_eq!(cards.iter().any(|c| c["formatFamily"] == "book"), visible);
            if witness != "Other" {
                assert!(
                    cards
                        .iter()
                        .any(|c| c["formatFamily"] == "manga" && c["title"] == witness),
                    "{result}"
                );
            }
        }
    }
}

#[tokio::test]
async fn corrected_ebook_outage_reports_both_failed_families() {
    for sibling in [Sibling::Failed, Sibling::Empty, Sibling::Unrelated] {
        let result = corrected_ebook_search(sibling).await;
        assert_eq!(result["partial"], true, "{result}");
        assert_eq!(result["failedFamilies"], json!(["book", "comic"]), "{result}");
        assert_eq!(result["unansweredFamilies"], json!(["book", "comic"]), "{result}");
        assert_eq!(result["works"][0]["formatFamily"], "manga", "{result}");
    }
}

#[tokio::test]
async fn one_corrected_ebook_request_recovers_the_book_and_comic() {
    let result = corrected_ebook_search(Sibling::Useful).await;
    assert_eq!(result["partial"], true, "{result}");
    assert_eq!(result["partialFamilies"], json!(["book", "comic"]));
    assert_eq!(result["unansweredFamilies"], json!([]));
    let cards = result["works"].as_array().unwrap();
    for (family, id) in [("book", "7"), ("comic", "8")] {
        assert!(
            cards.iter().any(|card| card["formatFamily"] == family
                && card["provider"] == "apple_books"
                && card["externalId"] == id
                && card["title"] == "Dracula"),
            "{result}"
        );
    }
}

#[derive(Clone, Copy)]
enum Sibling {
    Failed,
    Empty,
    Unrelated,
    Useful,
}

async fn corrected_ebook_search(sibling: Sibling) -> Value {
    // Keep transport retries out of the count of shared catalogue requests.
    let unavailable = || (StatusCode::SERVICE_UNAVAILABLE, [("retry-after", "300")]).into_response();
    let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
    let searches = calls.clone();
    let mirror = Router::new()
        .route("/series/search", post(|| async { Json(json!({"results":[manga(1, "Dracula", true)]})) }))
        .route("/series/name/Dracual/", get(|| async { Json(json!([])) }))
        .route("/series/name/Dracula/", get(|| async { StatusCode::FORBIDDEN }))
        .route("/search.json", get(move |Query(p): Query<HashMap<String, String>>| async move {
            if p["q"] == "Dracula" {
                return unavailable();
            }
            Json(json!({"docs":[]})).into_response()
        }))
        .route("/search", get(move |Query(p): Query<HashMap<String, String>>| async move {
            searches.lock().unwrap().push(p["term"].clone());
            if p["term"] != "Dracula" {
                return Json(json!({"results":[]})).into_response();
            }
            match sibling {
                Sibling::Failed => return unavailable(),
                Sibling::Empty => return Json(json!({"results":[]})).into_response(),
                Sibling::Unrelated => return Json(json!({"results":[
                    {"kind":"ebook","trackId":97,"trackName":"Wuthering Heights","artistName":"Emily Brontë"}
                ]})).into_response(),
                Sibling::Useful => {}
            }
            Json(json!({"results":[
                {"kind":"ebook","trackId":7,"trackName":"Dracula","artistName":"Bram Stoker","userRatingCount":900},
                {"kind":"ebook","trackId":8,"trackName":"Dracula (2010-) #1","artistName":"Other Writer","genreIds":["9026"]}
            ]})).into_response()
        }));
    let app = catalogue(mirror, Some("apple_books_url")).await;
    let result = app.json("/api/discover?q=Dracual", &[]).await;
    assert_eq!(*calls.lock().unwrap(), ["Dracual", "Dracula"], "{result}");
    result
}

#[tokio::test]
async fn a_literal_title_with_doubled_letters_gets_the_full_first_lookup() {
    let mirror = Router::new()
        .route("/search.json", get(|Query(params): Query<HashMap<String, String>>| async move {
            assert_eq!(params["q"], "The Hitchhiker's Guide to the Galaxy");
            tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
            Json(json!({"docs":[{"key":"/works/OL1W","title":params["q"],"author_name":["Douglas Adams"],"cover_i":5}]}))
        }))
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
    let app = catalogue(mirror, None).await;
    let result = app.json("/api/discover?q=The+Hitchhiker%E2%80%99s+Guide+to+the+Galaxy", &[]).await;
    assert_eq!(result["failedFamilies"], json!([]), "{result}");
    assert_eq!(result["works"][0]["title"], "The Hitchhiker's Guide to the Galaxy");
}

#[tokio::test]
async fn a_stalled_catalogue_cannot_spend_a_second_timeout_on_the_correction() {
    let mirror = Router::new()
        .route(
            "/search.json",
            get(|| async {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                Json(json!({"docs":[]}))
            }),
        )
        .route(
            "/series/search",
            post(|| async { Json(json!({"results":[manga(1, "Dracula", true)]})) }),
        )
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
    let app = catalogue(mirror, None).await;
    let reply = tokio::time::timeout(
        std::time::Duration::from_secs(7),
        app.json("/api/discover?q=Dracual", &[]),
    )
    .await
    .unwrap();
    assert_eq!(reply["partial"], true);
    assert!(reply["failedFamilies"].as_array().unwrap().contains(&json!("book")));
    assert_eq!(reply["works"][0]["title"], "Dracula");
}

#[tokio::test]
async fn trailing_creator_recovers_the_credited_comic_run() {
    let mirror = Router::new()
        .route("/search.json", get(|| async {
            Json(json!({"docs":[
                {"key":"/works/OL1W","title":"Dustcovers","author_name":["Neil Gaiman"],"edition_count":40,"cover_i":1},
                {"key":"/works/OL2W","title":"Sandman","author_name":["Neil Gaiman"],"first_publish_year":1990,
                 "edition_count":10,"cover_i":2},
                {"key":"/works/OL3W","title":"Sandman","author_name":["Neil Gaiman"],"first_publish_year":2020,
                 "edition_count":11}
            ]}))
        }))
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
        .route("/series/name/{name}/", get(|axum::extract::Path(name): axum::extract::Path<String>| async move {
            Json(if name == "Sandman" {
                json!([{"id":7,"name":"The Sandman","language":"en","year_began":1989,
                    "country":"us","issue_descriptors":["1","2","3"]}])
            } else { json!([]) })
        }));
    let app = catalogue(mirror, None).await;
    let result = app.json("/api/discover?q=Sandman+Neil+Gaiman", &[]).await;
    let cards = result["works"].as_array().unwrap();
    assert_eq!(cards.len(), 1, "{result}");
    assert_eq!(cards[0]["title"], "The Sandman");
    assert_eq!(cards[0]["formatFamily"], "comic");
    assert_eq!(cards[0]["creators"][0], "Neil Gaiman");
}

#[tokio::test]
async fn a_popular_covered_series_leads_its_printings_and_namesakes() {
    let mirror = Router::new()
        .route(
            "/search.json",
            get(|| async {
                Json(json!({"docs":[
                    {"key":"/works/OL1W","title":"Wave","author_name":["Other"],"edition_count":2,"cover_i":1},
                    {"key":"/works/OL2W","title":"Wave","subtitle":"The Tide, Vol. 1",
                     "author_name":["Writer"],"edition_count":3,"cover_i":2},
                    {"key":"/works/OL3W","title":"Wave","subtitle":"The Tide, Vol. 2",
                     "author_name":["Writer"],"edition_count":3,"cover_i":3}
                ]}))
            }),
        )
        .route(
            "/series/search",
            post(|| async {
                let mut run = manga(1, "Wave: The Tide", true);
                run["record"]["authors"] = json!([{"name":"Writer"}]);
                run["record"]["rating_votes"] = json!(5000);
                Json(json!({"results":[run]}))
            }),
        )
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
    let app = catalogue(mirror, None).await;
    let result = app.json("/api/discover?q=Wave", &[]).await;
    let cards = result["works"].as_array().unwrap();
    assert_eq!(cards.len(), 2, "{result}");
    assert_eq!(cards[0]["title"], "Wave: The Tide");
    assert_eq!(cards[0]["formatFamily"], "manga");
    assert_eq!(cards[0]["coverPresent"], true);
    assert_eq!(cards[0]["sources"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn a_later_popular_adaptation_cannot_displace_the_credited_original() {
    let mirror = Router::new()
        .route(
            "/search.json",
            get(|| async {
                Json(json!({"docs":[
                    {"key":"/works/OL1W","title":"Moby Dick","author_name":["Herman Melville"],
                     "first_publish_year":1851,"edition_count":400,"cover_i":1}
                ]}))
            }),
        )
        .route(
            "/series/search",
            post(|| async {
                let mut run = manga(1, "Moby-Dick", true);
                run["record"]["year"] = json!("2009");
                run["record"]["authors"] = json!([{"name":"Melville, Herman"},{"name":"Artist"}]);
                run["record"]["rating_votes"] = json!(5000);
                Json(json!({"results":[run]}))
            }),
        )
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
    let app = catalogue(mirror, None).await;
    let result = app.json("/api/discover?q=Moby-Dick", &[]).await;
    let cards = result["works"].as_array().unwrap();
    assert_eq!(cards.len(), 2, "{result}");
    assert_eq!(cards[0]["formatFamily"], "book");
    assert_eq!(cards[1]["formatFamily"], "manga");
    assert_eq!(cards[1]["creators"], json!(["Artist", "Melville, Herman"]));
}

#[tokio::test]
async fn complete_empty_pages_are_not_outages() {
    let mirror = Router::new()
        .route("/search.json", get(|| async { Json(json!({"docs":[]})) }))
        .route("/search", get(|| async { Json(json!({"results":[]})) }))
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
    let app = catalogue(mirror, Some("apple_books_url")).await;
    for query in ["Revlo", "Ultimte+Spider-Man"] {
        for suffix in ["", "&format=book"] {
            let result = app.json(&format!("/api/discover?q={query}{suffix}"), &[]).await;
            assert_eq!(result["partial"], false, "{result}");
            for field in ["works", "failedFamilies", "partialFamilies", "unansweredFamilies"] {
                assert_eq!(result[field], json!([]), "{field}: {result}");
            }
        }
    }
}

#[tokio::test]
async fn a_failed_sibling_is_partial_even_when_its_family_has_a_visible_card() {
    for (query, failed_query, usable) in [
        ("A Summary of the Law of Contracts", "A Summary of the Law of Contracts", "A Summary of the Law of Contracts"),
        ("Ultimte Spider-Man", "Ultimate Spider-Man", "Ultimate Spider-Man"),
        ("Ultimte Spider-Man", "Spider-Man", "Ultimte Spider-Man Guide"),
        ("Revlo", "title:(", "Revlo Guide"),
    ] {
        for sibling in [None, Some("Wuthering Heights"), Some(usable)] {
            let calls = Arc::new(AtomicUsize::new(0));
            let attempts = calls.clone();
            let mirror = Router::new()
                .route(
                    "/search.json",
                    get(move |Query(p): Query<HashMap<String, String>>| async move {
                        if failed_query == "Ultimate Spider-Man" && p["q"] == "Spider-Man" {
                            // The compound witnesses a correction. It is not itself a result.
                            return Json(json!({"docs":[{"key":"/works/OL88W","title":failed_query}]})).into_response();
                        }
                        if p["q"].starts_with(failed_query) {
                            attempts.fetch_add(1, Ordering::SeqCst);
                            return (StatusCode::SERVICE_UNAVAILABLE, [("retry-after", "300")]).into_response();
                        }
                        Json(json!({"docs":[]})).into_response()
                    }),
                )
                .route(
                    "/search",
                    get(move |Query(p): Query<HashMap<String, String>>| async move {
                        let rows: Vec<_> = if failed_query == "Ultimate Spider-Man" && p["term"] != failed_query {
                            vec![]
                        } else {
                            sibling
                                .into_iter()
                                .map(|title| {
                                    json!({"kind":"ebook","trackId":777,
                            "trackName":title,"artistName":"A Writer","userRatingCount":300,
                            "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication1/100x100bb.jpg"})
                                })
                                .collect()
                        };
                        Json(json!({"results":rows}))
                    }),
                )
                .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
                .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
            let app = catalogue(mirror, Some("apple_books_url")).await;
            for suffix in ["", "&format=book"] {
                let path = format!("/api/discover?q={}{}", query.replace(' ', "+"), suffix);
                let result = app.json(&path, &[]).await;
                let missing = sibling != Some(usable);
                let families = if missing { json!(["book"]) } else { json!([]) };
                assert_eq!(result["partial"], true, "{path} {sibling:?}: {result}");
                assert_eq!(result["failedFamilies"], json!(["book"]), "{path} {sibling:?}: {result}");
                assert_eq!(result["unansweredFamilies"], families, "{path} {sibling:?}: {result}");
                assert_eq!(result["partialFamilies"], if missing { json!([]) } else { json!(["book"]) });
                assert_eq!(result["works"].as_array().unwrap().iter().any(|w| w["formatFamily"] == "book"), !missing);
            }
            assert!(calls.load(Ordering::SeqCst) > 0, "{query}");
        }
    }
}

#[tokio::test]
async fn language_filters_only_the_catalogue_codes_even_on_exact_matches() {
    let mirror = Router::new().route(
        "/search.json",
        get(|| async {
            let docs: Vec<_> = [
                ("Revolutions (The French Revolution)", "eng"),
                ("Revolutions (The Industrial Revolution)", "eng"),
                ("Revolutions (The Russian Revolution)", "eng"),
                ("Revolutions (The American Revolution)", "eng"),
                ("Revolutions", "fre"),
                ("Revolutions (English Edition)", "rus"),
                ("Revolutions Abroad", "jpn"),
            ]
            .into_iter()
            .enumerate()
            .map(|(i, (title, code))| {
                json!({
                    "key":format!("/works/OL{}W",i+1),"title":title,"author_name":[format!("Writer {i}")],
                    "first_publish_year":2020+i,"language":[code],"cover_i":123+i,"edition_count":40
                })
            })
            .collect();
            Json(json!({"docs":docs}))
        }),
    );
    let app = catalogue(mirror, None).await;
    for lang in ["", "&lang=en", "&lang=any"] {
        let result = app.json(&format!("/api/discover?q=Revolutions&format=book{lang}"), &[]).await;
        let works = result["works"].as_array().unwrap();
        assert_eq!(works.len(), if lang == "&lang=any" { 7 } else { 4 }, "{result}");
        for id in 1..=4 {
            assert!(works.iter().any(|w| w["externalId"] == format!("OL{id}W")));
        }
        assert_eq!(result["partial"], false);
    }
}

#[tokio::test]
async fn unrestricted_display_tracks_cannot_restore_a_filtered_language() {
    let mirror = Router::new().route(
        "/search.json",
        get(|| async {
            Json(json!({"docs":[
                {"key":"/works/OL1W","title":"Tide","author_name":["A Writer"],"first_publish_year":2000,
                 "language":["eng"],"cover_i":123,"edition_count":40},
                {"key":"/works/OL2W","title":"Tide","author_name":["A Writer"],"first_publish_year":1980,
                 "language":["fre"],"edition_count":1}
            ]}))
        }),
    );
    let app = catalogue(mirror, None).await;
    for (lang, year) in [("any", 1980), ("en", 2000), ("any", 1980)] {
        let result = app.json(&format!("/api/discover?q=Tide&format=book&lang={lang}"), &[]).await;
        assert_eq!(result["works"].as_array().unwrap().len(), 1, "{result}");
        assert_eq!(result["works"][0]["firstYear"], year, "{result}");
    }
}

async fn serial_catalogue(mirror: Router) -> Instance {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mirror).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    fs::write(
        &path,
        json!({"local_catalogue":true,"anilist_url":format!("{base}/graphql"),
        "mangadex_url":base,"mangaupdates_url":base,"gcd_url":base,"open_library_url":base})
        .to_string(),
    )
    .unwrap();
    Instance::new(dir, &["--acquire-config", path.to_str().unwrap()]).await
}

#[tokio::test]
async fn transitive_links_keep_one_covered_work_on_cold_and_cached_searches() {
    use readwan_acquire::metadata::WorkRecord;
    let rows: [WorkRecord; 3] =
        serde_json::from_str(include_str!("../../readwan-acquire/src/rules/discover/fixtures/uzumaki.json")).unwrap();
    let [a, b, c] = &rows;
    let aliases: Vec<_> = b.aliases.iter().map(|name| json!({"en":name})).collect();
    let file = b.cover_url.as_ref().unwrap().rsplit('/').next().unwrap().trim_end_matches(".512.jpg");
    let pages = [
        json!({"data":{"Page":{"media":[{
            "id":a.external_id.parse::<u64>().unwrap(),"title":{"english":a.title},"synonyms":a.aliases,
            "format":"MANGA","countryOfOrigin":a.evidence.country,"status":"FINISHED","startDate":{"year":a.first_year},
            "popularity":a.evidence.popularity,"chapters":a.evidence.chapters,"volumes":a.evidence.volumes,
            "siteUrl":a.attribution_url,"coverImage":{"large":a.cover_url},"description":a.description,
            "staff":{"edges":[{"role":"Story","node":{"name":{"full":a.creators[0],"native":a.evidence.native_creators[0]}}}]}
        }]}}}),
        json!({"result":"ok","data":[{"id":b.external_id,"relationships":[
            {"type":"author","attributes":{"name":b.creators[0]}},{"type":"cover_art","attributes":{"fileName":file}}
        ],"attributes":{
            "title":{"en":b.title},"altTitles":aliases,"status":b.status,"year":b.first_year,
            "links":{"al":a.external_id,"mu":"zkujs9t"},"contentRating":"safe","lastChapter":"19","lastVolume":"3",
            "description":{"en":b.description}
        }}]}),
        json!({"results":[{"record":{
            "series_id":c.external_id.parse::<u64>().unwrap(),"title":c.title,"type":"Manga","year":"1998",
            "url":c.attribution_url,"rating_votes":c.evidence.popularity,"description":c.description,
            "image":{"url":{"original":c.cover_url}}
        }}]}),
    ];
    // Release the three HTTP responses in each order. The router collects them in
    // configured order, so also compare the persisted records to the full capture.
    for order in [[0,1,2], [0,2,1], [1,0,2], [1,2,0], [2,0,1], [2,1,0]] {
        for tab in ["", "&format=manga"] {
            let (step, _) = tokio::sync::watch::channel(0_usize);
            let response = |index: usize| {
                let step = step.clone();
                let page = pages[index].clone();
                let position = order.iter().position(|&i| i == index).unwrap();
                move || {
                    let step = step.clone();
                    let page = page.clone();
                    async move {
                        step.subscribe().wait_for(|&n| n >= position).await.unwrap();
                        step.send_modify(|n| *n += 1);
                        Json(page)
                    }
                }
            };
            let mirror = Router::new()
                .route("/graphql", post(response(0)))
                .route("/manga", get(response(1)))
                .route("/series/search", post(response(2)))
                .route("/search.json", get(|| async { Json(json!({"docs":[]})) }))
                .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
            let app = serial_catalogue(mirror).await;
            for _ in 0..2 {
                let page = app.json(&format!("/api/discover?q=Uzumaki{tab}"), &[]).await;
                assert_eq!(page["failedFamilies"], json!([]), "{order:?} {tab} {page}");
                assert_eq!(page["partial"], false);
                assert_eq!(page["works"].as_array().unwrap().len(), 1, "{page}");
                let card = &page["works"][0];
                assert_eq!(card["workKey"], "cw_1458b55bf57274ccb82b37372c59cf44");
                assert_eq!(card["formatFamily"], "manga");
                assert_eq!(card["firstYear"], 1998);
                assert_eq!(card["coverPresent"], true);
                assert_eq!(card["sources"].as_array().unwrap().len(), 3);
                assert_eq!(*step.borrow(), 3);
            }
            let db = sqlx::SqlitePool::connect_with(
                sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/acquire.db")),
            ).await.unwrap();
            let stored: Vec<String> = sqlx::query_scalar(
                "SELECT record FROM canonical_members WHERE work_key='cw_1458b55bf57274ccb82b37372c59cf44' ORDER BY provider",
            ).fetch_all(&db).await.unwrap();
            let members: Vec<WorkRecord> = stored.iter().map(|s| serde_json::from_str(s).unwrap()).collect();
            assert_eq!(members, rows);
        }
    }
}

#[tokio::test]
async fn linked_searches_share_a_single_persisted_key_and_cover_on_cold_and_cached_pages() {
    let raw: Value =
        serde_json::from_str(include_str!("../../readwan-acquire/src/rules/discover/presentation/solo-leveling.json"))
            .unwrap();
    let (a, b) = (&raw[0], &raw[1]);
    let staff: Vec<_> = a["creators"].as_array().unwrap().iter().enumerate().map(|(i, name)| {
        json!({"role":"Story","node":{"name":{"full":name,"native":a["evidence"]["native_creators"][i]}}})
    }).collect();
    let ani = json!({"data":{"Page":{"media":[{
        "id":105398,"title":{"english":a["title"]},"synonyms":a["aliases"],
        "format":"MANGA","tags":[{"name":"Webtoon"}],"countryOfOrigin":"KR","status":"FINISHED",
        "popularity":a["evidence"]["popularity"],"chapters":201,"volumes":15,"startDate":{"year":2018},
        "siteUrl":a["attribution_url"],"coverImage":{"large":a["cover_url"]},"staff":{"edges":staff},
        "description":a["description"]
    }]}}});
    let mut rel: Vec<_> = b["creators"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| json!({"type":"author","attributes":{"name":name}}))
        .collect();
    let file = b["cover_url"].as_str().unwrap().rsplit('/').next().unwrap().trim_end_matches(".512.jpg");
    rel.push(json!({"type":"cover_art","attributes":{"fileName":file}}));
    let aliases: Vec<_> = b["aliases"].as_array().unwrap().iter().map(|name| json!({"en":name})).collect();
    for (slow_first, third) in [(true, false), (false, false), (false, true)] {
        for tab in ["", "&format=webtoon"] {
            let links = if !third { json!({"al":"105398"}) } else { json!({"al":"105398","mu":"6z1uqw7"}) };
            let dex = json!({"result":"ok","data":[{"id":b["external_id"],"relationships":rel,"attributes":{
                "title":{"en":b["title"]},"altTitles":aliases,"status":"completed","year":2018,
                "links":links,"contentRating":"safe","lastChapter":"200","lastVolume":"3",
                "tags":[{"id":"3e2b8dae-350e-4ab8-a8ce-016e844b9f0d"}],"description":{"en":b["description"]}
            }}]});
            let requests = Arc::new(AtomicUsize::new(0));
            let (left, right) = (requests.clone(), requests.clone());
            let response = ani.clone();
            let mirror = Router::new()
                .route("/graphql", post(move || {
                    left.fetch_add(1, Ordering::SeqCst);
                    let page = response.clone();
                    async move {
                        if slow_first { tokio::time::sleep(std::time::Duration::from_millis(30)).await; }
                        Json(page)
                    }
                }))
                .route("/manga", get(move || {
                    right.fetch_add(1, Ordering::SeqCst);
                    let page = dex.clone();
                    async move {
                        if !slow_first { tokio::time::sleep(std::time::Duration::from_millis(30)).await; }
                        Json(page)
                    }
                }))
                .route("/series/search", post(move || async move {
                    let results = if !third { json!([]) } else {
                        json!([{"record":{"series_id":15180124327_u64,"title":"Solo Leveling","type":"Manhwa","year":"2018"}}])
                    };
                    Json(json!({"results":results}))
                }))
                .route("/search.json", get(|| async { Json(json!({"docs":[]})) }))
                .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
            let app = serial_catalogue(mirror).await;
            let count = if third { 3 } else { 2 };
            for _ in 0..2 {
                let response = app.json(&format!("/api/discover?q=Solo+Leveling{tab}"), &[]).await;
                assert_eq!(response["partial"], false, "{response}");
                assert_eq!(response["works"].as_array().unwrap().len(), 1, "{response}");
                let card = &response["works"][0];
                assert_eq!(card["workKey"], "cw_3df5290071839564a611909832396f75");
                assert_eq!(card["coverPresent"], true);
                assert_eq!(card["counts"]["chapters"], 201);
                let sources = card["sources"].as_array().unwrap();
                assert_eq!(sources.len(), count);
                for name in ["anilist", "mangadex"] {
                    assert!(sources.iter().any(|src| src["provider"] == name), "{card}");
                }
                assert_eq!(requests.load(Ordering::SeqCst), 2);
            }
            let db = sqlx::SqlitePool::connect_with(
                sqlx::sqlite::SqliteConnectOptions::new().filename(app.dir.path().join("data/acquire.db")),
            )
            .await
            .unwrap();
            let stored: (i64, i64) = sqlx::query_as("SELECT COUNT(*), COUNT(DISTINCT work_key) FROM canonical_members")
                .fetch_one(&db)
                .await
                .unwrap();
            assert_eq!(stored, (count as i64, 1));
        }
    }
}

#[tokio::test]
async fn a_store_volume_does_not_block_a_corrected_series_or_hide_a_retry_outage() {
    let mirror = Router::new()
        .route(
            "/search",
            get(|| async {
                Json(json!({"results":[{
                    "kind":"ebook","trackId":9,"trackName":"Solo Levelling, Vol. 8",
                    "artistName":"Writer","genreIds":["9026"],"userRatingCount":150,
                    "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication1/100x100bb.jpg"
                }]}))
            }),
        )
        .route(
            "/search.json",
            get(|Query(p): Query<HashMap<String, String>>| async move {
                let docs = match p["q"].as_str() {
                    "Dracula" => json!([{"key":"/works/OL2W","title":"Dracula","edition_count":400,
                    "author_name":["Bram Stoker"],"cover_i":42}]),
                    q if q.starts_with("title:(") && q.contains("dracula") => json!([
                        {"key":"/works/OL2W","title":"Dracula","edition_count":400,
                         "author_name":["Bram Stoker"],"cover_i":42}
                    ]),
                    _ => json!([]),
                };
                Json(json!({"docs":docs}))
            }),
        )
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }))
        .route(
            "/series/search",
            post(|Json(q): Json<Value>| async move {
                let rows = match q["search"].as_str().unwrap() {
                    "solo leveling" => json!([{"record":{"series_id":8,"type":"Webtoon","title":"Solo Leveling",
                    "status":"201 Chapters (Complete)","rating_votes":3000,"authors":[{"name":"Writer"}],
                    "image":{"url":{"original":"https://cdn.mangaupdates.com/image/8.jpg"}}}}]),
                    "failing" => return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({}))),
                    _ => json!([]),
                };
                (StatusCode::OK, Json(json!({"results":rows})))
            }),
        );
    for (query, title, family) in [
        ("solo+levelling", "Solo Leveling", "webtoon"),
        ("sollo+leveling", "Solo Leveling", "webtoon"),
        ("dracual", "Dracula", "book"),
    ] {
        // A separate cold search for each spelling, including provider rate limits.
        let app = catalogue(mirror.clone(), Some("apple_books_url")).await;
        let answer = app.json(&format!("/api/discover?q={query}"), &[]).await;
        let top = &answer["works"][0];
        assert_eq!(top["title"], title, "{answer}");
        assert_eq!(top["formatFamily"], family, "{answer}");
        assert_eq!(top["coverPresent"], true);
        assert_eq!(answer["partial"], false, "{answer}");
    }
    let app = catalogue(mirror, Some("apple_books_url")).await;
    let failed = app.json("/api/discover?q=failling&format=webtoon", &[]).await;
    assert_eq!(failed["failedFamilies"], json!(["webtoon"]), "{failed}");
    assert_eq!(failed["partial"], true);
    assert_eq!(failed["works"], json!([]));
}

#[tokio::test]
#[ignore = "requires public catalogue access"]
async fn live_keyless_spelling() {
    let app = Instance::local(&[]).await;
    let mut ok = true;
    for (query, title) in
        [("solo+levelling", "Solo Leveling"), ("sollo+leveling", "Solo Leveling"), ("dracual", "Dracula")]
    {
        let result = app.json(&format!("/api/discover?q={query}"), &[]).await;
        let first = &result["works"][0];
        let cover = if let Some(path) = first["coverUrl"].as_str() {
            let image = app.get(path, &[]).await;
            image.status.is_success() && image::load_from_memory(&image.body).is_ok()
        } else {
            false
        };
        println!(
            "{query} => {} {} {} cover={cover} failed={}",
            first["title"], first["formatFamily"], first["provider"], result["failedFamilies"]
        );
        ok &= first["title"] == title && cover && (title == "Dracula" || first["formatFamily"] == "webtoon");
    }
    assert!(ok);
}

#[tokio::test]
async fn covered_initials_beat_literal_mentions_on_cold_and_cached_pages() {
    for direct in [true, false] {
        let mirror = Router::new()
            .route("/search.json", get(move |Query(p): Query<HashMap<String, String>>| async move {
                let mut docs = vec![
                    json!({"key":"/works/OL1W","title":"Mrtvý lotr","author_name":["Other"],"cover_i":2}),
                    json!({"key":"/works/OL2W","title":"Lord of the Rings Guide","author_name":["Other"]}),
                    json!({"key":"/works/OL3W","title":"Lord of the Rings Coloring Book","author_name":["Other"]}),
                ];
                for n in 4..20 {
                    docs.push(json!({"key":format!("/works/OL{n}W"),"title":format!("LOTR Planner {n}"),"author_name":["Other"]}));
                }
                if !direct && p["q"] == "lord of the rings" {
                    docs.push(json!({"key":"/works/OL20W","title":"The Lord of the Rings","edition_count":254,
                        "author_name":["J. R. R. Tolkien"],"cover_i":5}));
                }
                Json(json!({"docs":docs}))
            }))
            .route("/search", get(move || async move {
                let rows = if direct { vec![json!({"kind":"ebook","trackId":7,"trackName":"The Lord of the Rings",
                    "artistName":"J. R. R. Tolkien","userRatingCount":615,
                    "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication/100x100bb.jpg"})] } else { vec![] };
                Json(json!({"results":rows}))
            }))
            .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
            .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
        let app = catalogue(mirror, Some("apple_books_url")).await;
        for query in ["LOTR", "lotr"] {
            let page = app.json(&format!("/api/discover?q={query}"), &[]).await;
            let cards = page["works"].as_array().unwrap();
            assert_eq!(cards.len(), 1, "{page}");
            assert_eq!(cards[0]["title"], "The Lord of the Rings");
            assert_eq!(cards[0]["coverPresent"], true);
        }
    }
}

#[tokio::test]
async fn short_queries_without_a_confirmed_work_bound_missing_art() {
    let mirror = Router::new()
        .route(
            "/search.json",
            get(|| async {
                let docs: Vec<_> = (1..=16)
                    .map(|n| {
                        json!({"key":format!("/works/OL{n}W"),
                "title":format!("XYZ Notes {n}"),"author_name":["Other"]})
                    })
                    .collect();
                Json(json!({"docs":docs}))
            }),
        )
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }))
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }));
    let app = catalogue(mirror, None).await;
    let page = app.json("/api/discover?q=XYZ", &[]).await;
    assert!(page["works"].as_array().unwrap().len() <= 2);
}

#[tokio::test]
async fn repeated_series_and_wrapped_titles_recover_covered_works_across_families() {
    let mirror = Router::new()
        .route("/search.json", get(|| async { Json(json!({"docs":[]})) }))
        .route("/search", get(|Query(params): Query<HashMap<String,String>>| async move {
            let results = match params["term"].to_lowercase().as_str() {
                "twd" => json!([
                    {"kind":"ebook","trackId":1,"trackName":"The Walking Dead 1: Gute alte Zeit","artistName":"Writer"},
                    {"kind":"ebook","trackId":2,"trackName":"The Walking Dead 18: Grenzen","artistName":"Writer"},
                    {"kind":"ebook","trackId":3,"trackName":"TWD Notes","artistName":"Other"}
                ]),
                "the walking dead" => json!([{"kind":"ebook","trackId":4,"genreIds":["9026"],
                    "trackName":"The Walking Dead #1","artistName":"Robert Kirkman","userRatingCount":90,
                    "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication1/100x100bb.jpg"}]),
                "asoiaf" => json!([{"kind":"ebook","trackId":5,"trackName":"The A Song of Ice and Fire Series",
                    "artistName":"George R. R. Martin","userRatingCount":50,
                    "artworkUrl100":"https://is1-ssl.mzstatic.com/image/thumb/Publication2/100x100bb.jpg"}]),
                _ => json!([]),
            };
            Json(json!({"results":results}))
        }))
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }))
        .route("/series/search", post(|| async { Json(json!({"results":[]})) }));
    let app = catalogue(mirror, Some("apple_books_url")).await;
    for (q, family, title) in [("TWD","comic","The Walking Dead"), ("ASOIAF","book","A Song of Ice and Fire")] {
        for _ in 0..2 {
            let result = app.json(&format!("/api/discover?q={q}"), &[]).await;
            let rows = result["works"].as_array().unwrap();
            assert_eq!(rows.len(), 1, "{result}");
            assert_eq!(rows[0]["title"], title);
            assert_eq!(rows[0]["formatFamily"], family);
            assert_eq!(rows[0]["coverPresent"], true);
        }
    }
}

#[tokio::test]
async fn long_searches_bound_missing_art_across_combined_and_filtered_pages() {
    let mirror = Router::new()
        .route("/search.json", get(|| async { Json(json!({"docs":[]})) }))
        .route("/series/name/{name}/", get(|| async { Json(json!([])) }))
        .route("/series/search", post(|Json(body): Json<Value>| async move {
            let q = body["search"].as_str().unwrap();
            let rows: Vec<_> = (1..=16).map(|n| match q {
                "Northern Shore" => manga(n, &format!("{q} Vol. {n}"), false),
                "Northern Lights" => manga(n, &format!("{q} Extras {n}"), false),
                _ => manga(n, if n == 1 { q } else { "Northern Wind Extras" }, n == 1),
            }).collect();
            Json(json!({"results":rows}))
        }));
    let app = catalogue(mirror, None).await;
    for (q,count) in [("Northern+Shore",2),("Northern+Lights",0),("Northern+Wind",1)] {
        for suffix in ["","&format=manga"] {
            let page = app.json(&format!("/api/discover?q={q}{suffix}"), &[]).await;
            assert_eq!(page["works"].as_array().unwrap().len(),count,"{q}: {page}");
        }
    }
}
