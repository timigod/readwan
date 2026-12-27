//! The one door. Everything not explicitly public needs a signed-in person, an app password
//! made for that protocol, or an owner. Signed-out visitors get the same bytes everywhere.

use std::net::{IpAddr, SocketAddr};

use axum::{
    Router,
    extract::{ConnectInfo, FromRequestParts, Request, State},
    http::{
        HeaderMap, HeaderName, HeaderValue, Method, StatusCode,
        header::{
            CACHE_CONTROL, CONTENT_TYPE, COOKIE, HOST, ORIGIN, REFERRER_POLICY, WWW_AUTHENTICATE,
            X_CONTENT_TYPE_OPTIONS, X_FRAME_OPTIONS,
        },
        request::Parts,
    },
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use url::{Host, Url};

use crate::{
    Auth, AuthMode,
    error::{AuthError, Result},
    grants::{api_secret, carries_grant, presented_secret},
    http,
    policy::may_manage_anyone,
    store::authority,
    types::{GrantAccess, Identity, Protocol, Scope},
};

/// Who is making a request. Read it with the [`Principal`] or [`Person`] extractor.
#[derive(Debug, Clone)]
pub enum Principal {
    Person(Identity),
    Grant(GrantAccess),
}

impl Principal {
    /// Whether this request may do `scope` in `library_id`. People may read every library.
    pub fn may(&self, scope: Scope, library_id: &str) -> bool {
        match self {
            Self::Person(_) => true,
            Self::Grant(grant) => grant.may(scope, library_id),
        }
    }

    pub fn account_id(&self) -> &str {
        match self {
            Self::Person(person) => &person.account_id,
            Self::Grant(grant) => &grant.account_id,
        }
    }
}

impl<S: Sync> FromRequestParts<S> for Principal {
    type Rejection = AuthError;

    /// Fails closed when the route was never put behind [`Auth::guard`].
    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self> {
        parts
            .extensions
            .get::<Self>()
            .cloned()
            .ok_or(AuthError::SignedOut)
    }
}

/// A signed-in person. App passwords are refused.
#[derive(Debug, Clone)]
pub struct Person(pub Identity);

impl<S: Sync> FromRequestParts<S> for Person {
    type Rejection = AuthError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self> {
        match Principal::from_request_parts(parts, state).await? {
            Principal::Person(identity) => Ok(Self(identity)),
            Principal::Grant(_) => Err(AuthError::Forbidden),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Zone {
    /// Static files the signed-out page needs.
    Public,
    /// The page a link opens. Same bytes whether the link is good, used or made up.
    Invite,
    /// Sign-in calls.
    SignIn,
    /// A person's own settings. No app passwords.
    Account,
    /// Owner and admin pages and calls. No app passwords.
    Manage,
    Reader(Protocol),
    Content,
    /// Not a path any honest client sends.
    Malformed,
}

fn under(path: &str, root: &str) -> bool {
    path.strip_prefix(root)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn zone(auth: &Auth, method: &Method, raw: &str) -> Zone {
    // Undo every spelling of a path a file server or proxy might accept, so an odd spelling
    // can only land in a stricter zone.
    let mut path = raw.to_owned();
    for _ in 0..3 {
        path = percent_decode_str(&path).decode_utf8_lossy().into_owned();
    }
    let path = path.replace('\\', "/").to_lowercase();
    if path.split('/').any(|part| matches!(part, "." | "..")) || path.contains('\0') {
        return Zone::Malformed;
    }
    let mut simple = String::from("/");
    simple.push_str(
        &path
            .split('/')
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("/"),
    );
    if ["/admin", "/api/admin", "/api/owner"]
        .iter()
        .any(|root| under(&simple, root))
    {
        return Zone::Manage;
    }
    if under(&simple, "/api/account") {
        return Zone::Account;
    }
    for (root, protocol) in [
        ("/opds", Protocol::Opds),
        ("/koreader", Protocol::Koreader),
        ("/kobo", Protocol::Kobo),
    ] {
        if under(&simple, root) {
            return Zone::Reader(protocol);
        }
    }
    // Looser zones match only the exact spelling.
    if raw == "/invite" {
        return Zone::Invite;
    }
    if raw.starts_with("/api/auth/") {
        return Zone::SignIn;
    }
    let listed = |entry: &String| match entry.strip_suffix('/') {
        Some(_) => raw.starts_with(entry.as_str()),
        None => raw == entry,
    };
    if matches!(*method, Method::GET | Method::HEAD)
        && auth.0.config.public_paths.iter().any(listed)
    {
        return Zone::Public;
    }
    Zone::Content
}

/// `__Host-` cookies cannot be set or overwritten by another subdomain or over plain HTTP.
pub(crate) fn cookie_name(auth: &Auth) -> &'static str {
    if auth.0.config.is_https() {
        "__Host-readwan"
    } else {
        "readwan"
    }
}

pub(crate) fn session_cookie(auth: &Auth, headers: &HeaderMap) -> Option<String> {
    let name = cookie_name(auth);
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(key, value)| *key == name && !value.is_empty())
        .map(|(_, value)| value.to_owned())
}

fn host_header(headers: &HeaderMap) -> Option<Url> {
    let host = headers.get(HOST)?.to_str().ok()?;
    Url::parse(&format!("http://{host}")).ok()
}

fn is_loopback_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(name)) => name == "localhost",
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// Local instances have no fixed address, so a hostile page could point its own domain at them
/// (DNS rebinding). Only the configured name, loopback names and bare IPs are answered.
fn host_allowed(auth: &Auth, headers: &HeaderMap) -> bool {
    if auth.0.config.mode == AuthMode::Friends {
        return true;
    }
    host_header(headers).is_some_and(|url| {
        is_loopback_host(&url)
            || matches!(url.host(), Some(Host::Ipv4(_) | Host::Ipv6(_)))
            || url.host_str() == auth.0.config.origin.host_str()
    })
}

/// Changes must come from this instance's own pages.
fn same_origin(auth: &Auth, headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(ORIGIN).and_then(|value| value.to_str().ok()) else {
        return false;
    };
    if origin == auth.0.config.origin_text() {
        return true;
    }
    // On a local instance `host_allowed` has already vouched for the Host header.
    auth.0.config.mode == AuthMode::Local
        && headers
            .get(HOST)
            .and_then(|host| host.to_str().ok())
            .is_some_and(|host| origin == format!("http://{host}"))
}

fn peer(parts: &Parts) -> Option<IpAddr> {
    parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip().to_canonical())
}

/// The visitor's address, for attempt limits only.
pub(crate) fn client_ip(auth: &Auth, parts: &Parts) -> Option<IpAddr> {
    let forwarded = auth.0.config.client_ip_header.as_ref().and_then(|name| {
        parts
            .headers
            .get(name)?
            .to_str()
            .ok()?
            .rsplit(',')
            .next()?
            .trim()
            .parse()
            .ok()
    });
    forwarded.or_else(|| peer(parts))
}

/// Someone at the machine itself: a direct loopback connection, to a loopback name, that no
/// proxy admits to having forwarded.
fn at_this_machine(parts: &Parts) -> bool {
    let proxied = [
        "forwarded",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-real-ip",
        "via",
    ]
    .iter()
    .any(|name| parts.headers.contains_key(*name));
    !proxied
        && peer(parts).is_some_and(|ip| ip.is_loopback())
        && host_header(&parts.headers).is_some_and(|url| is_loopback_host(&url))
}

impl Auth {
    /// Put `app` behind sign-in and add the sign-in, account and owner routes. Handlers read who
    /// is asking with [`Principal`] or [`Person`].
    ///
    /// Serve the result with `into_make_service_with_connect_info::<SocketAddr>()`. Without
    /// it, attempt limits are shared by everyone and local mode always asks for a password.
    pub fn guard(&self, app: Router) -> Router {
        let everything = http::routes(self.clone()).merge(app);
        // One catch-all in front. Wrapping the routes themselves would let the router add an
        // `Allow` or `Content-Length` header to known paths, telling a stranger which exist.
        Router::new()
            .fallback_service(everything)
            .layer(middleware::from_fn_with_state(self.clone(), check))
    }

    async fn person_asking(&self, parts: &Parts) -> Result<Option<Identity>> {
        if let Some(token) = session_cookie(self, &parts.headers)
            && let Some(identity) = self.session(&token).await?
        {
            return Ok(Some(identity));
        }
        if self.0.config.mode == AuthMode::Local && at_this_machine(parts) {
            let mut db = self.0.read_pool.acquire().await?;
            return self.implicit_owner(&mut db).await;
        }
        Ok(None)
    }

    async fn admit_request(&self, zone: Zone, parts: &Parts) -> Result<Option<Principal>> {
        let headers = &parts.headers;
        if !host_allowed(self, headers) {
            return Err(AuthError::Forbidden);
        }
        let grant_only = match zone {
            Zone::Reader(protocol) => Some(protocol),
            Zone::Content if api_secret(headers).is_some() => Some(Protocol::Api),
            _ => None,
        };
        if let Some(protocol) = grant_only {
            let secret = presented_secret(protocol, headers, parts.uri.path())
                .ok_or(AuthError::SignedOut)?;
            let grant = self.grant(protocol, &secret).await?;
            return match grant {
                Some(grant) => Ok(Some(Principal::Grant(grant))),
                None => Err(AuthError::SignedOut),
            };
        }
        // Refused before anything is looked up, even alongside an owner's own session, so an
        // app password can never be part of a management request.
        let cookie = session_cookie(self, headers);
        if matches!(zone, Zone::Manage | Zone::Account) && carries_grant(headers, cookie.as_deref())
        {
            return Err(AuthError::Forbidden);
        }
        let changes = !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS);
        if changes && !same_origin(self, headers) {
            return Err(AuthError::Forbidden);
        }
        match zone {
            Zone::Public | Zone::Invite | Zone::SignIn => Ok(None),
            Zone::Malformed => Err(AuthError::BadRequest("Bad request.")),
            Zone::Reader(_) | Zone::Content | Zone::Account | Zone::Manage => {
                let person = self
                    .person_asking(parts)
                    .await?
                    .ok_or(AuthError::SignedOut)?;
                if zone == Zone::Manage && !may_manage_anyone(authority(&person)) {
                    return Err(AuthError::Forbidden);
                }
                Ok(Some(Principal::Person(person)))
            }
        }
    }

    /// The signed-out answer. It depends on nothing but the kind of client asking.
    fn signed_out(&self, zone: Zone, path: &str) -> Response {
        match zone {
            Zone::Reader(Protocol::Opds) => (
                [(
                    WWW_AUTHENTICATE,
                    "Basic realm=\"Sign in\", charset=\"UTF-8\"",
                )],
                AuthError::SignedOut,
            )
                .into_response(),
            Zone::Reader(_) | Zone::Account => AuthError::SignedOut.into_response(),
            _ if path.starts_with("/api/") => AuthError::SignedOut.into_response(),
            _ => self.page(StatusCode::UNAUTHORIZED),
        }
    }

    fn page(&self, status: StatusCode) -> Response {
        (
            status,
            [(CONTENT_TYPE, "text/html; charset=utf-8")],
            self.0.config.signed_out_page.clone(),
        )
            .into_response()
    }
}

