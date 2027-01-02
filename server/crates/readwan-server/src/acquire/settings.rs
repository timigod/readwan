//! Resolve credentials once at startup. Configuration errors never quote input.
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use readwan_acquire::{
    SystemClock,
    feeds::Indexer,
    metadata::{
        Connection, MetadataProvider, Secret, anilist::AniList, apple_books::AppleBooks, comic_vine::ComicVine,
        gcd::Gcd, hardcover::Hardcover, mangadex::MangaDex, mangaupdates::MangaUpdates, metron::Metron,
        open_library::OpenLibrary,
    },
    source_provider,
    transfers::{sabnzbd, torbox},
    worker::Sources,
};
use serde::Deserialize;
use url::Url;

use crate::{StartError, config::AcquireSettings};

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct FileSettings {
    open_library_url: Option<String>,
    gcd_url: Option<String>,
    gcd: Option<GcdCredentials>,
    mangaupdates_url: Option<String>,
    anilist_url: Option<String>,
    apple_books_url: Option<String>,
    mangadex_url: Option<String>,
    itunes_url: Option<String>,
    itunes_enabled: Option<bool>,
    local_catalogue: bool,
    hardcover: Option<Endpoint>,
    metron: Option<Endpoint>,
    comicvine: Option<Endpoint>,
    sabnzbd: Option<Endpoint>,
    torbox: Option<Endpoint>,
    indexers: Vec<Endpoint>,
    source_providers: Vec<Endpoint>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GcdCredentials {
    username: String,
    password_file: Option<PathBuf>,
    password_env: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Endpoint {
    id: Option<String>,
    url: Option<String>,
    #[serde(alias = "password_file", alias = "secret_file")]
    key_file: Option<PathBuf>,
    #[serde(alias = "password_env", alias = "secret_env")]
    key_env: Option<String>,
    spool: Option<PathBuf>,
}

impl Endpoint {
    fn key(&self, base: &Path) -> Result<Secret, StartError> {
        let value = match (&self.key_file, &self.key_env) {
            (Some(path), None) => fs::read_to_string(base.join(path))?,
            (None, Some(name)) => std::env::var(name)?,
            _ => return Err("Choose one credential source.".into()),
        };
        if value.trim().is_empty() {
            return Err("Empty credential.".into());
        }
        Ok(Secret::new(value.trim()))
    }

    fn address(&self, default: &str) -> Result<Url, StartError> {
        address(self.url.as_deref().unwrap_or(default))
    }

    fn id(&self, seen: &mut HashSet<String>) -> Result<String, StartError> {
        let id = self.id.as_deref().unwrap_or_default().trim();
        if id.is_empty() || !seen.insert(id.into()) {
            return Err("Each source needs a unique name.".into());
        }
        Ok(id.into())
    }
}

fn address(value: &str) -> Result<Url, StartError> {
    let url = Url::parse(value)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Use an address without credentials or query parameters.".into());
    }
    Ok(url)
}

pub(super) struct Connections {
    pub providers: Vec<Box<dyn MetadataProvider>>,
    pub sources: Sources,
    pub books: Option<super::covers::Books>,
    pub local_catalogue: bool,
}

pub(super) fn load(args: &AcquireSettings, root: &Path) -> Result<Connections, StartError> {
    let mut base = Path::new(".");
    let mut file = if let Some(path) = &args.config {
        base = path.parent().unwrap_or(base);
        let text = fs::read_to_string(path)?;
        if text.trim_start().starts_with('{') { serde_json::from_str(&text)? } else { toml::from_str(&text)? }
    } else {
        FileSettings::default()
    };
    for (slot, path) in [
        (&mut file.hardcover, &args.hardcover_key_file),
        (&mut file.metron, &args.metron_password_file),
        (&mut file.comicvine, &args.comicvine_key_file),
        (&mut file.sabnzbd, &args.sabnzbd_key_file),
        (&mut file.torbox, &args.torbox_key_file),
    ] {
        if let Some(path) = path {
            let endpoint = slot.get_or_insert_with(Endpoint::default);
            endpoint.key_file = Some(std::path::absolute(path)?);
            endpoint.key_env = None;
        }
    }
    if let Some(url) = &args.sabnzbd_url {
        file.sabnzbd.get_or_insert_with(Endpoint::default).url = Some(url.clone());
    }
    if args.metron_user.is_some() && file.metron.is_none() {
        return Err("Metron needs a token.".into());
    }
    let local_catalogue = file.local_catalogue;
    let books = if file.itunes_enabled.unwrap_or(true) && (!local_catalogue || file.itunes_url.is_some()) {
        Some(super::covers::Books::new(address(
            file.itunes_url.as_deref().unwrap_or("https://itunes.apple.com/search"),
        )?)?)
    } else {
        None
    };
    let clock = Arc::new(SystemClock::default());
    let at = |base| Connection { base, clock: clock.clone() };
    let mut providers: Vec<Box<dyn MetadataProvider>> = Vec::new();
    if let Some(e) = file.hardcover {
        providers.push(Box::new(Hardcover::at(at(e.address("https://api.hardcover.app/v1")?), &e.key(base)?)?));
    }
    if let Some(e) = file.metron {
        providers.push(Box::new(Metron::at(at(e.address("https://metron.cloud/api")?), &e.key(base)?)?));
    }
    if let Some(e) = file.comicvine {
        providers.push(Box::new(ComicVine::at(at(e.address("https://comicvine.gamespot.com/api")?), e.key(base)?)?));
    }
    if file.itunes_enabled.unwrap_or(true) && (!local_catalogue || file.apple_books_url.is_some()) {
        let base = file.apple_books_url.as_deref().unwrap_or("https://itunes.apple.com");
        providers.push(Box::new(AppleBooks::at(at(address(base)?))?));
    }
    if !local_catalogue || file.mangadex_url.is_some() {
        let base = file.mangadex_url.as_deref().unwrap_or("https://api.mangadex.org");
        providers.push(Box::new(MangaDex::at(at(address(base)?))?));
    }
    // The shared anonymous quota can close for an entire reading session.
    // Keep comics available by default through the ebook catalogue.
    if file.gcd.is_some() || file.gcd_url.is_some() {
        let mut gcd = match file.gcd_url {
            Some(url) => Gcd::at(at(address(&url)?))?,
            None => Gcd::new(clock.clone())?,
        };
        if let Some(credentials) = file.gcd {
            let source =
                Endpoint { key_file: credentials.password_file, key_env: credentials.password_env, ..Endpoint::default() };
            gcd = gcd.with_basic_auth(Secret::new(credentials.username), source.key(base)?)?;
        }
        providers.push(Box::new(gcd));
    }
    providers.push(Box::new(match file.open_library_url {
        Some(url) => OpenLibrary::at(at(address(&url)?))?,
        None => OpenLibrary::new(clock.clone())?,
    }));
    if !local_catalogue || file.anilist_url.is_some() {
        providers.push(Box::new(AniList::at(at(address(
            file.anilist_url.as_deref().unwrap_or("https://graphql.anilist.co"),
        )?))?));
    }
    providers.push(Box::new(match file.mangaupdates_url {
        Some(url) => MangaUpdates::at(at(address(&url)?))?,
        None => MangaUpdates::new(clock)?,
    }));

    let mut sources = Sources::default();
    let mut seen = HashSet::new();
    for e in file.indexers {
        sources.indexers.push(Indexer::new(e.id(&mut seen)?, e.address("")?, e.key(base)?)?);
    }
    for e in file.source_providers {
        sources.providers.push((e.id(&mut seen)?, source_provider::Provider::new(e.address("")?, e.key(base)?)?));
    }
    if let Some(e) = file.sabnzbd {
        let mut client = sabnzbd::Client::new(e.address("")?, e.key(base)?)?;
        client.min_free_bytes = args.min_free_gib.checked_mul(1 << 30).ok_or("Invalid disk reserve.")?;
        let spool = e.spool.map_or_else(|| root.join("spool"), |path| base.join(path));
        fs::create_dir_all(&spool)?;
        sources.sab = Some((client, spool.canonicalize()?));
    }
    if let Some(e) = file.torbox {
        sources.cloud = Some(torbox::Client::new(e.address("https://api.torbox.app/v1/api")?, e.key(base)?)?);
    }
    Ok(Connections { providers, sources, books, local_catalogue })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Cli, Command};
    use clap::Parser;
    #[test]
    fn overriding_one_endpoint_does_not_disable_other_catalogues_or_art() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("catalogue.toml");
        fs::write(&file, "open_library_url='http://127.0.0.1:18921'").unwrap();
        let Command::Serve(settings) =
            Cli::parse_from(["readwan", "serve", "--acquire-config", file.to_str().unwrap()]).command
        else {
            panic!()
        };
        let connections = load(&settings.acquire, dir.path()).unwrap();
        assert!(!connections.local_catalogue);
        assert!(connections.books.is_some());
        assert!(connections.providers.iter().any(|p| p.provider() == readwan_acquire::types::Provider::AniList));
        assert!(!connections.sources.can_download());
    }

    #[test]
    fn comics_have_a_keyless_default_and_gcd_requires_configuration() {
        use readwan_acquire::types::{FormatFamily, Provider};
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("catalogue.toml");
        fs::write(dir.path().join("test-key"), "fixture").unwrap();
        let Command::Serve(settings) =
            Cli::parse_from(["readwan", "serve", "--acquire-config", file.to_str().unwrap()]).command
        else {
            panic!()
        };
        for (config, configured) in [
            ("", false),
            ("gcd_url='http://127.0.0.1:18921'", true),
            ("[gcd]\nusername='reader'\npassword_file='test-key'", true),
        ] {
            fs::write(&file, config).unwrap();
            let providers = load(&settings.acquire, dir.path()).unwrap().providers;
            assert_eq!(providers.iter().any(|p| p.provider() == Provider::Gcd), configured);
            assert!(providers.iter().any(|p| p.provider() == Provider::AppleBooks
                && p.families().contains(&FormatFamily::Comic)
                && p.families().contains(&FormatFamily::Book)));
        }
    }
}
