//! What is kept, what is thrown away, and what survives it.

mod common;

use common::{DAY, ManualClock, store};
use readwan_acquire::{
    Clock, Error,
    db::{FollowSettings, NewEdition, NewRef, NewWork},
    rules::containment::Span,
    state::{Admission, Move, NewIntent},
    types::*,
};
use tempfile::TempDir;

fn record(provider: Provider, id: &str, days: u64) -> NewRef {
    NewRef {
        provider,
        external_id: id.into(),
        attribution_url: format!("https://example.org/{id}"),
        payload_json: "{}".into(),
        has_editions: true,
        ttl: std::time::Duration::from_secs(days * 24 * 60 * 60),
    }
}

fn berserk() -> NewWork {
    NewWork {
        creators: vec!["Kentaro Miura".into()],
        first_year: Some(1989),
        cover_url: Some("https://example.org/cover.jpg".into()),
        description: Some("Guts.".into()),
        ..NewWork::new(FormatFamily::Manga, "Berserk")
    }
}

fn volume(number: f64) -> Span {
    Span::one(UnitKind::Volume, number).unwrap()
}

#[tokio::test]
async fn emptying_the_cache_keeps_follows_owned_editions_and_requests() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let provider = Provider::MangaUpdates;
    store
        .cache_refs(&[
            record(provider, "1", 7),
            record(Provider::ComicVine, "9", 30),
        ])
        .await
        .unwrap();
    let work = store
        .link_work(provider, "1", &berserk(), &[])
        .await
        .unwrap();
    assert_eq!(work.details_provider, Some(provider));
    assert_eq!(work.default_direction, Direction::Rtl);
    let deluxe = NewEdition::new(
        EditionKind::Omnibus,
        Span::new(UnitKind::Volume, 1.0, 3.0).unwrap(),
    )
    .owned_as("lib-1");
    store.add_edition(&work.id, &deluxe).await.unwrap();
    let follow = store
        .follow(&work.id, Some("ada"), &FollowSettings::default())
        .await
        .unwrap();
    let ask = NewIntent {
        work_id: &work.id,
        account_id: "ada",
        follow_id: Some(&follow.id),
        span: volume(4.0),
        approved: true,
        cap: None,
    };
    let Admission::Created(intent) = store.request(&ask).await.unwrap() else {
        panic!("not created")
    };

    // The first time by age and the second by provider.
    for by_age in [true, false] {
        let gone = if by_age {
            clock.advance(8 * DAY);
            store.purge_expired_refs().await.unwrap()
        } else {
            store.cache_refs(&[record(provider, "1", 7)]).await.unwrap();
            let again = store
                .link_work(provider, "1", &berserk(), &[])
                .await
                .unwrap();
            assert_eq!(again.id, work.id, "the record finds its work again");
            assert_eq!(again.description.as_deref(), Some("Guts."));
            store.purge_provider_cache(provider).await.unwrap()
        };
        assert_eq!(gone, 1);
        let left = store.work(&work.id).await.unwrap().unwrap();
        // Nothing of the provider's is shown once the link to it is gone.
        assert_eq!(
            (left.cover_url, left.description, left.details_provider),
            (None, None, None)
        );
        assert_eq!(left.canonical_title, "Berserk");
        assert_eq!(store.refs_of(&work.id).await.unwrap(), []);
        assert_eq!(
            store.follows_of(&work.id).await.unwrap(),
            std::slice::from_ref(&follow)
        );
        assert_eq!(store.intent(&intent.id).await.unwrap(), intent);
        let editions = store.editions(&work.id).await.unwrap();
        assert_eq!(editions.len(), 1);
        assert_eq!(
            editions[0].owned_library_edition_id.as_deref(),
            Some("lib-1")
        );
    }
    assert!(
        store
            .cached_ref(Provider::ComicVine, "9")
            .await
            .unwrap()
            .is_some(),
        "other providers are left alone"
    );
}

#[tokio::test]
async fn a_cover_someone_else_gave_is_not_cleared() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let own = store.add_work(&berserk()).await.unwrap();
    store
        .cache_refs(&[record(Provider::MangaUpdates, "1", 7)])
        .await
        .unwrap();
    store
        .purge_provider_cache(Provider::MangaUpdates)
        .await
        .unwrap();
    assert_eq!(store.work(&own.id).await.unwrap().unwrap(), own);
}