async fn check(State(auth): State<Auth>, request: Request, next: Next) -> Response {
    let zone = zone(&auth, request.method(), request.uri().path());
    let (mut parts, body) = request.into_parts();
    // Only the guard says who is asking.
    parts.extensions.remove::<Principal>();
    let mut response = match auth.admit_request(zone, &parts).await {
        Ok(_) if zone == Zone::Invite && matches!(parts.method, Method::GET | Method::HEAD) => {
            auth.page(StatusCode::OK)
        }
        Ok(principal) => {
            if let Some(principal) = principal {
                parts.extensions.insert(principal);
            }
            next.run(Request::from_parts(parts, body)).await
        }
        Err(AuthError::SignedOut) => auth.signed_out(zone, parts.uri.path()),
        Err(error) => error.into_response(),
    };
    harden(response.headers_mut(), zone);
    response
}

fn harden(headers: &mut HeaderMap, zone: Zone) {
    let fixed = [
        (HeaderName::from_static("x-robots-tag"), "noindex, nofollow"),
        (REFERRER_POLICY, "no-referrer"),
        (X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ];
    for (name, value) in fixed {
        headers.insert(name, HeaderValue::from_static(value));
    }
    headers
        .entry(X_FRAME_OPTIONS)
        .or_insert(HeaderValue::from_static("DENY"));
    let no_store = HeaderValue::from_static("no-store");
    match zone {
        // Book pages and static files may choose their own caching.
        Zone::Public | Zone::Content | Zone::Reader(_) => {
            headers.entry(CACHE_CONTROL).or_insert(no_store);
        }
        _ => {
            headers.insert(CACHE_CONTROL, no_store);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AuthConfig;

    #[tokio::test]
    async fn odd_spellings_never_reach_a_looser_zone() {
        let dir = tempfile::tempdir().unwrap();
        let config = AuthConfig::new(AuthMode::Friends, "https://books.example.com", "Books")
            .unwrap()
            .with_public_paths(["/assets/", "/manifest.webmanifest"]);
        let auth = Auth::open(dir.path().join("auth.db"), config)
            .await
            .unwrap();
        let cases = [
            ("/admin", Zone::Manage),
            ("/admin/", Zone::Manage),
            ("/ADMIN/people", Zone::Manage),
            ("//admin", Zone::Manage),
            ("/%61dmin", Zone::Manage),
            ("/%2561dmin", Zone::Manage),
            ("/api/owner/accounts", Zone::Manage),
            ("/api//owner/accounts", Zone::Manage),
            ("/api/admin/x", Zone::Manage),
            ("/administrator", Zone::Content),
            ("/api/account", Zone::Account),
            ("/api/account/devices", Zone::Account),
            ("/opds/v1.2/catalog", Zone::Reader(Protocol::Opds)),
            ("/koreader/syncs/progress", Zone::Reader(Protocol::Koreader)),
            ("/kobo/secret/v1", Zone::Reader(Protocol::Kobo)),
            ("/invite", Zone::Invite),
            ("/invite/x", Zone::Content),
            ("/api/auth/login/begin", Zone::SignIn),
            ("/api/auth/../owner/accounts", Zone::Malformed),
            ("/assets/%2e%2e/admin", Zone::Malformed),
            ("/assets/app.js", Zone::Public),
            ("/assetsx", Zone::Content),
            ("/manifest.webmanifest", Zone::Public),
            ("/manifest.webmanifest/x", Zone::Content),
            ("/", Zone::Content),
            ("/api/library", Zone::Content),
        ];
        for (path, expected) in cases {
            assert_eq!(zone(&auth, &Method::GET, path), expected, "{path}");
        }
        assert_eq!(zone(&auth, &Method::POST, "/assets/app.js"), Zone::Content);
    }
}
