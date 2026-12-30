//! Book requests, handed to whatever the owner connected. Nothing here exists without a webhook
//! address: the routes are not even registered.
//!
//! A request and its outgoing message are saved in one transaction, then sent from the table. A
//! crash or an unreachable receiver delays a message and never loses it. A receiver may see one
//! twice and can tell by `X-Readwan-Delivery`.

use std::time::Duration;

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use bytes::Bytes;
use hmac::{Hmac, KeyInit, Mac};
use readwan_auth::{Person, Role};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use sqlx::SqliteConnection;
use tokio::sync::{Mutex, Notify};
use url::Url;

use crate::{
    App, StartError,
    db::{Db, now},
    epub::clean,
    error::{ApiError, Result, from_json},
    incoming::ScanHealth,
    library::{Format, hex},
};

const TIMEOUT: Duration = Duration::from_secs(10);
/// Minutes to wait after each failed attempt. After the last one the message is given up.
const RETRY_AFTER: [i64; 7] = [1, 5, 15, 60, 6 * 60, 12 * 60, 24 * 60];
const MAX_PENDING: i64 = 100;

pub struct Webhook {
    client: reqwest::Client,
    url: Url,
    secret: Option<String>,
    wake: Notify,
    sending: Mutex<Option<Receipt>>,
}

// If the receiver answered but SQLite failed, retry the receipt before sending
// anything else. A process crash still uses the stable delivery ID for deduplication.
struct Receipt {
    id: String,
    attempts: i64,
    next: Option<i64>,
    delivered_at: Option<i64>,
    error: Option<String>,
}

impl Receipt {
    async fn save(&self, db: &Db) -> sqlx::Result<()> {
        crate::check_database_dir(&db.read).await?;
        let mut write = db.begin().await?;
        sqlx::query(
            "UPDATE server_deliveries SET attempts = ?, next_attempt_at = ?, delivered_at = ?,
               last_error = ? WHERE id = ?",
        )
        .bind(self.attempts)
        .bind(self.next)
        .bind(self.delivered_at)
        .bind(&self.error)
        .bind(&self.id)
        .execute(&mut *write)
        .await?;
        write.commit().await
    }
}

