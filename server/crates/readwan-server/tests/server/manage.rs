use crate::{common::*, fixtures};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};

async fn db(app: &Instance) -> SqlitePool {
    SqlitePool::connect_with(
        SqliteConnectOptions::new().foreign_keys(true).filename(app.dir.path().join("data/library.db")),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn shelf_management_is_private_and_series_delete_is_revision_checked() {
    let app = Instance::friends(&[]).await;
    let owner = app.owner().await;
    let other = app.friend(&owner, "Test Reader").await;
    let one = app.add("first.epub", &fixtures::epub("First", "en", "ltr")).await;
    let two = app.add("second.epub", &fixtures::epub("Second", "en", "ltr")).await;
    let first = format!("/api/owner/editions/{one}");
    let mixed = [owner.who()[0], ("x-auth-user", "reader")];
    for (method, url) in [
        ("DELETE", first.clone()),
        ("DELETE", "/api/owner/series/unknown".to_owned()),
        ("POST", format!("/api/editions/{one}/completion")),
        ("POST", format!("/api/editions/{one}/hide")),
    ] {
        assert_eq!(app.send(method, &url, &mixed, Some(json!({}))).await.status, StatusCode::FORBIDDEN);
    }
    for method in ["DELETE", "PATCH"] {
        assert_eq!(app.send(method, &first, &other.who(), Some(json!({}))).await.status, StatusCode::FORBIDDEN)
    }
    for (id, n) in [(&one, 1), (&two, 2)] {
        let patch=app.send("PATCH",&format!("/api/owner/editions/{id}"),&owner.who(),Some(json!({"title":format!("Part {n}"),"series":"Sea","seriesOrdinal":n,"creator":"Author","direction":"rtl","language":"fr"}))).await;
        assert_eq!(patch.status, StatusCode::OK, "{}", patch.text());
        assert_eq!(patch.json()["coverRevision"], 2);
    }
    app.server.app.scan_library().await.unwrap();
    let shelf = app.json("/api/library?group=series&sort=author&status=all", &owner.who()).await;
    let stack = &shelf["stacks"][0];
    assert_eq!(stack["editionIds"], json!([one, two]));
    assert_eq!(stack["unreadCount"], 2);
    let sid = stack["seriesId"].as_str().unwrap();
    let sheet = app.json(&format!("/api/library/series/{sid}"), &owner.who()).await;
    assert_eq!(sheet["items"][0]["nextEditionId"], two);
    assert_eq!(sheet["items"][0]["language"], "fr");
    assert_eq!(sheet["items"][0]["defaultDirection"], "rtl");
    let hide = format!("/api/editions/{one}/hide");
    for hidden in [true, false] {
        assert_eq!(app.send("POST", &hide, &other.who(), Some(json!({"hidden":hidden}))).await.status, StatusCode::OK);
        assert_eq!(app.json("/api/library", &other.who()).await["total"], if hidden { 1 } else { 2 });
        assert_eq!(app.json("/api/library", &owner.who()).await["total"], 2);
    }
    let mark = format!("/api/editions/{one}/completion");
    let mark_read = app.send("POST", &mark, &owner.who(), Some(json!({"completed":true}))).await;
    assert_eq!(mark_read.status, StatusCode::OK, "{}", mark_read.text());
    assert_eq!(app.json("/api/library?status=finished", &owner.who()).await["total"], 1);
    assert_eq!(app.json("/api/library?status=finished", &other.who()).await["total"], 0);
    let reset = app.send("POST", &mark, &owner.who(), Some(json!({"completed":false,"resetProgress":true}))).await;
    assert!(reset.json()["revision"].as_i64() > mark_read.json()["revision"].as_i64());
    assert_eq!(app.json("/api/library?status=unread", &owner.who()).await["total"], 2);
    let url = format!("/api/owner/series/{sid}");
    let preview = format!("{url}?preview=true");
    let before = app.send("DELETE", &preview, &owner.who(), None).await.json();
    assert_eq!(before["memberCount"], 2);
    app.send("PATCH", &first, &owner.who(), Some(json!({"title":"Changed"}))).await;
    assert_eq!(app.send("DELETE", &url, &owner.who(), Some(before)).await.status, StatusCode::CONFLICT);
    let current = app.send("DELETE", &preview, &owner.who(), None).await.json();
    let removed = app.send("DELETE", &url, &owner.who(), Some(current)).await;
    assert_eq!(removed.status, StatusCode::OK, "{}", removed.text());
    assert_eq!(removed.json()["deletedCount"], 2);
    app.server.app.scan_library().await.unwrap();
    assert_eq!(app.json("/api/library", &owner.who()).await["total"], 0);
    let pool = db(&app).await;
    assert!(sqlx::query("PRAGMA foreign_key_check").fetch_all(&pool).await.unwrap().is_empty());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM server_progress WHERE edition_id=?")
            .bind(one)
            .fetch_one(&pool)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM server_operations").fetch_one(&pool).await.unwrap(),
        0
    );
}

#[tokio::test]
async fn crash_after_visibility_commit_replays_cleanup_and_preserves_changed_files() {
    let app = Instance::local(&[]).await;
    let db = db(&app).await;
    let mut files = vec![];
    for title in ["Old", "Changed"] {
        let id = app.add(&format!("{title}.epub"), &fixtures::epub(title, "en", "ltr")).await;
        let path: String = sqlx::query_scalar("SELECT path FROM server_files WHERE edition_id=?")
            .bind(&id)
            .fetch_one(&db)
            .await
            .unwrap();
        let mut tx = db.begin().await.unwrap();
        sqlx::query("INSERT INTO server_operations VALUES('interrupted',?,?,NULL)")
            .bind(&id)
            .bind(json!([path]).to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("DELETE FROM server_files WHERE edition_id=?").bind(&id).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
        files.push(path);
    }
    std::fs::write(&files[1], b"different file").unwrap();
    let Instance { dir, .. } = app;
    let app = Instance::new(dir, &[]).await;
    assert!(!std::path::Path::new(&files[0]).exists());
    assert_eq!(std::fs::read(&files[1]).unwrap(), b"different file");
    assert_eq!(sqlx::query_scalar::<_, i64>("SELECT count(*) FROM server_operations").fetch_one(&db).await.unwrap(), 0);
    assert_eq!(app.json("/api/library", &[]).await["items"], Value::Array(vec![]));
}
