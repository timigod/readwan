# readwan-server

The `readwan` binary: library, reading, sync and e-reader protocols behind one sign-in.

```sh
readwan serve --library-dir ~/Books                       # local, http://localhost:8080
readwan serve --mode friends --public-url https://books.example.com
readwan owner-link --mode friends --public-url https://books.example.com
readwan set-password                                      # local mode, reads READWAN_PASSWORD or stdin
readwan import ~/Webtoons                                 # index in place
```

Every option is also a `READWAN_*` variable. See `readwan serve --help`.

Readwan converts RAR4 and RAR5 comics to CBZ and checks each page. Incoming files
move into the library as CBZ. `readwan import` leaves the original in place and
stores the CBZ in `converted` under the data directory.

## Routes

Everything is behind `readwan-auth`, which adds its own `/api/auth`, `/api/account` and `/api/owner` routes. Before
sign-in a page can only ask `/api/auth/capabilities`.

| Route | App password scope |
| --- | --- |
| `GET /api/capabilities` | any |
| `GET /api/library?q=&format=&sort=title\|added\|recent&limit=&offset=` | browse |
| `GET /api/editions/{id}/manifest`, `/cover` | browse |
| `GET /api/editions/{id}/pages/{index}?max_width=`, `/file` | download |
| `GET /api/sync/state?since_revision=&edition_id=`, `POST /api/sync/ops` | progress |
| `GET, POST /api/requests`, `PATCH /api/requests/{id}` | people only; absent without a webhook |
| `POST /api/owner/import-now` | owner only |
| `GET /opds`, `/opds/new`, `/opds/shelves/{format}`, `/opds/search?q=`, `/opds/editions/{id}` | browse; absent until enabled |
| `GET /opds/editions/{id}/cover`, `/opds/editions/{id}/file` | browse, download |
| `GET /koreader/users/auth`, `GET /koreader/syncs/progress/{hash}`, `PUT /koreader/syncs/progress` | progress |

An app password's `library_ids` are formats: `manga`, `webtoon`, `comic`, `epub`, `pdf`.

## Shelf visibility and edits

A passwordless local instance trusts only connections from the server's own
loopback interface. A connection through a container port can arrive from a
different address. Set a password or use friends mode for network access.

`GET /api/library` omits hidden editions and reports the signed-in account's
`hiddenCount` within its allowed libraries. Use `include_hidden=1` or
`include_hidden=true` for both, or `status=hidden` for hidden editions alone.
Send `{"hidden":false}` to `POST /api/editions/{id}/hide` to restore an edition.

Each item has `manifestRevision` and `coverRevision`. Send the manifest revision
as `expectedRevision` in JSON or as a numeric `If-Match` header when using
`PATCH /api/library/editions/{id}`, `DELETE /api/library/editions/{id}` or
`POST /api/library/editions/{id}/replace`. DELETE also accepts
`?expected_revision=...`. A stale revision returns 409 with the current
`manifestRevision`. Reload the item before retrying. Deleting an edition can
remove its original files. Keep backups and mount an existing collection
read-only if Readwan should never write to it. Managed imports need a writable library.

## Sync

```json
{ "ops": [
  { "opId": "…", "editionId": "…", "type": "progress",
    "op": { "epoch": 1, "kind": "passive", "locator": { "fraction": 0.4, "canonical": "p:12" } } },
  { "opId": "…", "editionId": "…", "type": "annotation",
    "op": { "kind": "delete", "id": "…", "baseRevision": 3 } }
] }
```

`op` is a `ProgressOp` or `AnnotationOp` from `packages/core/sync-contract.ts`; `eventId` defaults to `opId`. Each
operation is answered `applied`, `duplicate` or `rejected` with a `reason`, and the reply holds the current state of
everything it touched. Repeat a batch freely: an `opId` counts once per person. Keep `revision` and send it back as
`since_revision`.

A page position is `p:` and the page's index from 0. KOReader's place in an EPUB arrives as `koreader:` and its own
locator, which only KOReader can open. Use the fraction for those.

## Incoming books

Write to `incoming/temporary`, then rename into `incoming/ready`. Good files move to the library with their folders
kept. Bad ones move to `incoming/quarantine` with a `.error.txt` beside them. `.cbz` files are manga unless a folder
is called `webtoons`, `manhwa` or `comics`, or the file says otherwise.

