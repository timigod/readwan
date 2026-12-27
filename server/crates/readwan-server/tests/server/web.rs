use std::fs;

use axum::http::StatusCode;
use serde_json::json;

use crate::common::*;

fn web_folder(dir: &tempfile::TempDir) -> String {
    let web = dir.path().join("web");
    for (path, text) in [
        ("index.html", "<title>App</title>"),
        ("signin.html", "<title>Sign in</title>"),
        ("sw.js", "self"),
        ("notes.txt", "private"),
        ("assets/app.js", "app"),
        ("api/library", "never"),
        ("render-epub/frame.html", "<p>frame</p>"),
        (".env", "hidden"),
    ] {
        let path = web.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    fs::write(dir.path().join("secret.txt"), "secret").unwrap();
    std::os::unix::fs::symlink(dir.path().join("secret.txt"), web.join("assets/out.txt")).unwrap();
    std::os::unix::fs::symlink(web.join("render-epub"), web.join("assets/alias")).unwrap();
    web.to_str().unwrap().to_owned()
}

#[tokio::test]
async fn signed_out_visitors_get_the_sign_in_page_and_its_files_only() {
    let dir = tempfile::tempdir().unwrap();
    let web = web_folder(&dir);
    let app = Instance::new(dir, &["--mode", "friends", "--web-dir", &web]).await;
    let page = app.get("/", &[]).await;
    assert_eq!((page.status, page.text().as_str()), (StatusCode::UNAUTHORIZED, "<title>Sign in</title>"));
    for same in ["/read/some-book", "/index.html", "/notes.txt", "/render-epub/frame.html"] {
        let reply = app.get(same, &[]).await;
        assert_eq!((&reply.headers, &reply.body), (&page.headers, &page.body), "{same}");
    }
    let script = app.get("/assets/app.js", &[]).await;
    assert_eq!((script.status, script.header("content-type")), (StatusCode::OK, "text/javascript; charset=utf-8"));
    assert_eq!(app.get("/sw.js", &[]).await.status, StatusCode::OK);
    // A folder called `api` in the web app opens nothing.
    assert_eq!(app.get("/api/library", &[]).await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn the_app_is_served_and_nothing_beside_it() {
    let dir = tempfile::tempdir().unwrap();
    let web = web_folder(&dir);
    let app = Instance::new(dir, &["--web-dir", &web]).await;
    for path in ["/", "/index.html", "/read/some-book"] {
        let page = app.get(path, &[]).await;
        assert_eq!((page.status, page.text().as_str()), (StatusCode::OK, "<title>App</title>"), "{path}");
        assert_eq!(page.header("x-frame-options"), "DENY");
        let again = app.get(path, &[("if-none-match", page.header("etag"))]).await;
        assert_eq!(again.status, StatusCode::NOT_MODIFIED);
    }
    for path in [
        "/../secret.txt",
        "/assets/../../secret.txt",
        "/assets/%2e%2e/%2e%2e/secret.txt",
        "/assets/%252e%252e/%252e%252e/secret.txt",
        "/assets/..%5c..%5csecret.txt",
        "/assets/out.txt",
        "/.env",
        "/%2eenv",
        "/assets/missing.js",
        "/assets/missing",
        "/api/missing",
        "/render-epub/missing",
        "/etc/passwd%00.html",
    ] {
        let reply = app.get(path, &[]).await;
        assert!(reply.status.is_client_error(), "{path}: {}", reply.status);
        for leak in ["secret", "hidden", "never"] {
            assert!(!reply.text().contains(leak), "{path}");
        }
    }
    let real = app.json("/api/library", &[]).await;
    assert_eq!(real["total"], 0, "the server's own routes win");
}

#[tokio::test]
async fn book_markup_is_locked_down() {
    let dir = tempfile::tempdir().unwrap();
    let web = web_folder(&dir);
    let app = Instance::new(dir, &["--web-dir", &web]).await;
    let policy = "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; script-src 'none'; \
                  connect-src 'none'; media-src 'none'; img-src 'self' http://localhost:8080 blob: data:; \
                  font-src 'self' http://localhost:8080 blob: data:; \
                  style-src 'self' 'unsafe-inline' http://localhost:8080 blob:";
    let script = "import { buildIsolatedEpubCsp } from './packages/core/bake-contract.ts';
                  console.log(JSON.stringify(buildIsolatedEpubCsp(input)));";
    if let Some(contract) = typescript(script, &json!({ "rendererOrigin": LOCAL })) {
        assert_eq!(contract, policy);
    }
    // Found, missing, spelled oddly, or reached through a link: always the same policy.
    for path in [
        "/render-epub/frame.html",
        "/render-epub/missing.html",
        "/render-epub",
        "//render-epub/frame.html",
        "/render%2Depub/frame.html",
        "/assets/alias/frame.html",
    ] {
        let reply = app.get(path, &[]).await;
        assert_eq!(reply.header("content-security-policy"), policy, "{path}");
        assert_eq!(reply.header("referrer-policy"), "no-referrer", "{path}");
        assert_eq!(reply.header("x-frame-options"), "SAMEORIGIN", "{path}");
    }
    assert_eq!(app.get("/render-epub/frame.html", &[]).await.text(), "<p>frame</p>");
    assert_eq!(app.get("/", &[]).await.header("content-security-policy"), "");
}
