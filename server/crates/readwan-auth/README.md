# readwan-auth

Accounts, passkeys, device limits, revocation and Web Push for Readwan.

## Use

```rust,ignore
let config = AuthConfig::new(AuthMode::Friends, "https://books.example.com", "My library")?
    .with_public_paths(["/assets/", "/manifest.webmanifest", "/sw.js"])
    .with_signed_out_page(index_html);
let auth = Auth::open("readwan-auth.db", config).await?;

let app = auth.guard(library_routes);
axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await?;
```

`guard` adds the routes below and puts everything else behind sign-in, including paths that do not
exist. Handlers read who is asking with the `Principal` extractor (a person or an app password) or
`Person` (people only). A handler serving an app password must check
`principal.may(Scope::Download, library_id)`.

`Auth::owner_link` is for the server's command line. It prints the link that gives the owner a first
passkey, or lets a locked-out owner back in. It is not reachable over HTTP.

## Modes

| Mode | Address | Sign-in |
| --- | --- | --- |
| `Local` | HTTP or HTTPS | None on the same machine until a password is set. A password from anywhere else. |
| `Friends` | HTTPS domain | Passkeys, by invitation. |

In a container the visitor never looks local, so a local instance there needs a password
(`Auth::set_password_from_host`). Set one behind any reverse proxy too.

## Rules worth knowing

- Links look like `/invite#token`. Browsers never send the part after `#`, so link previews and
  access logs do not see it. The page reads it and posts it to `/api/auth/link/begin`.
- A link is spent only when a verified passkey comes back, in the transaction that uses it.
- Kobo readers only accept a server address, so their secret is in the path: `/kobo/{secret}/...`.
  Do not log those paths.
- A device is one slot. A browser tab and the Home Screen app of one phone can share a slot; there
  is at most one session of each on it.
- Browser sessions, `opds`, `koreader` and `kobo` app passwords use a slot. An `api` app password
  belongs to the browser that made it.
- Removing someone, or recovering their account, moves `auth_epoch`. Every session and app password
  lookup compares it.
- A request already being answered when someone is removed finishes. The next one is refused.

## Routes

Every change needs a matching `Origin` header. Bodies are JSON. Errors are `{"error": "..."}`.

| Route | Who |
| --- | --- |
| `GET /invite` | anyone, always the same page |
| `GET /api/auth/capabilities` | anyone |
| `POST /api/auth/login/begin`, `/login/finish` | anyone |
| `POST /api/auth/link/begin`, `/link/finish` | anyone with a link |
| `POST /api/auth/slot` | anyone who was just offered a slot |
| `POST /api/auth/password` | anyone, local mode |
| `GET /api/account`, `POST /name`, `/logout`, `/password`, `/add-device` | signed in |
| `GET /api/account/devices`, `DELETE /{id}`, `POST /{id}/link` | signed in |
| `GET /api/account/passkeys`, `DELETE /{id}` | signed in |
| `GET, POST /api/account/grants`, `DELETE /{id}` | signed in |
| `GET, POST, PATCH, DELETE /api/account/push` | signed in |
| `GET /api/owner/accounts`, `POST /{id}/limit`, `/role`, `/revoke`, `/recovery` | owner, admin |
| `GET /api/owner/accounts/{id}/devices`, `DELETE /{id}/devices/{device}` | owner, admin |
| `GET, POST /api/owner/invites`, `DELETE /{id}` | owner, admin |

A finished sign-in answers `200 {"status":"signed_in"}` with a cookie, or
`409 {"status":"device_limit","slot","limit","devices"}`. Post the slot back to `/api/auth/slot`
within five minutes with `action` `replace` or `link` and a `device_id`.
