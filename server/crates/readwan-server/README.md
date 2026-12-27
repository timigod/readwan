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

## Request webhook

`POST` with JSON: `event` (`request.created` or `request.updated`), `deliveryId`, `instanceName`, `request`. With a
secret set, `X-Readwan-Signature-256` is `sha256=` and the hex HMAC-SHA256 of the body. Any 2xx answer counts as
received. Failures are tried again for about two days with the same `X-Readwan-Delivery`.

## Reading questions and private Margin sync

The routes are on by default. Set `READWAN_COMPANION_ENABLED=false` to turn them off.
They require a signed-in reader. App passwords cannot use them.

### Connections

`GET /api/account/companion/status` reports the active source. A reader's personal connection
takes priority. `POST /api/account/companion/connect` accepts `provider` (`local`, `responses_api`
or `messages_api`), `baseUrl`, `key`, `modelId` and `thinkingDepth`. The last two are optional.
A local service runs on the server's loopback interface. The default is `http://127.0.0.1:11434`.
A hosted service uses an HTTPS base such as `https://example.org/v1`.

For device sign-in, send `provider` to `POST /api/account/companion/device/start`. Show the
prerequisite and verification URL. Poll `GET /api/account/companion/device/poll/{sessionId}`
at the returned interval. For a browser code, send `sessionId` and `code` to
`POST /api/account/companion/device/complete`. The browser flow needs an eligible public
client registration (`READWAN_ASK_PKCE_CLIENT_ID`) or a compatible loopback runtime
(`READWAN_ASK_PKCE_RUNTIME_URL`) that handles authorization, code exchange, models and messages.
Signing in for identity alone does not give permission to ask questions.

`PUT /api/account/companion/model` takes `audience`, `modelId` and `thinkingDepth`.
Only owners can set `audience` to `friends`. Device subscriptions stay personal.
`DELETE /api/account/companion/connection` disconnects the reader and keeps their notes.

To provision the first owner at startup, set `READWAN_ASK_PROVIDER`, `READWAN_ASK_MODEL`,
`READWAN_ASK_DEPTH`, `READWAN_ASK_URL` and `READWAN_ASK_KEY_FILE`. Use the corresponding
`READWAN_ASK_FRIENDS_*` variables for a separate shared connection. Operator settings are
applied again on restart. Keep key files outside the library and web folders.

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
