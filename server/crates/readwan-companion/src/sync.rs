//! An account has one revision clock. A thread has its own optimistic head.
//! A deletion also wins when the create has not reached the server yet.
use crate::{Companion, Error, Reader, Result, store::now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Row, SqliteConnection};

#[derive(Deserialize)]
pub struct Batch {
    ops: Vec<Op>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Op {
    op_id: String,
    #[serde(default, alias = "baseHead")]
    expected_head: Option<i64>,
    #[serde(default)]
    kind: Option<Kind>,
    #[serde(default)]
    thread_id: Option<String>,
    thread: Option<Thread>,
    turn: Option<Turn>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Upsert,
    Append,
    Delete,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Thread {
    id: String,
    edition_id: String,
    color: Option<String>,
    anchor: Value,
    #[serde(default)]
    generation: i64,
    #[serde(default)]
    deleted: bool,
    #[serde(default)]
    turns: Vec<Turn>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Turn {
    turn_id: String,
    seq: i64,
    question: String,
    answer: String,
    past_limit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit_label: Option<String>,
    evidence_fraction: f64,
    #[serde(flatten)]
    details: Details,
    created_at: i64,
}

// The existing JSON column also accepts old page arrays. New locator data is encrypted separately.
#[derive(Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Details {
    cited_pages: Vec<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    citations: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    partial: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    finish_reason: Option<String>,
}

async fn revision(db: &mut SqliteConnection, account: &str) -> Result<i64> {
    Ok(
        sqlx::query_scalar(
            "SELECT coalesce(max(revision),0) FROM companion_ops WHERE account_id=?",
        )
        .bind(account)
        .fetch_one(db)
        .await?,
    )
}

impl Companion {
    pub async fn state(&self, reader: &Reader, since: i64) -> Result<Value> {
        self.state_page(reader, since, None).await
    }

    pub async fn state_page(
        &self,
        reader: &Reader,
        since: i64,
        cursor: Option<&str>,
    ) -> Result<Value> {
        let (after, seq) = match cursor {
            None => (since, -1),
            Some(value) => value
                .split_once(':')
                .and_then(|(r, s)| Some((r.parse::<i64>().ok()?, s.parse::<i64>().ok()?)))
                .ok_or(Error::Invalid)?,
        };
        let mut tx = self.store.begin(reader, false).await?;
        let account = reader.id.as_str();
        let revision = revision(&mut tx, account).await?;
        // A revision belongs to just one operation. A thread changed during pagination moves
        // forward and may be replayed. Clients merge by sequence before advancing their revision.
        let rows=sqlx::query("SELECT t.*,u.turn_id,u.seq,u.question,u.answer,u.past_limit,u.limit_label,u.evidence_fraction,u.cited_pages_json,u.created_at
            FROM companion_threads t LEFT JOIN companion_turns u
              ON u.account_id=t.account_id AND u.thread_id=t.id AND u.sync_revision>?
            WHERE t.account_id=? AND t.sync_revision>? AND t.sync_revision>=?
            AND (t.sync_revision>? OR coalesce(u.seq,-1)>?)
            ORDER BY t.sync_revision,u.seq LIMIT 65")
            .bind(since).bind(account).bind(since).bind(after).bind(after).bind(seq).fetch_all(&mut *tx).await?;
        let mut threads = Vec::<Value>::new();
        let mut next = None;
        let mut last = None;
        for row in rows.iter().take(64) {
            let id: &str = row.get("id");
            if last != Some(id) {
                last = Some(id);
                let text = self
                    .store
                    .unseal(&[account, id, "anchor"], row.get("anchor_json"))?;
                let anchor: Value = serde_json::from_str(&text).map_err(|_| Error::Storage)?;
                threads.push(json!({"id":id,"editionId":row.get::<String,_>("edition_id"),
                    "color":row.get::<Option<String>,_>("color"),"anchor":anchor,
                    "generation":row.get::<i64,_>("generation"),"head":row.get::<i64,_>("head"),
                    "deleted":row.get::<bool,_>("deleted"),"updatedAt":row.get::<i64,_>("updated_at"),"turns":[]}));
            }
            let seq: Option<i64> = row.get("seq");
            if seq.is_some() {
                let turn = self.read_turn(account, id, row)?;
                threads.last_mut().unwrap()["turns"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!(turn));
            }
            if rows.len() > 64 {
                next = Some(format!(
                    "{}:{}",
                    row.get::<i64, _>("sync_revision"),
                    seq.unwrap_or(-1)
                ))
            }
        }
        let mut result = json!({"revision":revision,"threads":threads});
        if let Some(cursor) = next {
            result["cursor"] = json!(cursor)
        }
        Ok(result)
    }

    fn read_turn(&self, account: &str, id: &str, row: &sqlx::sqlite::SqliteRow) -> Result<Turn> {
        let tid: &str = row.get("turn_id");
        let raw: &str = row.get("cited_pages_json");
        let details = if raw.starts_with('[') {
            Details {
                cited_pages: serde_json::from_str(raw).map_err(|_| Error::Storage)?,
                ..Default::default()
            }
        } else {
            use base64::{Engine, engine::general_purpose::STANDARD};
            let encrypted = STANDARD.decode(raw).map_err(|_| Error::Storage)?;
            let plain = self
                .store
                .unseal(&[account, id, tid, "details"], &encrypted)?;
            serde_json::from_str(&plain).map_err(|_| Error::Storage)?
        };
        Ok(Turn {
            turn_id: tid.into(),
            seq: row.get("seq"),
            question: self
                .store
                .unseal(&[account, id, tid, "question"], row.get("question"))?,
            answer: self
                .store
                .unseal(&[account, id, tid, "answer"], row.get("answer"))?,
            past_limit: row.get("past_limit"),
            limit_label: row.get("limit_label"),
            evidence_fraction: row.get("evidence_fraction"),
            details,
            created_at: row.get("created_at"),
        })
    }

    pub async fn apply(&self, reader: &Reader, batch: Batch) -> Result<Value> {
        if batch.ops.len() > 500 {
            return Err(Error::Invalid);
        }
        let account = reader.id.as_str();
        let mut tx = self.store.begin(reader, true).await?;
        let mut rev = revision(&mut tx, account).await?;
        let mut results = Vec::new();
        for op in batch.ops {
            if op.op_id.is_empty() {
                return Err(Error::Invalid);
            }
            let duplicate: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM companion_ops WHERE account_id=? AND op_id=?)",
            )
            .bind(account)
            .bind(&op.op_id)
            .fetch_one(&mut *tx)
            .await?;
            if duplicate {
                results.push(json!({"opId":op.op_id,"status":"duplicate"}));
                continue;
            }
            rev += 1;
            let head = self.apply_one(&mut tx, account, &op, rev).await?;
            sqlx::query("INSERT INTO companion_ops VALUES(?,?,?)")
                .bind(account)
                .bind(&op.op_id)
                .bind(rev)
                .execute(&mut *tx)
                .await?;
            results.push(json!({"opId":op.op_id,"status":"applied","head":head}));
        }
        tx.commit().await?;
        Ok(json!({"revision":rev,"results":results}))
    }

    async fn apply_one(
        &self,
        db: &mut SqliteConnection,
        account: &str,
        op: &Op,
        rev: i64,
    ) -> Result<i64> {
        let thread = op.thread.as_ref();
        let id = op
            .thread_id
            .as_deref()
            .or_else(|| thread.map(|t| t.id.as_str()))
            .ok_or(Error::Invalid)?;
        if id.is_empty() || thread.is_some_and(|t| t.id != id) {
            return Err(Error::Invalid);
        }
        let previous:Option<(i64,i64,bool,String)>=sqlx::query_as("SELECT head,generation,deleted,edition_id FROM companion_threads WHERE account_id=? AND id=?")
            .bind(account).bind(id).fetch_optional(&mut *db).await?;
        let (head, generation, deleted, edition) = previous.unwrap_or_default();
        if deleted {
            return Ok(head);
        }
        let remove = op.kind == Some(Kind::Delete) || thread.is_some_and(|t| t.deleted);
        if remove {
            let anchor = self.store.seal(
                &[account, id, "anchor"],
                r#"{"editionHash":"","format":"epub"}"#,
            )?;
            sqlx::query("INSERT INTO companion_threads(id,account_id,edition_id,anchor_json,generation,head,deleted,sync_revision,updated_at)
              VALUES(?,?,?,?,?,?,1,?,?) ON CONFLICT(account_id,id) DO UPDATE SET color=NULL,anchor_json=excluded.anchor_json,
              head=excluded.head,generation=excluded.generation,deleted=1,sync_revision=excluded.sync_revision,updated_at=excluded.updated_at")
                .bind(id).bind(account).bind(&edition).bind(anchor).bind(generation+1).bind(head+1).bind(rev).bind(now()).execute(&mut *db).await?;
            sqlx::query("DELETE FROM companion_turns WHERE account_id=? AND thread_id=?")
                .bind(account)
                .bind(id)
                .execute(db)
                .await?;
            return Ok(head + 1);
        }
        if op.expected_head != Some(head) {
            return Err(Error::Conflict);
        }
        let mut new_turns: &[Turn] = &[];
        if let Some(t) = thread {
            if t.edition_id.is_empty()
                || !t.anchor["editionHash"].is_string()
                || !matches!(
                    t.anchor["format"].as_str(),
                    Some("manga" | "comic" | "webtoon" | "epub" | "pdf")
                )
                || !(0..(1_i64 << 53) - 1).contains(&t.generation)
            {
                return Err(Error::Invalid);
            }
            if head > 0 && (t.generation != generation || t.edition_id != edition) {
                return Err(Error::Conflict);
            }
            let anchor = self
                .store
                .seal(&[account, id, "anchor"], &t.anchor.to_string())?;
            sqlx::query("INSERT INTO companion_threads VALUES(?,?,?,?,?,?,?,0,?,?)
              ON CONFLICT(account_id,id) DO UPDATE SET color=excluded.color,anchor_json=excluded.anchor_json,
              head=excluded.head,sync_revision=excluded.sync_revision,updated_at=excluded.updated_at")
                .bind(id).bind(account).bind(&t.edition_id).bind(&t.color).bind(anchor).bind(t.generation)
                .bind(head+1).bind(rev).bind(now()).execute(&mut *db).await?;
            if !t.turns.is_empty() {
                let rows=sqlx::query("SELECT * FROM companion_turns WHERE account_id=? AND thread_id=? ORDER BY seq LIMIT ?")
                    .bind(account).bind(id).bind(t.turns.len() as i64+1).fetch_all(&mut *db).await?;
                let existing = rows
                    .iter()
                    .map(|row| self.read_turn(account, id, row))
                    .collect::<Result<Vec<_>>>()?;
                new_turns = t
                    .turns
                    .strip_prefix(existing.as_slice())
                    .ok_or(Error::Conflict)?;
            }
        } else if head > 0 && op.turn.is_some() {
            sqlx::query("UPDATE companion_threads SET head=head+1,sync_revision=?,updated_at=? WHERE account_id=? AND id=?")
                .bind(rev).bind(now()).bind(account).bind(id).execute(&mut *db).await?;
        } else {
            return Err(Error::Invalid);
        }
        let mut last: Option<i64> = sqlx::query_scalar(
            "SELECT max(seq) FROM companion_turns WHERE account_id=? AND thread_id=?",
        )
        .bind(account)
        .bind(id)
        .fetch_one(&mut *db)
        .await?;
        for t in new_turns.iter().chain(&op.turn) {
            if t.turn_id.is_empty()
                || t.seq < 0
                || last.is_some_and(|seq| t.seq <= seq)
                || !(0.0..=1.0).contains(&t.evidence_fraction)
            {
                return Err(Error::Invalid);
            }
            let q = self
                .store
                .seal(&[account, id, &t.turn_id, "question"], &t.question)?;
            let a = self
                .store
                .seal(&[account, id, &t.turn_id, "answer"], &t.answer)?;
            use base64::{Engine, engine::general_purpose::STANDARD};
            let details = self.store.seal(
                &[account, id, &t.turn_id, "details"],
                &json!(t.details).to_string(),
            )?;
            sqlx::query("INSERT INTO companion_turns VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
                .bind(&t.turn_id)
                .bind(account)
                .bind(id)
                .bind(t.seq)
                .bind(&op.op_id)
                .bind(q)
                .bind(a)
                .bind(t.past_limit)
                .bind(&t.limit_label)
                .bind(t.evidence_fraction)
                .bind(STANDARD.encode(details))
                .bind(rev)
                .bind(t.created_at)
                .execute(&mut *db)
                .await
                .map_err(|err| {
                    if err
                        .as_database_error()
                        .is_some_and(|e| e.is_unique_violation())
                    {
                        Error::Conflict
                    } else {
                        Error::Storage
                    }
                })?;
            last = Some(t.seq);
        }
        Ok(head + 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn pages_turns_without_resending_an_acknowledged_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let db = sqlx::SqlitePool::connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(dir.path().join("auth.db"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
        sqlx::raw_sql(include_str!("../../readwan-auth/src/schema.sql"))
            .execute(&db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO accounts(id,display_name,role,auth_epoch,created_at) VALUES('a','reader','owner',1,0)").execute(&db).await.unwrap();
        db.close().await;
        let service = Companion::open(dir.path(), Default::default())
            .await
            .unwrap();
        let reader = Reader {
            id: "a".into(),
            epoch: 1,
            owner: true,
        };
        let turn = |n| json!({"turnId":format!("t{n}"),"seq":n,"answer":"A","question":"Q","evidenceFraction":0.5,"pastLimit":false,"citedPages":[],"createdAt":1,"citations":[{"sectionIndex":1,"offset":4}],"partial":true,"taskId":"ask","finishReason":"length"});
        let turns = (0..70).map(turn).collect::<Vec<_>>();
        let op = json!({"opId":"create","expectedHead":0,"thread":{"id":"b","editionId":"e","anchor":{"editionHash":"h","format":"epub"},"turns":turns}});
        service
            .apply(
                &reader,
                serde_json::from_value(json!({"ops":[op]})).unwrap(),
            )
            .await
            .unwrap();
        let page = service.state(&reader, 0).await.unwrap();
        assert_eq!(page["threads"][0]["turns"].as_array().unwrap().len(), 64);
        let rest = service
            .state_page(&reader, 0, page["cursor"].as_str())
            .await
            .unwrap();
        assert_eq!(rest["threads"][0]["turns"], json!(turns[64..]));
        assert!(rest["cursor"].is_null());
        let op = json!({"opId":"new","threadId":"b","expectedHead":1,"turn":turn(70)});
        service
            .apply(
                &reader,
                serde_json::from_value(json!({"ops":[op]})).unwrap(),
            )
            .await
            .unwrap();
        let delta = service.state(&reader, 1).await.unwrap();
        assert_eq!(delta["threads"][0]["turns"], json!([turn(70)]));
    }
}
