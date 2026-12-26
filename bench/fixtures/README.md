# Readwan Stress-Test Fixture Corpus

Every benchmark and validation run in Readwan executes against a reproducible, legally clean fixture corpus (synthetic deterministic fixtures + verified public-domain / CC-BY open-licensed works). Zero copyrighted commercial pages are permitted anywhere in this repository or README media.

## Fixture Registry Format (`bench/fixtures/manifest.json`)

Each entry records:
- `id`: Stable fixture identifier
- `format`: `manga` | `webtoon` | `comic` | `epub` | `pdf`
- `license`: Verified permissive/open license (`Public Domain`, `CC-BY-4.0`, `MIT`, `Synthetic`)
- `sourceUrl`: Canonical upstream URL (or `"synthetic"`)
- `sha256`: Immutable content digest verified before benchmark execution
- `traits`: Specific stress traits exercised (e.g., `split-spread`, `colour-page-in-greyscale`, `yellowed-scan`, `black-background-strip`, `30k-vertical-strip`, `bleed-panels`, `footnote-heavy`, `vertical-rl-cjk`, `two-column-pdf`, `adversarial-xss-epub`)
- `golden`: Ground-truth assertions (`direction`, `spreadPairs`, `cropRects`, `panelOrder`, `footnoteCount`, `anchorRoundTrips`)

## Stress Coverage Matrix

| Format | Required Traits |
| --- | --- |
| Manga | 200-page monochrome volume, uneven white scanner margins, colour opener page (must NOT invert in OLED Night-Ink), split double-page spread, explicit `ComicInfo.xml` RTL flag |
| Manhwa / Webtoon | 50 continuous chapter boundaries, 1440x24,000+ segmented tall colour strips, black-background strip (edge-sampled side matte), zero subpixel seam hairlines |
| Western Comics | Dense multi-panel conventional grids (gridded manga + gridded Western) plus irregular/bleed/splash pages (must fall back silently to full page below confidence floor) |
| Books (EPUB) | Footnote-heavy literary work (*Standard Ebooks* style), `vertical-rl` CJK with ruby annotations (*Aozora Bunko* style), embedded fonts, dark-mode 100-chapter-turn zero-white-flash test, adversarial XSS/remote-beacon EPUB |
| PDF | Mixed vector + scanned multi-page document + 2-column CC-BY academic paper |
