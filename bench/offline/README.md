# Spike 2 checks

```
npm ci
node spike2-offline.mjs                         # everything, both browsers
node spike2-offline.mjs --only faults --seed 369 --browser webkit   # tell one story again
node --import tsx bench/gate.mjs --report bench/reports/spike2.json # from the repository root
```

Suites can be run one at a time with `--only`. The report keeps earlier results as long as the app, the books and the checks have not changed at all, and says when each suite ran.

Browsers come from Playwright 1.63.0 (`npx playwright install chromium webkit`).

| Suite | What it proves |
| --- | --- |
| `security` | A hostile book runs 0 scripts and asks for 0 outside addresses. Each layer is tried on its own, and a control without protection shows that the detectors work. |
| `reading` | Highlights stay on their words through type, size and edition changes, also in vertical Japanese. Notes, links, swipes, damaged chapters, late fonts, fixed pages. |
| `offline` | Two tabs downloading at once, a tab closed halfway, the browser's own quota (Chromium), reading during an outage, sign-out, a new device. |
| `pdf` | Tiles are sharp and in place, text lines up, old drawing is cancelled, memory is bounded, nothing is left after closing. |
| `dark` | 100 chapter turns with every presented frame captured. A deliberate flash must be noticed. |
| `controls` | Nine promises broken on purpose. Each has to be noticed by `faults`. |
| `faults` | 1,000 seeded stories of two devices and up to two tabs. The same seed always tells the same story. |
| `timing` | Reopening offline, turning a page, crossing into the next chapter. A turn is timed to the first sight of the next page, and to its rest. The same slide without a reader is timed beside it. Runs alone, and records how busy the computer was. No sample is dropped. |

Limits: the browsers are desktop builds on Linux, not Safari on a phone. Storage in `faults` is in memory (`/dev/shm`), so it shows what the code does, not how long a disk takes. A seeded crash is a terminated worker, not a power cut.
