mod common;

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use common::*;
use readwan_auth::*;
use tokio::{sync::Barrier, task::JoinSet};

const PROTOCOLS: [Protocol; 4] = [
    Protocol::Opds,
    Protocol::Koreader,
    Protocol::Kobo,
    Protocol::Api,
];

/// Give `member` ten registered phones with nothing signed in, then a limit.
async fn ten_phones(app: &Instance, owner: &Member, member: &Member, limit: i64) -> Vec<Phone> {
    let boss = owner.me(&app.auth).await;
    app.auth
        .set_device_limit(&boss, &member.id, None)
        .await
        .unwrap();
    let mut phones = Vec::new();
    for _ in 0..10 {
        let me = member.me(&app.auth).await;
        let link = app.auth.add_device_link(&me).await.unwrap();
        let mut phone = Phone::new();
        complete(use_link(&app.auth, &link, None, &mut phone).await.unwrap());
        phones.push(phone);
    }
    for device in app.auth.account_devices(&boss, &member.id).await.unwrap() {
        app.auth
            .remove_account_device(&boss, &member.id, &device.id)
            .await
            .unwrap();
    }
    assert_eq!(app.active_devices(&member.id).await, 0);
    app.auth
        .set_device_limit(&boss, &member.id, Some(limit))
        .await
        .unwrap();
    phones
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn ten_sign_ins_at_once_never_pass_a_limit_of_two() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    let phones = ten_phones(&app, &owner, &ada, 2).await;
    let barrier = Arc::new(Barrier::new(10));
    let mut race = JoinSet::new();
    for (n, mut phone) in phones.into_iter().enumerate() {
        // Half the racers share a process, half have their own.
        let auth = if n % 2 == 0 {
            app.auth.clone()
        } else {
            app.another_process().await
        };
        let begun = auth.begin_sign_in().await.unwrap();
        let answer = phone.answer(begun.options);
        let barrier = barrier.clone();
        race.spawn(async move {
            barrier.wait().await;
            let client = browser(&format!("Phone {n}"));
            auth.finish_sign_in(&begun.ceremony, &answer, &client)
                .await
                .unwrap()
        });
    }
    let outcomes = race.join_all().await;
    let admitted = outcomes
        .iter()
        .filter(|o| matches!(o, SignIn::Complete { .. }))
        .count();
    assert_eq!(admitted, 2);
    assert_eq!(app.active_devices(&ada.id).await, 2);

    // Everyone turned away holds a replacement slot. Racing those cannot pass the limit either.
    let barrier = Arc::new(Barrier::new(8));
    let mut race = JoinSet::new();
    for outcome in outcomes
        .into_iter()
        .filter(|o| matches!(o, SignIn::DeviceLimit { .. }))
    {
        let (slot, devices) = slot(outcome);
        assert_eq!(devices.len(), 2);
        let (auth, barrier) = (app.another_process().await, barrier.clone());
        race.spawn(async move {
            barrier.wait().await;
            status(
                auth.use_slot(&slot, SlotAction::Replace, &devices[0].id)
                    .await,
            )
        });
    }
    let mut outcomes = race.join_all().await;
    outcomes.sort();
    assert_eq!(outcomes, [vec![200], vec![404; 7]].concat());
    assert_eq!(app.active_devices(&ada.id).await, 2);
}

