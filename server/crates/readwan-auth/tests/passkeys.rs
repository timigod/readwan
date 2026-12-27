mod common;

use std::sync::Arc;

use common::*;
use readwan_auth::*;
use tokio::{sync::Barrier, task::JoinSet};

#[tokio::test]
async fn asks_for_discoverable_passkeys_with_user_verification() {
    let app = Instance::friends().await;
    let link = app.auth.owner_link().await.unwrap();
    let begun = app
        .auth
        .begin_link(token(&link), Some("Olu"))
        .await
        .unwrap();
    let json = serde_json::to_value(&begun.options).unwrap();
    let selection = &json["publicKey"]["authenticatorSelection"];
    assert_eq!(selection["requireResidentKey"], true);
    assert_eq!(selection["residentKey"], "required");
    assert_eq!(selection["userVerification"], "required");
    assert_eq!(json["publicKey"]["rp"]["id"], "books.example.com");
    assert_eq!(json["publicKey"]["rp"]["name"], "Test Library");

    let sign_in = app.auth.begin_sign_in().await.unwrap();
    let json = serde_json::to_value(&sign_in.options).unwrap();
    assert_eq!(json["publicKey"]["userVerification"], "required");
    // No username and no hint about which passkeys exist.
    assert_eq!(json["publicKey"]["allowCredentials"], serde_json::json!([]));
}

#[tokio::test]
async fn opening_a_link_never_spends_it() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    let link = app
        .auth
        .invite(&me, &InviteRequest::friend("Ada"))
        .await
        .unwrap();
    for _ in 0..20 {
        app.auth
            .begin_link(token(&link), Some("Bot"))
            .await
            .unwrap();
    }
    let ada = join(&app.auth, &link, "Ada").await;
    let ada = ada.me(&app.auth).await;
    assert_eq!((ada.role, ada.device_limit), (Role::Friend, Some(5)));
    assert_eq!(
        status(app.auth.begin_link(token(&link), Some("Eve")).await),
        410
    );
}

#[tokio::test]
async fn a_failed_passkey_leaves_the_link_open_but_spends_the_challenge() {
    let app = Instance::friends().await;
    let link = app.auth.owner_link().await.unwrap();
    let begun = app
        .auth
        .begin_link(token(&link), Some("Olu"))
        .await
        .unwrap();
    let mut phished = Phone::new();
    phished.origin = "https://other.books.example.com".to_owned();
    let bad = LinkFinish {
        ceremony: begun.ceremony.clone(),
        credential: phished.create(begun.options.clone()),
    };
    assert_eq!(status(app.auth.finish_link(&bad, &browser("x")).await), 401);
    // A right answer to the same challenge is too late.
    let good = LinkFinish {
        ceremony: begun.ceremony,
        credential: Phone::new().create(begun.options),
    };
    assert_eq!(
        status(app.auth.finish_link(&good, &browser("x")).await),
        401
    );
    join(&app.auth, &link, "Olu").await;
}

