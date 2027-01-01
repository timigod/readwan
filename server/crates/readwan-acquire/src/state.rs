//! Requests, from the moment someone asks to the moment they can read.
//!
//! The rules are in [`crate::rules::transitions`]. This file makes them hold while many people
//! and workers act at once and when the power goes out: each change is one transaction that
//! reads, checks and writes under SQLite's write lock.

use sqlx::SqliteConnection;

use crate::{
    db::{Edition, Store, editions_of, new_id, span_of, work_by_id},
    error::{Error, Result},
    rules::{
        containment::{Span, satisfied},
        transitions::{after_restart, allowed, is_in_flight},
    },
    types::{EditionKind, State, UnitKind},
};

/// How many requests a friend may have waiting or unread. Owners have no limit.
pub const FRIEND_CAP: u32 = 5;

#[derive(Debug, Clone, PartialEq)]
pub struct Intent {
    pub automatic: bool,
    pub language: Option<String>,
    pub replaces: Option<String>,
    pub selected_candidate: Option<String>,
    pub id: String,
    pub work_id: String,
    pub account_id: String,
    pub follow_id: Option<String>,
    pub span: Span,
    pub state: State,
    /// Goes up with every move. A move must name the one it saw.
    pub generation: i64,
    pub interruptions: i64,
    /// Why it stands where it does, for the owner. Readers get [`crate::rules::stages::label`].
    pub note: Option<String>,
    pub reading_started_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(sqlx::FromRow)]
struct IntentRow {
    automatic: bool,
    language: Option<String>,
    replaces: Option<String>,
    selected_candidate: Option<String>,
    id: String,
    work_id: String,
    account_id: String,
    follow_id: Option<String>,
    unit_kind: UnitKind,
    number_start: f64,
    number_end: f64,
    state: State,
    generation: i64,
    interruptions: i64,
    note: Option<String>,
    reading_started_at: Option<i64>,
    created_at: i64,
    updated_at: i64,
}

impl TryFrom<IntentRow> for Intent {
    type Error = Error;

    fn try_from(row: IntentRow) -> Result<Self> {
        Ok(Self {
            automatic: row.automatic,
            language: row.language,
            replaces: row.replaces,
            selected_candidate: row.selected_candidate,
            span: span_of(row.unit_kind, row.number_start, row.number_end)?,
            id: row.id,
            work_id: row.work_id,
            account_id: row.account_id,
            follow_id: row.follow_id,
            state: row.state,
            generation: row.generation,
            interruptions: row.interruptions,
            note: row.note,
            reading_started_at: row.reading_started_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
        })
    }
}

/// One try at an intent.
#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct Job {
    pub id: String,
    pub intent_id: String,
    pub attempt: i64,
    pub release_name: Option<String>,
    pub transfer_ref: Option<String>,
    /// The state it ended in. `None` while it runs.
    pub outcome: Option<State>,
    pub note: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct NewIntent<'a> {
    pub work_id: &'a str,
    pub account_id: &'a str,
    /// The follow that asked, when a person did not.
    pub follow_id: Option<&'a str>,
    pub span: Span,
    /// Owners and trusted friends need nobody's yes.
    pub approved: bool,
    /// How many requests the account may have open: [`FRIEND_CAP`], or `None` for no limit.
    pub cap: Option<u32>,
}

/// What came of asking.
#[derive(Debug, Clone, PartialEq)]
pub enum Admission {
    Created(Intent),
    /// The library has it, on its own or as part of something larger.
    AlreadyOwned,
    /// It is on its way already, for this person or another.
    AlreadyActive(Intent),
    CapReached {
        cap: u32,
    },
}

/// A move, with what is worth remembering about it.
#[derive(Debug, Clone)]
pub struct Move<'a> {
    pub to: State,
    pub note: Option<&'a str>,
    pub release_name: Option<&'a str>,
    pub transfer_ref: Option<&'a str>,
}

impl<'a> Move<'a> {
    pub fn to(to: State) -> Self {
        Self {
            to,
            note: None,
            release_name: None,
            transfer_ref: None,
        }
    }

    pub fn because(mut self, note: &'a str) -> Self {
        self.note = Some(note);
        self
    }

    /// The copy that was chosen.
    pub fn release(mut self, name: &'a str) -> Self {
        self.release_name = Some(name);
        self
    }

    /// How the transfer client calls it.
    pub fn transfer(mut self, reference: &'a str) -> Self {
        self.transfer_ref = Some(reference);
        self
    }
}

/// What a restart found and did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Recovery {
    /// Interrupted requests that will carry on.
    pub resumed: usize,
    /// Requests interrupted too often, which a person has to look at.
    pub set_aside: usize,
}

