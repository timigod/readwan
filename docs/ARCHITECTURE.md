# Readwan Architecture

Readwan is an open-source (`MIT OR Apache-2.0`) reading Progressive Web App (PWA) and high-performance Rust media server built for **Manga**, **Manhwa / Webtoons**, **Western Comics & Graphic Novels**, and **Books (EPUB & PDF)**.

## Design Invariants

1. **Never lose the reader's place or annotations.** Reading state uses a two-position (`resumeLocator` + `furthestLocator`) plus `epoch` sync contract, and annotations anchor by `editionHash + spineHref + cfiRange + exactQuote + prefix/suffix` rather than brittle DOM mutations.
2. **Never keep a whole book resident in mobile memory.** Visual decoding runs off the main thread in Web Workers (`createImageBitmap`), enforces strict byte-based GPU texture and bitmap eviction budgets, and disposes resources deterministically.
3. **Treat imported publications as untrusted content.** Reflowable EPUB rendering runs in an isolated renderer boundary with no authenticated cookies, no API access, strict CSP blocking publication scripts and remote subresources, and mediated external navigation.
4. **Prove every claim continuously.** Every milestone runs against permanent stress fixtures, an executable interaction contract, browser/offline/Rust benchmark gates, a committed ratchet scorecard (`bench/baselines/scorecard.json`), and reproducible competitor benchmarks.

## Subsystem Map

| Layer | Technology | Responsibility |
| --- | --- | --- |
| **Shared Core (`packages/core/`)** | Strict TypeScript (100% coverage & mutation) | Declarative interaction contract, two-position + epoch sync reducer, runtime capability/budget planner, Friends & Family access/revocation policy, static bake/CSP builder, scorecard gate, `SourceAdapter` interfaces |
| **Design System (`web/design-system/`, `docs/design/`)** | Pure CSS tokens + bundled SIL OFL typefaces | Hardcover book-cloth shell (`100dvh` non-detaching grid), fore-edge silk ribbon progress/scrubber, 4 WCAG AAA (`>= 7:1`) reading themes, zero-jargon friend and device-setup flows |
| **Visual Engine (`web/`)** | WebGPU + first-class WebGL2 (Canvas 2D fallback) + native virtualized Webtoon strip | 120fps paged manga, double-page spreads, Guided View spring camera, OLED Night-Ink (greyscale-gated), seamless vertical webtoon scrolling |
| **Literary Engine (`packages/foliate-fork/`, `web/`)** | Patched MIT `foliate-js` fork + bounded `PDF.js` tiler | Zero-flash adjacent chapter preload, non-destructive SVG overlays, inline footnotes, JumpReturn, vertical-rl CJK, selectable tiled PDFs |
| **Offline Store (`web/`)** | OPFS Worker (`createSyncAccessHandle`) + IndexedDB | Account-scoped immutable publication objects in OPFS (using `createSyncAccessHandle()` inside dedicated workers for iOS Safari compatibility); transactional metadata, progress, highlights, and sync outbox in IndexedDB |
| **Companion Server (`server/`)** | Rust (`axum`, `tokio`, `sqlx` SQLite WAL + FTS5) | Indexed ZIP/CBZ range streaming, pure-Rust bounded image/crop/seam pipeline, clean-room Guided View detector, solo or Friends & Family Passkey + Invite auth, OPDS/Kobo/KOReader/Kindle bridges, generic outbound request webhooks & watched import folder |
| **Validation Loop (`bench/`)** | Playwright (Chromium + WebKit) + macOS/Xcode iOS Simulator (`bench/ios/`) + Rust load/quality bench + fault injector | Automated rendering, memory, 1,000-seed offline sync, Rust load, panel quality, jargon checks, Apple WebKit/iOS Safari verification, and competitor benchmarks |

## Verified Apple WebKit & iOS Safari Constraints (`bench/ios/`)

Empirical probes on Apple Silicon macOS (Playwright WebKit 26.4 and Xcode iOS 18.1 Simulator Mobile Safari) established three load-bearing platform rules enforced by `packages/core/capabilities-contract.ts`:

1. **WebGL2 is a first-class GPU tier, not an afterthought:** Neither Playwright WebKit 26.4 nor iOS 18.1 Simulator Mobile Safari exposes `navigator.gpu` (WebGPU), while both pass WebGL2 context creation and pixel readback cleanly.
2. **OPFS writes inside Web Workers must use `createSyncAccessHandle()`:** iOS 18.1 Mobile Safari workers do not expose `FileSystemFileHandle.createWritable()`, whereas `createSyncAccessHandle()` passes full write, flush, read, verify, and delete cycles on both macOS WebKit and iOS Safari.
3. **Playwright WebKit OPFS requires persistent contexts:** Ephemeral `browser.newContext()` throws `UnknownError` on OPFS under Playwright WebKit; automated WebKit storage tests must launch a fresh disposable `webkit.launchPersistentContext(tmpDir)` and remove it on teardown.