impl Webhook {
    pub fn new(url: Url, secret: Option<String>) -> std::result::Result<Self, StartError> {
        let client = reqwest::Client::builder()
            .timeout(TIMEOUT)
            // A redirect would carry a signed message to an address the owner never chose.
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("Readwan/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self { client, url, secret, wake: Notify::new(), sending: Mutex::new(None) })
    }

    async fn post(&self, delivery: &str, payload: String) -> std::result::Result<(), String> {
        let mut request = self
            .client
            .post(self.url.clone())
            .header("content-type", "application/json")
            .header("x-readwan-delivery", delivery);
        if let Some(secret) = &self.secret {
            request = request.header("x-readwan-signature-256", signature(secret, payload.as_bytes()));
        }
        // The address may hold a token, so it stays out of the stored error.
        let response = request.body(payload).send().await.map_err(|e| e.without_url().to_string())?;
        if response.status().is_success() { Ok(()) } else { Err(format!("the receiver answered {}", response.status())) }
    }

    /// Send everything that is due. Returns how many messages arrived.
    pub async fn deliver_due(&self, db: &Db) -> sqlx::Result<usize> {
        let mut pending = self.sending.lock().await;
        let mut delivered = 0;
        if let Some(receipt) = pending.as_ref() {
            receipt.save(db).await?;
            delivered += usize::from(receipt.delivered_at.is_some());
            *pending = None;
        }
        let due: Vec<(String, String, i64)> = sqlx::query_as(
            "SELECT id, payload, attempts FROM server_deliveries WHERE next_attempt_at <= ? ORDER BY created_at, id",
        )
        .bind(now())
        .fetch_all(&db.read)
        .await?;
        for (id, payload, attempts) in due {
            let outcome = self.post(&id, payload).await;
            delivered += outcome.is_ok() as usize;
            let time = now();
            let next = RETRY_AFTER
                .get(attempts as usize)
                .filter(|_| outcome.is_err())
                .map(|minutes| time + minutes * 60_000);
            if let Err(error) = &outcome {
                tracing::warn!(delivery = id, %error, retrying = next.is_some(), "a request was not delivered");
            }
            let receipt = pending.insert(Receipt {
                id,
                attempts: attempts + 1,
                next,
                delivered_at: outcome.is_ok().then_some(time),
                error: outcome.err(),
            });
            receipt.save(db).await?;
            *pending = None;
        }
        Ok(delivered)
    }

    pub async fn run(&self, db: &Db, health: &ScanHealth) {
        loop {
            // HTTP failures are saved as retries. Only local errors escape deliver_due.
            let result = self.deliver_due(db).await;
            health.tick(result.is_ok());
            let interval = if let Err(error) = result {
                tracing::error!(%error, "could not read or save outgoing requests");
                Duration::from_secs(5)
            } else {
                Duration::from_secs(30)
            };
            let _ = tokio::time::timeout(interval, self.wake.notified()).await;
        }
    }
}

fn signature(secret: &str, payload: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC takes a key of any length");
    mac.update(payload);
    format!("sha256={}", hex(&mac.finalize().into_bytes()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(rename_all = "lowercase")]
pub enum Status {
    Pending,
    Approved,
    Declined,
    Fulfilled,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct BookRequest {
    id: String,
    #[serde(skip)]
    account_id: String,
    requested_by: String,
    title: String,
    creator: Option<String>,
    format: Option<Format>,
    note: Option<String>,
    status: Status,
    created_at: i64,
    updated_at: i64,
}

#[derive(Deserialize)]
struct NewRequest {
    title: String,
    creator: Option<String>,
    format: Option<Format>,
    note: Option<String>,
}

#[derive(Deserialize)]
struct Change {
    status: Status,
}

fn manages(person: &Person) -> bool {
    matches!(person.0.role, Role::Owner | Role::Admin)
}

/// People see their own requests. Owners and admins see everyone's.
pub async fn list(State(app): State<App>, person: Person) -> Result<Json<Value>> {
    let requests: Vec<BookRequest> =
        sqlx::query_as("SELECT * FROM server_requests WHERE ?1 IS NULL OR account_id = ?1 ORDER BY created_at DESC, id")
            .bind((!manages(&person)).then_some(&person.0.account_id))
            .fetch_all(&app.library.db.read)
            .await?;
    Ok(Json(json!({ "requests": requests })))
}

pub async fn create(State(app): State<App>, person: Person, body: Bytes) -> Result<(StatusCode, Json<BookRequest>)> {
    let NewRequest { title, creator, format, note } = from_json(&body)?;
    let time = now();
    let request = BookRequest {
        id: uuid::Uuid::now_v7().to_string(),
        account_id: person.0.account_id,
        requested_by: person.0.display_name,
        title: clean(&title).ok_or(ApiError::bad("Say which book you would like."))?,
        creator: creator.as_deref().and_then(clean),
        format,
        note: note.as_deref().and_then(clean),
        status: Status::Pending,
        created_at: time,
        updated_at: time,
    };
    let mut write = app.library.db.begin().await?;
    let pending: i64 =
        sqlx::query_scalar("SELECT count(*) FROM server_requests WHERE account_id = ? AND status = 'pending'")
            .bind(&request.account_id)
            .fetch_one(&mut *write)
            .await?;
    if pending >= MAX_PENDING {
        return Err(ApiError::Refused(StatusCode::CONFLICT, "You have too many open requests."));
    }
    sqlx::query(
        "INSERT INTO server_requests (id, account_id, requested_by, title, creator, format, note, status, created_at,
           updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&request.id)
    .bind(&request.account_id)
    .bind(&request.requested_by)
    .bind(&request.title)
    .bind(&request.creator)
    .bind(request.format)
    .bind(&request.note)
    .bind(request.status)
    .bind(time)
    .bind(time)
    .execute(&mut *write)
    .await?;
    queue(&app, &mut write, "request.created", &request).await?;
    write.commit().await?;
    app.wake_webhook();
    app.tell_managers(&request.id, &request.account_id, &request.requested_by, &request.title);
    Ok((StatusCode::CREATED, Json(request)))
}

pub async fn update(
    State(app): State<App>,
    person: Person,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Json<BookRequest>> {
    if !manages(&person) {
        return Err(ApiError::FORBIDDEN);
    }
    let Change { status } = from_json(&body)?;
    let mut write = app.library.db.begin().await?;
    let mut request: BookRequest = sqlx::query_as("SELECT * FROM server_requests WHERE id = ?")
        .bind(id)
        .fetch_optional(&mut *write)
        .await?
        .ok_or(ApiError::NOT_FOUND)?;
    if request.status != status {
        (request.status, request.updated_at) = (status, now());
        sqlx::query("UPDATE server_requests SET status = ?, updated_at = ? WHERE id = ?")
            .bind(status)
            .bind(request.updated_at)
            .bind(&request.id)
            .execute(&mut *write)
            .await?;
        queue(&app, &mut write, "request.updated", &request).await?;
        write.commit().await?;
        app.wake_webhook();
        if status == Status::Fulfilled && request.account_id != person.0.account_id {
            app.tell_requester(&request.id, &request.account_id, &request.title);
        }
    }
    Ok(Json(request))
}

async fn queue(app: &App, db: &mut SqliteConnection, event: &str, request: &BookRequest) -> Result<()> {
    let id = uuid::Uuid::now_v7().to_string();
    let payload = json!({
        "event": event,
        "deliveryId": id,
        "instanceName": app.capabilities.instance_name,
        "request": request,
    });
    let time = now();
    sqlx::query(
        "INSERT INTO server_deliveries (id, request_id, payload, created_at, next_attempt_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(&request.id)
    .bind(payload.to_string())
    .bind(time)
    .bind(time)
    .execute(db)
    .await?;
    Ok(())
}

impl App {
    fn wake_webhook(&self) {
        if let Some(webhook) = &self.webhook {
            webhook.wake.notify_one();
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn signs_like_rfc_4231() {
        // Test case 2.
        assert_eq!(
            super::signature("Jefe", b"what do ya want for nothing?"),
            "sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }
}