The index uses embedded titles, authors, language and series when present. Missing titles
and authors fall back to the cleaned filename. Readwan caches JPEG thumbnails in
`<data-dir>/covers` from the declared comic cover or first page, the EPUB cover image
(including SVG), or the PDF title page. A book with no usable artwork has `hasCover: false`.
PDFs and comics count pages. Reflowable EPUBs use the print page list where available
and otherwise count spine entries, since screen pages depend on the reader's layout.
An older library refreshes its metadata on the next scan without losing reading positions.

## Discover and acquire books

**Find** is on by default on a fresh server. It searches Open Library and Apple Books for books,
Apple Books for comics, and AniList, MangaDex and MangaUpdates for manga and webtoons.
None of these catalogues needs a key.

Set `READWAN_ACQUIRE_ENABLED=false` or `--acquire-enabled=false` to turn off
Find. This overrides all provider settings.

Hardcover adds books. Grand Comics Database (GCD), Metron and Comic Vine add
comic records and art. These optional catalogues require credentials or an
explicit endpoint.
AniList lookups use the non-commercial API on demand with expiring cache entries.
Use `anilist_url` to override the GraphQL endpoint in a test configuration.

After catalogue artwork and Open Library ISBN lookups miss, the cover proxy
can ask Apple Books for a US ebook cover. This sends the title and, for
comics, the run year. It sends no reader or account information. Set
`itunes_enabled = false` to turn this off. A custom catalogue endpoint leaves
this lookup enabled. Set `itunes_url` to override the Apple Books search endpoint.
A loopback search endpoint also serves the artwork paths for isolated tests.

To download files into your library, connect a signed source or an indexer with
a transfer service. Without a matching copy, the request needs attention.
The request webhook is independent.

| Environment variable | Command line | Meaning |
| --- | --- | --- |
| `READWAN_ACQUIRE_ENABLED` | `--acquire-enabled[=false]` | Explicit false overrides all provider settings |
| `READWAN_ACQUIRE_CONFIG` | `--acquire-config` | Path to JSON or TOML |
| `READWAN_HARDCOVER_KEY_FILE` | `--hardcover-key-file` | Hardcover token file |
| `READWAN_METRON_USER` | `--metron-user` | Optional account label, never sent to Metron |
| `READWAN_METRON_PASSWORD_FILE` | `--metron-password-file` | Metron API token file for bearer authentication |
| `READWAN_COMICVINE_KEY_FILE` | `--comicvine-key-file` | Comic Vine key file |
| `READWAN_SABNZBD_URL` | `--sabnzbd-url` | SABnzbd endpoint including /api |
| `READWAN_SABNZBD_KEY_FILE` | `--sabnzbd-key-file` | SABnzbd key file |
| `READWAN_TORBOX_KEY_FILE` | `--torbox-key-file` | TorBox token file |
| `READWAN_MIN_FREE_GIB` | `--min-free-gib` | Free space to keep after a SABnzbd transfer, default 100 GiB |
| `READWAN_FRIEND_ACTIVE_CAP` | `--friend-active-cap` | Requests per friend until cancelled or first read, default 5 |
| `READWAN_AUTO_APPROVE_FRIENDS` | `--auto-approve-friends[=false]` | Skip review for friends, default false |

### Configuration file

Use only the sections needed. JSON uses the same names and arrays as this TOML example.
For each credential choose a file or the name of an environment variable. Keep secret
files outside the library and web folders. File paths in this document are relative
to its directory. Individual options above override the file and use the process working
directory for relative paths. Use HTTPS or a trusted local connection. Endpoint URLs
cannot contain credentials, query strings or fragments.

```toml
[hardcover]
key_file = "keys/hardcover"

[metron]
password_file = "keys/metron-token"

[comicvine]
key_env = "BOOKS_COMICVINE_KEY"

[[indexers]]
id = "books"
url = "https://feeds.example.org/api"
key_env = "BOOKS_FEED_KEY"

[sabnzbd]
url = "http://127.0.0.1:8081/api"
key_file = "keys/sabnzbd"
spool = "/downloads/completed"

[torbox]
key_file = "keys/torbox"

[[source_providers]]
id = "archive"
url = "https://books.example.org"
secret_file = "keys/archive"
```

Give each Newznab or Torznab indexer and signed source a unique `id`. SABnzbd must
report completed files under the shared `spool` path as seen by Readwan. Its default
is `<data-dir>/acquisition/spool`. Keep the spool and acquisition folder separate
from the watched library and incoming folders. Signed sources implement
`POST /v1/search` and `POST /v1/fetch`. They can stream a file or place it in
`<data-dir>/acquisition/incoming/ready/<job_id>/` and return its basename as `ready_path`.
Only verified files go to the library. Back up `<data-dir>/acquire.db` with the
data directory. Restarting resumes pending transfers and unfinished imports.

