//! Eight simulated readers against a running server while it scans the whole library.

use std::{
    path::Path,
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    time::{Duration, Instant},
};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{Method, Request, client::conn::http1::SendRequest};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use tokio::{net::TcpStream, time::sleep};

use crate::{library::Expected, library::WARM, monotonic_ns, rng::Rng, server::{EditionRow, ScanTotals, Status}};

const READERS: usize = 8;
/// Pause after each round of two pages and one progress write. A person turns a page every few
/// seconds; this is far busier, to collect enough samples.
const THINK: Duration = Duration::from_millis(40);
const REVOCATION_ROUNDS: usize = 20;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadReport {
    pub label: String,
    pub server_cpus: usize,
    pub sqlite_version: String,
    pub stored: Latency,
    pub deflated: Latency,
    pub progress: Latency,
    pub peak_rss_mib: f64,
    pub wake_delay_p95_ms: f64,
    pub scan: ScanTotals,
    pub scan_finished: bool,
    /// Only for runs that let the scan finish.
    pub integrity: Option<Integrity>,
    pub revocation: Revocation,
    pub device_limit_violations: usize,
}

/// What importing the same library again does.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Integrity {
    pub rescan_unchanged: ScanTotals,
    pub rescan_other_path: ScanTotals,
    pub editions: usize,
    pub duplicate_editions: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Latency {
    pub samples: usize,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub max_ms: f64,
}

