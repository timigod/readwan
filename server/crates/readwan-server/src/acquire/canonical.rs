use super::{Acquisition, discover};
use crate::{
    App,
    error::{ApiError, Result},
};
use axum::{
    Json,
    extract::{Path, State},
};
use futures_util::{StreamExt, stream};
use readwan_acquire::{
    metadata::WorkRecord,
    rules::discover::{preference, work_key},
    types::{FormatFamily, Provider, UnitKind, WorkStatus},
};
use readwan_auth::Person;
use serde_json::{Value, json};

pub(super) fn source(r: &WorkRecord) -> Value {
    let name = match r.provider {
        Provider::OpenLibrary => "Open Library",
        Provider::MangaUpdates => "MangaUpdates",
        Provider::Gcd => "Grand Comics Database",
        Provider::Metron => "Metron",
        Provider::Hardcover => "Hardcover",
        Provider::ComicVine => "Comic Vine",
    };
    let mut v = json!({"provider":r.provider,"name":name,"url":discover::public_link(&r.attribution_url).unwrap_or_default(),"contribution":"Catalogue"});
    if r.provider == Provider::Gcd {
        v["license"] = json!("CC BY-SA 4.0");
    }
    v
}
pub(super) fn enrich(card: &mut Value, key: &str, rows: &[WorkRecord]) {
    let mut counts = json!({});
    let mut art = false;
    for r in rows {
        art |= r.cover_url.as_deref().and_then(super::covers::allowed).is_some()
            || r.provider == Provider::Gcd
            || !r.evidence.isbns.is_empty();
        let n = r.unit_count.or_else(|| r.latest_unit.map(|n| n as usize));
        for (field, count) in [
            ("volumes", r.evidence.volumes.or(if r.unit_kind == Some(UnitKind::Volume) { n } else { None })),
            ("issues", if r.unit_kind == Some(UnitKind::Issue) { n } else { None }),
            ("chapters", r.evidence.chapters.or(if r.unit_kind == Some(UnitKind::Chapter) { n } else { None })),
        ] {
            if let Some(k) = count
                && counts[field].is_null()
            {
                counts[field] = json!(k)
            }
        }
        if card["creators"] == json!([]) && !r.creators.is_empty() {
            card["creators"] = json!(r.creators)
        }
    }
    let first = &rows[0];
    card["workKey"] = json!(key);
    card["standalone"] = json!(
        first.family == FormatFamily::Book
            || (first.status == WorkStatus::Completed
                && counts["volumes"] == 1
                && counts["issues"].is_null()
                && (counts["chapters"].is_null() || first.family == FormatFamily::Manga && counts["chapters"] == 1))
    );
    card["counts"] = counts;
    card["coverUrl"] = if art { json!(format!("/api/discover/cover/{key}")) } else { Value::Null };
}

