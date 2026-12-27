//! Requests under pressure: many people at once, workers that act on old news, and restarts.

mod common;

use std::sync::Arc;

use common::{ManualClock, store};
use readwan_acquire::{
    Error, Store,
    db::{NewEdition, NewWork},
    rules::{containment::Span, transitions::allowed},
    state::{Admission, FRIEND_CAP, Intent, Move, NewIntent, Recovery},
    types::*,
};
use tempfile::TempDir;
use tokio::{sync::Barrier, task::JoinSet};

fn volumes(start: f64, end: f64) -> Span {
    Span::new(UnitKind::Volume, start, end).unwrap()
}

async fn work(store: &Store) -> String {
    store
        .add_work(&NewWork::new(FormatFamily::Manga, "Berserk"))
        .await
        .unwrap()
        .id
}

async fn ask(store: &Store, work: &str, account: &str, span: Span, cap: Option<u32>) -> Admission {
    let new = NewIntent {
        work_id: work,
        account_id: account,
        follow_id: None,
        span,
        approved: true,
        cap,
    };
    store.request(&new).await.unwrap()
}

async fn created(store: &Store, work: &str, span: Span) -> Intent {
    match ask(store, work, "owner", span, None).await {
        Admission::Created(intent) => intent,
        other => panic!("{other:?}"),
    }
}

async fn step(store: &Store, intent: &Intent, to: State) -> Intent {
    store
        .transition(&intent.id, intent.generation, &Move::to(to))
        .await
        .unwrap()
}

/// The shortest legal way from an approved request to `state`.
fn way_to(state: State) -> Vec<State> {
    use State::*;
    let mut ways = vec![vec![Approved]];
    loop {
        if let Some(way) = ways.iter().find(|way| way.last() == Some(&state)) {
            return way[1..].to_vec();
        }
        ways = ways
            .iter()
            .flat_map(|way| {
                let next = State::ALL
                    .iter()
                    .filter(|to| allowed(*way.last().unwrap(), **to) && !way.contains(to));
                next.map(|to| [way.clone(), vec![*to]].concat())
            })
            .collect();
    }
}

async fn bring_to(store: &Store, work: &str, number: f64, state: State) -> Intent {
    let mut intent = created(store, work, volumes(number, number)).await;
    for to in way_to(state) {
        intent = step(store, &intent, to).await;
    }
    intent
}