impl Latency {
    fn of(mut ms: Vec<f64>) -> Self {
        assert!(ms.len() >= 200, "only {} samples: the scan ended too soon to measure anything", ms.len());
        ms.sort_by(f64::total_cmp);
        let at = |q: f64| ms[((ms.len() as f64 * q).ceil() as usize).clamp(1, ms.len()) - 1];
        Self { samples: ms.len(), p50_ms: at(0.5), p95_ms: at(0.95), p99_ms: at(0.99), max_ms: at(1.0) }
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Revocation {
    pub rounds: usize,
    pub allowed_before: usize,
    pub refused_after: usize,
    /// Successful answers to requests that started after the revocation had committed.
    pub unauthorized_after: usize,
}

struct Client {
    http: SendRequest<Full<Bytes>>,
    token: String,
}

struct Answer {
    status: u16,
    /// Request sent to first body byte, or to the headers when there is no body.
    first_byte: Duration,
    body: Vec<u8>,
}

impl Client {
    async fn connect(port: u16, token: &str) -> Self {
        let stream = TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
        stream.set_nodelay(true).expect("set nodelay");
        let (http, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.expect("handshake");
        tokio::spawn(connection);
        Self { http, token: token.to_owned() }
    }

    async fn send(&mut self, method: Method, path: &str, body: String) -> Answer {
        self.http.ready().await.expect("connection stays open");
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("host", "localhost")
            .header("authorization", format!("Bearer {}", self.token))
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from(body)))
            .expect("valid request");
        let started = Instant::now();
        let mut response = self.http.send_request(request).await.expect("response");
        let mut first_byte = None;
        let mut bytes = Vec::new();
        while let Some(frame) = response.body_mut().frame().await {
            // An error here is a page that broke off part-way.
            let data = frame.expect("complete body").into_data().unwrap_or_default();
            first_byte.get_or_insert_with(|| started.elapsed());
            bytes.extend_from_slice(&data);
        }
        Answer {
            status: response.status().as_u16(),
            first_byte: first_byte.unwrap_or_else(|| started.elapsed()),
            body: bytes,
        }
    }

    async fn get(&mut self, path: &str) -> Answer {
        self.send(Method::GET, path, String::new()).await
    }

    async fn bench(&mut self, method: Method, path: &str, body: String) -> String {
        let answer = self.send(method, path, body).await;
        assert!((200..300).contains(&answer.status), "{path} gave {}", answer.status);
        String::from_utf8(answer.body).expect("text answer")
    }

    async fn status(&mut self) -> Status {
        serde_json::from_str(&self.bench(Method::GET, "/bench/status", String::new()).await).expect("status")
    }

    async fn scan(&mut self, folder: &str, limit: Option<usize>) {
        let body = serde_json::json!({ "folder": folder, "limit": limit }).to_string();
        self.bench(Method::POST, "/bench/scan", body).await;
    }

    async fn scan_to_end(&mut self, folder: &str, limit: Option<usize>) -> Status {
        self.scan(folder, limit).await;
        loop {
            sleep(Duration::from_millis(50)).await;
            let status = self.status().await;
            if !status.scanning {
                return status;
            }
        }
    }

    async fn new_account(&mut self, devices: u32) -> String {
        self.bench(Method::POST, &format!("/bench/accounts/{devices}"), String::new()).await
    }
}

fn progress_body(page: u32) -> String {
    serde_json::json!({ "epoch": 0, "resume_page": page, "furthest_page": page }).to_string()
}

/// Measure for `window`, or until the whole library is scanned when it is `None`.
pub fn run(label: &str, port_file: &Path, expected: &Expected, window: Option<Duration>) -> LoadReport {
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().expect("runtime");
    runtime.block_on(async {
        let port = wait_for_port(port_file).await;
        let mut control = Client::connect(port, "").await;
        let warm = control.scan_to_end("library", Some(WARM)).await;
        assert_eq!(warm.editions, WARM, "{:?}", warm.totals);
        let editions: Vec<EditionRow> =
            serde_json::from_str(&control.bench(Method::GET, "/bench/editions", String::new()).await).expect("editions");
        let editions = Arc::new(editions);

        let mut readers = Vec::new();
        for i in 0..READERS {
            let account = control.new_account(5).await;
            let token = control.bench(Method::POST, &format!("/bench/devices/{account}"), String::new()).await;
            readers.push((i, Client::connect(port, &token).await));
        }
        // Read everything once, so the measured reads come from a warm file cache.
        for e in editions.iter() {
            for p in 0..e.pages {
                let answer = readers[0].1.get(&format!("/editions/{}/pages/{p}", e.id)).await;
                assert_eq!(answer.status, 200);
            }
        }

        let scanning = Arc::new(AtomicBool::new(true));
        control.scan("library", None).await;
        let started = Instant::now();
        let tasks: Vec<_> = readers
            .into_iter()
            .map(|(i, client)| tokio::spawn(read_until_done(i, client, editions.clone(), scanning.clone())))
            .collect();
        let security = tokio::spawn(check_access(port, editions[0].id));
        let finished = loop {
            sleep(Duration::from_millis(100)).await;
            let status = control.status().await;
            if !status.scanning || window.is_some_and(|w| started.elapsed() >= w) {
                scanning.store(false, Ordering::SeqCst);
                break status;
            }
        };
        let mut samples: [Vec<f64>; 3] = Default::default();
        for task in tasks {
            for (all, one) in samples.iter_mut().zip(task.await.expect("reader finished")) {
                all.extend(one);
            }
        }
        let [stored, deflated, progress] = samples.map(Latency::of);
        let (revocation, device_limit_violations) = security.await.expect("access checks finished");

        let integrity = if finished.scanning {
            None
        } else {
            let unchanged = control.scan_to_end("library", None).await;
            // The same files seen under a different path, as after moving or remounting a library.
            let other_path = control.scan_to_end("library-again", None).await;
            Some(Integrity {
                rescan_unchanged: unchanged.totals,
                rescan_other_path: other_path.totals,
                editions: other_path.editions,
                duplicate_editions: other_path.editions.saturating_sub(expected.editions),
            })
        };
        let end = control.status().await;
        control.bench(Method::POST, "/bench/stop", String::new()).await;

        LoadReport {
            label: label.to_owned(),
            server_cpus: end.cpus,
            sqlite_version: end.sqlite_version,
            stored,
            deflated,
            progress,
            peak_rss_mib: end.peak_rss_kib as f64 / 1024.0,
            wake_delay_p95_ms: finished.wake_delay_p95_ms,
            scan_finished: !finished.scanning,
            scan: finished.totals,
            integrity,
            revocation,
            device_limit_violations,
        }
    })
}

async fn wait_for_port(file: &Path) -> u16 {
    for _ in 0..200 {
        if let Ok(text) = std::fs::read_to_string(file) {
            return text.parse().expect("port number");
        }
        sleep(Duration::from_millis(50)).await;
    }
    panic!("the server did not start within ten seconds");
}

async fn read_until_done(
    reader: usize,
    mut client: Client,
    editions: Arc<Vec<EditionRow>>,
    scanning: Arc<AtomicBool>,
) -> [Vec<f64>; 3] {
    let mut rng = Rng::for_item(0x10AD, reader as u64);
    let (deflated, stored): (Vec<_>, Vec<_>) = editions.iter().partition(|e| e.deflated);
    let mut samples: [Vec<f64>; 3] = Default::default();
    while scanning.load(Ordering::SeqCst) {
        let mut round = [0.0; 3];
        for (slot, shelf) in [&stored, &deflated].into_iter().enumerate() {
            let e = shelf[rng.int(0, shelf.len() as i32 - 1) as usize];
            let p = rng.int(0, e.pages as i32 - 1) as u32;
            let page = client.get(&format!("/editions/{}/pages/{p}", e.id)).await;
            assert_eq!(page.status, 200);
            assert!(page.body.starts_with(b"\xff\xd8") || page.body.starts_with(b"\x89PNG"), "not an image");
            round[slot] = page.first_byte.as_secs_f64() * 1000.0;
            if slot == 1 {
                let save = client
                    .send(Method::PUT, &format!("/editions/{}/progress", e.id), progress_body(p))
                    .await;
                assert_eq!(save.status, 204);
                round[2] = save.first_byte.as_secs_f64() * 1000.0;
            }
        }
        // Drop the round the scan ended in: part of it ran without the load.
        if scanning.load(Ordering::SeqCst) {
            samples.iter_mut().zip(round).for_each(|(all, ms)| all.push(ms));
        }
        sleep(THINK).await;
    }
    samples
}

/// Revoke accounts while their devices are mid-request, and race devices for the last places.
async fn check_access(port: u16, edition: i64) -> (Revocation, usize) {
    let mut control = Client::connect(port, "").await;
    let mut result = Revocation::default();
    let mut limit_violations = 0;
    for round in 0..REVOCATION_ROUNDS {
        let account = control.new_account(4).await;
        let add = |mut c: Client, account: String| async move {
            c.send(Method::POST, &format!("/bench/devices/{account}"), String::new()).await
        };
        let mut racing = Vec::new();
        for _ in 0..12 {
            racing.push(tokio::spawn(add(Client::connect(port, "").await, account.clone())));
        }
        let mut tokens = Vec::new();
        for attempt in racing {
            let answer = attempt.await.expect("device attempt");
            match answer.status {
                200 => tokens.push(String::from_utf8(answer.body).expect("token")),
                409 => {}
                other => panic!("adding a device gave {other}"),
            }
        }
        assert!(!tokens.is_empty());
        limit_violations += tokens.len().saturating_sub(4);

        let mut devices = Vec::new();
        for (i, token) in tokens.iter().enumerate() {
            devices.push(tokio::spawn(use_until_refused(Client::connect(port, token).await, edition, i % 2 == 0)));
        }
        sleep(Duration::from_millis(5 + round as u64 * 3)).await;
        let committed: u64 = control
            .bench(Method::POST, &format!("/bench/revoke/{account}"), String::new())
            .await
            .parse()
            .expect("commit time");
        for device in devices {
            for (started, allowed) in device.await.expect("device finished") {
                match (allowed, started > committed) {
                    (true, true) => result.unauthorized_after += 1,
                    (true, false) => result.allowed_before += 1,
                    (false, _) => result.refused_after += 1,
                }
            }
        }
        result.rounds += 1;
    }
    (result, limit_violations)
}

/// Requests as `(start time, allowed)`, carrying on for a while after the first refusal.
async fn use_until_refused(mut client: Client, edition: i64, reads: bool) -> Vec<(u64, bool)> {
    let mut log = Vec::new();
    let mut refusals = 0;
    while refusals < 10 {
        let started = monotonic_ns();
        let answer = if reads {
            client.get(&format!("/editions/{edition}/pages/0")).await
        } else {
            client.send(Method::PUT, &format!("/editions/{edition}/progress"), progress_body(0)).await
        };
        let allowed = match answer.status {
            200 | 204 => true,
            401 => false,
            other => panic!("unexpected status {other}"),
        };
        refusals += !allowed as usize;
        log.push((started, allowed));
    }
    log
}