#[tokio::test]
async fn ten_joined_admissions_of_every_kind_never_pass_a_limit_of_two() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let ada = app.friend(&owner, "Ada").await;
    let boss = owner.me(&app.auth).await;
    app.auth
        .set_device_limit(&boss, &ada.id, Some(2))
        .await
        .unwrap();
    let me = ada.me(&app.auth).await;
    let (opds, kobo, koreader) = (
        reader(Protocol::Opds),
        reader(Protocol::Kobo),
        reader(Protocol::Koreader),
    );
    let admit = |request| app.auth.create_grant(&me, request);
    // One slot is already Ada's phone, so exactly one of these ten fits.
    let r = tokio::join!(
        admit(&opds),
        admit(&kobo),
        admit(&koreader),
        admit(&opds),
        admit(&kobo),
        admit(&koreader),
        admit(&opds),
        admit(&kobo),
        admit(&koreader),
        admit(&opds),
    );
    let mut outcomes = [
        status(r.0),
        status(r.1),
        status(r.2),
        status(r.3),
        status(r.4),
        status(r.5),
        status(r.6),
        status(r.7),
        status(r.8),
        status(r.9),
    ];
    outcomes.sort();
    assert_eq!(outcomes.to_vec(), [vec![200], vec![409; 9]].concat());
    assert_eq!(app.active_devices(&ada.id).await, 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn nothing_gets_in_after_a_revocation_commits() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let accepted_before = Arc::new(AtomicUsize::new(0));
    let accepted_after = Arc::new(AtomicUsize::new(0));
    let checked_after = Arc::new(AtomicUsize::new(0));
    for round in 0..5 {
        let ada = app.friend(&owner, &format!("Ada {round}")).await;
        let me = ada.me(&app.auth).await;
        let mut keys: Vec<(Option<Protocol>, String)> = vec![(None, ada.session.clone())];
        for protocol in PROTOCOLS {
            let made = app.auth.create_grant(&me, &reader(protocol)).await.unwrap();
            keys.push((Some(protocol), sent(protocol, &made.secret)));
        }
        let revoked = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let mut readers = JoinSet::new();
        for (protocol, key) in keys {
            for auth in [app.auth.clone(), app.another_process().await] {
                let key = key.clone();
                let (revoked, stop) = (revoked.clone(), stop.clone());
                let (before, after, checked) = (
                    accepted_before.clone(),
                    accepted_after.clone(),
                    checked_after.clone(),
                );
                readers.spawn(async move {
                    while !stop.load(Ordering::SeqCst) {
                        // Read before asking: only requests that began after the commit count.
                        let late = revoked.load(Ordering::SeqCst);
                        let accepted = match protocol {
                            None => auth.session(&key).await.unwrap().is_some(),
                            Some(protocol) => auth.grant(protocol, &key).await.unwrap().is_some(),
                        };
                        if late {
                            checked.fetch_add(1, Ordering::SeqCst);
                        }
                        if accepted {
                            let bucket = if late { &after } else { &before };
                            bucket.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                });
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        app.auth.revoke_account(&boss, &ada.id).await.unwrap();
        revoked.store(true, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(200)).await;
        stop.store(true, Ordering::SeqCst);
        readers.join_all().await;
    }
    assert!(
        accepted_before.load(Ordering::SeqCst) > 0,
        "the keys must have worked at first"
    );
    assert!(
        checked_after.load(Ordering::SeqCst) > 100,
        "the check must have run after the commit"
    );
    assert_eq!(accepted_after.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn revocation_clears_every_way_in_at_once() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let mut ada = app.admin(&owner, "Ada").await;
    let me = ada.me(&app.auth).await;
    app.auth
        .create_grant(&me, &reader(Protocol::Opds))
        .await
        .unwrap();
    let invite = app
        .auth
        .invite(&me, &InviteRequest::friend("Bo"))
        .await
        .unwrap();
    let add = app.auth.add_device_link(&me).await.unwrap();
    let recovery = app.auth.recovery_link(&boss, &ada.id).await.unwrap();
    // Someone is halfway through each when the axe falls.
    let halfway = app
        .auth
        .begin_link(token(&invite), Some("Bo"))
        .await
        .unwrap();
    let halfway_sign_in = app.auth.begin_sign_in().await.unwrap();

    app.auth.revoke_account(&boss, &ada.id).await.unwrap();

    for (what, sql) in [
        (
            "sessions",
            "SELECT count(*) FROM sessions WHERE account_id = ?",
        ),
        (
            "credentials",
            "SELECT count(*) FROM credentials WHERE account_id = ?",
        ),
        (
            "push",
            "SELECT count(*) FROM push_subscriptions WHERE account_id = ?",
        ),
        (
            "devices",
            "SELECT count(*) FROM devices WHERE account_id = ? AND revoked_at IS NULL",
        ),
        (
            "grants",
            "SELECT count(*) FROM protocol_grants WHERE account_id = ? AND revoked_at IS NULL",
        ),
        (
            "links",
            "SELECT count(*) FROM invites WHERE (issuer_id = ?1 OR target_account_id = ?1)
                   AND redeemed_at IS NULL AND cancelled_at IS NULL",
        ),
    ] {
        assert_eq!(app.count(sql, &ada.id).await, 0, "{what}");
    }
    let moved =
        "SELECT count(*) FROM accounts WHERE id = ? AND revoked_at IS NOT NULL AND auth_epoch = 2";
    assert_eq!(app.count(moved, &ada.id).await, 1);

    let finish = LinkFinish {
        ceremony: halfway.ceremony,
        credential: Phone::new().create(halfway.options),
    };
    assert_eq!(
        status(app.auth.finish_link(&finish, &browser("x")).await),
        410
    );
    let answer = ada.phone.answer(halfway_sign_in.options);
    let late = app
        .auth
        .finish_sign_in(&halfway_sign_in.ceremony, &answer, &browser("x"))
        .await;
    assert_eq!(status(late), 401);
    for link in [&add, &recovery] {
        assert_eq!(status(app.auth.begin_link(token(link), None).await), 410);
    }
    // The identity she was holding is worthless.
    assert_eq!(
        status(app.auth.invite(&me, &InviteRequest::friend("Bo")).await),
        401
    );
    assert_eq!(
        status(app.auth.create_grant(&me, &reader(Protocol::Opds)).await),
        401
    );
    assert_eq!(status(app.auth.recovery_link(&boss, &ada.id).await), 404);
}

#[tokio::test]
async fn a_slot_offered_before_revocation_or_recovery_is_dead() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let mut ada = app.friend(&owner, "Ada").await;
    app.auth
        .set_device_limit(&boss, &ada.id, Some(1))
        .await
        .unwrap();
    let (offered, _) = slot(
        ada.phone
            .sign_in(&app.auth, &browser("thief"))
            .await
            .unwrap(),
    );

    let link = app.auth.recovery_link(&boss, &ada.id).await.unwrap();
    let mut phone = Phone::new();
    let (_, device, _) = complete(use_link(&app.auth, &link, None, &mut phone).await.unwrap());
    let stale = app
        .auth
        .use_slot(&offered, SlotAction::Replace, &device)
        .await;
    assert_eq!(status(stale), 401);

    let (offered, _) = slot(phone.sign_in(&app.auth, &browser("two")).await.unwrap());
    app.auth.revoke_account(&boss, &ada.id).await.unwrap();
    let stale = app
        .auth
        .use_slot(&offered, SlotAction::Replace, &device)
        .await;
    assert_eq!(status(stale), 401);
}

#[tokio::test]
async fn a_full_account_can_replace_a_device_or_share_one_phone() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let mut ada = app.friend(&owner, "Ada").await;
    app.auth
        .set_device_limit(&boss, &ada.id, Some(1))
        .await
        .unwrap();

    // The Home Screen app on the same phone shares the Safari tab's slot. Both stay signed in.
    let (offered, devices) = slot(ada.phone.sign_in(&app.auth, &pwa("App")).await.unwrap());
    assert!(devices[0].linkable);
    let linked = app
        .auth
        .use_slot(&offered, SlotAction::Link, &ada.device)
        .await
        .unwrap();
    let (_, device, app_session) = complete(linked);
    assert_eq!(device, ada.device);
    assert!(app.auth.session(&ada.session).await.unwrap().is_some());
    assert!(app.auth.session(&app_session).await.unwrap().is_some());
    assert_eq!(app.active_devices(&ada.id).await, 1);

    // One phone has two halves, not three. A wrong choice does not waste the slot.
    let (offered, devices) = slot(
        ada.phone
            .sign_in(&app.auth, &browser("Laptop"))
            .await
            .unwrap(),
    );
    assert!(!devices[0].linkable);
    let cheat = app
        .auth
        .use_slot(&offered, SlotAction::Link, &ada.device)
        .await;
    assert_eq!(status(cheat), 409);
    let missing = app
        .auth
        .use_slot(&offered, SlotAction::Replace, "nope")
        .await;
    assert_eq!(status(missing), 404);

    // Replacing the phone signs out both of its halves.
    let replaced = app
        .auth
        .use_slot(&offered, SlotAction::Replace, &ada.device)
        .await
        .unwrap();
    let (_, _, laptop) = complete(replaced);
    assert!(app.auth.session(&laptop).await.unwrap().is_some());
    assert!(app.auth.session(&ada.session).await.unwrap().is_none());
    assert!(app.auth.session(&app_session).await.unwrap().is_none());
    assert_eq!(app.active_devices(&ada.id).await, 1);
    let again = app
        .auth
        .use_slot(&offered, SlotAction::Replace, &ada.device)
        .await;
    assert_eq!(status(again), 401);

    let (offered, devices) = slot(ada.phone.sign_in(&app.auth, &pwa("App")).await.unwrap());
    app.advance(5 * MINUTE);
    let late = app
        .auth
        .use_slot(&offered, SlotAction::Replace, &devices[0].id)
        .await;
    assert_eq!(status(late), 401);
}

#[tokio::test]
async fn two_entries_for_one_phone_can_be_merged_later() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let mut ada = app.friend(&owner, "Ada").await;
    let (_, _, app_session) = complete(ada.phone.sign_in(&app.auth, &pwa("App")).await.unwrap());
    assert_eq!(app.active_devices(&ada.id).await, 2);
    let in_app = app.auth.session(&app_session).await.unwrap().unwrap();
    app.auth.link_device(&in_app, &ada.device).await.unwrap();
    assert_eq!(app.active_devices(&ada.id).await, 1);
    let in_app = app.auth.session(&app_session).await.unwrap().unwrap();
    assert_eq!(in_app.device_id(), Some(ada.device.as_str()));
    assert!(app.auth.session(&ada.session).await.unwrap().is_some());

    // Someone else's device is not there to be linked.
    assert_eq!(
        status(app.auth.link_device(&in_app, &owner.device).await),
        404
    );
}

#[tokio::test]
async fn signing_in_again_or_with_a_copied_cookie_keeps_the_slot() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let mut ada = app.friend(&owner, "Ada").await;
    let mut again = browser("Phone");
    again.previous_session = Some(ada.session.clone());
    let (_, device, session) = complete(ada.phone.sign_in(&app.auth, &again).await.unwrap());
    assert_eq!(device, ada.device);
    assert!(app.auth.session(&ada.session).await.unwrap().is_none());
    let mut copied = pwa("App");
    copied.previous_session = Some(session.clone());
    let (_, device, _) = complete(ada.phone.sign_in(&app.auth, &copied).await.unwrap());
    assert_eq!(device, ada.device);
    assert!(app.auth.session(&session).await.unwrap().is_some());
    assert_eq!(app.active_devices(&ada.id).await, 1);
}

#[tokio::test]
async fn expired_and_signed_out_devices_free_their_slots() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let mut ada = app.friend(&owner, "Ada").await;
    app.auth
        .set_device_limit(&boss, &ada.id, Some(1))
        .await
        .unwrap();
    app.advance(30 * DAY);
    assert!(app.auth.session(&ada.session).await.unwrap().is_none());
    let (_, _, session) = complete(
        ada.phone
            .sign_in(&app.auth, &browser("Phone"))
            .await
            .unwrap(),
    );
    let me = app.auth.session(&session).await.unwrap().unwrap();
    app.auth.sign_out(&me).await.unwrap();
    assert!(app.auth.session(&session).await.unwrap().is_none());
    assert_eq!(app.active_devices(&ada.id).await, 0);
    let (_, _, session) = complete(
        ada.phone
            .sign_in(&app.auth, &browser("Phone"))
            .await
            .unwrap(),
    );

    // Regular use keeps a session alive past its first thirty days.
    for _ in 0..3 {
        app.advance(20 * DAY);
        assert!(app.auth.session(&session).await.unwrap().is_some());
    }
}

