use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Command,
    sync::OnceLock,
};

use axum::{
    Router,
    body::Body,
    extract::ConnectInfo,
    http::{HeaderMap, Request, StatusCode},
};
use clap::Parser;
use http_body_util::BodyExt;
use readwan_auth::*;
use readwan_server::{
    Server,
    config::{Cli, Settings},
};
use serde_json::Value;
use tempfile::TempDir;
use tower::ServiceExt;
use webauthn_authenticator_rs::{WebauthnAuthenticator, softpasskey::SoftPasskey};

pub const ORIGIN: &str = "https://books.example.com";
pub const LOCAL: &str = "http://localhost:8080";

/// Settings as the command line would read them, for an instance in `dir`.
pub fn settings(dir: &Path, extra: &[&str]) -> Settings {
    let data = dir.join("data");
    let mut args = vec!["readwan", "serve", "--data-dir", data.to_str().unwrap()];
    args.extend(extra);
    match Cli::try_parse_from(args).unwrap_or_else(|e| panic!("{e}")).command {
        readwan_server::config::Command::Serve(settings) => settings,
        _ => unreachable!(),
    }
}

pub struct Instance {
    pub server: Server,
    pub web: Router,
    pub dir: TempDir,
    origin: &'static str,
}

impl Instance {
    pub async fn new(dir: TempDir, extra: &[&str]) -> Self {
        let settings = settings(dir.path(), extra);
        let origin = if settings.auth_mode() == AuthMode::Friends { ORIGIN } else { LOCAL };
        let server = Server::open(&settings, origin).await.unwrap_or_else(|e| panic!("{e}"));
        Self { web: server.router(), server, dir, origin }
    }

    /// An instance for friends whose push notifications go to `transport`.
    pub async fn alerting(transport: impl PushTransport + Send + 'static, extra: &[&str]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let settings = settings(dir.path(), &[&["--mode", "friends"], extra].concat());
        let server = Server::open_with_push(&settings, ORIGIN, transport).await.unwrap_or_else(|e| panic!("{e}"));
        Self { web: server.router(), server, dir, origin: ORIGIN }
    }

    pub async fn local(extra: &[&str]) -> Self {
        Self::new(tempfile::tempdir().unwrap(), extra).await
    }

    pub async fn friends(extra: &[&str]) -> Self {
        let mut args = vec!["--mode", "friends"];
        args.extend(extra);
        Self::new(tempfile::tempdir().unwrap(), &args).await
    }

    pub fn library(&self) -> PathBuf {
        self.dir.path().join("data/library")
    }

    pub fn incoming(&self, folder: &str) -> PathBuf {
        self.dir.path().join("data/incoming").join(folder)
    }

