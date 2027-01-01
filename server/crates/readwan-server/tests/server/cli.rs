//! The real binary, as someone would run it.

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    path::Path,
    process::{Child, Command, Stdio},
};

use crate::fixtures;

fn readwan(data: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_readwan"));
    // Settings of whoever runs the tests must not leak in.
    for (name, _) in std::env::vars_os().filter(|(name, _)| name.to_string_lossy().starts_with("READWAN_")) {
        command.env_remove(name);
    }
    command.env("READWAN_DATA_DIR", data).env("RUST_LOG", "warn");
    command
}

fn run(command: &mut Command) -> (bool, String, String) {
    let out = command.stdin(Stdio::null()).output().unwrap();
    let text = |bytes: Vec<u8>| String::from_utf8(bytes).unwrap();
    (out.status.success(), text(out.stdout), text(out.stderr))
}

struct Running(Child, String);

impl Running {
    fn start(command: &mut Command) -> Self {
        let mut child = command.args(["serve", "--bind", "127.0.0.1:0"]).stdout(Stdio::piped()).spawn().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let address = line.trim().strip_prefix("listening on http://").unwrap_or_else(|| panic!("{line:?}"));
        Self(child, address.to_owned())
    }

    fn get(&self, path: &str) -> String {
        let mut stream = TcpStream::connect(&self.1).unwrap();
        write!(stream, "GET {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n", self.1).unwrap();
        let mut reply = Vec::new();
        stream.read_to_end(&mut reply).unwrap();
        String::from_utf8_lossy(&reply).into_owned()
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn import_then_serve_then_lock() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let shelf = dir.path().join("Webtoons");
    std::fs::create_dir(&shelf).unwrap();
    std::fs::write(shelf.join("Tower.cbz"), fixtures::zip(&[("1.png", &fixtures::page(200, 1200, 10))])).unwrap();
    std::fs::write(shelf.join("bad.pdf"), b"no").unwrap();
    let (ok, out, err) = run(readwan(&data).arg("import").arg(&shelf));
    assert!(!ok && out.contains("1 added, 1 refused") && err.contains("not a PDF"), "{out}{err}");
    assert!(shelf.join("bad.pdf").exists());

    let server = Running::start(&mut readwan(&data));
    let library = server.get("/api/library");
    assert!(library.starts_with("HTTP/1.1 200") && library.contains("\"webtoon\""), "{library}");
    assert!(run(readwan(&data).args(["healthcheck", "--bind", &server.1])).0);
    let (ok, ..) = run(readwan(&data).arg("set-password").env("READWAN_PASSWORD", "correct horse"));
    assert!(ok);
    assert!(server.get("/api/library").starts_with("HTTP/1.1 401"), "takes effect on the running server");
    let address = server.1.clone();
    drop(server);
    assert!(!run(readwan(&data).args(["healthcheck", "--bind", &address])).0);
}

#[test]
fn owner_link_is_for_friends_mode_on_the_command_line() {
    let dir = tempfile::tempdir().unwrap();
    let (ok, _, err) = run(readwan(dir.path()).arg("owner-link"));
    assert!(!ok && !err.is_empty());
    let (ok, _, err) = run(readwan(dir.path()).args(["owner-link", "--mode", "friends"]));
    assert!(!ok && err.contains("--public-url"), "{err}");
    let mut friends = readwan(dir.path());
    friends.env("READWAN_MODE", "friends").env("READWAN_PUBLIC_URL", "https://books.example.com");
    let (ok, link, _) = run(friends.arg("owner-link"));
    assert!(ok && link.starts_with("https://books.example.com/invite#"), "{link}");
}

#[test]
fn help_never_prints_the_webhook_secret() {
    let dir = tempfile::tempdir().unwrap();
    let (_, help, _) =
        run(readwan(dir.path()).args(["serve", "--help"]).env("READWAN_REQUEST_WEBHOOK_SECRET", "hunter22"));
    assert!(help.contains("READWAN_REQUEST_WEBHOOK_SECRET") && !help.contains("hunter22"), "{help}");
}

#[test]
fn acquisition_environment_switches_and_credentials_are_private() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let file = dir.path().join("provider.key");
    let config = dir.path().join("sources.toml");
    std::fs::write(&file, "fixture-private-key\n").unwrap();
    std::fs::write(&config, "[[indexers]]\nid='books'\nurl='https://example.org/private'\nkey_env='TEST_FEED_KEY'").unwrap();
    let setup = || {
        let mut command = readwan(&data);
        command.env("READWAN_ACQUIRE_CONFIG", &config)
            .env("TEST_FEED_KEY", "fixture-private-key")
            .env("READWAN_HARDCOVER_KEY_FILE", &file)
            .env("READWAN_SABNZBD_KEY_FILE", &file)
            .env("READWAN_SABNZBD_URL", "https://example.org/private")
            .env("READWAN_METRON_USER", "private-account")
            .env("READWAN_METRON_PASSWORD_FILE", &file)
            .env("READWAN_TORBOX_KEY_FILE", &file)
            .env("READWAN_COMICVINE_KEY_FILE", &file);
        command
    };
    let (ok, help, _) = run(setup().args(["serve", "--help"]));
    assert!(ok && help.contains("READWAN_FRIEND_ACTIVE_CAP") && help.contains("READWAN_MIN_FREE_GIB"));
    assert!(!help.contains("private"));
    let disabled = Running::start(setup().env("READWAN_ACQUIRE_ENABLED", "false"));
    assert!(disabled.get("/api/capabilities").contains("\"discoverEnabled\":false"));
    drop(disabled);
    assert!(!data.join("acquire.db").exists());
    let server = Running::start(&mut setup());
    let caps = server.get("/api/capabilities");
    assert!(caps.contains("\"acquireEnabled\":true") && !caps.contains("private"));
    assert!(data.join("acquire.db").exists());
}

