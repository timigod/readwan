use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
};
use readwan_acquire::{
    db::{Follow, FollowSettings, Work},
    metadata::MetadataError,
    rules::{
        containment::ReadPoint,
        prefetch::{Series, plan, rolling_start},
    },
    state::Admission,
    types::{FollowPolicy, FormatFamily, Provider},
    worker::on_account_progress,
};
use readwan_auth::{Identity, Person, Role};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Acquisition, Target, manager};
use crate::{
    App,
    error::{ApiError, Result, from_json},
    sync::Progress,
};

pub(super) fn storage_failure(error: &ApiError) -> bool {
    matches!(error, ApiError::Internal(_) | ApiError::Auth(_) | ApiError::Refused(StatusCode::SERVICE_UNAVAILABLE, _))
}

// The public catalogue error hides cache failures behind the same response as
// provider outages. Keep the distinction until the worker has recorded health.
fn refresh_error(error: MetadataError) -> ApiError {
    match error {
        MetadataError::Cache(_) => ApiError::internal(error),
        other => other.into(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Changes {
    language: Option<String>,
    policy: Option<FollowPolicy>,
    #[serde(alias = "lookahead_units")]
    lookahead_units: Option<u32>,
    #[serde(alias = "prefetch_threshold_fraction")]
    prefetch_threshold_fraction: Option<f64>,
    #[serde(alias = "upgrade_chapters_to_volumes", alias = "upgrade")]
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
        "unitKind":follow.unit_kind.or(work.default_unit),"language":follow.language,"upgrade":follow.upgrade_chapters_to_volumes,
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
        items.push(service.follow_view(&follow, &service.work(&follow.work_id).await?).await?);
    }
    Ok(Json(json!({ "follows": items })))
}

pub(super) async fn create(
    State(app): State<App>,
    Person(person): Person,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    let service = app.acquire();
    let changes = from_json::<Changes>(&body)?;
    let language = super::requested_language(changes.language.as_deref())?;
    let settings = changes.apply(None)?;
    let target = from_json::<Target>(&body)?;
    let work = service.resolve(&app, target.clone()).await?;
    if work.format_family == FormatFamily::Book {
        return Err(ApiError::bad("Choose a series to follow."));
    }
    let follow = service.save_follow(&person, &work, &settings, &target, language, None).await?;
    service.plan_for(person.role, &work, &follow, None).await?;
    Ok((StatusCode::CREATED, Json(service.follow_view(&follow, &work).await?)))
}

pub(super) async fn update(
    State(app): State<App>,
    Person(person): Person,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>> {
    let service = app.acquire();
    let old = service.follow(&person, &id).await?;
    let changes = from_json::<Changes>(&body)?;
    let language = super::requested_language(changes.language.as_deref())?.or(old.language.as_deref());
    let settings = changes.apply(Some(&old))?;
    let mut target = from_json::<Target>(&body)?;
    if target.unit_kind.is_some() && target.work_key.is_none() && target.work_id.is_none() {
        target.work_key = sqlx::query_scalar("SELECT work_key FROM canonical_members WHERE work_id=? LIMIT 1")
            .bind(&old.work_id)
            .fetch_optional(&service.db)
            .await?;
    }
    let work = if target.work_key.is_some() || target.work_id.is_some() {
        service.resolve(&app, target.clone()).await?
    } else {
        service.work(&old.work_id).await?
    };
    let follow = service.save_follow(&person, &work, &settings, &target, language, Some(&old)).await?;
    if !follow.paused && (old != follow || old.paused) {
        service.plan_for(person.role, &work, &follow, None).await?;
    }
    Ok(Json(service.follow_view(&follow, &work).await?))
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
    async fn save_follow(
        &self,
        person: &Identity,
        work: &Work,
        settings: &FollowSettings,
        target: &Target,
        language: Option<&str>,
        old: Option<&Follow>,
    ) -> Result<Follow> {
        let kind = target
            .unit_kind
            .or(old.filter(|o| o.work_id == work.id).and_then(|f| f.unit_kind))
            .or(work.default_unit)
            .unwrap_or(work.format_family.default_unit());
        if work.format_family == FormatFamily::Book
            || kind == readwan_acquire::types::UnitKind::Book
            || work.format_family == FormatFamily::Comic && work.default_unit.is_some_and(|u| u != kind)
        {
            return Err(ApiError::bad("Choose a series track."));
        }
        if matches!(work.format_family, FormatFamily::Manga | FormatFamily::Webtoon)
            && kind == readwan_acquire::types::UnitKind::Issue
        {
            return Err(ApiError::bad("Choose a chapter or volume."));
        }
        let _lock = self.catalogue.lock().await;
        Ok(self
            .store
            .follow_track(
                &work.id,
                Some(&person.account_id),
                settings,
                Some(kind),
                language,
                old.map(|o| o.id.as_str()),
            )
            .await?)
    }
    pub(crate) async fn series_follow(&self, account: &str, key: &str) -> Result<Value> {
        let follow: Option<Follow> = sqlx::query_as(
            "SELECT f.* FROM follows f JOIN canonical_members m ON m.work_id=f.work_id
             WHERE f.account_id=?1 AND m.work_key=coalesce(
                 (SELECT work_key FROM canonical_redirects WHERE old_key=?2),?2)
             ORDER BY f.created_at DESC, f.id LIMIT 1",
        )
        .bind(account)
        .bind(key)
        .fetch_optional(&self.db)
        .await?;
        let Some(f) = follow else { return Ok(Value::Null) };
        self.follow_view(&f, &self.work(&f.work_id).await?).await
    }

    async fn follow_view(&self, f: &Follow, w: &Work) -> Result<Value> {
        let mut result = view(f, w);
        let key: Option<String> = sqlx::query_scalar("SELECT work_key FROM canonical_members WHERE work_id=? LIMIT 1")
            .bind(&w.id)
            .fetch_optional(&self.db)
            .await?;
        result["workKey"] = json!(key);
        Ok(result)
    }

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
        let held = self.store.held_in_language(&work.id, follow.language.as_deref()).await?;
        let active = self.store.active_in_language(&work.id, follow.language.as_deref()).await?;
        let collected: Vec<_> = self.store.editions(&work.id).await?.into_iter().map(|e| e.holds).collect();
        let unit = follow.unit_kind.unwrap_or_else(|| {
            at.map_or_else(|| work.series_unit(collected.iter().map(|e| e.span.kind())), |p| p.kind)
        });
        let numbers = self.store.catalogue_numbers(work, unit).await?;
        let series = Series {
            unit,
            latest: work.latest_for(unit),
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
            if matches!(
                self.ask(account, role, work, span, Some(&follow.id), (follow.language.as_deref(), true)).await?,
                Admission::CapReached { .. }
            ) {
                break;
            }
        }
        Ok(())
    }

    pub(super) async fn renew_follow(&self, app: &App, provider: Provider, id: &str) -> Result<()> {
        let details = self.metadata.fetch(provider, id).await.map_err(refresh_error)?;
        let record = &details.work;
        let _guard = self.catalogue.lock().await;
        self.remember(std::slice::from_ref(record)).await?;
        // A failed handoff can leave either the cache or the work up to date.
        // Preserve edition IDs on retry and finish planning even in that case.
        let reference = self
            .store
            .cached_ref(provider, &record.external_id)
            .await?
            .filter(|reference| reference.has_editions)
            .ok_or(readwan_acquire::Error::Storage)?;
        let cached = match reference.work_id {
            Some(id) => self.store.work(&id).await?,
            None => None,
        };
        let work = match cached {
            Some(work) if work.updated_at >= reference.fetched_at => work,
            _ => self.metadata.adopt(provider, &record.external_id).await.map_err(refresh_error)?,
        };
        self.link_shelf(app, &work).await?;
        self.replan(&work).await
    }

    pub(crate) async fn drain_progress(&self, app: &App) {
        let Ok(_guard) = self.progress_lock.try_lock() else { return };
        if let Err(error) = self.deliver_progress(app).await {
            app.health.follow_progress.tick(false);
            tracing::warn!(?error, "Saved reading progress will be retried.");
        }
    }

    async fn deliver_progress(&self, app: &App) -> Result<()> {
        let pending: Vec<(String, String, i64, bool)> = sqlx::query_as(
            "SELECT account_id,edition_id,revision,person FROM server_follow_progress
             WHERE retry_at<=? ORDER BY retry_at,revision LIMIT 32",
        )
        .bind(crate::db::now())
        .fetch_all(&app.library.db.read)
        .await?;
        for (account, edition, revision, person) in pending {
            let position =
                crate::sync::progress(&mut *app.library.db.read.acquire().await?, &account, &edition).await?;
            let mut retry = false;
            if let Some(p) = position
                && p.sync_revision == revision
                && let Some(role) = self.auth.active_role(&account).await?
                && let Err(error) = self.progress(&account, person.then_some(role), &p).await
            {
                tracing::warn!(?error, "Could not update a follow. The saved revision will be retried.");
                retry = true;
            }
            let mut tx = app.library.db.begin().await?;
            if retry {
                sqlx::query(
                    "UPDATE server_follow_progress SET retry_at=? WHERE account_id=? AND edition_id=? AND revision=?",
                )
                .bind(crate::db::now() + 5000)
                .bind(&account)
                .bind(&edition)
                .bind(revision)
                .execute(&mut *tx)
                .await?;
            } else {
                sqlx::query("DELETE FROM server_follow_progress WHERE account_id=? AND edition_id=? AND revision=?")
                    .bind(&account)
                    .bind(&edition)
                    .bind(revision)
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
        }
        // Only a failed delivery sets retry_at. A replacement resets it to zero
        // before delivery, so an unhealthy queue must actually drain to recover.
        let health = &app.health.follow_progress;
        let failing = health.failing();
        let unresolved: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM server_follow_progress WHERE retry_at>0 OR ?)",
        )
        .bind(failing)
        .fetch_one(&app.library.db.read)
        .await?;
        if !unresolved {
            health.tick(true);
        } else if !failing {
            // A durable failure must survive a fresh tracker's three-error grace
            // period. Once red, idle polls leave the tracker alone.
            for _ in 0..3 {
                health.tick(false);
            }
        }
        Ok(())
    }

    async fn progress(&self, account: &str, person: Option<Role>, progress: &Progress) -> Result<()> {
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT work_id, id FROM editions WHERE owned_library_edition_id=?")
                .bind(&progress.edition_id)
                .fetch_all(&self.db)
                .await?;
        let fraction = if progress.state.completed { 1. } else { progress.state.furthest_locator.fraction };
        for (work_id, id) in rows {
            // The engine auto-approves its own plans. Zero room lets it record reading
            // without granting that authority to app passwords or untrusted friends.
            let cap = match person {
                Some(role) if manager(role) || self.auto_approve => self.cap(role),
                _ => Some(0),
            };
            let created = on_account_progress(&self.store, account, &work_id, &id, fraction, cap).await?;
            if !created.is_empty() {
                self.wake.notify_one();
            }
            if let Some(role) = person
                && !manager(role)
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
                self.plan_for(role, &work, &follow, Some(at)).await?;
            }
        }
        Ok(())
    }
}
