//! The built web app, and the locked-down folder that shows EPUB pages.

use std::{
    io,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{
        HeaderValue, Method, StatusCode,
        header::{
            CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, ETAG, REFERRER_POLICY, X_FRAME_OPTIONS,
        },
    },
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;

use crate::{
    App,
    error::{ApiError, Result},
    files,
};

/// Folders of the app shell. Anything else in the web folder needs a sign-in.
const PUBLIC_FOLDERS: [&str; 8] = ["assets", "art", "css", "fonts", "icons", "images", "js", "static"];
const PUBLIC_FILES: [&str; 11] =
    ["css", "js", "mjs", "wasm", "webmanifest", "ico", "png", "svg", "webp", "jpg", "woff2"];
/// Never app pages, so a wrong address there is an error and not the app.
const SERVER_ROOTS: [&str; 6] = ["api", "opds", "koreader", "kobo", "admin", "render-epub"];

#[derive(Debug, Clone)]
pub struct WebRoot {
    root: PathBuf,
    renderer_csp: String,
}

/// The same policy as `buildIsolatedEpubCsp` in `packages/core/bake-contract.ts`.
pub fn renderer_csp(origin: &str) -> String {
    let origin = origin.trim().trim_end_matches('/');
    [
        "default-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "object-src 'none'",
        "script-src 'none'",
        "connect-src 'none'",
        "media-src 'none'",
        &format!("img-src 'self' {origin} blob: data:"),
        &format!("font-src 'self' {origin} blob: data:"),
        &format!("style-src 'self' 'unsafe-inline' {origin} blob:"),
    ]
    .join("; ")
}

impl WebRoot {
    pub fn open(root: &Path, origin: &str) -> io::Result<Self> {
        let root = root.canonicalize()?;
        if !root.is_dir() {
            return Err(io::Error::new(io::ErrorKind::NotADirectory, "the web folder is not a folder"));
        }
        Ok(Self { root, renderer_csp: renderer_csp(origin) })
    }

    /// The page every signed-out visitor gets.
    pub fn signed_out_page(&self) -> Option<String> {
        ["signin.html", "index.html"].iter().find_map(|name| std::fs::read_to_string(self.root.join(name)).ok())
    }

    /// What that page needs to look right: the app's own scripts, styles, fonts and icons. Listed
    /// by name from the folder itself, so nothing the server answers can match.
    pub fn public_paths(&self) -> io::Result<Vec<String>> {
        let mut paths = Vec::new();
        for entry in std::fs::read_dir(&self.root)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else { continue };
            let kind = std::fs::metadata(entry.path())?;
            if kind.is_dir() && PUBLIC_FOLDERS.contains(&name.as_str()) {
                paths.push(format!("/{name}/"));
            } else if kind.is_file() && extension(Path::new(&name)).is_some_and(|e| PUBLIC_FILES.contains(&&*e)) {
                paths.push(format!("/{name}"));
            }
        }
        Ok(paths)
    }

    /// The file behind an address. Links and odd spellings are resolved first, so the answer is
    /// always truly inside the web folder.
    fn find(&self, path: &str) -> Option<PathBuf> {
        let odd = |part: &str| part == ".." || part.starts_with('.') || part.contains(['\\', '\0', ':']);
        if path.split('/').any(odd) {
            return None;
        }
        let mut found = self.root.join(path.trim_matches('/')).canonicalize().ok()?;
        if found.is_dir() {
            found = found.join("index.html").canonicalize().ok()?;
        }
        (found.starts_with(&self.root) && found.is_file()).then_some(found)
    }

    fn answer(&self, method: &Method, path: &str, request: &Request) -> Result<Response> {
        let first = path.split('/').find(|part| !part.is_empty()).unwrap_or_default().to_ascii_lowercase();
        if !matches!(*method, Method::GET | Method::HEAD) {
            return Err(ApiError::NOT_FOUND);
        }
        let file = match self.find(path) {
            Some(file) => file,
            // The app draws its own pages, so an address without a file is one of those.
            None if !SERVER_ROOTS.contains(&&*first)
                && !PUBLIC_FOLDERS.contains(&&*first)
                && !path.rsplit('/').next().unwrap_or_default().contains('.') =>
            {
                self.find("index.html").ok_or(ApiError::NOT_FOUND)?
            }
            None => return Err(ApiError::NOT_FOUND),
        };
        let meta = std::fs::metadata(&file)?;
        let changed = meta.modified()?.duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let etag = format!("W/\"{:x}-{changed:x}\"", meta.len());
        // Checked again on each use: a new version of the app is picked up at once.
        const CACHE: &str = "no-cache";
        if files::has_current(request.headers(), &etag) {
            return Ok(files::not_modified(&etag, CACHE));
        }
        let body = Body::from(std::fs::read(&file)?);
        Ok(([(CONTENT_TYPE, media_type(&file)), (ETAG, &etag), (CACHE_CONTROL, CACHE)], body).into_response())
    }

    /// Whether an address, or the file it leads to, belongs to the EPUB renderer.
    fn is_renderer(&self, path: &str) -> bool {
        let first = path.split('/').find(|part| !part.is_empty()).unwrap_or_default();
        first.eq_ignore_ascii_case("render-epub")
            || self.find(path).is_some_and(|file| file.starts_with(self.root.join("render-epub")))
    }
}

fn extension(path: &Path) -> Option<String> {
    Some(path.extension()?.to_str()?.to_ascii_lowercase())
}

fn media_type(path: &Path) -> &'static str {
    match extension(path).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("xhtml") => "application/xhtml+xml",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("webmanifest") => "application/manifest+json",
        Some("wasm") => "application/wasm",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Every address no other route answers.
pub async fn serve(State(app): State<App>, request: Request) -> Response {
    let Some(web) = app.web.clone() else { return ApiError::NOT_FOUND.into_response() };
    let answer = tokio::task::spawn_blocking(move || {
        let Ok(path) = percent_decode_str(request.uri().path()).decode_utf8().map(|p| p.into_owned()) else {
            return ApiError::NOT_FOUND.into_response();
        };
        let method = request.method().clone();
        let mut response = web.answer(&method, &path, &request).unwrap_or_else(IntoResponse::into_response);
        if web.is_renderer(&path) {
            lock_down(&mut response, &web.renderer_csp);
        }
        response
    });
    answer.await.unwrap_or_else(|error| ApiError::from(error).into_response())
}

/// A book's own markup may draw, and nothing else: no scripts, no network, no forms.
fn lock_down(response: &mut Response, csp: &str) {
    let headers = response.headers_mut();
    match HeaderValue::from_str(csp) {
        Ok(csp) => {
            headers.insert(CONTENT_SECURITY_POLICY, csp);
            headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
            // The reader shows this in a frame. Everything else keeps the stricter default.
            headers.insert(X_FRAME_OPTIONS, HeaderValue::from_static("SAMEORIGIN"));
        }
        // Better no page than one without its policy.
        Err(_) => *response = StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