#[test]
fn verbose_logging_keeps_private_requests_and_provider_errors_out_of_view() {
    let feed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/private-catalogue", feed.local_addr().unwrap());
    let directory = tempfile::tempdir().unwrap();
    let config = directory.path().join("settings.toml");
    std::fs::write(&config, format!("local_catalogue=true\ngcd_url='{endpoint}'\n[comicvine]\nurl='{endpoint}'\nkey_env='TEST_FEED_KEY'")).unwrap();
    let log = directory.path().join("log");
    let server = Running::start(readwan(directory.path())
        .env("RUST_LOG", "trace")
        .env("TEST_FEED_KEY", "fixture-private-key")
        .env("READWAN_ACQUIRE_CONFIG", config)
        .stderr(std::fs::File::create(&log).unwrap()));
    let mock = std::thread::spawn(move || {
        // Both catalogues are queried concurrently. Check each route regardless of arrival order.
        let mut keyed_requests = 0;
        for _ in 0..2 {
            let (mut stream, _) = feed.accept().unwrap();
            let mut line = String::new();
            let mut reader = BufReader::new(&stream);
            reader.read_line(&mut line).unwrap();
            if line.contains("/search/?") {
                keyed_requests += 1;
                assert!(line.contains("api_key=fixture-private-key"));
            } else {
                assert!(line.contains("/series/name/Harbour/") && !line.contains("api_key="));
            }
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" { break; }
            }
            write!(stream, "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nprivate-failure").unwrap();
        }
        assert_eq!(keyed_requests, 1);
    });
    let reply = server.get("/api/discover?q=Harbour&format=comic");
    assert!(reply.starts_with("HTTP/1.1 502"));
    mock.join().unwrap();
    drop(server);
    let logged = std::fs::read_to_string(log).unwrap();
    assert!(!logged.is_empty());
    for private in ["fixture-private-key", "private-catalogue", "private-failure", &endpoint] {
        assert!(!reply.contains(private) && !logged.contains(private));
    }
}
