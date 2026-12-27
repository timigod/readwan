# Readwan web app

Build with Node 22.23 or newer. Run these commands from the repository root.

```sh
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

Vite imports the existing readers and adapts their fixture paths, workers and chapter loading during the build. The app uses the trusted Foliate controller in a sandboxed `srcdoc` frame. The server denies framing ordinary HTML and forbids scripts under `/render-epub/`. Sanitized book documents use nested sandboxed frames with a script-free content security policy. The service worker hands each frame a one-use chapter response under `/render-epub/`. Before activation, the fork uses its sanitized blob documents. This single-host deployment does not provide an independent renderer origin.

The server currently signals revoked sessions by refusing requests. The app also handles an increased `auth_epoch` if supplied. Kindle and Kobo controls follow the advertised capabilities. This server version disables Kindle and has no Kobo sync routes. File sharing uses the platform share menu when supported and a file download otherwise.

## Checks

```sh
cd web/app
npm run typecheck
npm test
npm run check:attribution
npm run e2e
```

The integration tests use disposable data directories and browser profiles. They build the Rust binary, import five publications, exercise Chromium and WebKit at three viewport sizes, stop the server for offline navigation, and restart it to check sync. The Friends tests use loopback TLS and Chromium virtual authenticators. A separate static-host test opens fixed-layout and vertical Japanese EPUBs. The suite expects the cached Playwright browsers and Rust environment configured in `e2e/app.e2e.mjs`.

The app's `semantic/mutation.json` contains the repository-relative registration for the deterministic page, panel, archive and sync adapters. Use that registration in a disposable copy of the root quality harness for `npm run coverage:task -- reader` and `npm run mutation:task -- reader`.

## Samples

The original covers and pages come from `web/design-system/art` under the repository license. The book text is chapter 32 of Herman Melville's public-domain *Moby-Dick* (Project Gutenberg 2701). The short PDF is original. The build copies the four SIL Open Font License notices and the Foliate and PDF.js licenses into `dist/assets`.
