use crate::{
    Error, Result, Store,
    rules::{
        containment::ReadPoint,
        prefetch::{Series, plan, rolling_start},
    },
    state::{Admission, FRIEND_CAP, NewIntent},
    types::{FollowPolicy, UnitKind},
};

/// Convenience for a single reader. A sync endpoint with an authenticated
/// account should always call `on_account_progress` instead.
pub async fn on_reading_progress(
    store: &Store,
    work_id: &str,
    edition_id: &str,
    fraction: f64,
) -> Result<Vec<Admission>> {
    let accounts: Vec<String> = sqlx::query_scalar(
        "SELECT account_id FROM acquisition_intents WHERE work_id=? AND state='imported'
         UNION SELECT account_id FROM follows WHERE work_id=? AND account_id IS NOT NULL",
    )
    .bind(work_id)
    .bind(work_id)
    .fetch_all(&store.pool)
    .await?;
    let [account] = accounts.as_slice() else {
        return Err(Error::ReaderRequired);
    };
    on_account_progress(
        store,
        account,
        work_id,
        edition_id,
        fraction,
        Some(FRIEND_CAP),
    )
    .await
}

/// Reading releases only this account's request slots. The whole collected
/// edition counts as the current book for the rolling threshold.
pub async fn on_account_progress(
    store: &Store,
    account: &str,
    work_id: &str,
    edition_id: &str,
    fraction: f64,
    cap: Option<u32>,
) -> Result<Vec<Admission>> {
    if !(0.0..=1.0).contains(&fraction) {
        return Err(Error::Response);
    }
    let work = store.work(work_id).await?.ok_or(Error::NotFound("work"))?;
    let editions = store.editions(work_id).await?;
    let edition = editions
        .iter()
        .find(|e| {
            e.owned_library_edition_id.is_some()
                && (e.id == edition_id || e.owned_library_edition_id.as_deref() == Some(edition_id))
        })
        .ok_or(Error::NotFound("owned edition"))?;
    let holds = &edition.holds;
    if fraction > 0.0 {
        for intent in store
            .intents_of(account)
            .await?
            .into_iter()
            .filter(|i| i.work_id == work_id)
        {
            if holds
                .spans()
                .any(|s| s.has(intent.span.kind(), intent.span.start()))
            {
                store
                    .note_reading(account, work_id, intent.span.kind(), intent.span.start())
                    .await?;
            }
        }
    }
    let unit = work.series_unit(holds.spans().map(|span| span.kind()));
    let current = holds
        .spans()
        .filter(|s| s.kind() == unit)
        .max_by(|a, b| a.end().total_cmp(&b.end()))
        .unwrap_or(holds.span);
    if current.kind() == UnitKind::Book {
        return Ok(vec![]);
    }
    let unit = current.kind();
    let held = store.held(work_id).await?;
    let active = store.on_the_way(work_id).await?;
    let collected = editions.iter().map(|e| e.holds.clone()).collect::<Vec<_>>();
    let extras = collected
        .iter()
        .flat_map(|c| c.spans())
        .filter(|s| s.kind() == unit && s.start().fract() != 0.)
        .map(|s| s.start())
        .collect::<Vec<_>>();
    let series = Series {
        unit,
        latest: work.latest_unit,
        extras: &extras,
        collected: &collected,
        held: &held,
        active: &active,
    };
    let mut requests = vec![];
    for follow in store.follows_of(work_id).await? {
        if follow.account_id.as_deref().is_some_and(|a| a != account) {
            continue;
        }
        let number = if follow.policy == FollowPolicy::PilotRolling {
            rolling_start(&series, current.end())
        } else {
            current.end()
        };
        let at = ReadPoint {
            kind: unit,
            number,
            fraction,
        };
        for span in plan(&follow.rule(), &series, Some(at), cap) {
            let request = NewIntent {
                work_id,
                account_id: account,
                follow_id: Some(&follow.id),
                span,
                approved: true,
                cap,
            };
            requests.push(store.request(&request).await?);
        }
    }
    Ok(requests)
}
