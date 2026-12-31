use std::sync::{Arc, Mutex};

use super::*;
use crate::{
    ImportOptions, ImportOutcome, import_file,
    test_support::{TempFile, ZipBuilder, png_page, temp_path},
};

async fn store() -> (Store, TempFile) {
    let file = temp_path("library.db");
    (Store::open(&file).await.unwrap(), file)
}

fn book(pages: usize, seed: u32) -> TempFile {
    let mut zip = ZipBuilder::new();
    for i in 0..pages {
        zip = zip.stored(&format!("{i}.png"), &png_page(40 + seed, 60 + i as u32 % 5));
    }
    zip.write()
}

async fn sign_in(store: &Store) -> DeviceToken {
    let account = store.create_account("me", None).await.unwrap();
    store.add_device(account, "phone").await.unwrap()
}

async fn import(store: &Store, path: &Path) -> std::result::Result<ImportOutcome, crate::import::ImportError> {
    let (store, path, runtime) = (store.clone(), path.to_owned(), tokio::runtime::Handle::current());
    tokio::task::spawn_blocking(move || import_file(&runtime, &store, &path, &ImportOptions::default())).await.unwrap()
}

#[test]
fn version_floor() {
    for (version, ok) in [("3.51.3", true), ("3.54.1", true), ("4.0", true), ("3.51.2", false), ("3.9.9", false), ("", false)] {
        assert_eq!(is_new_enough(version), ok, "{version}");
    }
}

#[tokio::test]
async fn opens_in_wal_with_foreign_keys_on_a_fixed_sqlite() {
    let (store, _dir) = store().await;
    assert!(is_new_enough(store.sqlite_version()));
    let pragmas = store
        .write(Lane::Interactive, |c| {
            Box::pin(async move {
                let wal: String = sqlx::query_scalar("PRAGMA journal_mode").fetch_one(&mut *c).await?;
                let keys: i64 = sqlx::query_scalar("PRAGMA foreign_keys").fetch_one(&mut *c).await?;
                Ok((wal, keys))
            })
        })
        .await
        .unwrap();
    assert_eq!(pragmas, ("wal".to_string(), 1));
    let orphan = store
        .write(Lane::Interactive, |c| {
            Box::pin(async move {
                sqlx::query("INSERT INTO files VALUES ('x', 999, 0, 0)").execute(c).await?;
                Ok(())
            })
        })
        .await;
    assert!(orphan.is_err());
    // A failed job leaves the writer usable.
    store.create_account("after", None).await.unwrap();
}

