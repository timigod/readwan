#[allow(dead_code, reason = "only the local HTTP harness is needed")]
#[path = "server/common.rs"]
mod common;

use axum::{Json, Router, extract::Query, http::StatusCode, routing::get};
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

async fn catalogue(mirror: Router, metron: bool) -> Instance {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, mirror).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("catalogue.json");
    let mut config = json!({"local_catalogue":true, "gcd_url":base, "open_library_url":base});
    if metron {
        fs::write(dir.path().join("key"), "test").unwrap();
        config["metron"] = json!({"url":base,"password_file":"key"});
    }
    fs::write(&path, config.to_string()).unwrap();
    Instance::new(dir, &["--acquire-config", path.to_str().unwrap()]).await
}

#[tokio::test]
async fn exact_book_titles_lead_and_other_authors_keep_their_cards() {
    let mirror = Router::new().route("/search.json", get(|Query(params): Query<HashMap<String,String>>| async move {
        let docs = if params["q"] == "Dune" {
            json!([
                {"key":"/works/OL1W","title":"Study Guide: Dune","author_name":["BookCaps"]},
                {"key":"/works/OL2W","title":"Dune","author_name":["Frank Herbert"],"edition_count":42}
            ])
        } else {
            json!([
                {"key":"/works/OL3W","title":"The Law of Contracts","author_name":["Samuel Williston"],"edition_count":42},
                {"key":"/works/OL4W","title":"A Summary of the Law of Contracts","author_name":["C. C. Langdell"]}
            ])
        };
        Json(json!({"docs":docs}))
    }));
    let app = catalogue(mirror, false).await;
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
            let app = catalogue(mirror, metron).await;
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