    pub fn put(&self, path: &str, bytes: &[u8]) -> PathBuf {
        let path = self.incoming("ready").join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    /// Import one file and return its edition id.
    pub async fn add(&self, path: &str, bytes: &[u8]) -> String {
        self.put(path, bytes);
        let report = self.server.import_incoming_once().await.unwrap();
        assert_eq!(report.imported.len(), 1, "{report:?}");
        report.imported[0].edition_id.clone()
    }

    /// `who` is header lines: a session cookie, an app password, or nothing.
    pub async fn send(&self, method: &str, path: &str, who: &[(&str, &str)], body: Option<Value>) -> Reply {
        let host = self.origin.split("//").nth(1).unwrap();
        let mut request = Request::builder().method(method).uri(path).header("host", host);
        if !matches!(method, "GET" | "HEAD") {
            request = request.header("origin", self.origin);
        }
        for (name, value) in who {
            request = request.header(*name, *value);
        }
        let body = body.map_or_else(Body::empty, |json| Body::from(json.to_string()));
        let mut request = request.header("content-type", "application/json").body(body).unwrap();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 50_000))));
        let (parts, body) = self.web.clone().oneshot(request).await.unwrap().into_parts();
        let body = body.collect().await.unwrap().to_bytes().to_vec();
        Reply { status: parts.status, headers: parts.headers, body }
    }

    pub async fn get(&self, path: &str, who: &[(&str, &str)]) -> Reply {
        self.send("GET", path, who, None).await
    }

    /// GET that must succeed, as JSON.
    pub async fn json(&self, path: &str, who: &[(&str, &str)]) -> Value {
        let reply = self.get(path, who).await;
        assert_eq!(reply.status, StatusCode::OK, "{path}: {}", reply.text());
        reply.json()
    }

    pub async fn owner(&self) -> Member {
        let link = self.server.auth.owner_link().await.unwrap();
        self.join(&link, "Olu").await
    }

    pub async fn friend(&self, owner: &Member, name: &str) -> Member {
        let me = self.identity(owner).await;
        let link = self.server.auth.invite(&me, &InviteRequest::friend(name)).await.unwrap();
        self.join(&link, name).await
    }

    pub async fn identity(&self, member: &Member) -> Identity {
        self.server.auth.session(&member.session).await.unwrap().unwrap()
    }

    /// Open an invite link with a real passkey ceremony, made by a software key.
    pub async fn join(&self, link: &IssuedLink, name: &str) -> Member {
        let auth = &self.server.auth;
        let token = link.url.split_once('#').unwrap().1;
        let mut challenge = auth.begin_link(token, Some(name)).await.unwrap();
        // The software key cannot store discoverable passkeys.
        challenge.options.public_key.authenticator_selection.as_mut().unwrap().require_resident_key = false;
        let mut key = SoftPasskey::new(true);
        let credential = key.do_registration(ORIGIN.parse().unwrap(), challenge.options).unwrap();
        let finish = LinkFinish { ceremony: challenge.ceremony, credential };
        let client = Client { label: "Phone".to_owned(), surface: Surface::Browser, previous_session: None };
        match auth.finish_link(&finish, &client).await.unwrap() {
            SignIn::Complete { account_id, session, .. } => {
                Member { cookie: format!("__Host-readwan={session}"), id: account_id, session }
            }
            SignIn::DeviceLimit { .. } => panic!("no device limit was expected"),
        }
    }

    /// An app password for `libraries`, as the header a reader would send.
    pub async fn grant(&self, member: &Member, protocol: Protocol, scopes: &[Scope], libraries: &[&str]) -> Grant {
        let request = GrantRequest {
            label: "Reader".to_owned(),
            protocol,
            scopes: scopes.to_vec(),
            library_ids: libraries.iter().map(|l| l.to_string()).collect(),
            expires_in_days: None,
            replace_device: None,
        };
        let issued = self.server.auth.create_grant(&self.identity(member).await, &request).await.unwrap();
        match protocol {
            Protocol::Koreader => Grant("x-auth-key", md5_hex(&issued.secret)),
            _ => Grant("authorization", format!("Bearer {}", issued.secret)),
        }
    }
}

pub struct Member {
    pub id: String,
    pub session: String,
    cookie: String,
}

impl Member {
    pub fn who(&self) -> [(&str, &str); 1] {
        [("cookie", &self.cookie)]
    }
}

pub struct Grant(&'static str, String);

impl Grant {
    pub fn who(&self) -> [(&str, &str); 1] {
        [(self.0, &self.1)]
    }
}

fn md5_hex(text: &str) -> String {
    use md5::{Digest, Md5};
    Md5::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

pub struct Reply {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|_| panic!("not JSON: {}", self.text()))
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).map_or("", |v| v.to_str().unwrap())
    }
}

/// Run a script against the web app's own TypeScript contracts, with `input` as JSON on stdin.
/// `None` without a Node that reads TypeScript; the Rust assertions beside each call still hold.
pub fn typescript(script: &str, input: &Value) -> Option<Value> {
    static NODE: OnceLock<bool> = OnceLock::new();
    let node = || {
        let mut node = Command::new("node");
        node.args(["--experimental-strip-types", "--no-warnings", "--input-type=module"]);
        node.current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."));
        node
    };
    let works = *NODE.get_or_init(|| node().args(["-e", ""]).status().is_ok_and(|s| s.success()));
    if !works {
        eprintln!("skipped: no Node with TypeScript support");
        return None;
    }
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("input.json");
    std::fs::write(&file, input.to_string()).unwrap();
    let script = format!(
        "import fs from 'node:fs'; const input = JSON.parse(fs.readFileSync({}, 'utf8')); {script}",
        serde_json::to_string(&file).unwrap()
    );
    let out = node().args(["-e", &script]).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    Some(serde_json::from_slice(&out.stdout).unwrap())
}