/// Two stores on one file stand for two processes. SQLite's lock is all that joins them.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn twenty_requests_at_once_admit_exactly_five() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let stores = [
        store(folder.path(), &clock).await,
        store(folder.path(), &clock).await,
    ];
    let work = work(&stores[0]).await;
    for round in 0..5 {
        let friend = format!("friend-{round}");
        let start = Arc::new(Barrier::new(20));
        let mut tasks = JoinSet::new();
        for n in 0..20 {
            let (store, work, friend, start) = (
                stores[n % 2].clone(),
                work.clone(),
                friend.clone(),
                start.clone(),
            );
            tasks.spawn(async move {
                start.wait().await;
                let number = f64::from(round * 20) + n as f64 + 1.0;
                ask(
                    &store,
                    &work,
                    &friend,
                    volumes(number, number),
                    Some(FRIEND_CAP),
                )
                .await
            });
        }
        let answers = tasks.join_all().await;
        let made = answers
            .iter()
            .filter(|a| matches!(a, Admission::Created(_)))
            .count();
        let refused = answers
            .iter()
            .filter(|a| **a == Admission::CapReached { cap: 5 })
            .count();
        assert_eq!((made, refused), (5, 15));
        assert_eq!(stores[1].intents_of(&friend).await.unwrap().len(), 5);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn the_same_request_many_times_at_once_makes_one() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let stores = [
        store(folder.path(), &clock).await,
        store(folder.path(), &clock).await,
    ];
    let work = work(&stores[0]).await;
    for round in 1..=5 {
        let start = Arc::new(Barrier::new(20));
        let mut tasks = JoinSet::new();
        for n in 0..20 {
            let (store, work, start) = (stores[n % 2].clone(), work.clone(), start.clone());
            tasks.spawn(async move {
                start.wait().await;
                let number = f64::from(round);
                ask(
                    &store,
                    &work,
                    &format!("friend-{n}"),
                    volumes(number, number),
                    Some(FRIEND_CAP),
                )
                .await
            });
        }
        let mut ids = Vec::new();
        let mut made = 0;
        for answer in tasks.join_all().await {
            match answer {
                Admission::Created(intent) => {
                    made += 1;
                    ids.push(intent.id);
                }
                Admission::AlreadyActive(intent) => ids.push(intent.id),
                other => panic!("{other:?}"),
            }
        }
        ids.dedup();
        assert_eq!(
            (made, ids.len()),
            (1, 1),
            "everyone is told of the same request"
        );
    }
    assert_eq!(stores[0].on_the_way(&work).await.unwrap().len(), 5);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn only_one_worker_takes_a_request() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let intent = created(&store, &work(&store).await, volumes(1.0, 1.0)).await;
    let start = Arc::new(Barrier::new(10));
    let mut tasks = JoinSet::new();
    for _ in 0..10 {
        let (store, intent, start) = (store.clone(), intent.clone(), start.clone());
        tasks.spawn(async move {
            start.wait().await;
            store
                .transition(&intent.id, intent.generation, &Move::to(State::Searching))
                .await
        });
    }
    let answers = tasks.join_all().await;
    assert_eq!(answers.iter().filter(|a| a.is_ok()).count(), 1);
    let stale = |a: &&Result<Intent, Error>| matches!(a, Err(Error::Stale { state: State::Searching, generation }) if *generation == intent.generation + 1);
    assert_eq!(answers.iter().filter(stale).count(), 9);
    assert_eq!(store.jobs_of(&intent.id).await.unwrap().len(), 1);
}

#[tokio::test]
async fn a_worker_with_old_news_changes_nothing() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let first = created(&store, &work(&store).await, volumes(1.0, 1.0)).await;
    let searching = step(&store, &first, State::Searching).await;
    let cancelled = step(&store, &searching, State::Cancelled).await;
    let late = Move::to(State::Queued)
        .release("Berserk v01.cbz")
        .transfer("t-1");
    let answer = store
        .transition(&first.id, searching.generation, &late)
        .await;
    assert!(matches!(
        answer,
        Err(Error::Stale {
            state: State::Cancelled,
            ..
        })
    ));
    assert_eq!(store.intent(&first.id).await.unwrap(), cancelled);
    let jobs = store.jobs_of(&first.id).await.unwrap();
    assert_eq!(
        (jobs.len(), &jobs[0].release_name, jobs[0].outcome),
        (1, &None, Some(State::Cancelled))
    );
    // Up to date and still not allowed.
    let answer = store
        .transition(&first.id, cancelled.generation, &Move::to(State::Searching))
        .await;
    assert!(matches!(
        answer,
        Err(Error::Illegal {
            from: State::Cancelled,
            to: State::Searching
        })
    ));
    assert!(matches!(
        store.intent("nothing").await,
        Err(Error::NotFound("request"))
    ));
}

#[tokio::test]
async fn every_move_is_allowed_or_refused_by_the_rules() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let work = work(&store).await;
    let mut number = 0.0;
    for from in State::ALL
        .iter()
        .filter(|state| **state != State::Requested)
    {
        for to in State::ALL {
            number += 1.0;
            let intent = bring_to(&store, &work, number, *from).await;
            let answer = store
                .transition(&intent.id, intent.generation, &Move::to(*to))
                .await;
            assert_eq!(answer.is_ok(), allowed(*from, *to), "{from:?} to {to:?}");
            if answer.is_err() {
                assert_eq!(store.intent(&intent.id).await.unwrap(), intent);
            }
        }
    }
}