#[tokio::test]
async fn records_expire_and_a_search_does_not_replace_a_full_one() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let provider = Provider::Hardcover;
    let full = NewRef {
        payload_json: "\"full\"".into(),
        ..record(provider, "1", 2)
    };
    let brief = NewRef {
        payload_json: "\"brief\"".into(),
        has_editions: false,
        ..record(provider, "1", 1)
    };
    let kept = async || {
        store
            .cached_ref(provider, "1")
            .await
            .unwrap()
            .map(|r| r.payload_json)
    };
    store
        .cache_refs(std::slice::from_ref(&brief))
        .await
        .unwrap();
    assert_eq!(kept().await.as_deref(), Some("\"brief\""));
    store.cache_refs(std::slice::from_ref(&full)).await.unwrap();
    store
        .cache_refs(std::slice::from_ref(&brief))
        .await
        .unwrap();
    assert_eq!(kept().await.as_deref(), Some("\"full\""));
    clock.advance(2 * DAY - 1);
    assert_eq!(kept().await.as_deref(), Some("\"full\""));
    clock.advance(1);
    assert_eq!(kept().await, None);
    store.cache_refs(&[brief]).await.unwrap();
    assert_eq!(kept().await.as_deref(), Some("\"brief\""));
}

#[tokio::test]
async fn namesakes_stay_apart_and_two_providers_meet_in_one_work() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let run = |year| NewWork {
        first_year: Some(year),
        ..NewWork::new(FormatFamily::Comic, "The Amazing Spider-Man")
    };
    let refs = [
        record(Provider::Metron, "1", 7),
        record(Provider::Metron, "2", 7),
        record(Provider::ComicVine, "70", 7),
    ];
    store.cache_refs(&refs).await.unwrap();
    let old = store
        .link_work(Provider::Metron, "1", &run(1963), &[])
        .await
        .unwrap();
    let new = store
        .link_work(Provider::Metron, "2", &run(2018), &[])
        .await
        .unwrap();
    let same = store
        .link_work(Provider::ComicVine, "70", &run(2018), &[])
        .await
        .unwrap();
    assert_ne!(old.id, new.id);
    assert_eq!(same.id, new.id);
    assert_eq!(store.refs_of(&new.id).await.unwrap().len(), 2);
    assert_eq!(old.sort_title, "amazing spider man");
    let issue = Span::one(UnitKind::Issue, 1.0).unwrap();
    assert!(
        store
            .wanted(&new.id, issue, None)
            .await
            .unwrap()
            .has_namesake
    );
    let alone = store
        .add_work(&NewWork::new(FormatFamily::Comic, "Saga"))
        .await
        .unwrap();
    assert!(
        !store
            .wanted(&alone.id, issue, None)
            .await
            .unwrap()
            .has_namesake
    );
}

#[tokio::test]
async fn a_work_is_not_made_without_the_record_to_credit() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let made = store
        .link_work(Provider::MangaUpdates, "404", &berserk(), &[])
        .await;
    assert!(matches!(made, Err(Error::NotFound("provider record"))));
    // Nothing of the failed attempt is left.
    store
        .cache_refs(&[record(Provider::MangaUpdates, "1", 7)])
        .await
        .unwrap();
    let work = store
        .link_work(Provider::MangaUpdates, "1", &berserk(), &[])
        .await
        .unwrap();
    assert!(
        !store
            .wanted(&work.id, volume(1.0), None)
            .await
            .unwrap()
            .has_namesake
    );
}

