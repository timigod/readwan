//! A reader's connection may resolve identity, never eligibility or coverage.
use crate::{
    Store,
    clock::BoxFuture,
    rules::{
        scoring::{Candidate, Ranked, Wanted, unresolved},
        title::words,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::sync::Mutex as Lock;

#[derive(Clone, PartialEq, Eq)]
pub struct Scope {
    pub revision: String,
    pub model: String,
}

pub trait CandidateSelector: Send + Sync {
    fn scope<'a>(&'a self, account: &'a str) -> BoxFuture<'a, Option<Scope>>;
    fn pick<'a>(
        &'a self,
        account: &'a str,
        scope: &'a Scope,
        input: Value,
    ) -> BoxFuture<'a, Option<String>>;
}

#[derive(Default)]
pub struct Picker {
    locks: Mutex<HashMap<String, Weak<Lock<()>>>>,
}

pub(crate) fn digest(data: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(data))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    pick: String,
}

fn parse(raw: &str, n: usize) -> Option<String> {
    let answer: Answer = serde_json::from_str(raw).ok()?;
    (answer.pick == "none" || (1..=n).any(|i| answer.pick == format!("c{i:02}")))
        .then_some(answer.pick)
}

// Reject suspect fields intact, before tokenization can disguise paths,
// credentials, addresses, tracking IDs or opaque transport identifiers.
fn tokens(text: &str) -> Option<Vec<String>> {
    if text.len() > 320
        || text.contains(['/', '\\', '@', '?', '=', '%', '~', '|'])
        || text.contains("://")
        || text.chars().any(char::is_control)
        || text
            .split_whitespace()
            .any(|t| uuid::Uuid::parse_str(t.trim_matches(['[', ']', '{', '}'])).is_ok())
    {
        return None;
    }
    let parts = words(&text.replace("&amp;", "&"));
    if parts.is_empty()
        || parts.len() > 40
        || parts.iter().any(|t| {
            t.len() > 32
                || t.len() >= 8 && t.bytes().all(|b| b.is_ascii_hexdigit())
                || t.len() >= 12 && t.bytes().any(|b| b.is_ascii_digit())
        })
    {
        return None;
    }
    Some(parts)
}

fn project(w: &Wanted, ranked: &Ranked, id: usize) -> Option<Value> {
    let parts = tokens(&ranked.candidate.name)?;
    let (at, title) = w.titles.iter().filter_map(|s| tokens(s)).find_map(|t| {
        parts
            .windows(t.len())
            .position(|p| p == t)
            .map(|at| (at, t))
    })?;
    let formats: Vec<_> = ranked
        .release
        .formats
        .iter()
        .filter(|f| f.is_readable())
        .map(|f| format!("{f:?}").to_lowercase())
        .collect();
    Some(
        json!({"id":format!("c{id:02}"),"title":title,"attribution":&parts[..at],
        "qualifiers":&parts[at+title.len()..],"formats":formats,"bytes":ranked.candidate.bytes}),
    )
}

impl Store {
    pub async fn prepare_picks(&self) -> crate::Result<()> {
        sqlx::raw_sql("CREATE TABLE IF NOT EXISTS acquisition_batches(
            intent_id TEXT PRIMARY KEY REFERENCES acquisition_intents(id) ON DELETE CASCADE,batch_id TEXT NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS tier2_pick_cache(
            account_id TEXT NOT NULL, grant_revision TEXT NOT NULL,model_id TEXT NOT NULL,rules_version INTEGER NOT NULL,
            target_digest TEXT NOT NULL,evidence_digest TEXT NOT NULL,pick TEXT,expires INTEGER NOT NULL,
            PRIMARY KEY(account_id,grant_revision,model_id,rules_version,target_digest,evidence_digest)) STRICT;
            CREATE TABLE IF NOT EXISTS tier2_usage(account_id TEXT NOT NULL,day INTEGER NOT NULL,batch_id TEXT NOT NULL,calls INTEGER NOT NULL,
            PRIMARY KEY(account_id,day,batch_id)) STRICT;").execute(&self.pool).await?;
        Ok(())
    }

    async fn reserve_call(&self, account: &str, intent: &str) -> Option<()> {
        let mut tx = self.begin().await.ok()?;
        let day = self.now().div_euclid(86_400_000);
        let batch: String = sqlx::query_scalar(
            "SELECT coalesce((SELECT batch_id FROM acquisition_batches WHERE intent_id=?1),?1)",
        )
        .bind(intent)
        .fetch_one(&mut *tx)
        .await
        .ok()?;
        let (total, group): (i64, i64) = sqlx::query_as(
            "SELECT coalesce(sum(calls) FILTER(WHERE day=?),0),
                    coalesce(sum(calls) FILTER(WHERE batch_id=?),0)
             FROM tier2_usage WHERE account_id=?",
        )
        .bind(day)
        .bind(&batch)
        .bind(account)
        .fetch_one(&mut *tx)
        .await
        .ok()?;
        if total >= 20 || group >= 5 {
            return None;
        }
        sqlx::query(
            "INSERT INTO tier2_usage VALUES(?,?,?,1) ON CONFLICT DO UPDATE SET calls=calls+1",
        )
        .bind(account)
        .bind(day)
        .bind(batch)
        .execute(&mut *tx)
        .await
        .ok()?;
        sqlx::query("DELETE FROM tier2_pick_cache WHERE expires<=?")
            .bind(self.now())
            .execute(&mut *tx)
            .await
            .ok()?;
        tx.commit().await.ok()
    }
}

impl Picker {
    /// Call only after deterministic ranking has exhausted usable results.
    pub async fn choose(
        &self,
        store: &Store,
        selector: &dyn CandidateSelector,
        account: &str,
        intent: &str,
        w: &Wanted,
        candidates: &[Candidate],
    ) -> Option<Ranked> {
        self.choose_scoped(store, selector, account, intent, w, candidates)
            .await
            .map(|(r, _)| r)
    }

