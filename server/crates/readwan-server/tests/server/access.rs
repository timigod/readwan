use axum::http::StatusCode;
use readwan_auth::{Protocol, Scope};

use crate::{common::*, fixtures};

#[tokio::test]
async fn capabilities_show_only_what_is_set_up() {
    let app = Instance::local(&["--instance-name", "Home"]).await;
    let plain = app.json("/api/capabilities", &[]).await;
    assert_eq!(
        plain,
        serde_json::json!({
            "discoverEnabled": true, "acquireEnabled": false,
            "acquireMessage": readwan_acquire::rules::stages::CONFIGURATION,
            "instanceName": "Home", "authMode": "local", "requestsEnabled": false, "companionEnabled": true, "externalSearchEnabled": false,
            "sendToKindleEnabled": false, "koboSyncEnabled": false, "opdsEnabled": false, "webPushPublicKey": null,
        })
    );
    let off = Instance::local(&["--instance-name", "Home", "--acquire-enabled=false"]).await;
    assert_eq!(
        off.json("/api/capabilities", &[]).await,
        serde_json::json!({
            "discoverEnabled": false, "acquireEnabled": false,
            "instanceName": "Home", "authMode": "local", "requestsEnabled": false, "companionEnabled": true, "externalSearchEnabled": false,
            "sendToKindleEnabled": false, "koboSyncEnabled": false, "opdsEnabled": false, "webPushPublicKey": null,
        })
    );
    let hook = "http://127.0.0.1:9/hook";
    let args =
        ["--opds-enabled", "--kobo-enabled=true", "--request-webhook-url", hook, "--vapid-public-key", "auto"];
    let app = Instance::friends(&args).await;
    let owner = app.owner().await;
    let full = app.json("/api/capabilities", &owner.who()).await;
    assert_eq!(full["authMode"], "friends");
    for on in ["requestsEnabled", "opdsEnabled"] {
        assert_eq!(full[on], true, "{on}");
    }
    // Asked for, but there are no routes to offer yet.
    assert_eq!(full["koboSyncEnabled"], false);
    // The key offered is the one messages are signed with.
    let own = app.server.auth.push_public_key().await.unwrap();
    assert_eq!(full["webPushPublicKey"], own.as_str());
    let wrong = settings(app.dir.path(), &["--vapid-public-key", "BOther"]);
    assert!(readwan_server::Server::open(&wrong, LOCAL).await.is_err());
}