impl Store {
    /// Server-side commits such as library publication also change the visible phase.
    pub fn notify_phase_change(&self) {
        self.phases.send_replace(());
    }

    pub fn phase_changes(&self) -> tokio::sync::watch::Receiver<()> {
        self.phases.subscribe()
    }

    /// Ask for a unit. Everything is checked and written in one transaction, so any number of
    /// simultaneous requests stay under the cap and make one intent between them.
    pub async fn request(&self, new: &NewIntent<'_>) -> Result<Admission> {
        self.request_in_language(new, None).await
    }
    pub async fn request_in_language(
        &self,
        new: &NewIntent<'_>,
        language: Option<&str>,
    ) -> Result<Admission> {
        self.request_track(new, language, new.follow_id.is_some())
            .await
    }
    pub async fn request_track(
        &self,
        new: &NewIntent<'_>,
        language: Option<&str>,
        automatic: bool,
    ) -> Result<Admission> {
        let mut tx = self.begin().await?;
        let admission = self.request_in(&mut tx, new, language, automatic).await?;
        tx.commit().await?;
        if matches!(admission, Admission::Created(_)) {
            self.notify_phase_change();
        }
        Ok(admission)
    }

    /// Share the admission checks with an atomic group of requests.
    pub async fn request_in(
        &self,
        tx: &mut SqliteConnection,
        new: &NewIntent<'_>,
        language: Option<&str>,
        automatic: bool,
    ) -> Result<Admission> {
        let now = self.now();
        let work = work_by_id(tx, new.work_id)
            .await?
            .ok_or(Error::NotFound("work"))?;
        if automatic && sqlx::query_scalar::<_,bool>(
            "SELECT EXISTS(SELECT 1 FROM canonical_members JOIN canonical_conflicts USING(work_key) WHERE work_id=?)"
        ).bind(new.work_id).fetch_one(&mut *tx).await? {
            return Err(Error::NotFound("unambiguous work"));
        }
        let mut editions = editions_of(tx, new.work_id).await?;
        let lang: Option<String> = if let Some(f) = new.follow_id {
            let suppressed: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM removal_suppression
                 WHERE work_id=? AND unit_kind=? AND lo<=? AND hi>=?)",
            )
            .bind(new.work_id)
            .bind(new.span.kind())
            .bind(new.span.end())
            .bind(new.span.start())
            .fetch_one(&mut *tx)
            .await?;
            if suppressed {
                return Ok(Admission::AlreadyOwned);
            }
            sqlx::query_scalar("SELECT language FROM follows WHERE id=? AND work_id=?")
                .bind(f)
                .bind(new.work_id)
                .fetch_optional(&mut *tx)
                .await?
                .flatten()
        } else {
            language.map(str::to_owned)
        };
        editions.retain(|e| lang.is_none() || e.language.is_none() || e.language == lang);
        if satisfied(&new.span, &held_spans(&editions, work.binding)) {
            return Ok(Admission::AlreadyOwned);
        }
        // One on its way that contains this one will bring it.
        let active = active_intents(tx, new.work_id).await?;
        if let Some(intent) = active.into_iter().find(|intent| {
            (lang.is_none() || intent.language == lang) && satisfied(&new.span, &[intent.span])
        }) {
            return Ok(Admission::AlreadyActive(intent));
        }
        if let Some(cap) = new.cap {
            // Asked for and not cancelled, until they start to read it.
            let open: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM acquisition_intents
                 WHERE account_id = ? AND state != 'cancelled' AND reading_started_at IS NULL",
            )
            .bind(new.account_id)
            .fetch_one(&mut *tx)
            .await?;
            if open >= i64::from(cap) {
                return Ok(Admission::CapReached { cap });
            }
        }
        let id = new_id();
        sqlx::query(
            "INSERT INTO acquisition_intents (id, work_id, account_id, follow_id, unit_kind, number_start, number_end,
               state, created_at, updated_at,language,automatic) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?)",
        )
        .bind(&id)
        .bind(new.work_id)
        .bind(new.account_id)
        .bind(new.follow_id)
        .bind(new.span.kind())
        .bind(new.span.start())
        .bind(new.span.end())
        .bind(if new.approved { State::Approved } else { State::Requested })
        .bind(now)
        .bind(now).bind(lang).bind(automatic)
        .execute(&mut *tx)
        .await?;
        // Only admitted requests advance New only. A full account can retry the same release.
        if let Some(follow) = new.follow_id {
            sqlx::query(
                "UPDATE follows SET began_after = ?1 WHERE id = ?2 AND policy = 'ongoing_only'
                 AND (began_after IS NULL OR began_after < ?1)
                 AND work_id = ?3 AND coalesce(unit_kind,?4)=?5",
            )
            .bind(new.span.end())
            .bind(follow)
            .bind(new.work_id)
            .bind(work.series_unit(editions.iter().map(|e| e.holds.span.kind())))
            .bind(new.span.kind())
            .execute(&mut *tx)
            .await?;
        }
        let intent = intent_by_id(tx, &id).await?;
        Ok(Admission::Created(intent))
    }

    /// Move a request on. `generation` is the one the caller last saw: if anything happened since,
    /// this fails with [`Error::Stale`] and changes nothing.
    pub async fn transition(
        &self,
        intent_id: &str,
        generation: i64,
        step: &Move<'_>,
    ) -> Result<Intent> {
        let mut tx = self.begin().await?;
        let intent = self
            .transition_in(&mut tx, intent_id, generation, step)
            .await?;
        tx.commit().await?;
        self.notify_phase_change();
        Ok(intent)
    }

    pub async fn transition_in(
        &self,
        tx: &mut SqliteConnection,
        intent_id: &str,
        generation: i64,
        step: &Move<'_>,
    ) -> Result<Intent> {
        let now = self.now();
        let intent = intent_by_id(tx, intent_id).await?;
        if intent.generation != generation {
            return Err(Error::Stale {
                state: intent.state,
                generation: intent.generation,
            });
        }
        if !allowed(intent.state, step.to) {
            return Err(Error::Illegal {
                from: intent.state,
                to: step.to,
            });
        }
        // Going on from rest is a new start, and earlier interruptions no longer count.
        let working = intent.state == State::Approved || is_in_flight(intent.state);
        let interruptions = if working { intent.interruptions } else { 0 };
        set_state(tx, &intent, step.to, interruptions, step.note, now).await?;
        if step.to == State::Searching {
            sqlx::query(
                "INSERT INTO acquisition_jobs (id, intent_id, attempt, started_at)
                 SELECT ?, ?, count(*) + 1, ? FROM acquisition_jobs WHERE intent_id = ?",
            )
            .bind(new_id())
            .bind(intent_id)
            .bind(now)
            .bind(intent_id)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "UPDATE acquisition_jobs SET release_name = ifnull(?, release_name), transfer_ref = ifnull(?, transfer_ref)
             WHERE intent_id = ? AND finished_at IS NULL",
        )
        .bind(step.release_name)
        .bind(step.transfer_ref)
        .bind(intent_id)
        .execute(&mut *tx)
        .await?;
        if !is_in_flight(step.to) {
            close_job(tx, intent_id, step.to, step.note, now).await?;
        }
        let intent = intent_by_id(tx, intent_id).await?;
        Ok(intent)
    }

    /// Put right what the last run left half done. Call it once at start, before any worker.
    /// Every request it touches gets a new generation, so nothing left over from before can
    /// still act on it.
    pub async fn recover_inflight_jobs(&self) -> Result<Recovery> {
        self.recover_abandoned(None).await
    }

    pub async fn recover_abandoned(&self, target: Option<(&str, i64)>) -> Result<Recovery> {
        let now = self.now();
        let mut tx = self.begin().await?;
        let rows: Vec<IntentRow> = sqlx::query_as(
            "SELECT * FROM acquisition_intents WHERE state IN ('searching','verifying') AND (?1 IS NULL OR (id=?1 AND generation=?2))",
        )
        .bind(target.map(|t|t.0)).bind(target.map(|t|t.1))
        .fetch_all(&mut *tx)
        .await?;
        let mut recovery = Recovery::default();
        for row in rows {
            let intent = Intent::try_from(row)?;
            let interruptions = intent.interruptions + 1;
            let Some(to) = after_restart(intent.state, interruptions) else {
                continue;
            };
            let note = "The server stopped while working on this.";
            set_state(&mut tx, &intent, to, interruptions, Some(note), now).await?;
            if !is_in_flight(to) {
                close_job(&mut tx, &intent.id, to, Some(note), now).await?;
            }
            if to == State::NeedsManual {
                recovery.set_aside += 1;
            } else {
                recovery.resumed += 1;
            }
        }
        tx.commit().await?;
        Ok(recovery)
    }

    /// Someone opened a unit. Requests of theirs that brought it stop counting against their cap.
    pub async fn note_reading(
        &self,
        account_id: &str,
        work_id: &str,
        kind: UnitKind,
        number: f64,
    ) -> Result<u64> {
        let changed = sqlx::query(
            "UPDATE acquisition_intents SET reading_started_at = ?
             WHERE account_id = ? AND work_id = ? AND unit_kind = ? AND ? BETWEEN number_start AND number_end
               AND state = 'imported' AND reading_started_at IS NULL",
        )
        .bind(self.now())
        .bind(account_id)
        .bind(work_id)
        .bind(kind)
        .bind(number)
        .execute(&self.pool)
        .await?;
        Ok(changed.rows_affected())
    }

    pub async fn intent(&self, id: &str) -> Result<Intent> {
        intent_by_id(&mut *self.pool.acquire().await?, id).await
    }

    /// The oldest requests in one state, for a worker to take up.
    pub async fn intents_in(&self, state: State, limit: u32) -> Result<Vec<Intent>> {
        let rows: Vec<IntentRow> = sqlx::query_as(
            "SELECT * FROM acquisition_intents WHERE state = ? ORDER BY created_at, id LIMIT ?",
        )
        .bind(state)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter().map(Intent::try_from).collect()
    }

    /// Everything one person asked for, newest first.
    pub async fn intents_of(&self, account_id: &str) -> Result<Vec<Intent>> {
        let rows: Vec<IntentRow> =
            sqlx::query_as("SELECT * FROM acquisition_intents WHERE account_id = ? ORDER BY created_at DESC, id DESC")
                .bind(account_id)
                .fetch_all(&self.pool)
                .await?;
        rows.into_iter().map(Intent::try_from).collect()
    }

    /// Every try at a request, first to last.
    pub async fn jobs_of(&self, intent_id: &str) -> Result<Vec<Job>> {
        Ok(
            sqlx::query_as("SELECT * FROM acquisition_jobs WHERE intent_id = ? ORDER BY attempt")
                .bind(intent_id)
                .fetch_all(&self.pool)
                .await?,
        )
    }

    /// What the library has of a work, for the planner.
    pub async fn held(&self, work_id: &str) -> Result<Vec<Span>> {
        self.held_in_language(work_id, None).await
    }

    pub async fn held_in_language(
        &self,
        work_id: &str,
        language: Option<&str>,
    ) -> Result<Vec<Span>> {
        let binding = self.work(work_id).await?.and_then(|work| work.binding);
        let mut rows = self.editions(work_id).await?;
        rows.retain(|e| {
            language.is_none() || e.language.is_none() || e.language.as_deref() == language
        });
        Ok(held_spans(&rows, binding))
    }

    /// What is on its way for a work, for the planner.
    pub async fn on_the_way(&self, work_id: &str) -> Result<Vec<Span>> {
        self.active_in_language(work_id, None).await
    }
    pub async fn active_in_language(
        &self,
        work_id: &str,
        language: Option<&str>,
    ) -> Result<Vec<Span>> {
        let intents = active_intents(&mut *self.pool.acquire().await?, work_id).await?;
        Ok(intents
            .into_iter()
            .filter(|i| language.is_none() || i.language.as_deref() == language)
            .map(|intent| intent.span)
            .collect())
    }
}

