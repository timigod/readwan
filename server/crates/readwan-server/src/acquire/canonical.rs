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

fn saved_record(raw: &str) -> serde_json::Result<WorkRecord> {
    let mut record: WorkRecord = serde_json::from_str(raw)?;
    record.clean_display();
    Ok(record)
}

pub(super) fn source(r: &WorkRecord) -> Value {
    let name = match r.provider {
        Provider::OpenLibrary => "Open Library",
        Provider::AppleBooks => "Apple Books",
        Provider::MangaDex => "MangaDex",
        Provider::MangaUpdates => "MangaUpdates",
        Provider::AniList => "AniList",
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
pub(super) fn sources<'a>(records: impl Iterator<Item = &'a WorkRecord>) -> Value {
    let mut seen = std::collections::HashSet::new();
    Value::Array(records.filter(|r| seen.insert(r.provider)).map(source).collect())
}

pub(super) fn enrich(card: &mut Value, key: &str, rows: &[WorkRecord], artwork: super::covers::Artwork) {
    let mut counts = json!({});
    let art = artwork != super::covers::Artwork::Missing;
    for r in rows {
        let n = r.unit_count.or_else(|| r.latest_unit.map(|n| n as usize));
        for (field, count) in [
            ("volumes", r.evidence.volumes.or(if r.unit_kind == Some(UnitKind::Volume) { n } else { None })),
            ("issues", if r.unit_kind == Some(UnitKind::Issue) { n } else { None }),
            ("chapters", r.evidence.chapters.or(if r.unit_kind == Some(UnitKind::Chapter) { n } else { None })),
        ] {
            if let Some(k) = count
                && counts[field].as_u64().is_none_or(|old| old < k as u64)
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
    if first.family == FormatFamily::Book {
        card["firstYear"] = json!(rows.iter().filter_map(|r| r.first_year).min());
    }
    card["secondaryFormats"] = json!(
        rows.iter()
            .filter(|r| r.family != first.family && r.family != FormatFamily::Book)
            .map(|r| r.family)
            .collect::<std::collections::BTreeSet<_>>()
    );
    if first.family == FormatFamily::Book {
        let isbns = rows
            .iter()
            .flat_map(|r| r.evidence.isbns.iter())
            .filter_map(|raw| readwan_acquire::rules::discover::isbn(raw))
            .collect::<std::collections::BTreeSet<_>>();
        card["isbns"] = json!(isbns);
    }
    card["coverPresent"] = json!(art);
    card["counts"] = counts;
    card["coverUrl"] = if art { json!(format!("/api/discover/cover/{key}")) } else { Value::Null };
}

use readwan_acquire::rules::discover::presentation::Card;
use std::collections::{HashMap, HashSet};

#[derive(sqlx::FromRow)]
struct Stored {
    work_key: String,
    record: String,
    work_id: Option<String>,
    owned: bool,
    active: bool,
    conflict: bool,
}

#[derive(Default)]
pub(super) struct SavedCard {
    pub rows: Vec<WorkRecord>,
    pub ids: HashMap<(Provider, String), String>,
    pub owned: bool,
    pub active: bool,
}

impl Acquisition {
    // New and unchanged rows take constant round trips. Only a changed observation
    // needs the full prior-evidence and redirect checks.
    pub(super) async fn remember_batch(&self, cards: &[Card]) -> Result<(Vec<(String, SavedCard)>, bool)> {
        if cards.is_empty() {
            return Ok((vec![], false));
        }
        let rows: Vec<_> = cards.iter().flatten().flatten().collect();
        // Encode and fingerprint outside the writer transaction. Keep the input
        // objects for the common case where the stored bytes are identical.
        let mut encoded = HashMap::with_capacity(rows.len());
        for row in &rows {
            encoded.insert((row.provider, row.external_id.as_str()), serde_json::to_string(row)?);
        }
        let proposed: HashMap<_, _> = cards
            .iter()
            .flatten()
            .map(|track| {
                let r = &track[0];
                ((r.provider, r.external_id.as_str()), work_key(r))
            })
            .collect();
        let refs = serde_json::to_string(&rows.iter().map(|r| (r.provider, &r.external_id)).collect::<Vec<_>>())?;
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let prior: Vec<(Provider, String, String, String)> = sqlx::query_as(
            "SELECT m.provider,m.external_id,m.work_key,m.record FROM json_each(?) j
             JOIN canonical_members m ON m.provider=j.value->>0 AND m.external_id=j.value->>1",
        )
        .bind(refs)
        .fetch_all(&mut *tx)
        .await?;
        let known: HashMap<_, _> = prior.into_iter().map(|(p, id, k, r)| ((p, id), (k, r))).collect();
        let mut fresh = vec![];
        let mut links = vec![];
        let mut keys = vec![];
        let mut partial = false;
        for card in cards {
            let mut primary: Option<String> = None;
            for track in card {
                let old = |r: &WorkRecord| known.get(&(r.provider, r.external_id.clone()));
                let key = if track.iter().all(|r| old(r).is_none()) {
                    let key = proposed[&(track[0].provider, track[0].external_id.as_str())].clone();
                    for r in track {
                        fresh.push((
                            key.clone(),
                            r.provider,
                            &r.external_id,
                            &encoded[&(r.provider, r.external_id.as_str())],
                        ));
                    }
                    key
                } else if let Some((key, _)) = old(&track[0])
                    && track.iter().all(|r| {
                        old(r).is_some_and(|(k, s)| k == key && &encoded[&(r.provider, r.external_id.as_str())] == s)
                    })
                {
                    key.clone()
                } else {
                    match self.observe(&mut tx, track).await {
                        Ok(k) => k,
                        Err(ApiError::Refused(axum::http::StatusCode::CONFLICT, _)) => {
                            partial = true;
                            break;
                        }
                        Err(e) => return Err(e),
                    }
                };
                if let Some(main) = &primary {
                    if *main != key {
                        links.push((main.clone(), key))
                    }
                } else {
                    keys.push(key.clone());
                    primary = Some(key)
                }
            }
        }
        if !fresh.is_empty() {
            let fresh_keys = serde_json::to_string(&fresh.iter().map(|r| &r.0).collect::<Vec<_>>())?;
            sqlx::query("INSERT OR IGNORE INTO canonical_works SELECT value FROM json_each(?)")
                .bind(fresh_keys)
                .execute(&mut *tx)
                .await?;
            let mut insert = sqlx::QueryBuilder::<sqlx::Sqlite>::new("WITH fresh(k,p,id,record) AS (");
            insert.push_values(fresh, |mut b, (key, p, id, record)| {
                b.push_bind(key).push_bind(p).push_bind(id).push_bind(record);
            });
            insert.push(
                ") INSERT INTO canonical_members(work_key,provider,external_id,record,work_id)
                SELECT f.k,f.p,f.id,f.record,r.work_id FROM fresh f
                LEFT JOIN work_external_refs r ON r.provider=f.p AND r.external_id=f.id",
            );
            insert.build().execute(&mut *tx).await?;
        }
        if !links.is_empty() {
            sqlx::query("INSERT OR IGNORE INTO display_tracks SELECT value->>0,value->>1 FROM json_each(?)")
                .bind(serde_json::to_string(&links)?)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        let input: HashMap<_, _> =
            rows.into_iter().map(|r| (encoded[&(r.provider, r.external_id.as_str())].as_str(), r)).collect();
        let stored:Vec<Stored>=sqlx::query_as(
            "WITH cards AS (SELECT DISTINCT value AS k FROM json_each(?)),
             tracks AS (SELECT k,k AS track FROM cards UNION SELECT k,track_key FROM cards JOIN display_tracks ON work_key=k)
             SELECT k AS work_key,m.record,m.work_id,
             EXISTS(SELECT 1 FROM editions e JOIN works w ON w.id=e.work_id WHERE e.work_id=m.work_id
                AND e.owned_library_edition_id IS NOT NULL AND (w.binding IS NULL OR w.binding='issue' OR e.edition_kind IN ('volume',w.binding))) AS owned,
             EXISTS(SELECT 1 FROM acquisition_intents i WHERE i.work_id=m.work_id AND (state NOT IN ('imported','cancelled') OR i.id IN (SELECT intent_id FROM pending_publications))) AS active,
             EXISTS(SELECT 1 FROM canonical_conflicts WHERE work_key=track) AS conflict
             FROM tracks JOIN canonical_members m ON m.work_key=track ORDER BY k,track!=k,m.provider,m.external_id")
            .bind(serde_json::to_string(&keys)?).fetch_all(&self.db).await?;
        let mut saved = HashMap::<String, SavedCard>::new();
        let mut bad = HashSet::new();
        for s in stored {
            if s.conflict {
                bad.insert(s.work_key);
                partial = true;
                continue;
            }
            let r = match input.get(s.record.as_str()) {
                Some(original) => (*original).clone(),
                None => saved_record(&s.record)?,
            };
            if !self.metadata.enabled(r.provider) {
                continue;
            }
            let card = saved.entry(s.work_key).or_default();
            if let Some(id) = s.work_id {
                card.ids.insert((r.provider, r.external_id.clone()), id);
            }
            card.rows.push(r);
            card.owned |= s.owned;
            card.active |= s.active;
        }
        Ok((
            keys.into_iter()
                .filter(|k| !bad.contains(k))
                .filter_map(|k| Some((k.clone(), saved.remove(&k)?)))
                .collect(),
            partial,
        ))
    }
    pub(super) async fn remember(&self, rows: &[WorkRecord]) -> Result<String> {
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let result = self.observe(&mut tx, rows).await;
        if result.is_ok() || matches!(&result, Err(ApiError::Refused(axum::http::StatusCode::CONFLICT, _))) {
            tx.commit().await?;
        }
        result
    }

    async fn observe(&self, tx: &mut sqlx::SqliteConnection, rows: &[WorkRecord]) -> Result<String> {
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
                let prior = saved_record(&prior)?;
                if r.family == FormatFamily::Book || enriched.evidence.isbns.is_empty() {
                    enriched.include_isbns(&prior.evidence.isbns);
                }
                if enriched.evidence.source_year.is_none() {
                    enriched.evidence.source_year = prior.evidence.source_year;
                    enriched.evidence.first_contents.clone_from(&prior.evidence.first_contents);
                }
                if enriched.creators.is_empty() {
                    enriched.creators.clone_from(&prior.creators);
                }
                if r.provider == Provider::OpenLibrary && prior.cover_url != r.cover_url {
                    let path = self.cover_dir.join(format!("{old}.jpg"));
                    if let Err(error) = tokio::fs::remove_file(path).await
                        && error.kind() != std::io::ErrorKind::NotFound
                    {
                        return Err(error.into());
                    }
                } else if enriched.cover_url.is_none() {
                    enriched.cover_url.clone_from(&prior.cover_url);
                }
                if enriched.family != FormatFamily::Comic
                    && enriched.unit_count.is_none()
                    && enriched.latest_unit.is_none()
                {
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

        Ok(key)
    }
    pub(super) async fn display_members(&self, key: &str) -> Result<Vec<WorkRecord>> {
        let mut rows = self.members(key).await?;
        let extra:Vec<String>=sqlx::query_scalar("SELECT m.record FROM display_tracks d JOIN canonical_members m ON m.work_key=d.track_key WHERE d.work_key=coalesce((SELECT work_key FROM canonical_redirects WHERE old_key=?1),?1) AND NOT EXISTS(SELECT 1 FROM canonical_conflicts c WHERE c.work_key=d.track_key) ORDER BY m.provider,m.external_id")
            .bind(key).fetch_all(&self.db).await?;
        for raw in extra {
            let row = saved_record(&raw)?;
            if self.metadata.enabled(row.provider) {
                rows.push(row)
            }
        }
        Ok(rows)
    }
    pub(super) async fn members(&self, key: &str) -> Result<Vec<WorkRecord>> {
        let ambiguous:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM canonical_conflicts WHERE work_key=coalesce((SELECT work_key FROM canonical_redirects WHERE old_key=?1),?1))").bind(key).fetch_one(&self.db).await?;
        if ambiguous {
            return Err(super::conflict());
        }
        let records:Vec<String>=sqlx::query_scalar("SELECT record FROM canonical_members WHERE work_key=coalesce((SELECT work_key FROM canonical_redirects WHERE old_key=?1),?1) ORDER BY provider,external_id").bind(key).fetch_all(&self.db).await?;
        let mut rows = records.iter().map(|s| saved_record(s)).collect::<serde_json::Result<Vec<_>>>()?;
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
    let members = service.display_members(&key).await?;
    let family = members[0].family;
    let sources = sources(members.iter());
    // Prints can supply artwork and credits without contributing editions to a series.
    let (rows, display_only): (Vec<_>, Vec<_>) =
        members.into_iter().partition(|r| family == FormatFamily::Book || r.family != FormatFamily::Book);
    let mut tracks = Vec::new();
    let mut collected = Vec::new();
    let mut choices = Vec::new();
    let mut units = Vec::new();
    let mut follow = Value::Null;

    let requests = service.views(&person, None).await?;
    // Preserve preference order while independent providers fetch the tracks.
    // A pair of Open Library records needs six calls at one per second.
    // Share a single deadline across the card, including queued members.
    let budget = if rows.len() > 1 { 8 } else { 5 };
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(budget);
    let calls: Vec<_> = rows.iter().map(|r| discover::live_track(&app, &person, r, deadline)).collect();
    let lookups = stream::iter(calls).buffered(4).collect::<Vec<_>>().await;
    let unavailable = lookups.iter().any(|res| matches!(res, Ok(None)));
    let all_missing = lookups.iter().all(|res| matches!(res, Ok(None)));
    for (r, lookup) in rows.iter().zip(lookups) {
        let (mut track, mut record) = match lookup? {
            Some(track) => track,
            None => {
                // Keep existing tracks, but don't invent secondary editions
                // when another catalogue already supplied the work.
                let Some(saved) = discover::saved_track(&app, &person, r, all_missing && tracks.is_empty()).await?
                else {
                    continue;
                };
                saved
            }
        };
        let id = track["workId"].as_str().ok_or(ApiError::NOT_FOUND)?.to_owned();
        if !track["follow"].is_null() {
            follow = track["follow"].take();
            follow["workKey"] = json!(key);
        }
        let stored = service.store.editions(&id).await?;
        collected.extend(
            stored.iter().filter(|e| e.owned_library_edition_id.is_some() && !e.holds.contents.is_empty()).cloned(),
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

        let mut editions = track["editions"].take().as_array().cloned().unwrap_or_default();
        for (kind, count) in
            [(UnitKind::Volume, record.evidence.volumes), (UnitKind::Chapter, record.evidence.chapters)]
        {
            if record.unit_kind != Some(kind)
                && let Some(count) = count
            {
                if count > 10000 {
                    track["partial"] = json!(true);
                }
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
                _ => crate::catalog::unit_label(kind.as_str(), n),
            };
            let owner = stored
                .iter()
                .find(|e| e.owned_library_edition_id.is_some() && e.holds.spans().any(|span| span.has(kind, n)));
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
            unit["unitLabel"] = unit["label"].clone();
            unit["unitStart"] = json!(n);
            unit["unitEnd"] = unit["span"]["end"].clone();
            unit["stageCode"] = json!(owner.map(|_| "ready"));
            unit["qualityTier"] = json!(super::requests::quality_tier(owner.and_then(|e| e.quality_tier.as_deref())));
            if let Some(req) = req {
                unit["stageCode"] = req["stageCode"].clone();
                unit["qualityTier"] = req["qualityTier"].clone();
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
    if family == FormatFamily::Book {
        let mut seen = HashMap::<String, usize>::new();
        let mut unique = Vec::with_capacity(units.len());
        for unit in units {
            let normalized = unit["isbn"].as_str().and_then(readwan_acquire::rules::discover::isbn);
            if let Some(isbn) = normalized {
                if let Some(index) = seen.get(&isbn).copied() {
                    let score =
                        |value: &Value| (!value["ownedEditionId"].is_null(), !value["activeRequestId"].is_null());
                    if score(&unit) > score(&unique[index]) {
                        unique[index] = unit;
                    }
                    continue;
                }
                seen.insert(isbn, unique.len());
            }
            unique.push(unit);
        }
        units = unique;
    }
    let (mut records, summaries): (Vec<_>, Vec<_>) = tracks.into_iter().unzip();
    let mut summaries = summaries.into_iter();
    let mut result = summaries.next().ok_or(ApiError::NOT_FOUND)?;
    if unavailable || summaries.as_slice().iter().any(|t| t["partial"] == true) {
        result["partial"] = json!(true);
    }
    for summary in summaries {
        for field in ["alreadyOwned", "onTheWay"] {
            if summary[field] == true {
                result[field] = json!(true)
            }
        }
    }
    if family == FormatFamily::Book {
        // Retain ISBNs and artwork even if one detail lookup was unavailable.
        records.extend(rows);
    }
    records.extend(display_only);
    result["subtitle"] = json!(records[0].card_subtitle(&records));
    let artwork = super::covers::artwork(&app, &key, &records, None).await;
    enrich(&mut result, &key, &records, artwork);
    if family == FormatFamily::Comic
        && let Some(run) = records.iter().find(|r| r.unit_kind == Some(UnitKind::Issue))
    {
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
    result["sources"] = sources;
    result["follow"] = follow;
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Cli, Command};
    use axum::{
        body::Body,
        extract::ConnectInfo,
        http::{Request, StatusCode},
    };
    use clap::Parser;
    use readwan_acquire::db::NewWork;
    use std::time::Instant;
    use tower::ServiceExt;

    #[tokio::test]
    async fn store_tracks_can_be_added_even_when_lookup_is_down() {
        use axum::{Router, routing::get};
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        let down = Arc::new(AtomicBool::new(false));
        let offline = down.clone();
        let records = json!({"results":[
            {"kind":"ebook","trackId":1329472427_u64,"trackName":"Us Against You","artistName":"Fredrik Backman","releaseDate":"2018-06-05","description":"A novel."},
            {"kind":"ebook","trackId":6751367259_u64,"trackName":"Batman","artistName":"Matt Fraction & Jorge Jimenez","genreIds":["9026"],"releaseDate":"2025-09-03"},
            {"kind":"ebook","trackId":42,"trackName":"Night (2025-) #7","artistName":"Writer","genreIds":["9026"]}
        ]});
        let search = records.clone();
        let mirror = Router::new().route("/search", get(move || async move { Json(search) })).route(
            "/lookup",
            get(move || async move {
                if offline.load(Ordering::SeqCst) { Err(StatusCode::INTERNAL_SERVER_ERROR) } else { Ok(Json(records)) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, mirror).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("catalogue.json");
        std::fs::write(
            &config,
            json!({"local_catalogue":true, "apple_books_url":base,
            "open_library_url":base, "gcd_url":base, "mangaupdates_url":base})
            .to_string(),
        )
        .unwrap();
        let Command::Serve(settings) = Cli::parse_from([
            "readwan",
            "serve",
            "--data-dir",
            dir.path().to_str().unwrap(),
            "--acquire-enabled",
            "--acquire-config",
            config.to_str().unwrap(),
        ])
        .command
        else {
            unreachable!()
        };
        let server = crate::Server::open(&settings, "http://localhost:8080").await.unwrap();
        let service = server.app.acquire();
        let get_json = |path: String| {
            let web = server.router();
            async move {
                let mut request = Request::get(path).header("host", "localhost:8080").body(Body::empty()).unwrap();
                request.extensions_mut().insert(ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 50000))));
                let reply = web.oneshot(request).await.unwrap();
                assert_eq!(reply.status(), StatusCode::OK);
                serde_json::from_slice::<Value>(&axum::body::to_bytes(reply.into_body(), 1 << 20).await.unwrap())
                    .unwrap()
            }
        };
        for (query, title, kind) in [("Batman", "Batman", "volume"), ("Us+Against+You", "Us Against You", "book")] {
            let page = get_json(format!("/api/discover?q={query}")).await;
            let card = &page["works"][0];
            assert_eq!(card["title"], title);
            let path = format!("/api/discover/work/{}", card["workKey"].as_str().unwrap());
            let detail = get_json(path.clone()).await;
            assert_eq!(detail["partial"], false);
            assert_eq!(detail["defaultUnit"], kind);
            let id = detail["workId"].as_str().unwrap();
            assert_eq!(service.work(id).await.unwrap().binding, None);
            assert!(detail["editions"][0]["editionId"].is_string());
            sqlx::query("DELETE FROM work_external_refs WHERE work_id=?").bind(id).execute(&service.db).await.unwrap();
            down.store(true, Ordering::SeqCst);
            let saved = get_json(path).await;
            assert_eq!(saved["partial"], true);
            assert_eq!(saved["workId"], id);
            assert_eq!(saved["creators"], card["creators"]);
            assert_eq!(saved["editions"][0]["editionId"], detail["editions"][0]["editionId"]);
            if kind == "book" {
                assert_eq!(saved["description"], "A novel.");
            }
            down.store(false, Ordering::SeqCst);
        }
        down.store(true, Ordering::SeqCst);
        let page = get_json("/api/discover?q=Night&format=comic".into()).await;
        let key = page["works"][0]["workKey"].as_str().unwrap();
        let path = format!("/api/discover/work/{key}");
        let first = get_json(path.clone()).await;
        assert_eq!(first["partial"], true);
        assert_eq!(first["defaultUnit"], "issue");
        assert_eq!(first["editions"][0]["unitStart"], 7.);
        assert!(first["workId"].is_string());
        assert_eq!(get_json(path).await["workId"], first["workId"]);
    }

    #[tokio::test]
    async fn previously_split_catalogue_records_converge_and_both_keys_still_open() {
        let dir = tempfile::tempdir().unwrap();
        let Command::Serve(settings) =
            Cli::parse_from(["readwan", "serve", "--data-dir", dir.path().to_str().unwrap()]).command
        else {
            unreachable!()
        };
        let server = crate::Server::open(&settings, "http://localhost:8080").await.unwrap();
        let service = server.app.acquire();
        let mut rows: Vec<WorkRecord> =
            serde_json::from_str(include_str!("../../../readwan-acquire/src/rules/discover/fixtures/uzumaki.json"))
                .unwrap();
        let first = service.remember(&rows[..2]).await.unwrap();
        let second = service.remember(&rows[2..]).await.unwrap();
        assert_eq!(first, "cw_1458b55bf57274ccb82b37372c59cf44");
        assert_eq!(second, "cw_d2a42fd399693c5294d21049954a56e6");
        for _ in 0..2 {
            let cards = readwan_acquire::rules::discover::presentation::present(
                rows.clone(),
                "Uzumaki",
                Some("en"),
                None,
                None,
                None,
            );
            let (saved, partial) = service.remember_batch(&cards).await.unwrap();
            assert!(!partial);
            assert_eq!(saved.len(), 1);
            assert_eq!(saved[0].0, first);
            assert_eq!(saved[0].1.rows.len(), 3);
            for key in [&first, &second] {
                assert_eq!(service.members(key).await.unwrap(), saved[0].1.rows);
            }
            rows.reverse();
        }
    }

    #[tokio::test]
    async fn fifty_cold_cards_and_a_concurrent_add() {
        let dir = tempfile::tempdir().unwrap();
        let Command::Serve(settings) =
            Cli::try_parse_from(["readwan", "serve", "--data-dir", dir.path().to_str().unwrap(), "--acquire-enabled"])
                .unwrap()
                .command
        else {
            unreachable!()
        };
        let origin = "http://localhost:8080";
        let server = crate::Server::open(&settings, origin).await.unwrap();
        let service = server.app.acquire();
        let work = service.store.add_work(&NewWork::new(FormatFamily::Book, "Incoming")).await.unwrap();
        let cards: Vec<Card> = (1..=50)
            .map(|i| {
                vec![vec![WorkRecord {
                    provider: Provider::OpenLibrary,
                    external_id: format!("OL{i}W"),
                    title: format!("Story {i}"),
                    first_year: Some(2025),
                    family: FormatFamily::Book,
                    binding: None,
                    unit_kind: None,
                    evidence: Default::default(),
                    publisher: None,
                    creators: vec!["Writer".into()],
                    aliases: vec![],
                    cover_url: None,
                    series_volume: None,
                    latest_unit: None,
                    unit_count: None,
                    status: WorkStatus::Completed,
                    attribution_url: format!("https://openlibrary.org/works/OL{i}W"),
                    credits: vec![],
                    description: None,
                }]]
            })
            .collect();
        let mut request = Request::post("/api/acquire/requests")
            .header("host", "localhost:8080")
            .header("origin", origin)
            .header("content-type", "application/json")
            .body(Body::from(json!({"workId":work.id,"language":"en"}).to_string()))
            .unwrap();
        request.extensions_mut().insert(ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 50000))));
        let web = server.router();
        let start = Instant::now();
        let batch = async {
            let (saved, partial) = service.remember_batch(&cards).await.unwrap();
            let elapsed = start.elapsed();
            assert_eq!(saved.len(), 50);
            assert!(!partial);
            elapsed
        };
        let (elapsed, response) = tokio::join!(batch, web.oneshot(request));
        assert_eq!(response.unwrap().status(), StatusCode::CREATED);
        eprintln!("50 cold cards {elapsed:?}, both operations {:?}", start.elapsed());
        assert_eq!(service.remember_batch(&cards).await.unwrap().0.len(), 50);
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM canonical_members")
                .fetch_one(&service.db)
                .await
                .unwrap(),
            50
        );
    }
}
