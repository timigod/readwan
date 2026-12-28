use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
};
use readwan_acquire::{
    db::{Follow, FollowSettings, Work},
    rules::{
        containment::ReadPoint,
        prefetch::{Series, plan, rolling_start},
    },
    state::Admission,
    types::{FollowPolicy, FormatFamily},
    worker::on_account_progress,
};
use readwan_auth::{Identity, Person, Principal, Role};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Acquisition, Target, manager};
use crate::{
    App,
    error::{ApiError, Result, from_json},
    sync::Progress,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Changes {
    policy: Option<FollowPolicy>,
    #[serde(alias = "lookahead_units")]
    lookahead_units: Option<u32>,
    #[serde(alias = "prefetch_threshold_fraction")]
    prefetch_threshold_fraction: Option<f64>,
    #[serde(alias = "upgrade_chapters_to_volumes")]
    upgrade_chapters_to_volumes: Option<bool>,
    paused: Option<bool>,
}

impl Changes {
    fn apply(self, previous: Option<&Follow>) -> Result<FollowSettings> {
        let mut settings = previous.map_or_else(FollowSettings::default, |f| FollowSettings {
            policy: f.policy,
            lookahead_units: f.lookahead_units,
            paused: f.paused,
            prefetch_threshold_fraction: f.prefetch_threshold_fraction,
            upgrade_chapters_to_volumes: f.upgrade_chapters_to_volumes,
        });
        if let Some(value) = self.policy {
            settings.policy = value;
        }
        if let Some(value) = self.lookahead_units {
            settings.lookahead_units = value;
        }
        if let Some(value) = self.prefetch_threshold_fraction {
            if !(0.0..=1.0).contains(&value) {
                return Err(ApiError::bad("Choose a reading threshold between 0 and 1."));
            }
            settings.prefetch_threshold_fraction = value;
        }
        if let Some(value) = self.upgrade_chapters_to_volumes {
            settings.upgrade_chapters_to_volumes = value;
        }
        if let Some(value) = self.paused {
            settings.paused = value;
        }
        Ok(settings)
    }
}

pub(super) fn view(follow: &Follow, work: &Work) -> Value {
    json!({
        "id": follow.id, "workId": follow.work_id, "title": work.canonical_title,
        "formatFamily": work.format_family, "policy": follow.policy, "paused": follow.paused,
        "lookaheadUnits": follow.lookahead_units, "prefetchThresholdFraction": follow.prefetch_threshold_fraction,
        "upgradeChaptersToVolumes": follow.upgrade_chapters_to_volumes,
    })
}

pub(super) async fn list(State(app): State<App>, Person(person): Person) -> Result<Json<Value>> {
    let service = app.acquire();
    let follows: Vec<Follow> = sqlx::query_as("SELECT * FROM follows WHERE account_id=? ORDER BY created_at DESC,id")
        .bind(&person.account_id)
        .fetch_all(&service.db)
        .await?;
    let mut items = Vec::new();
    for follow in follows {
        items.push(view(&follow, &service.work(&follow.work_id).await?));
    }
    Ok(Json(json!({ "follows": items })))
}

pub(super) async fn create(
    State(app): State<App>,
    Person(person): Person,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    let service = app.acquire();
    let settings = from_json::<Changes>(&body)?.apply(None)?;
    let work = service.resolve(&app, from_json::<Target>(&body)?).await?;
    if work.format_family == FormatFamily::Book {
        return Err(ApiError::bad("Choose a series to follow."));
    }
    let follow = service.store.follow(&work.id, Some(&person.account_id), &settings).await?;
    service.plan_for(person.role, &work, &follow, None).await?;
    Ok((StatusCode::CREATED, Json(view(&follow, &work))))
}

pub(super) async fn update(
    State(app): State<App>,
    Person(person): Person,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>> {
    let service = app.acquire();
    let old = service.follow(&person, &id).await?;
    let settings = from_json::<Changes>(&body)?.apply(Some(&old))?;
    let work = service.work(&old.work_id).await?;
    let follow = service.store.follow(&work.id, Some(&person.account_id), &settings).await?;
    if !follow.paused && (old.paused || old.policy != follow.policy) {
        service.plan_for(person.role, &work, &follow, None).await?;
    }
    Ok(Json(view(&follow, &work)))
}

pub(super) async fn remove(
    State(app): State<App>,
    Person(person): Person,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let service = app.acquire();
    service.follow(&person, &id).await?;
    service.store.unfollow(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

impl Acquisition {
    async fn follow(&self, person: &Identity, id: &str) -> Result<Follow> {
        sqlx::query_as("SELECT * FROM follows WHERE id=? AND account_id=?")
            .bind(id)
            .bind(&person.account_id)
            .fetch_optional(&self.db)
            .await?
            .ok_or(ApiError::NOT_FOUND)
    }

    pub(super) async fn replan(&self, work: &Work) -> Result<()> {
        for follow in self.store.follows_of(&work.id).await? {
            if !follow.paused
                && let Some(account) = &follow.account_id
                && let Some(role) = self.auth.active_role(account).await?
            {
                self.plan_for(role, work, &follow, None).await?;
            }
        }
        Ok(())
    }

    // Initial pilots and requests needing review use the same planner as automatic progress.
    async fn plan_for(&self, role: Role, work: &Work, follow: &Follow, at: Option<ReadPoint>) -> Result<()> {
        let Some(account) = follow.account_id.as_deref() else { return Ok(()) };
        let held = self.store.held(&work.id).await?;
        let active = self.store.on_the_way(&work.id).await?;
        let collected: Vec<_> = self.store.editions(&work.id).await?.into_iter().map(|e| e.holds).collect();
        let unit = at.map_or_else(
            || work.series_unit(collected.iter().map(|e| e.span.kind())),
            |p| p.kind,
        );
        let numbers = self.store.catalogue_numbers(work, unit).await?;
        let series = Series {
            unit,
            latest: work.latest_unit,
            held: &held,
            active: &active,
            collected: &collected,
            numbers: &numbers,
        };
        let at = at.map(|mut p| {
            if follow.policy == FollowPolicy::PilotRolling {
                p.number = rolling_start(&series, p.number);
            }
            p
        });
        for span in plan(&follow.rule(), &series, at, self.cap(role)) {
            if matches!(self.ask(account, role, work, span, Some(&follow.id)).await?, Admission::CapReached { .. }) {
                break;
            }
        }
        Ok(())
    }

    pub(crate) async fn progress(&self, principal: &Principal, progress: &Progress) -> Result<()> {
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT work_id, id FROM editions WHERE owned_library_edition_id=?")
                .bind(&progress.edition_id)
                .fetch_all(&self.db)
                .await?;
        let fraction = if progress.state.completed { 1. } else { progress.state.furthest_locator.fraction };
        let account = principal.account_id();
        for (work_id, id) in rows {
            // The engine auto-approves its own plans. Zero room lets it record reading
            // without granting that authority to app passwords or untrusted friends.
            let cap = match principal {
                Principal::Person(p) if manager(p.role) || self.auto_approve => self.cap(p.role),
                _ => Some(0),
            };
            let created = on_account_progress(&self.store, account, &work_id, &id, fraction, cap).await?;
            if !created.is_empty() {
                self.wake.notify_one();
            }
            if let Principal::Person(person) = principal
                && !manager(person.role)
                && !self.auto_approve
                && let Some(follow) = self
                    .store
                    .follows_of(&work_id)
                    .await?
                    .into_iter()
                    .find(|f| f.account_id.as_deref() == Some(account) && !f.paused)
            {
                let work = self.work(&work_id).await?;
                let e =
                    self.store.editions(&work_id).await?.into_iter().find(|e| e.id == id).ok_or(ApiError::NOT_FOUND)?;
                let unit = work.series_unit(e.holds.spans().map(|span| span.kind()));
                let current = e
                    .holds
                    .spans()
                    .filter(|s| s.kind() == unit)
                    .max_by(|a, b| a.end().total_cmp(&b.end()))
                    .unwrap_or(e.holds.span);
                let at = ReadPoint { kind: current.kind(), number: current.end(), fraction };
                self.plan_for(person.role, &work, &follow, Some(at)).await?;
            }
        }
        Ok(())
    }
}
