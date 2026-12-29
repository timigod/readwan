use axum::http::StatusCode;
use readwan_server::sync::{AnnotationOp, ProgressOp, apply_annotation, apply_progress};
use serde_json::{Value, json};

use crate::{common::*, fixtures};

fn progress(op_id: &str, edition: &str, epoch: i64, kind: &str, fraction: f64) -> Value {
    let page = (fraction * 100.0) as i64;
    json!({ "opId": op_id, "editionId": edition, "type": "progress", "op": {
        "eventId": op_id, "epoch": epoch, "kind": kind,
        "locator": { "fraction": fraction, "canonical": format!("p:{page}") } } })
}

fn note(op_id: &str, edition: &str, op: Value) -> Value {
    json!({ "opId": op_id, "editionId": edition, "type": "annotation", "op": op })
}

const NOTE: &str = "0b6b7a4e-6f0e-4a55-9d2b-6f1f7f1c2a10";

async fn push(app: &Instance, who: &[(&str, &str)], ops: Value) -> Value {
    let reply = app.send("POST", "/api/sync/ops", who, Some(json!({ "ops": ops }))).await;
    assert_eq!(reply.status, StatusCode::OK, "{}", reply.text());
    reply.json()
}

fn statuses(reply: &Value) -> Vec<&str> {
    reply["results"].as_array().unwrap().iter().map(|r| r["status"].as_str().unwrap()).collect()
}

#[tokio::test]
async fn two_positions_and_epochs_survive_devices_racing() {
    let app = Instance::local(&[]).await;
    let id = app.add("a.cbz", &fixtures::comic(1, 10, None)).await;
    let reply = push(&app, &[], json!([
        progress("e1", &id, 1, "passive", 0.8),
        progress("e2", &id, 1, "explicit_resume", 0.2),
        progress("e3", &id, 1, "passive", 0.5),
    ])).await;
    assert_eq!(statuses(&reply), ["applied"; 3]);
    let state = &reply["progress"][0];
    assert_eq!(state["resumeLocator"], json!({ "fraction": 0.2, "canonical": "p:20" }));
    assert_eq!(state["furthestLocator"], json!({ "fraction": 0.8, "canonical": "p:80" }));
    assert_eq!(state["resumeExplicit"], true);

    // The same outbox again, as after a lost answer.
    let again = push(&app, &[], json!([progress("e1", &id, 1, "passive", 0.8)])).await;
    assert_eq!(statuses(&again), ["duplicate"]);
    assert_eq!(again["revision"], reply["revision"]);

    // Starting over leaves a late message from the last reading without effect.
    let over = push(&app, &[], json!([
        progress("e4", &id, 2, "restart", 0.0),
        progress("e5", &id, 1, "passive", 0.99),
    ])).await;
    let state = &over["progress"][0];
    assert_eq!((&state["epoch"], &state["furthestLocator"]["fraction"]), (&json!(2), &json!(0.0)));
    let list = app.json("/api/library?sort=recent", &[]).await;
    assert_eq!(list["items"][0]["progress"]["epoch"], 2);
    assert_eq!(list["items"][0]["progress"]["resumeLocator"]["canonical"], "p:0");
}

#[tokio::test]
async fn notes_keep_both_texts_and_stay_deleted() {
    let app = Instance::local(&[]).await;
    let id = app.add("a.epub", &fixtures::epub("A", "en", "ltr")).await;
    let upsert = |base: i64, body: &str| {
        json!({ "kind": "upsert", "id": NOTE, "baseRevision": base, "anchor": "cfi", "quote": "One", "body": body })
    };
    let made = push(&app, &[], json!([note("a1", &id, upsert(0, "mine"))])).await;
    assert_eq!(made["annotations"][0]["color"], "amber");
    assert_eq!(made["annotations"][0]["deletedAt"], Value::Null);
    let clash = push(&app, &[], json!([
        note("a2", &id, upsert(1, "phone")),
        note("a3", &id, upsert(1, "tablet")),
    ])).await;
    let state = &clash["annotations"][0];
    assert_eq!((&state["body"], &state["conflictBody"]), (&json!("phone"), &json!("tablet")));

    let since = clash["revision"].as_i64().unwrap();
    let gone = push(&app, &[], json!([
        note("a4", &id, json!({ "kind": "delete", "id": NOTE, "baseRevision": 1 })),
        note("a5", &id, upsert(9, "back again")),
    ])).await;
    assert_eq!(statuses(&gone), ["applied", "applied"]);
    // A device that was away hears about the deletion.
    let state = app.json(&format!("/api/sync/state?since_revision={since}"), &[]).await;
    let tombstone = &state["annotations"][0];
    assert_eq!((&tombstone["id"], &tombstone["deleted"]), (&json!(NOTE), &json!(true)));
    assert!(tombstone["deletedAt"].is_i64());
    let now = state["revision"].as_i64().unwrap();
    let nothing = app.json(&format!("/api/sync/state?since_revision={now}"), &[]).await;
    assert_eq!((&nothing["progress"], &nothing["annotations"]), (&json!([]), &json!([])));
    let other = app.json("/api/sync/state?edition_id=other", &[]).await;
    assert_eq!(other["annotations"], json!([]));
}