#[tokio::test]
async fn admins_cannot_reach_past_the_friends_they_invited() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let ada = app.admin(&owner, "Ada").await;
    let bo = app.admin(&owner, "Bo").await;
    let mine = app.friend(&ada, "Mine").await;
    let theirs = app.friend(&bo, "Theirs").await;
    let direct = app.friend(&owner, "Direct").await;
    let me = ada.me(&app.auth).await;
    let auth = &app.auth;

    for target in [&owner, &bo, &theirs, &direct, &ada] {
        let id = &target.id;
        assert_eq!(status(auth.revoke_account(&me, id).await), 403);
        assert_eq!(status(auth.set_device_limit(&me, id, Some(1)).await), 403);
        assert_eq!(status(auth.account_devices(&me, id).await), 403);
        assert_eq!(
            status(auth.remove_account_device(&me, id, &target.device).await),
            403
        );
        assert_eq!(status(auth.recovery_link(&me, id).await), 403);
        assert_eq!(status(auth.set_role(&me, id, Role::Admin).await), 403);
        assert!(auth.session(&target.session).await.unwrap().is_some());
    }
    // An account that does not exist looks the same as one that is not hers.
    assert_eq!(status(auth.revoke_account(&me, "nobody").await), 403);

    let invite = |role, device_limit| InviteRequest {
        role,
        device_limit,
        ..InviteRequest::friend("x")
    };
    assert_eq!(
        status(auth.invite(&me, &invite(Role::Friend, None)).await),
        403
    );
    assert_eq!(
        status(auth.invite(&me, &invite(Role::Admin, Some(5))).await),
        403
    );
    assert_eq!(
        status(auth.invite(&me, &invite(Role::Owner, Some(5))).await),
        403
    );
    assert_eq!(
        status(auth.invite(&me, &invite(Role::Friend, Some(6))).await),
        400
    );
    assert_eq!(
        status(auth.set_device_limit(&me, &mine.id, None).await),
        403
    );
    assert_eq!(status(auth.recovery_link(&me, &mine.id).await), 403);
    assert_eq!(status(auth.set_role(&me, &mine.id, Role::Admin).await), 403);

    let seen: Vec<_> = auth
        .accounts(&me)
        .await
        .unwrap()
        .into_iter()
        .map(|a| a.id)
        .collect();
    assert_eq!(seen, std::slice::from_ref(&mine.id));
    let other = auth
        .invite(&bo.me(auth).await, &InviteRequest::friend("y"))
        .await
        .unwrap();
    assert!(auth.open_invites(&me).await.unwrap().is_empty());
    assert_eq!(status(auth.cancel_invite(&me, &other.id).await), 403);

    // Their own friends they can manage, until an owner makes one Unlimited or an admin.
    auth.set_device_limit(&me, &mine.id, Some(2)).await.unwrap();
    auth.set_device_limit(&boss, &mine.id, None).await.unwrap();
    assert_eq!(
        status(auth.set_device_limit(&me, &mine.id, Some(2)).await),
        403
    );
    auth.set_role(&boss, &mine.id, Role::Admin).await.unwrap();
    assert_eq!(status(auth.revoke_account(&me, &mine.id).await), 403);
    auth.set_role(&boss, &mine.id, Role::Friend).await.unwrap();
    auth.revoke_account(&me, &mine.id).await.unwrap();

    // Friends manage nobody, and nobody over the network manages an owner.
    let friend = direct.me(auth).await;
    assert_eq!(status(auth.accounts(&friend).await), 403);
    assert_eq!(status(auth.open_invites(&friend).await), 403);
    assert_eq!(
        status(auth.invite(&friend, &InviteRequest::friend("x")).await),
        403
    );
    assert_eq!(status(auth.cancel_invite(&friend, &other.id).await), 403);
    assert_eq!(status(auth.revoke_account(&boss, &owner.id).await), 403);
    assert_eq!(status(auth.set_role(&boss, &bo.id, Role::Owner).await), 403);
}