#[tokio::test]
async fn interactive_writes_overtake_queued_background_work() {
    let (store, _dir) = store().await;
    let order = Arc::new(Mutex::new(Vec::new()));
    let (started, has_started) = oneshot::channel();
    let (release, released) = oneshot::channel::<()>();
    let blocker = {
        let store = store.clone();
        tokio::spawn(async move {
            store
                .write(Lane::Background, move |_| {
                    Box::pin(async move {
                        started.send(()).unwrap();
                        released.await.unwrap();
                        Ok(())
                    })
                })
                .await
        })
    };
    has_started.await.unwrap();
    let mut jobs = Vec::new();
    for (lane, tag) in
        [(Lane::Background, "b"), (Lane::Background, "b"), (Lane::Interactive, "i"), (Lane::Interactive, "i")]
    {
        let (task_store, order) = (store.clone(), order.clone());
        jobs.push(tokio::spawn(async move {
            task_store
                .write(lane, move |_| {
                    Box::pin(async move {
                        order.lock().unwrap().push(tag);
                        Ok(())
                    })
                })
                .await
        }));
        tokio::task::yield_now().await;
    }
    release.send(()).unwrap();
    blocker.await.unwrap().unwrap();
    for job in jobs {
        job.await.unwrap().unwrap();
    }
    assert_eq!(*order.lock().unwrap(), ["i", "i", "b", "b"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn device_limit_holds_across_two_server_processes_racing() {
    let path = temp_path("shared.db");
    let stores = [Store::open(&path).await.unwrap(), Store::open(&path).await.unwrap()];
    let account = stores[0].create_account("friend", Some(5)).await.unwrap();
    let tries: Vec<_> = (0..40)
        .map(|i| {
            let store = stores[i % 2].clone();
            tokio::spawn(async move { store.add_device(account, "phone").await })
        })
        .collect();
    let mut added = 0;
    for t in tries {
        match t.await.unwrap() {
            Ok(_) => added += 1,
            Err(StoreError::DeviceLimit { limit: 5 }) => {}
            Err(e) => panic!("{e}"),
        }
    }
    assert_eq!(added, 5);
    let unlimited = stores[0].create_account("owner", None).await.unwrap();
    for _ in 0..12 {
        stores[1].add_device(unlimited, "tablet").await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_is_authorized_after_a_revocation_commits() {
    let (store, _dir) = store().await;
    let ImportOutcome::Added { edition } = import(&store, &book(3, 0)).await.unwrap() else { panic!() };
    for _ in 0..10 {
        let account = store.create_account("friend", Some(5)).await.unwrap();
        let bystander = store.create_account("other", Some(5)).await.unwrap();
        let token = store.add_device(account, "phone").await.unwrap();
        let other = store.add_device(bystander, "phone").await.unwrap();
        let tasks: Vec<_> = (0..8)
            .map(|i| {
                let (store, token) = (store.clone(), token.clone());
                tokio::spawn(async move {
                    let mut last_success = None;
                    loop {
                        let started = Instant::now();
                        let result = match i % 3 {
                            0 => store.authorize(&token).await.map(|_| ()),
                            1 => store.page(&token, edition, 0).await.map(|_| ()),
                            _ => {
                                let p = Progress { epoch: 0, resume_page: 1, furthest_page: 1 };
                                store.save_progress(&token, edition, p).await
                            }
                        };
                        match result {
                            Ok(()) => last_success = Some(started),
                            Err(StoreError::Unauthorized) => return last_success,
                            Err(e) => panic!("{e}"),
                        }
                    }
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_millis(5)).await;
        let committed = store.revoke_account(account).await.unwrap();
        for t in tasks {
            assert!(t.await.unwrap().is_none_or(|started| started <= committed));
        }
        assert!(matches!(store.add_device(account, "new").await, Err(StoreError::Unauthorized)));
        assert_eq!(store.authorize(&other).await.unwrap().account, bystander);
    }
}

#[tokio::test]
async fn progress_keeps_the_furthest_page_and_ignores_old_readings() {
    let (store, _dir) = store().await;
    let ImportOutcome::Added { edition } = import(&store, &book(10, 0)).await.unwrap() else { panic!() };
    let account = store.create_account("me", None).await.unwrap();
    let token = store.add_device(account, "phone").await.unwrap();
    let session = store.authorize(&token).await.unwrap();
    assert_eq!(store.progress(session, edition).await.unwrap(), None);
    let p = |epoch, resume_page, furthest_page| Progress { epoch, resume_page, furthest_page };
    for (save, expect) in [
        (p(0, 6, 6), p(0, 6, 6)),
        (p(0, 2, 2), p(0, 2, 6)),
        (p(1, 0, 0), p(1, 0, 0)),
        (p(0, 9, 9), p(1, 0, 0)),
    ] {
        store.save_progress(&token, edition, save).await.unwrap();
        assert_eq!(store.progress(session, edition).await.unwrap(), Some(expect));
    }
    let past_end = store.save_progress(&token, edition, p(1, 10, 10)).await;
    assert!(matches!(past_end, Err(StoreError::NotFound)));
    let stranger = store.save_progress(&DeviceToken([7; 32]), edition, p(1, 1, 1)).await;
    assert!(matches!(stranger, Err(StoreError::Unauthorized)));
    assert!(matches!(store.page(&DeviceToken([7; 32]), edition, 0).await, Err(StoreError::Unauthorized)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_same_bytes_are_one_edition() {
    let (store, _dir) = store().await;
    // Enough pages to need several transactions.
    let first = book(150, 1);
    let copy = temp_path("copy.cbz");
    std::fs::copy(&first, &copy).unwrap();
    let (a, b) = tokio::join!(import(&store, &first), import(&store, &copy));
    let (a, b) = (a.unwrap(), b.unwrap());
    assert!(matches!((a, b), (ImportOutcome::Added { .. }, ImportOutcome::AlreadyKnown { .. })
        | (ImportOutcome::AlreadyKnown { .. }, ImportOutcome::Added { .. })), "{a:?} {b:?}");
    let editions = store.editions().await.unwrap();
    assert_eq!(editions.len(), 1);
    let edition = editions[0].0;
    assert_eq!(editions[0].1, 150);
    assert_eq!(import(&store, &first).await.unwrap(), ImportOutcome::Unchanged { edition });

    let token = sign_in(&store).await;
    let page = store.page(&token, edition, 149).await.unwrap();
    assert_eq!(page.media_type, "image/png");
    assert!(matches!(store.page(&token, edition, 150).await, Err(StoreError::NotFound)));
    let geometry: readwan_core::PageGeometryManifest =
        serde_json::from_str(&store.geometry(edition, 7).await.unwrap()).unwrap();
    assert_eq!((geometry.page_index, geometry.width), (7, 41));

    // New bytes at the same path are a new edition; the old one stays while the copy exists.
    std::fs::copy(book(2, 3), &first).unwrap();
    assert!(matches!(import(&store, &first).await.unwrap(), ImportOutcome::Added { .. }));
    assert_eq!(store.editions().await.unwrap().len(), 2);
    assert_eq!(store.page(&token, edition, 0).await.unwrap().path, copy.to_string_lossy());
    std::fs::copy(book(2, 4), &copy).unwrap();
    import(&store, &copy).await.unwrap();
    let left: Vec<i64> = store.editions().await.unwrap().into_iter().map(|e| e.0).collect();
    assert!(left.len() == 2 && !left.contains(&edition), "{left:?}");
}

#[tokio::test]
async fn an_interrupted_import_stays_hidden_and_can_be_finished() {
    let (store, _dir) = store().await;
    let path = book(4, 2);
    let analysed = crate::analyse_archive(&path, &ImportOptions::default()).unwrap();
    let hash = analysed.content_hash.clone();
    store
        .write(Lane::Background, move |c| {
            Box::pin(async move {
                sqlx::query("INSERT INTO editions (content_hash, title, direction, page_count) VALUES (?, 't', 'ltr', 4)")
                    .bind(hash)
                    .execute(&mut *c)
                    .await?;
                insert_page(c, 1, 0, &analysed.pages[0]).await
            })
        })
        .await
        .unwrap();
    assert!(store.editions().await.unwrap().is_empty());
    assert!(matches!(store.page(&sign_in(&store).await, 1, 0).await, Err(StoreError::NotFound)));
    assert_eq!(import(&store, &path).await.unwrap(), ImportOutcome::Added { edition: 1 });
    assert_eq!(store.editions().await.unwrap(), [(1, 4, false)]);
}

#[tokio::test]
async fn bad_archives_add_nothing() {
    let (store, _dir) = store().await;
    let bad_image = ZipBuilder::new().stored("1.png", b"not an image").write();
    assert!(import(&store, &bad_image).await.is_err());
    let good = book(1, 0);
    let mut bytes = std::fs::read(&good).unwrap();
    // Flip a byte of page data: the checksum no longer matches.
    bytes[60] ^= 0xff;
    std::fs::write(&good, bytes).unwrap();
    assert!(import(&store, &good).await.is_err());
    assert!(store.editions().await.unwrap().is_empty());
}

#[tokio::test]
async fn acbf_reading_order_survives_a_cbz_import_and_database_readback() {
    let (store, _dir) = store().await;
    let xml = br#"<ACBF><body><page><image href="page.png"/>
        <frame points="50,0 100,200"/><frame points="0,0 50,200"/>
        </page></body></ACBF>"#;
    let book = ZipBuilder::new()
        .deflated("book.acbf", xml)
        .stored("page.png", &png_page(100, 200))
        .write();
    let ImportOutcome::Added { edition } = import(&store, &book).await.unwrap() else { panic!() };
    let geometry: readwan_core::PageGeometryManifest =
        serde_json::from_str(&store.geometry(edition, 0).await.unwrap()).unwrap();
    assert_eq!(geometry.detector_version, "acbf-1");
    assert_eq!(geometry.reading_order, ["p0", "p1"]);
    assert_eq!(geometry.panels[0].rect.x, 0.5);
    assert_eq!(geometry.panels[1].rect.x, 0.);
    assert!(geometry.supports_auto_guided_view(1.0));
}

#[tokio::test]
async fn display_fields_and_real_cover_page_survive_import_and_legacy_rescan() {
    let (store, _dir) = store().await;
    let book = ZipBuilder::new()
        .stored("ComicInfo.xml", br#"<ComicInfo><Writer>Jo</Writer>
            <Pages><Page Type="FrontCover" Image="1"/></Pages></ComicInfo>"#)
        .stored("1.png", &png_page(40, 80))
        .stored("2.png", &png_page(64, 96))
        .write();
    let path = temp_path("Blue_Sky_(2013,_Publisher)_[Digital]_-_files.example.cbz");
    std::fs::copy(&book, &path).unwrap();
    let ImportOutcome::Added { edition } = import(&store, &path).await.unwrap() else { panic!() };
    let token = sign_in(&store).await;
    let (info, cover) = store.book_info(edition).await.unwrap();
    assert_eq!(info.title, "Blue Sky");
    assert_eq!(info.author.as_deref(), Some("Jo"));
    assert_eq!(cover, 1);
    let page = store.page(&token, edition, cover).await.unwrap();
    assert_eq!(page.location.decoded_length, png_page(64, 96).len() as u64);
    store.write(Lane::Background, move |c| Box::pin(async move {
        sqlx::query("DELETE FROM edition_display WHERE edition_id = ?").bind(edition).execute(&mut *c).await?;
        sqlx::query("UPDATE editions SET title = 'Old' WHERE id = ?").bind(edition).execute(c).await?;
        Ok(())
    })).await.unwrap();
    assert_eq!(import(&store, &path).await.unwrap(), ImportOutcome::AlreadyKnown { edition });
    assert_eq!(store.book_info(edition).await.unwrap(), (info, cover));
    assert_eq!(import(&store, &path).await.unwrap(), ImportOutcome::Unchanged { edition });
}

#[tokio::test]
async fn reopening_refreshes_only_old_cv_pages_and_invalidates_the_manifest_once() {
    use crate::test_support::encode_png;
    use readwan_core::PageGeometryManifest;
    use readwan_panel_cv::DETECTOR_VERSION;
    let (store, db) = store().await;
    let png = encode_png(
        image::GrayImage::from_fn(240, 320, |x, y| {
            image::Luma([if (10..310).contains(&y) && ((10..115).contains(&x) || (125..230).contains(&x)) {
                42
            } else {
                255
            }])
        })
        .into(),
    );
    let path = ZipBuilder::new()
        .stored("0.png", &png)
        .deflated("1.png", &png)
        .stored("2.png", &png)
        .stored("3.png", &png)
        .write();
    let ImportOutcome::Added { edition } = import(&store, &path).await.unwrap() else { panic!() };
    let token = sign_in(&store).await;
    let progress = Progress { epoch: 2, resume_page: 1, furthest_page: 3 };
    store.save_progress(&token, edition, progress).await.unwrap();
    store
        .write(Lane::Background, move |c| {
            Box::pin(async move {
                c.execute("CREATE TABLE server_editions(archive_edition INTEGER, manifest_revision INTEGER)")
                    .await?;
                sqlx::query("INSERT INTO server_editions VALUES (?, 7)").bind(edition).execute(&mut *c).await?;
                c.execute("UPDATE editions SET direction='rtl'").await?;
                c.execute(
                    "UPDATE pages SET geometry=json_set(geometry, '$.detector_version',
            CASE page_index WHEN 0 THEN 'readwan-cv-1' WHEN 1 THEN 'readwan-cv-2'
            WHEN 2 THEN 'acbf-1' ELSE 'readwan-cv-9' END, '$.panels', json('[]'))",
                )
                .await?;
                Ok(())
            })
        })
        .await
        .unwrap();
    let untouched = [store.geometry(edition, 2).await.unwrap(), store.geometry(edition, 3).await.unwrap()];
    drop(store);

    let reopened = Store::open(&db).await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if reopened.geometry(edition, 0).await.unwrap().contains(DETECTOR_VERSION) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    for index in 0..2 {
        let page: PageGeometryManifest =
            serde_json::from_str(&reopened.geometry(edition, index).await.unwrap()).unwrap();
        assert_eq!(page.detector_version, DETECTOR_VERSION);
        assert!(page.supports_auto_guided_view(0.85));
        assert!(page.panels[0].rect.x > 0.5, "must use the edition direction");
    }
    reopened.upgrade_stale_geometry().await.unwrap();
    let revision: i64 = sqlx::query_scalar("SELECT manifest_revision FROM server_editions")
        .fetch_one(&reopened.readers)
        .await
        .unwrap();
    assert_eq!(revision, 8);
    assert_eq!(
        untouched,
        [reopened.geometry(edition, 2).await.unwrap(), reopened.geometry(edition, 3).await.unwrap()]
    );
    assert_eq!(
        reopened.progress(reopened.authorize(&token).await.unwrap(), edition).await.unwrap(),
        Some(progress)
    );
    assert_eq!(import(&reopened, &path).await.unwrap(), ImportOutcome::Unchanged { edition });
}

#[tokio::test]
async fn stale_geometry_survives_a_missing_file_and_a_failed_transaction() {
    let (store, _db) = store().await;
    let path = book(2, 0);
    let ImportOutcome::Added { edition } = import(&store, &path).await.unwrap() else { panic!() };
    store
        .write(Lane::Background, |c| {
            Box::pin(async move {
                c.execute("UPDATE pages SET geometry=json_set(geometry, '$.detector_version', 'readwan-cv-2')")
                    .await?;
                c.execute(
                    "CREATE TRIGGER refuse_last BEFORE UPDATE ON pages WHEN OLD.page_index=1
                   BEGIN SELECT RAISE(ABORT, 'test'); END",
                )
                .await?;
                Ok(())
            })
        })
        .await
        .unwrap();
    let prior = store.geometry(edition, 0).await.unwrap();
    store.upgrade_stale_geometry().await.unwrap();
    assert_eq!(store.geometry(edition, 0).await.unwrap(), prior);
    store
        .write(Lane::Background, |c| {
            Box::pin(async move {
                c.execute("DROP TRIGGER refuse_last").await?;
                Ok(())
            })
        })
        .await
        .unwrap();
    let moved = path.with_extension("moved");
    std::fs::rename(&path, &moved).unwrap();
    store.upgrade_stale_geometry().await.unwrap();
    assert_eq!(store.geometry(edition, 0).await.unwrap(), prior);
    std::fs::rename(moved, &path).unwrap();
    store.upgrade_stale_geometry().await.unwrap();
    assert!(store.geometry(edition, 0).await.unwrap().contains(readwan_panel_cv::DETECTOR_VERSION));
}