fn upsert(op_id: &str, edition: &str, base: i64, body: &str, settle: bool) -> Value {
    let mut op = json!({ "kind": "upsert", "id": NOTE, "baseRevision": base, "anchor": "a", "quote": "q", "body": body });
    if settle {
        op["resolveConflicts"] = json!(true);
    }
    note(op_id, edition, op)
}

#[tokio::test]
async fn three_devices_writing_at_once_all_keep_their_text() {
    const TEXTS: [&str; 3] = ["phone", "tablet", "laptop"];
    for order in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
        let app = Instance::local(&[]).await;
        let id = app.add("a.epub", &fixtures::epub("A", "en", "ltr")).await;
        push(&app, &[], json!([upsert("made", &id, 0, "start", false)])).await;
        for i in order {
            push(&app, &[], json!([upsert(TEXTS[i], &id, 1, TEXTS[i], false)])).await;
        }
        // Lost answers: every device sends its change again.
        for i in order {
            let again = push(&app, &[], json!([upsert(TEXTS[i], &id, 1, TEXTS[i], false)])).await;
            assert_eq!(statuses(&again), ["duplicate"]);
        }
        // A device that was not there at all sees all three.
        let fresh = &app.json("/api/sync/state", &[]).await["annotations"][0];
        let [first, second, third] = order.map(|i| TEXTS[i]);
        assert_eq!(fresh["body"], first, "{order:?}");
        assert_eq!(fresh["conflictBodies"], json!([second, third]), "{order:?}");
        assert_eq!(fresh["conflictBody"], third, "{order:?}");
        let revision = fresh["revision"].as_i64().unwrap();
        assert_eq!(revision, 4);

        // An answer from before the last text settles nothing. One that saw everything does.
        push(&app, &[], json!([upsert("early", &id, revision - 1, "early", true)])).await;
        let state = &app.json("/api/sync/state", &[]).await["annotations"][0];
        assert_eq!(state["conflictBodies"], json!([second, third, "early"]));
        push(&app, &[], json!([upsert("answer", &id, revision + 1, "all of it", true)])).await;
        let state = &app.json("/api/sync/state", &[]).await["annotations"][0];
        assert_eq!((&state["body"], &state["conflictBodies"]), (&json!("all of it"), &json!([])));
        assert_eq!(state["conflictBody"], Value::Null);
    }
}

#[tokio::test]
async fn a_library_from_before_notes_kept_every_text_is_upgraded() {
    let app = Instance::local(&[]).await;
    let id = app.add("a.epub", &fixtures::epub("A", "en", "ltr")).await;
    push(&app, &[], json!([
        upsert("one", &id, 0, "one", false),
        upsert("two", &id, 0, "two", false),
    ])).await;
    let Instance { server, web, dir, .. } = app;
    drop((server, web));
    let path = dir.path().join("data/library.db");
    let old = sqlx::SqlitePool::connect(path.to_str().unwrap()).await.unwrap();
    sqlx::query("ALTER TABLE server_annotations DROP COLUMN conflict_bodies").execute(&old).await.unwrap();
    old.close().await;

    let mut dir = Some(dir);
    // The second start finds nothing left to do.
    for start in 0..2 {
        let app = Instance::new(dir.take().unwrap(), &[]).await;
        let state = &app.json("/api/sync/state", &[]).await["annotations"][0];
        assert_eq!(state["conflictBodies"], json!(["two"]), "start {start}");
        if start == 1 {
            let more = push(&app, &[], json!([upsert("three", &id, 0, "three", false)])).await;
            assert_eq!(more["annotations"][0]["conflictBodies"], json!(["two", "three"]));
        }
        dir = Some(app.dir);
    }
}