#[tokio::test]
async fn each_try_is_remembered() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let mut intent = created(&store, &work(&store).await, volumes(1.0, 1.0)).await;
    for (release, reason) in [
        ("Berserk v01.cbz", "It stopped at 80%."),
        ("Berserk v01 (HQ).cbz", "It was damaged."),
    ] {
        intent = step(&store, &intent, State::Searching).await;
        let chosen = Move::to(State::Queued).release(release).transfer("t-1");
        intent = store
            .transition(&intent.id, intent.generation, &chosen)
            .await
            .unwrap();
        clock.advance(1000);
        let failed = Move::to(State::FailedRetryable).because(reason);
        intent = store
            .transition(&intent.id, intent.generation, &failed)
            .await
            .unwrap();
        assert_eq!(intent.note.as_deref(), Some(reason));
    }
    let jobs = store.jobs_of(&intent.id).await.unwrap();
    let kept: Vec<_> = jobs
        .iter()
        .map(|job| {
            (
                job.attempt,
                job.release_name.as_deref().unwrap(),
                job.outcome,
            )
        })
        .collect();
    let failed = Some(State::FailedRetryable);
    assert_eq!(
        kept,
        [
            (1, "Berserk v01.cbz", failed),
            (2, "Berserk v01 (HQ).cbz", failed)
        ]
    );
    assert!(
        jobs.iter()
            .all(|job| job.finished_at.unwrap() - job.started_at == 1000)
    );
    assert_eq!(
        store.intents_in(State::FailedRetryable, 10).await.unwrap(),
        [intent]
    );
    assert_eq!(store.intents_in(State::Searching, 10).await.unwrap(), []);
}

#[tokio::test]
async fn a_restart_carries_on_where_it_can() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let before = store(folder.path(), &clock).await;
    let work = work(&before).await;
    let mut intents = Vec::new();
    for (number, state) in (1..).zip(
        State::ALL
            .iter()
            .filter(|state| **state != State::Requested),
    ) {
        intents.push(bring_to(&before, &work, f64::from(number), *state).await);
    }
    // The power goes out: the process is gone, and another opens the file.
    drop(before);
    let after = store(folder.path(), &clock).await;
    assert_eq!(
        after.recover_inflight_jobs().await.unwrap(),
        Recovery {
            resumed: 2,
            set_aside: 0
        }
    );
    for old in intents {
        let new = after.intent(&old.id).await.unwrap();
        let expected = match old.state {
            State::Searching => State::Approved,
            State::Verifying => State::Downloading,
            state => state,
        };
        assert_eq!(new.state, expected, "from {:?}", old.state);
        let open = after
            .jobs_of(&old.id)
            .await
            .unwrap()
            .iter()
            .filter(|job| job.finished_at.is_none())
            .count();
        let working = matches!(expected, State::Queued | State::Downloading);
        assert_eq!(
            open,
            usize::from(working),
            "open tries from {:?}",
            old.state
        );
        if expected == old.state {
            assert_eq!(new, old);
        } else {
            // A worker from before the restart is refused.
            let late = after
                .transition(&old.id, old.generation, &Move::to(State::NeedsManual))
                .await;
            assert!(matches!(late, Err(Error::Stale { .. })));
        }
    }
}

#[tokio::test]
async fn a_file_that_keeps_stopping_the_server_is_set_aside() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let work = work(&store).await;
    let mut intent = bring_to(&store, &work, 1.0, State::Verifying).await;
    for _ in 0..2 {
        assert_eq!(
            store.recover_inflight_jobs().await.unwrap(),
            Recovery {
                resumed: 1,
                set_aside: 0
            }
        );
        intent = step(
            &store,
            &store.intent(&intent.id).await.unwrap(),
            State::Verifying,
        )
        .await;
    }
    assert_eq!(
        store.recover_inflight_jobs().await.unwrap(),
        Recovery {
            resumed: 0,
            set_aside: 1
        }
    );
    intent = store.intent(&intent.id).await.unwrap();
    assert_eq!(
        (intent.state, intent.interruptions),
        (State::NeedsManual, 3)
    );
    assert!(
        store.jobs_of(&intent.id).await.unwrap()[0]
            .finished_at
            .is_some()
    );
    // When a person tries again, the count starts again too.
    let again = step(&store, &intent, State::Searching).await;
    assert_eq!(again.interruptions, 0);
    assert_eq!(
        store.recover_inflight_jobs().await.unwrap(),
        Recovery {
            resumed: 1,
            set_aside: 0
        }
    );
}

