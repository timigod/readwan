use std::{io::{BufRead, IsTerminal}, net::SocketAddr, process::ExitCode, time::Duration};

use clap::Parser;
use readwan_auth::AuthMode;
use readwan_server::{
    Server, StartError,
    config::{Cli, Command, Settings},
    import_path, open_auth, open_library,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tracing_subscriber::{filter::filter_fn, prelude::*};

#[tokio::main]
async fn main() -> ExitCode {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into());
    // Colour codes are noise in a container's log.
    let colour = std::io::stderr().is_terminal();
    // Even with RUST_LOG=trace, transport diagnostics must not expose private URLs or headers.
    let safe = filter_fn(|event| !matches!(
        event.target().split("::").next(),
        Some("hyper" | "hyper_util" | "h2" | "reqwest" | "rustls" | "tower_http")
    ));
    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer().with_ansi(colour).with_writer(std::io::stderr).with_filter(safe))
        .init();
    let done = match Cli::parse().command {
        Command::Serve(settings) => serve(settings).await,
        Command::OwnerLink(settings) => owner_link(settings).await,
        Command::SetPassword(settings) => set_password(settings).await,
        Command::Import { path, settings } => import(settings, &path).await,
        Command::Healthcheck { bind } => healthcheck(bind).await,
    };
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("readwan: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn serve(settings: Settings) -> Result<(), StartError> {
    let listener = tokio::net::TcpListener::bind(settings.bind).await?;
    let address = listener.local_addr()?;
    let server = Server::open(&settings, &settings.public_url(address.port())?).await?;
    if settings.auth_mode() == AuthMode::Local {
        if let Some(password) = password_from_environment() {
            server.auth.set_password_from_host(&password).await?;
        } else if !address.ip().is_loopback() && !server.auth.has_password().await? {
            tracing::warn!("no password is set, so nobody can sign in from another machine. Run `readwan set-password`");
        }
    }
    if server.auth.config().is_https() {
        tracing::info!("this server speaks HTTP: put an HTTPS reverse proxy in front of it");
    }
    let background = server.start_background();
    // The line scripts wait for. Everything else goes to the log.
    println!("listening on http://{address}");
    let stop_app = server.app.clone();
    axum::serve(listener, server.router().into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async move {
            asked_to_stop().await;
            stop_app.begin_shutdown();
        })
        .await?;
    background.iter().for_each(|task| task.abort());
    server.auth.close().await;
    Ok(())
}

async fn asked_to_stop() {
    let interrupt = tokio::signal::ctrl_c();
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut terminate) = signal(SignalKind::terminate()) {
            tokio::select! { _ = interrupt => {}, _ = terminate.recv() => {} }
            return;
        }
    }
    let _ = interrupt.await;
}

fn password_from_environment() -> Option<String> {
    std::env::var("READWAN_PASSWORD").ok().filter(|password| !password.is_empty())
}

async fn owner_link(settings: Settings) -> Result<(), StartError> {
    let auth = open_auth(&settings, &settings.public_url(settings.bind.port())?, None).await?;
    println!("{}", auth.owner_link().await?.url);
    auth.close().await;
    Ok(())
}

async fn set_password(settings: Settings) -> Result<(), StartError> {
    // Never an argument: those end up in shell history and process lists.
    let password = match password_from_environment() {
        Some(password) => password,
        None => {
            eprintln!("New password, then Enter:");
            let mut line = String::new();
            std::io::stdin().lock().read_line(&mut line)?;
            line.trim_end_matches(['\r', '\n']).to_owned()
        }
    };
    let auth = open_auth(&settings, &settings.public_url(settings.bind.port())?, None).await?;
    auth.set_password_from_host(&password).await?;
    auth.close().await;
    println!("Password set.");
    Ok(())
}

async fn import(settings: Settings, path: &std::path::Path) -> Result<(), StartError> {
    let library = open_library(&settings).await?;
    let (added, refused) = import_path(&library, path).await?;
    for (file, reason) in &refused {
        eprintln!("{}: {reason}", file.display());
    }
    println!("{added} added, {} refused.", refused.len());
    if refused.is_empty() { Ok(()) } else { Err("some files were refused".into()) }
}

/// The container image has no shell or curl, so the binary checks on itself.
async fn healthcheck(bind: SocketAddr) -> Result<(), StartError> {
    let mut address = bind;
    if address.ip().is_unspecified() {
        address.set_ip(if bind.is_ipv4() { [127, 0, 0, 1].into() } else { std::net::Ipv6Addr::LOCALHOST.into() });
    }
    let check = async {
        let mut stream = tokio::net::TcpStream::connect(address).await?;
        stream
            .write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await?;
        let mut start = [0u8; 12];
        stream.read_exact(&mut start).await?;
        std::io::Result::Ok(start)
    };
    match tokio::time::timeout(Duration::from_secs(4), check).await? {
        Ok(start) if &start == b"HTTP/1.1 200" => Ok(()),
        Ok(start) if &start == b"HTTP/1.1 503" => Err("a background job is unhealthy. Check the server log".into()),
        Ok(_) => Err("the server answered with an error".into()),
        Err(error) => Err(error.into()),
    }
}
