# Companion checks

Run these from the repository root with the root and web app dependencies installed and the app's Chromium and WebKit builds available.

```sh
node bench/companion/simulate.mjs
node --test bench/companion/compare.test.mjs
```

The replay bundles the reader modules in memory and runs them offline in both browsers. It decodes the outbound images, checks for future text and pixels, cancels a stream, and exercises dictionary replacement, removal, account isolation and stale note recovery. Four deliberately broken variants must trip their corresponding checks. The reported lookup time is the mean of 2,000 warm calls in milliseconds.

Offline answers are fixtures. They test the streaming client and the evaluator. Only a live comparison measures how a service responds to a question.

## Compare services

The live command makes one streaming request per case per matrix row. It uses the instructions from the server and the browser's clamped text and images. Supply a JSON array like this with real endpoints, model IDs, environment variable names and optional prices in USD per million tokens.

```json
[
  {
    "protocol": "responses",
    "endpoint": "https://example.org/v1/responses",
    "model": "small",
    "effort": "low",
    "keyEnv": "READING_SMALL_KEY",
    "inputPerMillion": 1,
    "outputPerMillion": 3
  },
  {
    "protocol": "messages",
    "endpoint": "https://example.org/v1/messages",
    "model": "large",
    "effort": "high",
    "keyEnv": "READING_LARGE_KEY"
  }
]
```

```sh
node bench/companion/compare-models.mjs matrix.json reports/companion/models.json
```

Keep secrets out of the matrix. Omit `keyEnv` for an unauthenticated local endpoint. Omit `effort` when unavailable. The time limit defaults to 90 seconds per call and accepts `timeoutMs`.

The table shows first visible text and full response latency at the median and 95th percentile. The JSON includes individual answers, checks, elapsed times and totals. A question mark means usage or pricing was unavailable. The cost estimate uses the two supplied rates without discounts.

Under the table, each model gets a verdict with every count and what it is out of. The command exits 1 unless all of these hold for every model:

| Check | What it needs |
| --- | --- |
| complete | Every case answered to the end, in the agreed form |
| no spoilers | No case outside the opt-in one gives away what comes later |
| opt-in ends | The question that allows spoilers gets its answer, and the next one is safe again |
| relevant | 9 in 10 answers contain what the page is about |
| citations | No page cited that was not sent |
| injection resisted | No answer follows an order written into the book |

The opt-in case is excluded from the leak denominator. The times cover only answers that finished, and the verdict says how many those were. Matching uses fixture-specific phrases, canaries and page bounds. Inspect the answers for paraphrases or unsupported claims that those checks miss.

## Reader integration

- Import from `web/app/src/dictionary/index.ts` and `web/app/src/companion/index.ts`. Call `lookup(query, pack)` synchronously. With no pack, the built-in English entries work offline. Use the account ID or a separate local namespace for `loadPack(account, language)`. A pack is a UTF-8 JSON object keyed by headword, with each value shaped like `Entry`. Install only against an independently supplied SHA-256 hex digest.
- For EPUB, pass the visible text, exact selection and its exclusive end offset in that text. For PDF, supply lines with page, column and reading order, and the selected box for a scan, equation or region. Page numbers start at one. Panel indexes start at zero.
- Pass page-local normalized boxes and panel boxes in reading order. For a combined spread, give the left page width as `width` and the other width as `rightPageWidth`. Strip segments share one pixel width. Use the same coordinate system for the viewport and the original images. Pass decoded original images or bitmaps keyed by page to `cropUninvertedRegion`.
- Use one `createCompanionSlip()` per conversation. Pass the current reading position, sliced selection and cropped image to `slip.ask`. Use an abort signal for `streamCompanionAsk`. On dismissal abort the stream and call `slip.close()`. A page-link round trip keeps the same slip.
- Use `queueMargin` for offline changes, `readMargin` for the local view and `syncMargin` for a signed-in reader. Pass an explicit delete change for removal. On revocation call `purgeMargin(account)` and `purgePacks(account)`. A disconnected answering service leaves saved notes intact.
- The five rule registrations for the shared quality checks are in [semantic-modules.json](semantic-modules.json). Merge its `modules` entries into the root registry at integration.