#[tokio::test]
async fn reading_or_cancelling_frees_a_place() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let work = work(&store).await;
    let friend = async |n: f64| ask(&store, &work, "ada", volumes(n, n), Some(FRIEND_CAP)).await;
    let mut intents = Vec::new();
    for n in 1..=5 {
        let Admission::Created(intent) = friend(f64::from(n)).await else {
            panic!("not created")
        };
        intents.push(intent);
    }
    assert_eq!(friend(6.0).await, Admission::CapReached { cap: 5 });
    // Asking for something on its way is not one more.
    assert!(matches!(friend(5.0).await, Admission::AlreadyActive(_)));
    step(&store, &intents[0], State::Cancelled).await;
    assert!(matches!(friend(6.0).await, Admission::Created(_)));
    assert_eq!(friend(7.0).await, Admission::CapReached { cap: 5 });

    let mut second = intents[1].clone();
    for to in way_to(State::Imported) {
        second = step(&store, &second, to).await;
    }
    assert_eq!(
        friend(7.0).await,
        Admission::CapReached { cap: 5 },
        "arrived and not opened still counts"
    );
    assert_eq!(
        store
            .note_reading("grace", &work, UnitKind::Volume, 2.0)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .note_reading("ada", &work, UnitKind::Chapter, 2.0)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .note_reading("ada", &work, UnitKind::Volume, 3.0)
            .await
            .unwrap(),
        0,
        "it has not arrived"
    );
    assert_eq!(
        store
            .note_reading("ada", &work, UnitKind::Volume, 2.0)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        store
            .note_reading("ada", &work, UnitKind::Volume, 2.0)
            .await
            .unwrap(),
        0
    );
    assert!(matches!(friend(7.0).await, Admission::Created(_)));
}

#[tokio::test]
async fn larger_editions_answer_for_what_they_hold() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let work = work(&store).await;
    let deluxe = NewEdition::new(EditionKind::Omnibus, volumes(1.0, 3.0));
    store.add_edition(&work, &deluxe).await.unwrap();
    let only_known = created(&store, &work, volumes(2.0, 2.0)).await;
    step(&store, &only_known, State::Cancelled).await;
    store
        .add_edition(&work, &deluxe.owned_as("lib-1"))
        .await
        .unwrap();
    assert_eq!(
        ask(&store, &work, "ada", volumes(2.0, 2.0), None).await,
        Admission::AlreadyOwned
    );
    let next = created(&store, &work, volumes(4.0, 6.0)).await;
    assert_eq!(
        ask(&store, &work, "ada", volumes(5.0, 5.0), None).await,
        Admission::AlreadyActive(next)
    );
    created(&store, &work, volumes(6.0, 7.0)).await;
    let missing = NewIntent {
        work_id: "nothing",
        account_id: "ada",
        follow_id: None,
        span: volumes(1.0, 1.0),
        approved: false,
        cap: None,
    };
    assert!(matches!(
        store.request(&missing).await,
        Err(Error::NotFound("work"))
    ));
}

#[tokio::test]
async fn a_request_waits_for_a_yes_unless_it_needs_none() {
    let (folder, clock) = (TempDir::new().unwrap(), ManualClock::new());
    let store = store(folder.path(), &clock).await;
    let work = work(&store).await;
    let new = NewIntent {
        work_id: &work,
        account_id: "ada",
        follow_id: None,
        span: volumes(1.0, 1.0),
        approved: false,
        cap: Some(5),
    };
    let Admission::Created(intent) = store.request(&new).await.unwrap() else {
        panic!("not created")
    };
    assert_eq!(intent.state, State::Requested);
    let early = store
        .transition(&intent.id, intent.generation, &Move::to(State::Searching))
        .await;
    assert!(matches!(early, Err(Error::Illegal { .. })));
    assert_eq!(
        step(&store, &intent, State::Approved).await.state,
        State::Approved
    );
}