#[tokio::test]
async fn local_mode_opens_on_the_same_machine_until_a_password_is_set() {
    let app = Instance::local(&[]).await;
    assert_eq!(app.get("/api/library", &[]).await.status, StatusCode::OK);
    let through_proxy = [("x-forwarded-for", "203.0.113.9")];
    assert_eq!(app.get("/api/library", &through_proxy).await.status, StatusCode::UNAUTHORIZED);
    app.server.auth.set_password_from_host("correct horse").await.unwrap();
    assert_eq!(app.get("/api/library", &[]).await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn strangers_cannot_tell_a_real_book_from_a_made_up_one() {
    let app = Instance::friends(&["--opds-enabled"]).await;
    let nowhere_api = app.get("/api/nothing-here", &[]).await;
    let nowhere_opds = app.get("/opds/nothing-here", &[]).await;
    let nowhere_page = app.get("/nothing-here", &[]).await;
    let id = app.add("a.cbz", &fixtures::comic(2, 10, None)).await;
    for (paths, nowhere) in [
        (
            vec![
                "/api/library".to_owned(),
                "/api/capabilities".to_owned(),
                "/api/sync/state".to_owned(),
                "/api/requests".to_owned(),
                format!("/api/editions/{id}/manifest"),
                format!("/api/editions/{id}/cover"),
                format!("/api/editions/{id}/pages/0"),
                format!("/api/editions/{id}/file"),
            ],
            &nowhere_api,
        ),
        (vec!["/opds".to_owned(), format!("/opds/editions/{id}/file")], &nowhere_opds),
        (vec!["/".to_owned(), format!("/read/{id}"), "/render-epub/frame.html".to_owned()], &nowhere_page),
    ] {
        for path in paths {
            let reply = app.get(&path, &[]).await;
            assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "{path}");
            assert_eq!((&reply.headers, &reply.body), (&nowhere.headers, &nowhere.body), "{path}");
        }
    }
}

#[tokio::test]
async fn a_removed_friend_loses_everything_at_once() {
    let app = Instance::friends(&["--opds-enabled"]).await;
    let id = app.add("a.cbz", &fixtures::comic(2, 10, None)).await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    let opds = app.grant(&ada, Protocol::Opds, &[Scope::Browse, Scope::Download], &["manga"]).await;
    let koreader = app.grant(&ada, Protocol::Koreader, &[Scope::Progress], &["manga"]).await;
    let api = app.grant(&ada, Protocol::Api, &[Scope::Browse, Scope::Download], &["manga"]).await;

    let page = format!("/api/editions/{id}/pages/0");
    let file = format!("/opds/editions/{id}/file");
    let (person, opds, koreader, api) = (ada.who(), opds.who(), koreader.who(), api.who());
    let doors: [(&str, &[(&str, &str)]); 8] = [
        ("/api/library", &person),
        (&page, &person),
        ("/opds", &opds),
        (&file, &opds),
        ("/koreader/users/auth", &koreader),
        ("/koreader/syncs/progress/00000000000000000000000000000000", &koreader),
        ("/api/library", &api),
        (&page, &api),
    ];
    for (path, who) in doors {
        assert_ne!(app.get(path, who).await.status, StatusCode::UNAUTHORIZED, "{path}");
    }
    let boss = app.identity(&owner).await;
    app.server.auth.revoke_account(&boss, &ada.id).await.unwrap();
    for (path, who) in doors {
        assert_eq!(app.get(path, who).await.status, StatusCode::UNAUTHORIZED, "{path}");
    }
    let put = serde_json::json!({ "document": "x", "progress": "1", "percentage": 0.5 });
    let reply = app.send("PUT", "/koreader/syncs/progress", &koreader, Some(put)).await;
    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
    assert_eq!(app.get("/api/library", &owner.who()).await.status, StatusCode::OK);
}

#[tokio::test]
async fn app_passwords_reach_only_their_libraries_and_scopes() {
    let app = Instance::friends(&["--opds-enabled", "--request-webhook-url", "http://127.0.0.1:9/"]).await;
    let manga = app.add("a.cbz", &fixtures::comic(1, 10, None)).await;
    let book = app.add("b.epub", &fixtures::epub("Letters", "en", "ltr")).await;
    let owner = app.owner().await;

    let browse = app.grant(&owner, Protocol::Api, &[Scope::Browse], &["epub"]).await;
    let list = app.json("/api/library", &browse.who()).await;
    assert_eq!(list["total"], 1);
    assert_eq!(list["items"][0]["editionId"], book.as_str());
    let status = async |path: String| app.get(&path, &browse.who()).await.status;
    assert_eq!(status(format!("/api/editions/{book}/manifest")).await, StatusCode::OK);
    assert_eq!(status(format!("/api/editions/{book}/file")).await, StatusCode::FORBIDDEN);
    assert_eq!(status(format!("/api/editions/{manga}/manifest")).await, StatusCode::FORBIDDEN);
    assert_eq!(status(format!("/api/editions/{manga}/pages/0")).await, StatusCode::FORBIDDEN);
    assert_eq!(status("/api/sync/state".to_owned()).await, StatusCode::FORBIDDEN);
    // An app password is never a person, even the owner's.
    assert_eq!(status("/api/requests".to_owned()).await, StatusCode::FORBIDDEN);
    let import = app.send("POST", "/api/owner/import-now", &browse.who(), None).await;
    assert_eq!(import.status, StatusCode::FORBIDDEN);

    let list_only = app.grant(&owner, Protocol::Opds, &[Scope::Browse], &["manga"]).await;
    let feed = app.get(&format!("/opds/editions/{manga}"), &list_only.who()).await;
    assert_eq!(feed.status, StatusCode::OK);
    assert!(!feed.text().contains("opds-spec.org/acquisition"), "no link it may not follow");
    let refused = app.get(&format!("/opds/editions/{manga}/file"), &list_only.who()).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN);
}