#[tokio::test]
async fn demoting_an_admin_cancels_their_open_invites() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let ada = app.admin(&owner, "Ada").await;
    let me = ada.me(&app.auth).await;
    let link = app
        .auth
        .invite(&me, &InviteRequest::friend("Bo"))
        .await
        .unwrap();
    app.auth
        .set_role(&boss, &ada.id, Role::Friend)
        .await
        .unwrap();
    assert_eq!(
        status(app.auth.begin_link(token(&link), Some("Bo")).await),
        410
    );
    // `me` still says admin. The transaction does not believe it.
    assert_eq!(me.role, Role::Admin);
    assert_eq!(
        status(app.auth.invite(&me, &InviteRequest::friend("Bo")).await),
        403
    );
    assert!(app.auth.session(&ada.session).await.unwrap().is_some());
}

#[tokio::test]
async fn a_limit_cannot_drop_below_the_devices_in_use() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let boss = owner.me(&app.auth).await;
    let ada = app.friend(&owner, "Ada").await;
    let me = ada.me(&app.auth).await;
    let kobo = app
        .auth
        .create_grant(&me, &reader(Protocol::Kobo))
        .await
        .unwrap();
    let lower = app.auth.set_device_limit(&boss, &ada.id, Some(1)).await;
    assert_eq!(status(lower), 409);
    app.auth.remove_device(&me, &kobo.device_id).await.unwrap();
    assert!(
        app.auth
            .grant(Protocol::Kobo, &kobo.secret)
            .await
            .unwrap()
            .is_none()
    );
    app.auth
        .set_device_limit(&boss, &ada.id, Some(1))
        .await
        .unwrap();

    // Devices whose sessions ran out no longer count as in use.
    let mut bo = app.friend(&owner, "Bo").await;
    complete(bo.phone.sign_in(&app.auth, &browser("Two")).await.unwrap());
    app.advance(29 * DAY);
    let boss = owner.me(&app.auth).await;
    app.advance(2 * DAY);
    app.auth
        .set_device_limit(&boss, &bo.id, Some(1))
        .await
        .unwrap();
}