#[tokio::test]
async fn links_and_challenges_expire() {
    let app = Instance::friends().await;
    let mut owner = app.owner().await;
    let me = owner.me(&app.auth).await;

    let begun = app.auth.begin_sign_in().await.unwrap();
    let answer = owner.phone.answer(begun.options);
    app.advance(5 * MINUTE);
    let client = browser("x");
    let late = app.auth.finish_sign_in(&begun.ceremony, &answer, &client);
    assert_eq!(status(late.await), 401);

    let add = app.auth.add_device_link(&me).await.unwrap();
    assert!(add.qr_svg.contains("<svg"));
    app.advance(10 * MINUTE - 1);
    assert_eq!(status(app.auth.begin_link(token(&add), None).await), 200);
    app.advance(1);
    assert_eq!(status(app.auth.begin_link(token(&add), None).await), 410);

    // A link that expires between the prompt and the answer is not honoured.
    let invite = app
        .auth
        .invite(&me, &InviteRequest::friend("Ada"))
        .await
        .unwrap();
    app.advance(7 * DAY - 1);
    let begun = app
        .auth
        .begin_link(token(&invite), Some("Ada"))
        .await
        .unwrap();
    app.advance(1);
    let finish = LinkFinish {
        ceremony: begun.ceremony,
        credential: Phone::new().create(begun.options),
    };
    assert_eq!(
        status(app.auth.finish_link(&finish, &browser("x")).await),
        410
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn one_link_racing_ten_people_makes_one_account() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    for _ in 0..5 {
        let link = app
            .auth
            .invite(&me, &InviteRequest::friend("Ada"))
            .await
            .unwrap();
        let barrier = Arc::new(Barrier::new(10));
        let mut race = JoinSet::new();
        for n in 0..10 {
            // Separate processes: the database decides, not a lock inside one of them.
            let auth = app.another_process().await;
            let begun = auth.begin_link(token(&link), Some("Ada")).await.unwrap();
            let finish = LinkFinish {
                ceremony: begun.ceremony,
                credential: Phone::new().create(begun.options),
            };
            let barrier = barrier.clone();
            race.spawn(async move {
                barrier.wait().await;
                let outcome = auth.finish_link(&finish, &browser(&format!("P{n}"))).await;
                status(outcome)
            });
        }
        let mut outcomes = race.join_all().await;
        outcomes.sort();
        assert_eq!(outcomes, [vec![200], vec![410; 9]].concat());
    }
    assert_eq!(app.auth.accounts(&me).await.unwrap().len(), 6);
}

#[tokio::test]
async fn an_added_device_joins_the_same_account_with_its_own_passkey() {
    let app = Instance::friends().await;
    let mut owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    let link = app.auth.add_device_link(&me).await.unwrap();
    let mut tablet = Phone::new();
    let added = use_link(&app.auth, &link, None, &mut tablet).await.unwrap();
    assert_eq!(complete(added).0, owner.id);
    let passkeys = app.auth.credentials(&me).await.unwrap();
    assert_eq!(passkeys.len(), 2);

    // Both work, and either can be removed, but never the last one.
    for phone in [&mut owner.phone, &mut tablet] {
        let outcome = phone.sign_in(&app.auth, &browser("again")).await.unwrap();
        assert_eq!(complete(outcome).0, owner.id);
    }
    app.auth
        .remove_credential(&me, &passkeys[1].id)
        .await
        .unwrap();
    assert_eq!(status(tablet.sign_in(&app.auth, &browser("x")).await), 401);
    let last = app.auth.remove_credential(&me, &passkeys[0].id).await;
    assert_eq!(status(last), 409);
    complete(owner.phone.sign_in(&app.auth, &browser("x")).await.unwrap());
}

#[tokio::test]
async fn a_passkey_only_opens_the_account_it_belongs_to() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let mut ada = app.friend(&owner, "Ada").await;
    let begun = app.auth.begin_sign_in().await.unwrap();
    let mut answer = ada.phone.answer(begun.options);
    answer.response.user_handle = Some(
        uuid::Uuid::parse_str(&owner.id)
            .unwrap()
            .into_bytes()
            .to_vec(),
    );
    let forged = app
        .auth
        .finish_sign_in(&begun.ceremony, &answer, &browser("x"))
        .await;
    assert_eq!(status(forged), 401);

    let begun = app.auth.begin_sign_in().await.unwrap();
    let mut anonymous = ada.phone.answer(begun.options);
    anonymous.response.user_handle = None;
    let nameless = app
        .auth
        .finish_sign_in(&begun.ceremony, &anonymous, &browser("x"))
        .await;
    assert_eq!(status(nameless), 401);
}

#[tokio::test]
async fn an_answer_works_once_even_when_replayed_at_the_same_moment() {
    let app = Instance::friends().await;
    let mut owner = app.owner().await;
    let begun = app.auth.begin_sign_in().await.unwrap();
    let answer = owner.phone.answer(begun.options);
    let client = browser("x");
    let (a, b, c) = tokio::join!(
        app.auth.finish_sign_in(&begun.ceremony, &answer, &client),
        app.auth.finish_sign_in(&begun.ceremony, &answer, &client),
        app.auth.finish_sign_in(&begun.ceremony, &answer, &client),
    );
    let mut outcomes = [status(a), status(b), status(c)];
    outcomes.sort();
    assert_eq!(outcomes, [200, 401, 401]);
}