#[tokio::test]
async fn known_editions_are_replaced_and_owned_ones_kept() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    store
        .cache_refs(&[record(Provider::MangaUpdates, "1", 7)])
        .await
        .unwrap();
    let tankobon = |n| NewEdition::new(EditionKind::Tankobon, volume(n));
    let link = async |editions: &[NewEdition]| {
        store
            .link_work(Provider::MangaUpdates, "1", &berserk(), editions)
            .await
            .unwrap()
            .id
    };
    let id = link(&[tankobon(1.0), tankobon(2.0)]).await;
    store
        .add_edition(&id, &tankobon(1.0).owned_as("lib-1"))
        .await
        .unwrap();
    link(&[tankobon(3.0)]).await;
    let kept: Vec<_> = store
        .editions(&id)
        .await
        .unwrap()
        .iter()
        .map(|e| e.holds.span.start())
        .collect();
    assert_eq!(kept, [1.0, 3.0]);
    link(&[]).await;
    assert_eq!(
        store.editions(&id).await.unwrap().len(),
        2,
        "a provider with no list does not empty it"
    );
    assert_eq!(store.held(&id).await.unwrap(), [volume(1.0)]);
    assert_eq!(store.disown("lib-1").await.unwrap(), 1);
    assert_eq!(store.held(&id).await.unwrap(), []);
}

#[tokio::test]
async fn what_is_wanted_knows_its_collections() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let work = store.add_work(&berserk()).await.unwrap();
    let chapters = Span::new(UnitKind::Chapter, 1.0, 8.0).unwrap();
    let first = NewEdition::new(EditionKind::Tankobon, volume(1.0)).holding(vec![chapters]);
    store.add_edition(&work.id, &first).await.unwrap();
    let three = Span::new(UnitKind::Volume, 4.0, 6.0).unwrap();
    let deluxe = NewEdition {
        collection_number: Some(2.0),
        ..NewEdition::new(EditionKind::Omnibus, three)
    };
    store.add_edition(&work.id, &deluxe).await.unwrap();
    let wanted = store
        .wanted(&work.id, volume(1.0), Some("en"))
        .await
        .unwrap();
    assert_eq!(wanted.unit.contents, [chapters]);
    assert_eq!(wanted.titles, ["Berserk"]);
    assert_eq!(
        (wanted.first_year, wanted.language.as_deref()),
        (Some(1989), Some("en"))
    );
    let known: Vec<_> = wanted
        .collections
        .iter()
        .map(|c| (c.kind, c.number, c.holds.clone()))
        .collect();
    assert_eq!(
        known,
        [
            (EditionKind::Tankobon, 1.0, vec![chapters]),
            (EditionKind::Omnibus, 2.0, vec![three])
        ]
    );
}

#[tokio::test]
async fn following_twice_changes_the_one_follow() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let new = NewWork {
        latest_unit: Some(41.0),
        ..berserk()
    };
    let work = store.add_work(&new).await.unwrap();
    let first = store
        .follow(&work.id, None, &FollowSettings::default())
        .await
        .unwrap();
    assert_eq!(first.began_after, Some(41.0));
    let all = FollowSettings {
        policy: FollowPolicy::AllReleased,
        paused: true,
        ..FollowSettings::default()
    };
    let second = store.follow(&work.id, None, &all).await.unwrap();
    assert_eq!(
        (&second.id, second.policy, second.paused),
        (&first.id, FollowPolicy::AllReleased, true)
    );
    store.follow(&work.id, Some("ada"), &all).await.unwrap();
    assert_eq!(store.follows_of(&work.id).await.unwrap().len(), 2);
    store.unfollow(&first.id).await.unwrap();
    assert!(matches!(
        store.unfollow(&first.id).await,
        Err(Error::NotFound("follow"))
    ));
    assert!(matches!(
        store.follow("nothing", None, &all).await,
        Err(Error::NotFound("work"))
    ));
}