    pub(crate) async fn choose_scoped(
        &self,
        store: &Store,
        selector: &dyn CandidateSelector,
        account: &str,
        intent: &str,
        w: &Wanted,
        candidates: &[Candidate],
    ) -> Option<(Ranked, Scope)> {
        let mut choices: Vec<_> = candidates.iter().filter_map(|c| unresolved(w, c)).collect();
        choices.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| a.candidate.name.cmp(&b.candidate.name))
                .then_with(|| a.candidate.id.cmp(&b.candidate.id))
        });
        choices.dedup_by(|a, b| {
            a.candidate.name == b.candidate.name && a.candidate.bytes == b.candidate.bytes
        });
        let mut rows = vec![];
        let mut eligible = vec![];
        for r in choices {
            if let Some(row) = project(w, &r, rows.len() + 1) {
                rows.push(row);
                eligible.push(r);
                if rows.len() == 8 {
                    break;
                }
            }
        }
        if eligible.is_empty() {
            return None;
        }
        let target = json!({"title":tokens(w.titles.first()?)?,
            "aliases":w.titles.iter().skip(1).filter_map(|s|tokens(s)).take(5).collect::<Vec<_>>(),
            "creators":w.creators.iter().filter_map(|s|tokens(s)).take(5).collect::<Vec<_>>(),
            "medium":w.family,"language":w.language.as_deref().filter(|s|s.len()==2 && s.bytes().all(|b|b.is_ascii_alphabetic())),
            "span":w.unit.span});
        // Cache exactly the evidence the reader's connection sees. Rotating
        // transport handles must not consume another call for the same choice.
        let target_key = digest(serde_json::to_vec(&target).ok()?);
        let evidence = digest(serde_json::to_vec(&rows).ok()?);
        let lock = {
            let mut map = self.locks.lock().ok()?;
            map.retain(|_, v| v.strong_count() > 0);
            let entry = map.entry(account.to_owned()).or_default();
            let lock = entry.upgrade().unwrap_or_default();
            *entry = Arc::downgrade(&lock);
            lock
        };
        let _guard = lock.lock().await;
        let scope = tokio::time::timeout(Duration::from_secs(5), selector.scope(account))
            .await
            .ok()??;
        let cached: Option<Option<String>> = sqlx::query_scalar(
            "SELECT pick FROM tier2_pick_cache
             WHERE account_id=? AND grant_revision=? AND model_id=? AND rules_version=1
             AND target_digest=? AND evidence_digest=? AND expires>?",
        )
        .bind(account)
        .bind(&scope.revision)
        .bind(&scope.model)
        .bind(&target_key)
        .bind(&evidence)
        .bind(store.now())
        .fetch_optional(&store.pool)
        .await
        .ok()?;
        let selected = if let Some(hit) = cached {
            hit?
        } else {
            let input = json!({"target":target,"candidates":rows});
            if input.to_string().len() > 8192 {
                return None;
            }
            store.reserve_call(account, intent).await?;
            let answer = tokio::time::timeout(
                Duration::from_secs(5),
                selector.pick(account, &scope, input),
            )
            .await
            .ok()
            .flatten()
            .and_then(|raw| parse(&raw, eligible.len()));
            let ttl = match answer.as_deref() {
                None => 60,
                Some("none") => 1800,
                _ => 86400,
            };
            sqlx::query("INSERT OR REPLACE INTO tier2_pick_cache VALUES(?,?,?,1,?,?,?,?)")
                .bind(account)
                .bind(&scope.revision)
                .bind(&scope.model)
                .bind(target_key)
                .bind(evidence)
                .bind(&answer)
                .bind(store.now() + ttl * 1000)
                .execute(&store.pool)
                .await
                .ok()?;
            answer?
        };
        let index = (0..eligible.len()).find(|i| selected == format!("c{:02}", i + 1))?;
        if tokio::time::timeout(Duration::from_secs(5), selector.scope(account))
            .await
            .ok()??
            != scope
        {
            return None;
        }
        Some((eligible.swap_remove(index), scope))
    }
}