#[tokio::test]
async fn app_passwords_hold_only_what_they_were_given() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    let mut request = reader(Protocol::Opds);
    request.expires_in_days = Some(1);
    let made = app.auth.create_grant(&me, &request).await.unwrap();
    let grant = app
        .auth
        .grant(Protocol::Opds, &made.secret)
        .await
        .unwrap()
        .unwrap();
    assert!(grant.may(Scope::Browse, "manga"));
    assert!(!grant.may(Scope::Progress, "manga"));
    assert!(!grant.may(Scope::Browse, "private"));
    for other in [Protocol::Koreader, Protocol::Kobo, Protocol::Api] {
        assert!(app.auth.grant(other, &made.secret).await.unwrap().is_none());
    }
    assert!(app.auth.session(&made.secret).await.unwrap().is_none());
    app.advance(DAY);
    assert!(
        app.auth
            .grant(Protocol::Opds, &made.secret)
            .await
            .unwrap()
            .is_none()
    );

    let refused = |change: fn(&mut GrantRequest)| {
        let mut request = reader(Protocol::Opds);
        change(&mut request);
        request
    };
    for request in [
        refused(|r| r.library_ids.clear()),
        refused(|r| r.scopes.clear()),
        refused(|r| r.scopes.push(Scope::Progress)),
        refused(|r| r.label = " ".to_owned()),
        refused(|r| r.expires_in_days = Some(0)),
    ] {
        assert_eq!(status(app.auth.create_grant(&me, &request).await), 400);
    }
}