#[tokio::test]
async fn unfollowing_keeps_the_requests_it_made() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let work = store.add_work(&berserk()).await.unwrap();
    let follow = store
        .follow(&work.id, None, &FollowSettings::default())
        .await
        .unwrap();
    let ask = NewIntent {
        work_id: &work.id,
        account_id: "owner",
        follow_id: Some(&follow.id),
        span: volume(1.0),
        approved: true,
        cap: None,
    };
    let Admission::Created(intent) = store.request(&ask).await.unwrap() else {
        panic!("not created")
    };
    store.unfollow(&follow.id).await.unwrap();
    let left = store.intent(&intent.id).await.unwrap();
    assert_eq!((left.follow_id, left.state), (None, State::Approved));
    store
        .transition(&intent.id, left.generation, &Move::to(State::Cancelled))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_database_from_a_newer_version_is_refused() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let path = folder.path().join("acquire.db");
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(&path)
        .foreign_keys(true);
    drop(store(folder.path(), &clock).await);
    drop(store(folder.path(), &clock).await);
    let pool = sqlx::SqlitePool::connect_with(options.clone())
        .await
        .unwrap();
    let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(mode, "wal");
    sqlx::query("INSERT INTO acquire_migrations VALUES (99, 0)")
        .execute(&pool)
        .await
        .unwrap();
    let opened = readwan_acquire::Store::open(&path, clock.clone())
        .await
        .err();
    assert!(matches!(
        opened,
        Some(Error::NewerSchema {
            found: 99,
            known: 8
        })
    ));
    let loose = sqlx::SqlitePool::connect_with(options.foreign_keys(false))
        .await
        .unwrap();
    let opened = readwan_acquire::Store::on_pool(loose, clock.clone())
        .await
        .err();
    assert!(matches!(opened, Some(Error::ForeignKeysOff)));
    assert!(clock.now() > 0);
}