#[tokio::test]
async fn one_bad_operation_does_not_block_the_rest() {
    let app = Instance::local(&[]).await;
    let id = app.add("a.cbz", &fixtures::comic(1, 10, None)).await;
    let reply = push(&app, &[], json!([
        { "opId": "x1", "nonsense": true },
        progress("x2", "not-a-book", 1, "passive", 0.5),
        note("x3", &id, json!({ "kind": "delete", "id": NOTE.to_uppercase(), "baseRevision": 0 })),
        progress("x4", &id, -1, "passive", 0.5),
        progress("x5", &id, 1, "passive", 7.5),
    ])).await;
    assert_eq!(statuses(&reply), ["rejected", "rejected", "rejected", "rejected", "applied"]);
    assert_eq!(reply["results"][0]["opId"], "x1");
    assert_eq!(reply["progress"][0]["resumeLocator"]["fraction"], 1.0);
    // A refused operation may be sent again once it can work.
    let retry = push(&app, &[], json!([progress("x2", &id, 1, "passive", 0.5)])).await;
    assert_eq!(statuses(&retry), ["applied"]);
    let bad = app.send("POST", "/api/sync/ops", &[], Some(json!({ "ops": 1 }))).await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn everyone_has_their_own_place() {
    let app = Instance::friends(&[]).await;
    let id = app.add("a.cbz", &fixtures::comic(1, 10, None)).await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    push(&app, &owner.who(), json!([
        progress("same-id", &id, 1, "passive", 0.8),
        note("n", &id, json!({ "kind": "upsert", "id": NOTE, "baseRevision": 0, "anchor": "a", "quote": "secret" })),
    ])).await;
    let empty = app.json("/api/sync/state", &ada.who()).await;
    assert_eq!(empty, json!({ "revision": 0, "progress": [], "annotations": [] }));
    assert_eq!(app.json("/api/library", &ada.who()).await["items"][0]["progress"], Value::Null);
    let hers = push(&app, &ada.who(), json!([progress("same-id", &id, 1, "passive", 0.1)])).await;
    assert_eq!(statuses(&hers), ["applied"], "operation ids are per person");
    let theirs = app.json("/api/sync/state", &owner.who()).await;
    assert_eq!(theirs["progress"][0]["resumeLocator"]["fraction"], 0.8);
}

/// Small, repeatable pseudo-random numbers.
struct Dice(u64);

impl Dice {
    fn roll(&mut self, sides: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % sides
    }

    fn pick<'a>(&mut self, from: &[&'a str]) -> &'a str {
        from[self.roll(from.len() as u64) as usize]
    }
}