#[tokio::test]
async fn recovery_keeps_the_account_and_ends_everything_lost() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    let mut ada = app.friend(&owner, "Ada").await;
    let ada_me = ada.me(&app.auth).await;
    let mut secrets = Vec::new();
    for protocol in [
        Protocol::Opds,
        Protocol::Koreader,
        Protocol::Kobo,
        Protocol::Api,
    ] {
        let made = app
            .auth
            .create_grant(&ada_me, &reader(protocol))
            .await
            .unwrap();
        let secret = sent(protocol, &made.secret);
        assert!(app.auth.grant(protocol, &secret).await.unwrap().is_some());
        secrets.push((protocol, secret));
    }
    let stolen_link = app.auth.add_device_link(&ada_me).await.unwrap();

    let link = app.auth.recovery_link(&me, &ada.id).await.unwrap();
    // Making the link changes nothing yet.
    assert!(app.auth.session(&ada.session).await.unwrap().is_some());

    let mut new_phone = Phone::new();
    let outcome = use_link(&app.auth, &link, None, &mut new_phone)
        .await
        .unwrap();
    let (account, _, session) = complete(outcome);
    assert_eq!(account, ada.id);
    let back = app.auth.session(&session).await.unwrap().unwrap();
    assert_eq!(
        (back.display_name.as_str(), back.role),
        ("Ada", Role::Friend)
    );

    assert!(app.auth.session(&ada.session).await.unwrap().is_none());
    for (protocol, secret) in &secrets {
        assert!(app.auth.grant(*protocol, secret).await.unwrap().is_none());
    }
    assert_eq!(
        status(ada.phone.sign_in(&app.auth, &browser("lost phone")).await),
        401
    );
    assert_eq!(
        status(app.auth.begin_link(token(&stolen_link), None).await),
        410
    );
    assert_eq!(status(app.auth.begin_link(token(&link), None).await), 410);
    complete(
        new_phone
            .sign_in(&app.auth, &browser("new phone"))
            .await
            .unwrap(),
    );
    let people = app.auth.accounts(&me).await.unwrap();
    assert_eq!(people.len(), 2);
}

#[tokio::test]
async fn the_owner_keeps_one_account_from_local_mode_to_friends_mode() {
    let local = Instance::new(AuthMode::Local, "http://localhost:8080").await;
    let before: Vec<String> = {
        let friends = open(&local.dir, AuthMode::Friends, ORIGIN, &local.time).await;
        let link = friends.owner_link().await.unwrap();
        let newer = friends.owner_link().await.unwrap();
        assert_eq!(status(friends.begin_link(token(&link), None).await), 410);
        let owner = join(&friends, &newer, "ignored").await;
        let me = owner.me(&friends).await;
        assert_eq!(me.role, Role::Owner);
        friends
            .accounts(&me)
            .await
            .unwrap()
            .into_iter()
            .map(|a| a.id)
            .collect()
    };
    assert_eq!(before.len(), 1);
}

#[tokio::test]
async fn nothing_usable_is_stored() {
    let app = Instance::friends().await;
    let owner = app.owner().await;
    let me = owner.me(&app.auth).await;
    let link = app
        .auth
        .invite(&me, &InviteRequest::friend("Ada"))
        .await
        .unwrap();
    let grant = app
        .auth
        .create_grant(&me, &reader(Protocol::Opds))
        .await
        .unwrap();
    let begun = app.auth.begin_sign_in().await.unwrap();
    let mut stored = Vec::new();
    for name in ["auth.db", "auth.db-wal"] {
        stored.extend(std::fs::read(app.dir.path().join(name)).unwrap());
    }
    let holds = |text: &str| {
        stored
            .windows(text.len())
            .any(|part| part == text.as_bytes())
    };
    assert!(holds(&link.id), "the search itself must work");
    for secret in [token(&link), &grant.secret, &owner.session, &begun.ceremony] {
        assert!(!holds(secret));
    }
}
