# Readwan web app

Build with Node 22.23 or newer and stable Rust. Run these commands from the repository root.

```sh
rustup target add wasm32-unknown-unknown
npm ci --prefix web/app
npm run build --prefix web/app
cargo run -p readwan-server -- serve --web-dir web/app/dist --library-dir ~/Books
```

Serve the contents of `dist` at the site root. Service workers and passkeys require a secure context. Use HTTPS outside loopback. The binary selects the sign-in document for protected routes, including deep links. All three entry documents use absolute paths.

- `/` opens the connected library or the sign-in cover.
- `/?local=1` opens the device shelf without contacting the backend.
- `/?demo=1` opens the bundled samples without contacting the backend. Open a sample to switch formats in the reader.
- `/invite` accepts the one-time link fragment for joining, recovery and adding a device.

The last two reading modes also work on a plain static host. One successful online installation caches the public shell, fonts, workers and samples. Connected books need **Save offline** before disconnecting. On sign-out or loss of access the app removes all Readwan publications on this origin, including local imports, and drops its databases and shell caches.

## Reader boundary

Vite imports the existing readers and adapts their fixture paths, workers and chapter loading during the build. The app uses the trusted Foliate controller in a sandboxed `srcdoc` frame, where a nonce allows that one script. The server denies framing ordinary HTML and forbids scripts under `/render-epub/`. Sanitized book documents use nested sandboxed frames with a script-free content security policy. The service worker hands each frame a one-use chapter response under `/render-epub/`. Before activation, the fork uses its sanitized blob documents. Where the browser reads no blobs, the same sanitized chapter is placed in an empty `srcdoc` frame with the same policy. This single-host deployment does not provide an independent renderer origin.

The server refuses requests from revoked sessions. `GET /api/account` also reports `auth_epoch`, which grows when an account's access is reset. A 401 or a grown epoch locks the app and clears this device. A 404 can also mean that one book is gone, and a 403 that someone may no longer take one action, so the app asks for the account first. Everything goes only when the account itself is refused, is another person's or has a grown epoch. Otherwise everything stays: the reader sees "This book is no longer available.", and the friends list shows its latest state.

A saved book opens without asking the network for anything, also in a private window, which has no service worker. The decode and file workers are part of the app. What else a format needs (`src/runtime.ts`) is kept in memory from the moment a book is saved, and from the start of a later visit. A disconnected WebKit can also refuse to read a `Blob`. Then saved files are read through a worker that is already running or straight from IndexedDB (`src/bytes.ts`), and the page decodes pictures that a worker cannot.

Files go to the browser's private file system. If that fails for any reason, they go to IndexedDB, as bytes where the browser refuses a `Blob` (private windows in Safari). If that fails too, a book stays open until the page closes, and the app says so.

A file of pictures opened on this device is a webtoon if its pages are tall. Otherwise its `ComicInfo.xml` decides, then the word manga, webtoon or manhwa in its name, then the default chosen in Settings, which starts as a comic read left to right. **Change** on the direction chip also moves such a file between the Manga and Comics filters.

Turning back moves the place a book opens at on every device. If there is reading past that place, from any device, the reader offers "Further ahead" with a jump to it. Turning the offer down is remembered on that device.

The service worker shows the saved app when a proxy answers 502, 503 or 504 for a stopped server.

When devices change one note at the same time, `conflictBodies` holds every other text, oldest first. The note editor lists them all, and saving there sends `resolveConflicts` to settle on one. `conflictBody` repeats the newest of them for older clients.

Kindle and Kobo controls follow the advertised capabilities. This server version disables Kindle and never advertises Kobo sync, because it has no Kobo sync routes yet. File sharing uses the platform share menu when supported and a file download otherwise.

## Checks

```sh
cd web/app
npm run typecheck
npm test
npm run check:attribution
npm run e2e
```

The integration tests use disposable data directories and browser profiles. They build the Rust binary, import five publications, exercise Chromium and WebKit at three viewport sizes, stop the server for offline navigation, and restart it to check sync. The Friends tests use loopback TLS and Chromium virtual authenticators. A separate static-host test opens fixed-layout and vertical Japanese EPUBs. `e2e/repairs.mjs` walks through each defect that once reached a reader. Give it a pattern to run a part, for example `node e2e/repairs.mjs 'webkit pdf'`.

`npm run e2e` runs the suites side by side. They look for Rust and the Playwright browsers in your home folder. Set `CARGO_HOME`, `RUSTUP_HOME` or `PLAYWRIGHT_BROWSERS_PATH` if yours are elsewhere. `CARGO_TARGET_DIR` works too.

The app's `semantic/mutation.json` contains the repository-relative registration for the deterministic page, panel, archive and sync adapters. Use that registration in a disposable copy of the root quality harness for `npm run coverage:task -- reader` and `npm run mutation:task -- reader`.

## Samples

The original covers and pages come from `web/design-system/art` under the repository license. The book text is chapter 32 of Herman Melville's public-domain *Moby-Dick* (Project Gutenberg 2701). The short PDF is original. The build copies the four SIL Open Font License notices and the Foliate and PDF.js licenses into `dist/assets`, and collects the licenses of everything it bundles in `dist/assets/THIRD-PARTY-NOTICES.txt`. The build fails if one is missing.