impl Acquisition {
    pub(super) async fn remember(&self, rows: &[WorkRecord]) -> Result<String> {
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let mut key = work_key(&rows[0]);
        for (i, r) in rows.iter().enumerate() {
            let previous: Option<String> =
                sqlx::query_scalar("SELECT work_key FROM canonical_members WHERE provider=? AND external_id=?")
                    .bind(r.provider)
                    .bind(&r.external_id)
                    .fetch_optional(&mut *tx)
                    .await?;
            if i == 0 {
                if let Some(old) = &previous {
                    key = old.clone()
                }
                sqlx::query("INSERT OR IGNORE INTO canonical_works VALUES(?)").bind(&key).execute(&mut *tx).await?;
            }
            let mut enriched = r.clone();
            if let Some(old) = &previous {
                let prior: String =
                    sqlx::query_scalar("SELECT record FROM canonical_members WHERE provider=? AND external_id=?")
                        .bind(r.provider)
                        .bind(&r.external_id)
                        .fetch_one(&mut *tx)
                        .await?;
                let prior: WorkRecord = serde_json::from_str(&prior)?;
                if enriched.evidence.isbns.is_empty() {
                    enriched.evidence.isbns.clone_from(&prior.evidence.isbns);
                }
                if enriched.evidence.source_year.is_none() {
                    enriched.evidence.source_year = prior.evidence.source_year;
                    enriched.evidence.first_contents.clone_from(&prior.evidence.first_contents);
                }
                if enriched.creators.is_empty() {
                    enriched.creators.clone_from(&prior.creators);
                }
                if enriched.cover_url.is_none() {
                    enriched.cover_url.clone_from(&prior.cover_url);
                }
                if enriched.unit_count.is_none() && enriched.latest_unit.is_none() {
                    enriched.unit_kind = prior.unit_kind.or(r.unit_kind);
                    enriched.unit_count = prior.unit_count;
                    enriched.latest_unit = prior.latest_unit;
                    enriched.evidence.volumes = prior.evidence.volumes;
                    enriched.evidence.chapters = prior.evidence.chapters;
                }
                if prior.family != r.family
                    || r.family == FormatFamily::Comic && prior.unit_kind.zip(r.unit_kind).is_some_and(|(a, b)| a != b)
                    || r.family == FormatFamily::Comic
                        && (prior.first_year.zip(r.first_year).is_some_and(|(a, b)| a != b)
                            || prior.binding.zip(r.binding).is_some_and(|(a, b)| a != b)
                            || prior.evidence.source_year.zip(r.evidence.source_year).is_some_and(|(a, b)| a != b))
                {
                    sqlx::query("INSERT OR IGNORE INTO canonical_conflicts VALUES(?)")
                        .bind(old)
                        .execute(&mut *tx)
                        .await?;
                    tx.commit().await?;
                    return Err(super::conflict());
                }
            }
            if let Some(year) = r.evidence.source_year
                && sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT 1 FROM canonical_members WHERE work_key=?
                     AND json_extract(record,'$.unit_kind')='issue' AND json_extract(record,'$.first_year')!=?)",
                )
                .bind(&key)
                .bind(year)
                .fetch_one(&mut *tx)
                .await?
            {
                sqlx::query("INSERT OR IGNORE INTO canonical_conflicts VALUES(?)").bind(&key).execute(&mut *tx).await?;
                tx.commit().await?;
                return Err(super::conflict());
            }
            if let Some(old) = previous
                && old != key
            {
                let anchors:i64=sqlx::query_scalar("SELECT count(*) FROM canonical_members WHERE work_key=? AND json_extract(record,'$.unit_kind')='issue'").bind(&old).fetch_one(&mut *tx).await?;
                if anchors > 0 {
                    sqlx::query("INSERT OR IGNORE INTO canonical_conflicts VALUES(?)")
                        .bind(&old)
                        .execute(&mut *tx)
                        .await?;
                    tx.commit().await?;
                    return Err(super::conflict());
                }
                sqlx::query("UPDATE canonical_members SET work_key=? WHERE work_key=?")
                    .bind(&key)
                    .bind(&old)
                    .execute(&mut *tx)
                    .await?;
                sqlx::query("UPDATE canonical_redirects SET work_key=? WHERE work_key=?")
                    .bind(&key)
                    .bind(&old)
                    .execute(&mut *tx)
                    .await?;
                sqlx::query("INSERT OR REPLACE INTO canonical_redirects VALUES(?,?)")
                    .bind(old)
                    .bind(&key)
                    .execute(&mut *tx)
                    .await?;
            }
            sqlx::query("INSERT INTO canonical_members(provider,external_id,work_key,record,work_id) VALUES(?1,?2,?3,?4,(SELECT work_id FROM work_external_refs WHERE provider=?1 AND external_id=?2)) ON CONFLICT(provider,external_id) DO UPDATE SET record=excluded.record,work_id=coalesce(excluded.work_id,canonical_members.work_id)").bind(r.provider).bind(&r.external_id).bind(&key).bind(serde_json::to_string(&enriched)?).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(key)
    }
    pub(super) async fn members(&self, key: &str) -> Result<Vec<WorkRecord>> {
        let ambiguous:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM canonical_conflicts WHERE work_key=coalesce((SELECT work_key FROM canonical_redirects WHERE old_key=?1),?1))").bind(key).fetch_one(&self.db).await?;
        if ambiguous {
            return Err(super::conflict());
        }
        let records:Vec<String>=sqlx::query_scalar("SELECT record FROM canonical_members WHERE work_key=coalesce((SELECT work_key FROM canonical_redirects WHERE old_key=?1),?1) ORDER BY provider,external_id").bind(key).fetch_all(&self.db).await?;
        let mut rows =
            records.iter().map(|s| serde_json::from_str::<WorkRecord>(s)).collect::<serde_json::Result<Vec<_>>>()?;
        rows.retain(|r| self.metadata.enabled(r.provider));
        if rows.is_empty() {
            return Err(ApiError::NOT_FOUND);
        }
        rows.sort_by_key(preference);
        Ok(rows)
    }
}

