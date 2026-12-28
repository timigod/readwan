# Reproducible Competitor Benchmark Suite

Runs the same public fixtures and the same measurements against each web reader, so Readwan is compared rather than self-graded. The probe looks only at the screen, the browser's layout-shift entries and process memory. It knows nothing about the reader it is measuring.

## Run it

```bash
node bench/fixtures/fetch-and-verify.mjs --synthetic-only
npm --prefix bench/competitors ci
(cd bench/competitors && npx playwright install chromium webkit)

node bench/competitors/run-competitors.mjs                  # self-test against the built-in mock reader

cargo build --release --locked -p readwan-server && npm run build --prefix web/app
node bench/competitors/run-competitors.mjs --targets readwan   # Readwan alone, no Docker

docker compose -f bench/competitors/docker-compose.yml up -d --wait
node bench/competitors/run-competitors.mjs --profile full --targets readwan,komga,kavita,stump,readest,mangareader --viewports 390x844,1024x768,1440x900
docker compose -f bench/competitors/docker-compose.yml down -v
```

Results go to `bench/competitors/reports/` (ignored by git): `comparison.md`, `comparison.json` and a closing screenshot of each book. Look at the screenshots before trusting a number.

`--mangareader-dist <dir>` serves a local MangaReader build without Docker.

`smoke` is one short pass. `full` is five passes with the median reported, 199 page turns and 100 chapter turns. The table marks itself not for publication unless it came from `full` on a quiet machine.

## Readers

| Reader | How it runs | Proven by a real run |
| --- | --- | --- |
| Mock reader | Built in; can switch on planted defects | Yes, Chromium and WebKit |
| Readwan, this commit | Release build of the server and web app, started by the runner | Yes, Chromium and WebKit |
| MangaReader 1.1.0 | Static build | Yes, Chromium and WebKit, from a local build |
| Komga 1.30.3 | Container | Not yet |
| Kavita 0.9.2 | Container | Not yet |
| Stump 0.1.16 | Container | Not yet |
| Readest 0.12.26 | Container, web app only, EPUB only | Not yet |

The Komga, Kavita and Stump adapters follow the APIs in each project's source, and the Readest one follows its web app. The runner warns until someone has checked them against live containers and removed `verified: false` in `targets.mjs`. Native apps such as Panels and Mihon cannot run in Playwright.

## What each number means

1. **First page (ms):** from opening the book to the first captured frame showing at least 80% of the finished page. For a server that is a cold load of the reader's address. For MangaReader it is handing over the file.
2. **Layout shift:** Cumulative Layout Shift, worst session, over 10,000 px of webtoon scrolling. Chromium only; WebKit does not report it.
3. **White flash frames:** frames at least 20 points whiter than the settled pages on both sides of a turn, in dark mode. Each turn is one press of the reader's forward key, so a reader that pages within chapters crosses fewer chapters.
4. **Blank while scrolling (%):** share of the strip showing flat colour while it scrolls at 2,000 px per second. The webtoon fixture has detail in every tile, so flat means unpainted.
5. **Peak browser memory (MiB):** resident memory of the browser and all its child processes. Shared pages are counted once per process, so use it to compare readers, not as an absolute. Linux only.

A number that could not be measured is shown as `n/a` with the reason, never as zero. Captures come from the browser's screencast, which can miss a flash shorter than the gap between two frames.
