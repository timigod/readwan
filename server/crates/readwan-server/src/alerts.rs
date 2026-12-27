//! Alerts on people's devices: new books for everyone who wants library news, and book requests
//! for the people they concern.
//!
//! They are sent from tasks of their own. An import or a request never waits for a push service,
//! and never fails because of one.

use std::{future::Future, pin::Pin};

use axum::http::Request;
use readwan_auth::{Auth, PushAudience, PushMessage, PushTransport};

use crate::App;

type Answer = Result<u16, Box<dyn std::error::Error + Send + Sync>>;

/// Any [`PushTransport`], so the server can hold whichever one it was given.
trait AnyTransport: Send + Sync {
    fn deliver(&self, request: Request<Vec<u8>>) -> Pin<Box<dyn Future<Output = Answer> + Send + '_>>;
}

impl<T: PushTransport + Send> AnyTransport for T {
    fn deliver(&self, request: Request<Vec<u8>>) -> Pin<Box<dyn Future<Output = Answer> + Send + '_>> {
        Box::pin(self.send(request))
    }
}

struct Transport(Box<dyn AnyTransport>);

impl PushTransport for Transport {
    async fn send(&self, request: Request<Vec<u8>>) -> Answer {
        self.0.deliver(request).await
    }
}

pub struct Alerts {
    auth: Auth,
    transport: Transport,
}

impl Alerts {
    pub fn new(auth: Auth, transport: impl PushTransport + Send + 'static) -> Self {
        Self { auth, transport: Transport(Box::new(transport)) }
    }

    async fn send(&self, audience: PushAudience<'_>, message: &PushMessage) {
        match self.auth.push(&self.transport, audience, message).await {
            Ok(report) => tracing::debug!(?report, "alerts sent"),
            Err(error) => tracing::warn!(%error, "could not send alerts"),
        }
    }
}

impl App {
    /// Tell everyone who wants library news what just arrived: one alert, however many books.
    pub(crate) fn tell_about_books(&self, editions: Vec<String>) {
        if self.alerts.is_none() || editions.is_empty() {
            return;
        }
        let app = self.clone();
        tokio::spawn(async move {
            let Some(alerts) = &app.alerts else { return };
            match app.library.titles(&editions).await {
                Ok(titles) if titles.is_empty() => {}
                Ok(titles) => alerts.send(PushAudience::Everyone, &arrived(&titles)).await,
                Err(error) => tracing::warn!(%error, "could not read what was imported"),
            }
        });
    }

    /// Tell whoever decides about requests, except the person asking.
    pub(crate) fn tell_managers(&self, request: &str, asked_by: &str, name: &str, title: &str) {
        let (app, message, asked_by) = (self.clone(), asked(request, name, title), asked_by.to_owned());
        tokio::spawn(async move {
            let Some(alerts) = &app.alerts else { return };
            match alerts.auth.managers().await {
                Ok(managers) => {
                    for id in managers.iter().filter(|id| **id != asked_by) {
                        alerts.send(PushAudience::Account(id), &message).await;
                    }
                }
                Err(error) => tracing::warn!(%error, "could not read who manages requests"),
            }
        });
    }

    pub(crate) fn tell_ready(&self, request: &str, account: String, title: &str) {
        let alert = message(format!("{} is ready to read", short(title)), String::new(), format!("request-{request}"));
        self.send_to_reader(account, alert);
    }

    /// Tell the person who asked for a book that it is here.
    pub(crate) fn tell_requester(&self, request: &str, asked_by: &str, title: &str) {
        self.send_to_reader(asked_by.to_owned(), ready(request, title));
    }

    fn send_to_reader(&self, account: String, message: PushMessage) {
        let app = self.clone();
        tokio::spawn(async move {
            if let Some(alerts) = &app.alerts {
                alerts.send(PushAudience::Account(&account), &message).await;
            }
        });
    }
}

/// A push message holds about 3,000 bytes and a lock screen far less.
fn short(text: &str) -> String {
    const LONGEST: usize = 80;
    if text.chars().count() <= LONGEST {
        return text.to_owned();
    }
    let start: String = text.chars().take(LONGEST - 1).collect();
    format!("{}…", start.trim_end())
}

fn message(title: String, body: String, tag: String) -> PushMessage {
    PushMessage { title, body, url: "/".to_owned(), tag }
}

fn arrived(titles: &[String]) -> PushMessage {
    const NAMED: usize = 3;
    let heading = match titles.len() {
        1 => "New in the library".to_owned(),
        count => format!("{count} new books in the library"),
    };
    let mut body = titles.iter().take(NAMED).map(|title| short(title)).collect::<Vec<_>>().join(", ");
    if titles.len() > NAMED {
        body += &format!(" and {} more", titles.len() - NAMED);
    }
    message(heading, body, "library".to_owned())
}

fn asked(request: &str, name: &str, title: &str) -> PushMessage {
    message(format!("{} asked for a book", short(name)), short(title), format!("request-{request}"))
}

fn ready(request: &str, title: &str) -> PushMessage {
    message("A book you asked for is ready".to_owned(), short(title), format!("request-{request}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arrival(count: usize, title: &str) -> (String, String) {
        let PushMessage { title, body, .. } = arrived(&vec![title.to_owned(); count]);
        (title, body)
    }

    #[test]
    fn one_alert_covers_any_number_of_books() {
        let say = |title: &str, body: &str| (title.to_owned(), body.to_owned());
        assert_eq!(arrival(1, "A"), say("New in the library", "A"));
        assert_eq!(arrival(3, "A"), say("3 new books in the library", "A, A, A"));
        assert_eq!(arrival(4, "A"), say("4 new books in the library", "A, A, A and 1 more"));
    }

    #[test]
    fn long_titles_still_fit_in_a_message() {
        assert_eq!(short(&"a".repeat(80)), "a".repeat(80));
        assert_eq!(short(&"a".repeat(81)), format!("{}…", "a".repeat(79)));
        // Four bytes each, and quotes that JSON doubles.
        for title in ["🐋".repeat(500), "\"".repeat(500)] {
            for message in [arrived(&vec![title.clone(); 5000]), asked("id", &title, &title), ready("id", &title)] {
                assert!(serde_json::to_vec(&message).unwrap().len() < 1_500);
            }
        }
    }
}
