use url::{Host, Url};

use crate::error::{AuthError, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthMode {
    /// One owner. No sign-in on the same machine unless a password is set; a password is
    /// required from anywhere else.
    Local,
    /// Invited people with passkeys. HTTPS only.
    Friends,
}

/// Instance settings. Nothing about the instance is hard-coded: name, address and passkey
/// domain all come from here.
#[derive(Debug, Clone)]
pub struct AuthConfig {
    pub(crate) mode: AuthMode,
    pub(crate) instance_name: String,
    pub(crate) origin: Url,
    pub(crate) rp_id: String,
    pub(crate) push_contact: String,
    pub(crate) signed_out_page: String,
    pub(crate) public_paths: Vec<String>,
    pub(crate) client_ip_header: Option<String>,
}

const DEFAULT_SIGNED_OUT_PAGE: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
<meta name=\"robots\" content=\"noindex, nofollow\"><title>Sign in</title></head>\
<body><main><h1>Sign in</h1></main></body></html>";

impl AuthConfig {
    pub fn new(mode: AuthMode, origin: &str, instance_name: &str) -> Result<Self> {
        let origin = Url::parse(origin)
            .map_err(|_| AuthError::BadRequest("The instance address is not a valid URL."))?;
        let Some(host) = origin.host() else {
            return Err(AuthError::BadRequest("The instance address needs a host."));
        };
        if !matches!(origin.scheme(), "http" | "https")
            || origin.path() != "/"
            || origin.query().is_some()
            || origin.fragment().is_some()
            || !origin.username().is_empty()
            || origin.password().is_some()
        {
            return Err(AuthError::BadRequest(
                "The instance address must look like https://books.example.com.",
            ));
        }
        if mode == AuthMode::Friends {
            if origin.scheme() != "https" {
                return Err(AuthError::BadRequest("Passkeys need an HTTPS address."));
            }
            if !matches!(host, Host::Domain(_)) {
                return Err(AuthError::BadRequest(
                    "Passkeys need a domain name, not an IP address.",
                ));
            }
        }
        let name = instance_name.trim();
        if name.is_empty() || name.chars().count() > 50 || name.chars().any(char::is_control) {
            return Err(AuthError::BadRequest(
                "The instance name must be 1 to 50 characters.",
            ));
        }
        Ok(Self {
            mode,
            instance_name: name.to_owned(),
            rp_id: host.to_string(),
            push_contact: origin.origin().ascii_serialization(),
            origin,
            signed_out_page: DEFAULT_SIGNED_OUT_PAGE.to_owned(),
            public_paths: Vec::new(),
            client_ip_header: None,
        })
    }

    /// Use a parent domain as the passkey domain, so passkeys survive moving between its
    /// subdomains. Changing it later invalidates every existing passkey.
    pub fn with_rp_id(mut self, rp_id: &str) -> Result<Self> {
        let host = self.origin.host_str().unwrap_or_default();
        let parent = rp_id.contains('.') && host.ends_with(&format!(".{rp_id}"));
        if host != rp_id && !parent {
            return Err(AuthError::BadRequest(
                "The passkey domain must be the instance host or a parent of it.",
            ));
        }
        self.rp_id = rp_id.to_owned();
        Ok(self)
    }

    /// `mailto:` or `https:` contact that push services may use to reach the operator.
    /// Defaults to the instance address.
    pub fn with_push_contact(mut self, contact: &str) -> Result<Self> {
        if !contact.starts_with("mailto:") && !contact.starts_with("https://") {
            return Err(AuthError::BadRequest(
                "The push contact must start with mailto: or https://.",
            ));
        }
        self.push_contact = contact.to_owned();
        Ok(self)
    }

    /// The one page every signed-out visitor gets, whatever address they open.
    pub fn with_signed_out_page(mut self, html: impl Into<String>) -> Self {
        self.signed_out_page = html.into();
        self
    }

    /// Static files the signed-out page needs. An entry ending in `/` covers everything
    /// below it; any other entry matches exactly. Never list anything about the library here.
    pub fn with_public_paths(mut self, paths: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.public_paths = paths.into_iter().map(Into::into).collect();
        self
    }

    /// Header set by a trusted reverse proxy that carries the visitor's address. Only set this
    /// when every request passes through that proxy. Used for attempt limits only.
    pub fn with_client_ip_header(mut self, header: &str) -> Self {
        self.client_ip_header = Some(header.to_ascii_lowercase());
        self
    }

    pub fn is_https(&self) -> bool {
        self.origin.scheme() == "https"
    }

    pub(crate) fn origin_text(&self) -> String {
        self.origin.origin().ascii_serialization()
    }

    /// The token travels after `#`, which browsers never send to a server. Link previews,
    /// proxies and access logs therefore see only `/invite`.
    pub(crate) fn link(&self, token: &str) -> String {
        format!("{}/invite#{token}", self.origin_text())
    }
}
