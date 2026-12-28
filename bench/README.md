# Benchmarks

`npm run bench:ci` measures Readwan and compares the result with [`baselines/scorecard.json`](baselines/scorecard.json). It runs on every push, one part per job.

```sh
npm run bench:ci                                         # every part, one after another
npm run bench:ci -- --parts offline --browser webkit     # one part, in one browser
npm run bench:gate -- --report <file> --require all      # judge a report you already have
```

| Part | Needs | What it measures |
| --- | --- | --- |
| `companion` | Both browsers | Ask, replayed over every kind of book. No model is called |
| `words` | Chromium | Technical words on the screens friends see |
| `rust` | Rust, about 1.5 GB of disk | The server under load, and the panel finder on 300 labelled pages |
| `visual` | Both browsers | Seams, memory and leaks in the picture engine |
| `offline` | Both browsers | Hostile books, reading, storage, PDF, dark chapter turns |
| `timing` | Both browsers | Turning a page, entering a chapter, opening the last book without a connection |
| `faults` | Both browsers | 1,000 seeded stories of two devices and a failing network |

Install first: `npm ci` here at the root and in `web/app`, `web/spikes/visual`, `web/spikes/literary` and `bench/offline`, then `npm run build --prefix web/app`, then `npx playwright install chromium webkit` in `bench/offline`.

## How the gate decides

It exits with 1 when any of these is true, and with 2 when there is no report to judge.

- A required metric is missing or has no number.
- A metric is over its hard limit. These hold on every machine.
- A metric is worse than its baseline by more than its tolerance.

Times, memory and frame rates say as much about the machine as about Readwan. They are compared with a baseline only on the machine it came from. Elsewhere they are held to the hard limit, and the gate prints which ones. Counts and ratios are compared everywhere.

A benchmark that times the reader also times a plain page doing the same thing. Where the plain page misses the limit, that browser is not counted. If no browser counts, the metric is missing and the gate fails.

Each baseline records its environment, commit, date and command. A metric without a baseline has no result that holds yet, and the note at the top of the scorecard says why. Today they all come from a Linux server without a display, which says nothing about a phone.

`--ratchet` moves the baselines a run improved. It never loosens one.

## Other checks

| Folder | What it is |
| --- | --- |
| [`rust/server-receipts.mjs`](rust/server-receipts.mjs) | The server numbers on readwan.org, measured on the released program |
| [`companion/`](companion/README.md) | Compares answering models on spoilers, safety and relevance |
| [`competitors/`](competitors/README.md) | The same books in Readwan and in other readers |
| [`offline/`](offline/README.md) | Each offline suite in detail |
| [`ios/`](ios/README.md) | Probes on Apple hardware |
| [`fixtures/`](fixtures/README.md) | Books and pages the tests use |
