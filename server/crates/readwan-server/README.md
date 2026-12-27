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
