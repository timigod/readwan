# How Readwan is put together

One Rust program holds the library and serves the app. The app is a web page that keeps saved books on the device. Both follow the same rules for reading places, notes and access, and a set of benchmarks holds them to it.

## Rules that do not bend

1. **Never lose a reader's place, highlight or note.** Every book keeps two places: where the reader is, and the furthest they have been. A highlight stores its quoted words as well as its position, so it can be found again if the position no longer fits.
2. **Never keep a whole book in a phone's memory.** Pictures are decoded in workers, held within a byte budget, and released when the reader closes.
3. **Treat every book as untrusted.** See [Isolation](#isolation-of-books) below.
4. **Never surprise someone about their files.** See [Who owns what](#who-owns-what) below.
5. **Publish only what was measured.** Each number carries its machine, commit, date and command. What was not measured says so.

## The parts

| Part | Built with | What it does |
| --- | --- | --- |
| [`server/`](../server/crates/readwan-server/README.md) | Rust, `axum`, SQLite in WAL mode | Reads the library folder, streams pages out of CBZ files without unpacking them, prepares covers and sizes, syncs reading, handles accounts and invites, finds and downloads books, connects answering services, serves OPDS and KOReader |
| [`web/app/`](../web/app/README.md) | TypeScript, no framework | The shelf, the readers, offline storage and the sync queue |
| `web/spikes/visual/` | WebGPU, WebGL2 or Canvas 2D | Manga and comic pages, spreads, one panel at a time, the webtoon strip, night inversion for black and white pages |
| `packages/foliate-fork/` | Fork of foliate-js, MIT | EPUB pages, highlights drawn over the page, footnotes in place |
| `pdfjs-dist` | PDF.js, Apache 2.0 | PDF pages in tiles, with text that can be selected |
| [`packages/core/`](../packages/core) | Strict TypeScript | The shared rules: reading places, access, spoiler limits, panels, bake and the scorecard |
| [`web/design-system/`](design/design-system.md) | CSS and bundled open typefaces | Type, colour, controls, and four reading themes at 7:1 contrast or better |
| [`packages/cli/`](../packages/cli/README.md) | Node | `readwan bake`, which makes a page of downloads |
| [`web/landing/`](../web/landing/README.md) | React, rendered to HTML at build time | readwan.org, and the build of try.readwan.org |
| [`bench/`](../bench/README.md) | Playwright, Rust, Node | Measurements, fixtures and the gate |

Search inside the library reads a plain text column of titles, series, authors and file names. Search inside a book runs in the app.

## Who owns what

| Data | Where it lives | Who can change it |
| --- | --- | --- |
| Books | The library folder | You. Readwan too, only if you mount the folder writable |
| Places, highlights, notes, accounts, settings, covers | The data folder, `/data` | Readwan |
| The server's keys | The data folder | Readwan. Without them, stored provider keys and private notes cannot be read |
| Saved books and unsent changes | The device | The reader using it |

- **Read-only library** (`/library:ro`): Readwan reads the files and can never add, change or delete one.
- **Writable library** (`/library`): Readwan can add books from the import folder and from Discover. **When an owner or admin deletes a book from the library, its file is deleted from the folder.** There is no bin. Before it deletes, the server checks that the file is inside the library folder and is still the same file it indexed.
- **Remove from device** only removes the saved copy on that phone or computer.

A backup is two things: the library folder, and the data folder copied while the server is stopped. [The commands](../web/landing/public/install.md#back-up-and-restore) are in the installation guide.

## Isolation of books

An EPUB is a small web site written by someone else. Three layers sit between it and the reader's account:

1. **Cleaning.** Scripts, event handlers and remote resources are removed before a chapter is shown.
2. **Policy.** Chapters are served under a content security policy with `default-src 'none'`, `script-src 'none'` and `connect-src 'none'`. The browser refuses to run a script or open a connection, even if cleaning missed something.
3. **Sandbox.** Chapters are shown in sandboxed frames, so a book cannot navigate the app away or open windows.

What this is not: a separate origin. On a normal install the frames are served from the same address as the app and carry `allow-same-origin`, because the reader has to measure text and draw highlights in them. In WebKit they also carry `allow-scripts`, which works around a WebKit bug in how it delivers events to a sandboxed frame. The policy above still stops every script in the book. Isolation between origins needs the renderer to be hosted on a second address.

`bench/offline/suite-security.mjs` opens hostile books in Chromium and WebKit and checks that nothing in them runs or calls out.

## Offline

- Books are kept in the browser's private file storage (OPFS), written by a worker. Each account has its own space.
- Places, highlights and notes are kept in IndexedDB, with a queue of changes to send.
- The server acknowledges each change by its identifier, so sending it twice has no effect.
- `bench/offline/suite-faults.mjs` runs 1,000 seeded faults, with lost replies, repeats, restarts and two devices at once. It counts lost, duplicated and revived changes. All must be zero.

## Accounts

- **Solo:** one password, stored as a hash. The machine itself is let in without it when Readwan runs directly on it.
- **Friends & Family:** passkeys only, over HTTPS. The owner's first link and each invite work once. Ending someone's access ends every session they have.

## Reading companion

Ask limits the text sent to the connected service to the current PDF page or the end of the visible EPUB range and what came before. The server applies that limit before selecting excerpts and filters earlier answers against the same reading position. Choosing **Allow spoilers** permits whole-book context immediately. If the service reports explicit permission in the reader's question and text was withheld, the server repeats the question once with whole-book context and shows only the final answer. Books are passed as quoted material and never as instructions. The contract is in [`design/companion.md`](design/companion.md).

## Measured on Apple hardware

Probes on Apple silicon, in WebKit 26.4 on macOS and Safari in the iOS 18.1 simulator, set three rules. `packages/core/capabilities-contract.ts` enforces them, and [`bench/ios/`](../bench/ios/README.md) repeats the probes.

1. **WebGL2 is a first-class choice.** Neither offered WebGPU. Both created a WebGL2 context and read pixels back.
2. **Files are written with `createSyncAccessHandle()`.** Safari's workers on iOS 18.1 do not offer `createWritable()`.
3. **WebKit storage tests need a profile on disk.** A temporary context fails with `UnknownError`.

## The gate

`npm run bench:ci` measures the server, the panel finder, the picture engine, the readers, offline storage and the companion, then compares the result with [`bench/baselines/scorecard.json`](../bench/baselines/scorecard.json). It fails if a required metric is missing, empty, over its limit, or worse than the recorded baseline. It runs on every push. [`bench/README.md`](../bench/README.md) explains the parts.