#[tokio::test]
async fn opening_a_version_one_catalogue_preserves_ownership() {
    let folder = TempDir::new().unwrap();
    let clock = ManualClock::new();
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(folder.path().join("acquire.db"))
            .create_if_missing(true)
            .foreign_keys(true),
    )
    .await
    .unwrap();
    sqlx::raw_sql(include_str!("../src/schema.sql"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::raw_sql(
        "CREATE TABLE acquire_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
         INSERT INTO acquire_migrations VALUES (1, 0);
         INSERT INTO works(id, format_family, canonical_title, sort_title, status, default_direction, created_at, updated_at)
            VALUES ('work', 'comic', 'Sea', 'sea', 'unknown', 'ltr', 0, 0);
         INSERT INTO editions(id, work_id, edition_kind, unit_kind, number_start, number_end, owned_library_edition_id, created_at)
            VALUES ('old', 'work', 'volume', 'volume', 1, 1, 'copy', 0);"
    ).execute(&pool).await.unwrap();
    pool.close().await;
    let store = store(folder.path(), &clock).await;
    assert_eq!(store.held("work").await.unwrap(), [volume(1.0)]);
    assert!(store.file_details("old").await.unwrap().is_none());
}

#[tokio::test]
async fn v2_upgrade_keeps_cached_and_linked_references_and_accepts_gcd() {
    let folder = TempDir::new().unwrap();
    let clock = ManualClock::new();
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(folder.path().join("acquire.db"))
            .create_if_missing(true)
            .foreign_keys(true),
    )
    .await
    .unwrap();
    for migration in [
        include_str!("../src/schema.sql"),
        include_str!("../src/file_details.sql"),
    ] {
        sqlx::raw_sql(migration).execute(&pool).await.unwrap();
    }
    sqlx::raw_sql(
        "CREATE TABLE acquire_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
         INSERT INTO acquire_migrations VALUES (1, 0), (2, 1);
         INSERT INTO works(id, format_family, canonical_title, sort_title, status, default_direction, created_at, updated_at)
            VALUES ('w', 'comic', 'Saga', 'saga', 'unknown', 'ltr', 0, 0);
         INSERT INTO work_external_refs VALUES
            ('a', 'w', 'metron', '7', 'https://example.org/a', '[1]', 1, 12, 34),
            ('b', NULL, 'comic_vine', '7', 'https://example.org/b', '[2]', 0, 56, 78);"
    ).execute(&pool).await.unwrap();
    let rows = async || {
        sqlx::query_as::<_, readwan_acquire::db::ExternalRef>(
            "SELECT * FROM work_external_refs ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap()
    };
    let before = rows().await;
    let store = readwan_acquire::Store::on_pool(pool.clone(), clock)
        .await
        .unwrap();
    assert_eq!(rows().await, before);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT max(version) FROM acquire_migrations")
            .fetch_one(&pool)
            .await
            .unwrap(),
        8
    );
    let indexes: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM pragma_index_list('work_external_refs') WHERE origin='c' ORDER BY name",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(indexes, ["refs_by_expiry", "refs_by_work"]);
    store
        .cache_refs(&[record(Provider::Gcd, "7", 1)])
        .await
        .unwrap();
    let new = store.cached_ref(Provider::Gcd, "7").await.unwrap().unwrap();
    assert_eq!(new.provider, Provider::Gcd);
    assert_eq!(new.external_id, "7");
    assert!(
        sqlx::query("UPDATE work_external_refs SET provider='gcd' WHERE id='a'")
            .execute(&pool)
            .await
            .is_err()
    );
    assert!(
        sqlx::query("UPDATE work_external_refs SET provider='other' WHERE id='a'")
            .execute(&pool)
            .await
            .is_err()
    );
    sqlx::query("DELETE FROM works WHERE id='w'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(rows().await.len(), 2);
    assert!(rows().await.iter().all(|r| r.work_id.is_none()));
}

#[tokio::test]
async fn a_run_and_its_collections_can_begin_in_the_same_year() {
    let folder = TempDir::new().unwrap();
    let store = store(folder.path(), &ManualClock::new()).await;
    let series = NewWork {
        first_year: Some(2024),
        ..NewWork::new(FormatFamily::Comic, "Ultimate Spider-Man")
    };
    let issue = Span::one(UnitKind::Issue, 1.).unwrap();
    store
        .cache_refs(&[record(Provider::Gcd, "1", 1), record(Provider::Gcd, "2", 1)])
        .await
        .unwrap();
    let ongoing = store
        .link_work(
            Provider::Gcd,
            "1",
            &series,
            &[NewEdition::new(EditionKind::Issue, issue)],
        )
        .await
        .unwrap();
    let trade = store
        .link_work(
            Provider::Gcd,
            "2",
            &series,
            &[NewEdition::new(EditionKind::Tpb, volume(1.))],
        )
        .await
        .unwrap();
    assert_ne!(ongoing.id, trade.id);
    for (id, span) in [(&ongoing.id, issue), (&trade.id, volume(1.))] {
        assert_eq!(store.editions(id).await.unwrap()[0].holds.span, span);
        assert!(!store.wanted(id, span, None).await.unwrap().has_namesake);
    }
}

#[tokio::test]
async fn v3_upgrade_preserves_works_and_resolves_units_with_or_without_cache() {
    use UnitKind::{Issue, Volume};
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    for migration in [
        include_str!("../src/schema.sql"),
        include_str!("../src/file_details.sql"),
        include_str!("../src/gcd_provider.sql"),
    ] {
        sqlx::raw_sql(migration).execute(&pool).await.unwrap();
    }
    sqlx::raw_sql(
        r#"CREATE TABLE acquire_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
           INSERT INTO acquire_migrations VALUES (1, 0), (2, 1), (3, 2);
           INSERT INTO works(id, format_family, canonical_title, sort_title, status, default_direction, created_at, updated_at)
             VALUES ('a', 'comic', 'Trade', 'trade', 'completed', 'ltr', 4, 5),
                    ('b', 'comic', 'Old run', 'old run', 'ongoing', 'ltr', 6, 7),
                    ('c', 'comic', 'Unlisted', 'unlisted', 'unknown', 'ltr', 8, 9);
           INSERT INTO work_external_refs VALUES
             ('r', 'a', 'gcd', '1', 'https://example.org/a', '[{"unit_kind":"volume"},[]]', 1, 3, 42),
             ('s', 'c', 'metron', '2', 'https://example.org/c', 'broken', 1, 3, 42);
           INSERT INTO editions(id, work_id, edition_kind, unit_kind, number_start, number_end, owned_library_edition_id, created_at)
             VALUES ('old', 'b', 'tpb', 'volume', 1, 1, 'copy', 0);"#,
    ).execute(&pool).await.unwrap();
    let rows = async || {
        sqlx::query_as::<_, (String, String, String, i64, i64)>(
            "SELECT id, canonical_title, status, created_at, updated_at FROM works ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap()
    };
    let before = rows().await;
    let store = readwan_acquire::Store::on_pool(pool.clone(), ManualClock::new())
        .await
        .unwrap();
    assert_eq!(rows().await, before);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT max(version) FROM acquire_migrations")
            .fetch_one(&pool)
            .await
            .unwrap(),
        8
    );
    let trade = store.work("a").await.unwrap().unwrap();
    assert_eq!(trade.default_unit, Some(Volume));
    assert_eq!(trade.series_unit([Issue].into_iter()), Volume);
    let old = store.work("b").await.unwrap().unwrap();
    assert_eq!(old.default_unit, None);
    assert_eq!(store.held("b").await.unwrap(), [volume(1.)]);
    let editions = store.editions("b").await.unwrap();
    assert_eq!(
        old.series_unit(editions.iter().map(|e| e.holds.span.kind())),
        Volume
    );
    assert_eq!(old.series_unit([Volume, Volume].into_iter()), Volume);
    assert_eq!(old.series_unit([Volume, Issue].into_iter()), Issue);
    let unknown = store.work("c").await.unwrap().unwrap();
    assert_eq!(unknown.series_unit(std::iter::empty()), Issue);
    assert!(
        sqlx::query("UPDATE works SET default_unit='other' WHERE id='c'")
            .execute(&pool)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn v4_upgrade_separates_conflicting_bindings_and_reopens_cleanly() {
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    for migration in [
        include_str!("../src/schema.sql"),
        include_str!("../src/file_details.sql"),
        include_str!("../src/gcd_provider.sql"),
        include_str!("../src/default_unit.sql"),
    ] {
        sqlx::raw_sql(migration).execute(&pool).await.unwrap();
    }
    sqlx::raw_sql(
        r#"CREATE TABLE acquire_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
           INSERT INTO acquire_migrations VALUES (1, 0), (2, 1), (3, 2), (4, 3);
           INSERT INTO works(id, format_family, canonical_title, sort_title, status, default_direction, default_unit, created_at, updated_at)
             VALUES ('work', 'comic', 'Harbour', 'harbour', 'unknown', 'ltr', 'volume', 0, 0);
           INSERT INTO editions(id, work_id, edition_kind, unit_kind, number_start, number_end, created_at)
             VALUES ('old', 'work', 'tpb', 'volume', 1, 1, 0);
           INSERT INTO work_external_refs VALUES
             ('a', 'work', 'gcd', '1', 'https://example.org/a', '[{},[{"kind":"tpb"}]]', 1, 3, 42),
             ('b', 'work', 'gcd', '2', 'https://example.org/b', '[{},[{"kind":"omnibus"}]]', 1, 3, 42);"#,
    ).execute(&pool).await.unwrap();
    for _ in 0..2 {
        let store = readwan_acquire::Store::on_pool(pool.clone(), ManualClock::new())
            .await
            .unwrap();
        let trade = store.work("work").await.unwrap().unwrap();
        assert_eq!(trade.binding, Some(EditionKind::Tpb));
        assert_eq!(store.editions("work").await.unwrap()[0].id, "old");
        let refs = store.refs_of("work").await.unwrap();
        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0].external_id, "1");
    }
}

#[tokio::test]
async fn count_only_collections_match_only_the_same_binding() {
    let folder = TempDir::new().unwrap();
    let store = store(folder.path(), &ManualClock::new()).await;
    let mut ids = std::collections::BTreeSet::new();
    for binding in [
        EditionKind::Tpb,
        EditionKind::Hardcover,
        EditionKind::Omnibus,
    ] {
        let work = NewWork {
            binding: Some(binding),
            unit_kind: Some(UnitKind::Volume),
            first_year: Some(2024),
            ..NewWork::new(FormatFamily::Comic, "Harbour")
        };
        let mut previous = None;
        for provider in [Provider::Gcd, Provider::Metron] {
            let id = binding.as_str();
            store.cache_refs(&[record(provider, id, 1)]).await.unwrap();
            let saved = store.link_work(provider, id, &work, &[]).await.unwrap();
            assert_eq!(saved.binding, Some(binding));
            if let Some(old) = previous.replace(saved.id.clone()) {
                assert_eq!(old, saved.id);
            } else {
                assert!(ids.insert(saved.id));
            }
        }
    }
}

#[tokio::test]
async fn numbered_collections_credit_only_their_own_binding() {
    let folder = TempDir::new().unwrap();
    let store = store(folder.path(), &ManualClock::new()).await;
    let kinds = [
        EditionKind::Tpb,
        EditionKind::Hardcover,
        EditionKind::Omnibus,
    ];
    for binding in kinds {
        let work = store
            .add_work(&NewWork {
                binding: Some(binding),
                unit_kind: Some(UnitKind::Volume),
                ..NewWork::new(FormatFamily::Comic, "Harbour")
            })
            .await
            .unwrap();
        for kind in kinds.into_iter().filter(|kind| *kind != binding) {
            store
                .add_edition(
                    &work.id,
                    &NewEdition::new(kind, volume(1.)).owned_as(kind.as_str()),
                )
                .await
                .unwrap();
        }
        assert!(store.held(&work.id).await.unwrap().is_empty());
        store
            .add_edition(
                &work.id,
                &NewEdition::new(binding, volume(1.)).owned_as(binding.as_str()),
            )
            .await
            .unwrap();
        assert_eq!(store.held(&work.id).await.unwrap(), [volume(1.)]);
    }
}

#[tokio::test]
async fn upgrade_recovers_only_the_exact_job_handoff_and_keeps_its_details() {
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    for migration in [
        include_str!("../src/schema.sql"),
        include_str!("../src/file_details.sql"),
        include_str!("../src/gcd_provider.sql"),
        include_str!("../src/default_unit.sql"),
        include_str!("../src/binding.sql"),
        include_str!("../src/engine.sql"),
        include_str!("../src/anilist.sql"),
    ] {
        sqlx::raw_sql(migration).execute(&pool).await.unwrap();
    }
    sqlx::raw_sql("CREATE TABLE acquire_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
        INSERT INTO acquire_migrations VALUES (1,0),(2,0),(3,0),(4,0),(5,0),(6,0),(7,0);
        INSERT INTO works(id,format_family,canonical_title,sort_title,status,default_direction,created_at,updated_at)
          VALUES('work','book','Ocean','ocean','unknown','ltr',0,0);
        INSERT INTO editions(id,work_id,edition_kind,unit_kind,number_start,number_end,owned_library_edition_id,created_at)
          VALUES('pending','work','single_book','book',1,1,'/published/Ocean-1234.epub',0),
                ('ready','work','single_book','book',1,1,'hash1234',0);
        INSERT INTO file_details VALUES('pending','Ocean','A Writer',NULL);
        INSERT INTO acquisition_intents(id,work_id,account_id,unit_kind,number_start,number_end,state,created_at,updated_at)
          VALUES('one','work','reader','book',1,1,'imported',0,0),('two','work','reader','book',1,1,'imported',0,0);
        INSERT INTO acquisition_jobs(id,intent_id,attempt,outcome,started_at,finished_at)
          VALUES('123','one',1,'imported',0,1),('1234','two',1,'imported',0,1);")
        .execute(&pool).await.unwrap();
    let upgraded = readwan_acquire::Store::on_pool(pool.clone(), ManualClock::new())
        .await
        .unwrap();
    let rows: Vec<(String, String, String)> =
        sqlx::query_as("SELECT intent_id,job_id,edition_id FROM pending_publications")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(rows, vec![("two".into(), "1234".into(), "pending".into())]);
    assert_eq!(
        upgraded
            .file_details("pending")
            .await
            .unwrap()
            .unwrap()
            .author
            .as_deref(),
        Some("A Writer")
    );
    let owned: Vec<String> = sqlx::query_scalar(
        "SELECT owned_library_edition_id FROM editions WHERE owned_library_edition_id IS NOT NULL",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(owned, ["hash1234"]);
}

#[tokio::test]
async fn a_shared_title_and_year_do_not_override_independent_book_authors() {
    let folder = TempDir::new().unwrap();
    let store = store(folder.path(), &ManualClock::new()).await;
    let mut model = NewWork::new(FormatFamily::Book, "Dune");
    model.first_year = Some(1965);
    model.creators = vec!["Frank Herbert".into()];
    let original = store.add_work(&model).await.unwrap();
    model.creators = vec!["BookCaps".into()];
    store
        .cache_refs(&[record(Provider::OpenLibrary, "2", 1)])
        .await
        .unwrap();
    let other = store
        .link_work(Provider::OpenLibrary, "2", &model, &[])
        .await
        .unwrap();
    assert_ne!(original.id, other.id);
}