/// The server and the web app must settle every conflict the same way, or devices drift apart.
#[test]
fn the_rules_match_the_web_apps() {
    let mut dice = Dice(0x9e37_79b9_7f4a_7c15);
    // Two of these sort differently in UTF-8 and in JavaScript.
    let odd = ["a", "b", "", "\u{ff5e}", "\u{1f4d6}"];
    let mut runs = Vec::new();
    for _ in 0..400 {
        let positions: Vec<Value> = (0..12)
            .map(|_| {
                let mut op = json!({
                    "eventId": dice.pick(&odd), "epoch": dice.roll(3),
                    "kind": dice.pick(&["passive", "passive", "explicit_resume", "restart"]),
                    "locator": { "fraction": dice.roll(8) as f64 / 6.0 - 0.1, "canonical": dice.pick(&odd) },
                });
                if dice.roll(6) == 0 {
                    op["completed"] = json!(dice.roll(2) == 0);
                }
                op
            })
            .collect();
        let notes: Vec<Value> = (0..12)
            .map(|_| {
                if dice.roll(12) == 0 {
                    return json!({ "kind": "delete", "id": "n", "baseRevision": dice.roll(8) });
                }
                let mut op = json!({ "kind": "upsert", "id": "n", "baseRevision": dice.roll(8),
                    "anchor": dice.pick(&odd), "quote": dice.pick(&odd) });
                if dice.roll(2) == 0 {
                    op["color"] = json!(dice.pick(&["amber", "blue"]));
                }
                if dice.roll(3) > 0 {
                    op["body"] = json!(dice.pick(&odd));
                }
                if dice.roll(4) == 0 {
                    op["resolveConflicts"] = json!(dice.roll(3) > 0);
                }
                op
            })
            .collect();
        runs.push(json!({ "positions": positions, "notes": notes }));
    }
    // Three devices that all wrote over the same text, in every order, each sending twice.
    for order in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
        let write = |base: i64, body: &str| {
            json!({ "kind": "upsert", "id": "n", "baseRevision": base, "anchor": "a", "quote": "q", "body": body })
        };
        let mut notes = vec![write(0, "start")];
        notes.extend(order.iter().chain(&order).map(|&i| write(1, ["phone", "tablet", "laptop"][i])));
        runs.push(json!({ "positions": [], "notes": notes }));
    }
    let ours: Vec<Value> = runs
        .iter()
        .map(|run| {
            let ops = |name: &str| run[name].as_array().unwrap().clone();
            let (mut position, mut note) = (None, None);
            let (mut positions, mut notes) = (Vec::new(), Vec::new());
            for op in ops("positions") {
                let op: ProgressOp = serde_json::from_value(op).unwrap();
                position = Some(apply_progress(position.as_ref(), &op));
                positions.push(json!(position));
            }
            for op in ops("notes") {
                let op: AnnotationOp = serde_json::from_value(op).unwrap();
                note = Some(apply_annotation(note.as_ref(), &op));
                notes.push(json!(note));
            }
            json!({ "positions": positions, "notes": notes })
        })
        .collect();
    let script = "import { applyProgressOp, applyAnnotationOp } from './packages/core/sync-contract.ts';
        const fold = (ops, apply) => { let s = null; return ops.map((op) => (s = apply(s, op))); };
        console.log(JSON.stringify(input.map((run) => ({
          positions: fold(run.positions, applyProgressOp), notes: fold(run.notes, applyAnnotationOp) }))));";
    // The random runs must reach the case that matters: several texts waiting at once.
    let waiting = |note: &Value| note["conflictBodies"].as_array().unwrap().len();
    assert!(ours.iter().flat_map(|run| run["notes"].as_array().unwrap()).any(|note| waiting(note) >= 3));
    let Some(theirs) = typescript(script, &json!(runs)) else { return };
    for (i, (ours, theirs)) in ours.iter().zip(theirs.as_array().unwrap()).enumerate() {
        // Compared as numbers: JavaScript writes 1.0 as 1.
        let same = |a: &Value, b: &Value| normal(a) == normal(b);
        assert!(same(ours, theirs), "run {i}\n{}\nours   {ours}\ntheirs {theirs}", runs[i]);
    }
}

fn normal(value: &Value) -> Value {
    match value {
        Value::Number(n) => json!(n.as_f64()),
        Value::Array(list) => list.iter().map(normal).collect(),
        Value::Object(map) => map.iter().map(|(k, v)| (k.clone(), normal(v))).collect::<serde_json::Map<_, _>>().into(),
        other => other.clone(),
    }
}

#[tokio::test]
async fn production_router_smoke() {
    let app = Instance::friends(&[]).await;
    let id = app.add("first.cbz", &fixtures::comic(2, 10, None)).await;
    let owner = app.owner().await;
    let reader = app.friend(&owner, "Test Reader").await;
    for i in 1..=8 {
        std::fs::write(app.library().join(format!("scan-{i}.cbz")), fixtures::comic(3, 10 + i, None)).unwrap();
    }
    let who = reader.who();
    let write = async {
        let start = std::time::Instant::now();
        let result = push(&app, &who, json!([progress("scan", &id, 1, "passive", 0.5)])).await;
        assert_eq!(statuses(&result), ["applied"]);
        println!("Production router progress write during scan (one sample) {:?}", start.elapsed());
    };
    let (scan, ()) = tokio::join!(biased;app.server.app.scan_library(),write);
    scan.unwrap();
    assert_eq!(app.json("/api/library?status=reading", &who).await["items"][0]["editionId"], id);
    app.server.auth.revoke_account(&app.identity(&owner).await, &reader.id).await.unwrap();
    assert_eq!(app.send("POST", "/api/sync/ops", &who, Some(json!({"ops":[]}))).await.status, StatusCode::UNAUTHORIZED);
}
