# Readwan

A state-of-the-art, open-source reading PWA and high-performance Rust media server built for **Manga**, **Manhwa / Webtoons**, **Western Comics & Graphic Novels**, and **Books (EPUB & PDF)**.

Dual-licensed under **MIT OR Apache-2.0**.

## Core Architecture

- **Hybrid Visual Engine:** Persistent GPU viewport (WebGPU with WebGL2 and 2D fallbacks) for paged manga, double-page spreads, pinch-zoom, and Guided View, paired with native browser overflow scrolling over a tightly virtualized bitmap strip for continuous vertical webtoons.
- **Isolated Literary Engine:** Maintained MIT fork of `foliate-js` running in nested sandboxed frames on the app's own host, where a content security policy blocks publication scripts and remote subresources, adjacent-chapter preload (zero dark-mode white flash), non-destructive SVG highlights with dual CFI + quote anchoring, inline footnote popovers, and bounded tiled `PDF.js` with selectable DOM text.
- **Offline-First Storage:** Immutable publication objects and page caches in OPFS, transactional metadata, progress, highlights, and sync outbox in IndexedDB, powered by a two-position + epoch conflict-free sync protocol.
- **Rust Companion Server (`server/`):** Single binary, linked against the system C library (glibc) on Linux (`axum`, `tokio`, `sqlx` SQLite WAL + FTS5, indexed ZIP/CBZ byte-range streaming, pure-Rust bounded image pipeline, clean-room Guided View detector, and built-in solo or Friends & Family Passkey + Invite authentication).
- **Permanent Validation Loop (`bench/`):** Executable interaction contract, deterministic stress-test fixture corpus, Playwright Chromium + WebKit rendering and memory gates, 1,000-seed offline/sync fault injection, Rust load benchmarks, committed ratchet scorecard, and reproducible competitor comparisons.

## Repository Layout

- `packages/core/`: Shared deterministic contracts (declarative interaction contract, two-position + epoch sync reducer, locator types, source adapter contracts).
- `bench/`: Permanent benchmark suite, fixture manifests, ratchet scorecard (`bench/baselines/scorecard.json`), and regression gate (`bench/gate.mjs`).
- `server/`: Rust workspace (`readwan-archive`, `readwan-auth`, `readwan-bench`, `readwan-core`, `readwan-panel-cv`, `readwan-server`).
- `web/`: Installable PWA client (visual GPU engine, isolated literary engine, offline OPFS/IndexedDB store).

## Quality & Validation Commands

```bash
npm run verify:task        # Full test suite
npm run typecheck          # Strict TypeScript check
npm run bench:gate         # Ratchet scorecard gate
```