fn held_spans(editions: &[Edition], binding: Option<EditionKind>) -> Vec<Span> {
    let owned = editions.iter().filter(|edition| {
        edition.owned_library_edition_id.is_some() && edition.matches_binding(binding)
    });
    owned.flat_map(|edition| edition.holds.spans()).collect()
}

async fn active_intents(db: &mut SqliteConnection, work_id: &str) -> Result<Vec<Intent>> {
    let rows: Vec<IntentRow> = sqlx::query_as(
        "SELECT * FROM acquisition_intents WHERE work_id = ? AND (state NOT IN ('imported','cancelled') OR id IN (SELECT intent_id FROM pending_publications)) ORDER BY created_at, id",
    )
    .bind(work_id)
    .fetch_all(db)
    .await?;
    rows.into_iter().map(Intent::try_from).collect()
}

async fn intent_by_id(db: &mut SqliteConnection, id: &str) -> Result<Intent> {
    let row: Option<IntentRow> = sqlx::query_as("SELECT * FROM acquisition_intents WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await?;
    row.ok_or(Error::NotFound("request"))?.try_into()
}

async fn set_state(
    db: &mut SqliteConnection,
    intent: &Intent,
    to: State,
    interruptions: i64,
    note: Option<&str>,
    now: i64,
) -> Result<()> {
    sqlx::query(
        "UPDATE acquisition_intents SET state = ?, generation = generation + 1, interruptions = ?, note = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(to)
    .bind(interruptions)
    .bind(note)
    .bind(now)
    .bind(&intent.id)
    .execute(db)
    .await?;
    Ok(())
}

async fn close_job(
    db: &mut SqliteConnection,
    intent_id: &str,
    outcome: State,
    note: Option<&str>,
    now: i64,
) -> Result<()> {
    sqlx::query("UPDATE acquisition_jobs SET outcome = ?, note = ?, finished_at = ? WHERE intent_id = ? AND finished_at IS NULL")
        .bind(outcome)
        .bind(note)
        .bind(now)
        .bind(intent_id)
        .execute(db)
        .await?;
    Ok(())
}
