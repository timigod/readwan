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
    std::fs::write(shelf.join("Tower.cbz"), fixtures::comic(1, 10, None)).unwrap();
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