### Reader API

Check `discoverEnabled` and `acquireEnabled` in `GET /api/capabilities`. Disabled routes
return 404. Sign in as a person. App passwords receive 403.

* `GET /api/acquire/search?q=...&format=...&lang=en` (also `/api/discover`)
  returns ranked `works`, `providers`, `partial` and `failedFamilies`. Omit the
  format for all catalogues or use `book`, `manga`, `webtoon` or `comic`.
  English is the default. Use `any` or `all` for all languages. Keep the server
  order. One card can represent several printings and catalogues. Use
  `secondaryFormats` for other formats and show the linked source credits.
  `coverPresent` indicates an artwork candidate. A dated comic run with a
  publisher and numbered releases can use the proxy even without inline art.
  When no source is available, `coverPresent` is false and `coverUrl` is null.
  The proxy returns 404 if no matching image can be verified.
* `GET /api/acquire/canonical/{workKey}` returns the combined title sheet.
  Follow its `sections` and use the selected unit's `workId` and `editionId`
  when available. Separate bindings and runs keep their own ownership.
  Book cards and title sheets include `isbns`, the combined set of valid
  ISBNs in ISBN-13 form. The sheet lists the same ISBN once across catalogues.
  The signed-in cover proxy is also available at `/api/acquire/covers/{workKey}`.
* Both requests and follows accept an optional `language`, for example `"en"`.
  This controls copy selection and verification independently of search.
* `GET /api/acquire/requests/events` streams a snapshot and subsequent changes.
  Requests needing attention include a reader-facing `reason`. Managers can
  inspect `GET /api/acquire/requests/{id}/candidates` and send `candidateId`
  and `revision` to `POST /api/acquire/requests/{id}/grab`. Only offer
  `eligible` copies. Mark `current` as owned. Stale or unavailable picks return 409.
* `GET /api/discover/work/{provider}/{externalId}` returns the work, `workId`, `editions`
  and the signed-in reader's `follow`. Each edition has a `span` with `kind`, `start`
  and `end`. Ownership includes parts held in collections. Count-only catalogues
  supply numbered choices without an edition ID.
* `POST /api/acquire/requests` accepts `{"workId":"..."}` for a book or first unit.
  Add `"editionId":"..."`, a returned `span`, or `"unitKind":"volume","number":2`.
  A request selects the part the edition contains. It does not guarantee a particular
  printing. A `provider` and `externalId` pair can replace `workId` in requests and follows.
  A full cap or an already owned book returns 409.
* `GET /api/acquire/requests` returns `requests` with a displayable `stage` and the shelf
  `editionId` once ready. Friends see their own requests. Owners and delegated admins
  see everyone's requests, failure status and available actions. Their own requests
  are approved automatically.
* Owners and delegated admins can `POST /api/acquire/requests/{id}/approve`,
  `/decline` or `/retry`. They or the requester can cancel an active request with
  `DELETE /api/acquire/requests/{id}`. A ready book triggers a Web Push notification
  to the requester when push is enabled. Temporary failures are retried after five minutes.
* `GET /api/acquire/follows` returns the reader's `follows`. `POST` to the same address
  with a series target to follow it. `PATCH /api/acquire/follows/{id}` changes
  `paused`, `policy`, `lookaheadUnits`, `prefetchThresholdFraction` or
  `upgradeChaptersToVolumes`. `DELETE` there stops following.
  The default `pilot_rolling` policy asks for the first unit, then the next one at
  60% reading progress via `POST /api/sync/ops`. Friend review and caps still apply.
  The other policies are `all_released` and `ongoing_only`.

## Request webhook

`POST` with JSON: `event` (`request.created` or `request.updated`), `deliveryId`, `instanceName`, `request`. With a
secret set, `X-Readwan-Signature-256` is `sha256=` and the hex HMAC-SHA256 of the body. Any 2xx answer counts as
received. Failures are tried again for about two days with the same `X-Readwan-Delivery`.

## Reading questions and private Margin sync

The routes are on by default. Set `READWAN_COMPANION_ENABLED=false` to turn them off.
They require a signed-in reader. App passwords cannot use them.
No answering service is funded or configured by default. Ask needs a personal
connection or access to an owner's shared connection. The reader sends the
selected text or images and permitted context with the question. The service
may receive those materials even when the conversation is never saved.