pub(super) async fn details(
    State(app): State<App>,
    Person(person): Person,
    Path(key): Path<String>,
) -> Result<Json<Value>> {
    let service = app.acquire();
    let key = sqlx::query_scalar::<_, String>(
        "SELECT coalesce((SELECT work_key FROM canonical_redirects WHERE old_key=?1),?1)",
    )
    .bind(&key)
    .fetch_one(&service.db)
    .await?;
    let rows = service.members(&key).await?;
    let mut tracks = Vec::new();
    let mut collected = Vec::new();
    let mut choices = Vec::new();
    let mut units = Vec::new();
    let mut follow = Value::Null;
    let mut sources = Vec::new();
    let requests = service.views(&person, None).await?;
    // Preserve preference order while independent providers fetch the tracks.
    let calls: Vec<_> = rows.iter().map(|r| discover::track(&app, &person, r.provider, &r.external_id)).collect();
    let mut lookups = stream::iter(calls).buffered(4);
    let mut unavailable = None;
    for r in &rows {
        let (mut track, mut record) = match lookups.next().await.expect("one lookup per member") {
            Ok(track) => track,
            Err(e @ ApiError::Refused(axum::http::StatusCode::NOT_FOUND | axum::http::StatusCode::BAD_GATEWAY, _)) => {
                unavailable = Some(e);
                continue;
            }
            Err(e) => return Err(e),
        };
        let id = track["workId"].as_str().ok_or(ApiError::NOT_FOUND)?.to_owned();
        if !track["follow"].is_null() {
            follow = track["follow"].take();
            follow["workKey"] = json!(key);
        }
        let stored = service.store.editions(&id).await?;
        collected.extend(
            stored
                .iter()
                .filter(|e| {
                    e.owned_library_edition_id.as_ref().is_some_and(|s| !s.contains('/'))
                        && !e.holds.contents.is_empty()
                })
                .cloned(),
        );
        if record.evidence == Default::default() {
            record.evidence.clone_from(&r.evidence);
        }
        if record.cover_url.is_none() {
            record.cover_url.clone_from(&r.cover_url);
        }
        if record.creators.is_empty() {
            record.creators.clone_from(&r.creators);
        }
        sources.push(source(&record));
        let mut editions = track["editions"].take().as_array().cloned().unwrap_or_default();
        for (kind, count) in
            [(UnitKind::Volume, record.evidence.volumes), (UnitKind::Chapter, record.evidence.chapters)]
        {
            if record.unit_kind != Some(kind)
                && let Some(count) = count
            {
                for n in 1..=count.min(10000) {
                    editions.push(json!({"kind":kind,"span":{"kind":kind,"start":n,"end":n}}))
                }
            }
        }
        for mut unit in editions {
            let kind: UnitKind = serde_json::from_value(unit["span"]["kind"].clone())?;
            let n = unit["span"]["start"].as_f64().unwrap_or(1.);
            let label = match kind {
                UnitKind::Book => record.title.clone(),
                UnitKind::Volume => format!("Vol. {n}"),
                UnitKind::Issue => format!("Issue {n}"),
                UnitKind::Chapter => format!("Chapter {n}"),
            };
            let owner = stored.iter().find(|e| {
                e.owned_library_edition_id.as_ref().is_some_and(|s| !s.contains('/'))
                    && e.holds.spans().any(|span| span.has(kind, n))
            });
            let req = requests.iter().find(|q| {
                q["workId"] == id
                    && q["span"]["kind"] == kind.as_str()
                    && q["span"]["start"].as_f64() == Some(n)
                    && q["phase"] != "ready"
                    && q["phase"] != "cancelled"
            });
            let eid =
                unit["editionId"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{id}-{}-{n}", kind.as_str()));
            let binding = unit["kind"].clone();
            let obj = unit.as_object_mut().unwrap();
            for field in ["title", "releaseDate", "activeRequestId", "stage", "percent"] {
                obj.entry(field).or_insert(Value::Null);
            }
            obj.entry("contents").or_insert(json!([]));
            obj.extend(
                json!({"id":eid,"workId":id,"unitKind":kind,"binding":binding,"number":n,"label":label,
   "ownedEditionId":owner.and_then(|e|e.owned_library_edition_id.as_ref())})
                .as_object()
                .unwrap()
                .clone(),
            );
            if let Some(e) = owner
                && (e.holds.span.kind() != kind || e.holds.span.start() != e.holds.span.end())
            {
                unit["containedIn"] = json!({"editionId":e.owned_library_edition_id,"label":format!("{} {} to {}",e.holds.span.kind().as_str(),e.holds.span.start(),e.holds.span.end())});
            }
            if let Some(req) = req {
                unit["activeRequestId"] = req["id"].clone();
                unit["stage"] = req["stage"].clone();
                unit["percent"] = req["percent"].clone();
            }
            if let Some(e) = stored.iter().find(|e| e.id == eid) {
                for other in &choices {
                    let other: &readwan_acquire::db::Edition = other;
                    let relation = readwan_acquire::rules::discover::alternative(
                        &e.holds,
                        &other.holds,
                        (e.kind, other.kind),
                        (e.title.as_deref(), other.title.as_deref()),
                    );
                    if relation != readwan_acquire::rules::discover::Alternative::Distinct {
                        unit["displayGroup"] = json!(other.id);
                        unit["equivalent"] =
                            json!(relation == readwan_acquire::rules::discover::Alternative::Equivalent);
                        break;
                    }
                }
                if kind == UnitKind::Volume {
                    choices.push(e.clone())
                }
            }
            units.push(unit);
        }
        tracks.push((record, track));
    }
    for unit in &mut units {
        if unit["unitKind"] == "issue"
            && unit["ownedEditionId"].is_null()
            && let Some(e) = collected.iter().find(|e| {
                e.holds.contents.iter().any(|s| s.has(UnitKind::Issue, unit["number"].as_f64().unwrap_or_default()))
            })
        {
            unit["containedIn"] = json!({"label":e.title.clone().unwrap_or_else(||format!("Vol. {}",e.holds.span.start())),"editionId":e.owned_library_edition_id});
        }
    }
    let (records, mut summaries): (Vec<_>, Vec<_>) = tracks.into_iter().unzip();
    if summaries.is_empty() {
        return Err(unavailable.unwrap_or(ApiError::NOT_FOUND));
    }
    let mut result = summaries.remove(0);
    if unavailable.is_some() {
        result["partial"] = json!(true);
    }
    for summary in summaries {
        for field in ["alreadyOwned", "onTheWay"] {
            if summary[field] == true {
                result[field] = json!(true)
            }
        }
    }
    enrich(&mut result, &key, &records);
    if let Some(run) = records.iter().find(|r| r.unit_kind == Some(UnitKind::Issue)) {
        result["firstYear"] = json!(run.first_year)
    }
    let mut sections: Vec<_> =
        ["volume", "issue", "chapter"].into_iter().filter(|k| units.iter().any(|u| u["unitKind"] == *k)).collect();
    if records[0].family == FormatFamily::Webtoon {
        sections.reverse()
    }
    result["defaultUnit"] = sections.first().map_or_else(|| result["unitKind"].clone(), |v| json!(v));
    result["sections"] = json!(sections);
    result["editions"] = Value::Array(units);
    result["sources"] = json!(sources);
    result["follow"] = follow;
    Ok(Json(result))
}