### Connections

`GET /api/account/companion/status` reports the active source. A personal connection takes
priority over a shared one. A failed request never switches accounts or uses a different key.

Send `provider` and `key` to `POST /api/account/companion/connect` for a hosted service.
Choose `responses_api` for OpenAI, `messages_api` for Anthropic or `gemini_api` for Gemini.
The server uses the provider's endpoint by default. An optional `baseUrl` must use public
HTTPS. Use a base ending in `/v1` for Responses or Messages, or `/v1beta` for Gemini.
The server also accepts full Responses and Messages URLs. `modelId` and `thinkingDepth`
are optional. A model with vision can read an image attached to a question.

For `local`, the service must run on the Readwan server's loopback interface. In Docker this means
the Readwan container itself. The default is Ollama at `http://127.0.0.1:11434`. For LM Studio, use its local Responses base, such
as `http://localhost:1234/v1`. A key is optional.

For a subscription, send `provider` to `POST /api/account/companion/device/start`.
Show `prerequisiteNote` and open `verificationUrl` on the reader's phone or computer.
No client registration or local callback listener is required.

- `device_openai` uses a ChatGPT subscription. Enable Device code authentication under
  Settings, then Security. Enter `userCode` on the verification page. Poll
  `GET /api/account/companion/device/poll/{sessionId}` every `intervalSeconds` until the
  status changes from `pending`.
- `device_anthropic` uses a Claude subscription. Approve access and copy the entire
  one-time code, including the part after `#`.
- `device_google` uses Google Antigravity. Google [prohibits third-party access](https://antigravity.google/terms)
  through this sign-in and may suspend the account. After approval, copy the code from
  the Google callback page or use the full callback URL.

For either browser code, send `sessionId` and `code` to
`POST /api/account/companion/device/complete`. Only the reader who started sign-in can
finish it. Readwan stores keys and rotating subscription credentials encrypted per account
in `auth.db` using `companion.key`. It does not use a shared login directory.

`PUT /api/account/companion/model` takes `audience`, `modelId` and `thinkingDepth`.
Only owners can set `audience` to `friends`. Device subscriptions stay personal.
`DELETE /api/account/companion/connection` disconnects the reader and keeps their notes.

To provision the first owner at startup, set `READWAN_ASK_PROVIDER` and `READWAN_ASK_MODEL`.
Use `READWAN_ASK_EFFORT` and `READWAN_ASK_URL` to override the defaults. Set
`READWAN_ASK_KEY_FILE` to a file outside the library and web folders. For a separate
shared connection use the corresponding `READWAN_ASK_FRIENDS_*` variables, including
`READWAN_ASK_FRIENDS_EFFORT`. Both sets accept the three key providers and `local`.
Settings are applied again on restart.

Only operators can configure private hosted endpoints, including HTTP on a private network
or tailnet. For a private Responses endpoint that handles authentication itself, set the
URL explicitly and omit the key file or leave it empty. Readwan sends no authorization
header in that case. Local services still require loopback.

Owners can list friends and shared question counts with `GET /api/owner/companion/friends`.
Send `enabled` to `PUT /api/owner/companion/friends/{accountId}` to change one grant.
Send `shareWithNewFriends` to `PUT /api/owner/companion/sharing` to change future grants.

### Questions and saved notes

`POST /api/companion/ask` takes a `CompanionAskRequest` up to 2 MiB and streams
`CompanionAskEvent` objects as server-sent events. The types live in
`packages/core/companion-contract.ts`. Asking does not save a conversation.

`GET /api/companion/state?since_revision=0` returns `revision` and `threads`, including removals.
Keep the revision from that read for the next pull. `POST /api/companion/ops` accepts an
`ops` array. Every operation needs an `opId`, unique per reader and stable across retries.

| Change | Additional fields |
| --- | --- |
| Save | `expectedHead` (0 for a new thread) and `thread`, a `CompanionThreadRecord` |
| Append | `expectedHead`, `threadId` and `turn`, a `CompanionTurnRecord` |
| Remove | `kind: "delete"` and `threadId` |

An accepted write advances the thread head by one. A stale head returns HTTP 409 and rolls
back the batch. Fetch the latest state before retrying. Removal wins permanently for that ID.

Back up `companion.key` securely alongside the account database. Losing it makes encrypted
credentials and notes unreadable. Readwan has no owner route to read someone else's notes.
The server handles plaintext during use, and the answering service may retain requests.
