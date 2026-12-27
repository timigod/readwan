# Readwan Stress-Test Fixture Corpus

Every benchmark and validation run in Readwan reads the same legally clean books: generated ones, plus real works that are in the public domain or openly licensed. Zero copyrighted commercial pages are permitted anywhere in this repository or README media.

```bash
node bench/fixtures/fetch-and-verify.mjs --synthetic-only   # offline, same bytes on every machine
node bench/fixtures/fetch-and-verify.mjs --all              # also downloads the real works
node bench/fixtures/fetch-and-verify.mjs --all --refresh    # ignores the cache and downloads again
```

Needs Node 22.18 or newer and no packages. Files land in `bench/fixtures/cache/`, which git ignores. A file that does not match its pinned SHA-256 is never written there.

## What is in it

| Fixture | Source and license | Exercises |
| --- | --- | --- |
| `synthetic-manga-200` | Generated | 200 pages, right to left via `ComicInfo.xml`, uneven white margins with scanner dust, 20 colour openers, 8 yellowed pages, 5 split spreads at both page parities, 2 full-bleed neighbours that are not spreads |
| `synthetic-webtoon-ch01` to `ch10` | Generated | 1440 x 24,000 px strips, segment heights that open hairline seams, two chapters with an unsliced 20,000 px image, white, black and navy mattes |
| `synthetic-western` | Generated | 16 conventional grids with exact panel rectangles, 8 pages Guided View must decline (splash, bleed, inset, diagonal, borderless), deflated ZIP |
| `synthetic-epub-120-chapters` | Generated | 120 chapters for the 100-turn white-flash test, one text anchor per chapter |
| `synthetic-epub-adversarial` | Generated | 24 script, beacon and navigation attacks, one per chapter, aimed only at the reserved host `evil.example` |
| `standard-ebooks-varieties` | *The Varieties of Religious Experience*, Standard Ebooks, CC0 1.0 | 363 footnotes |
| `pepper-carrot-ep01` | Pepper&Carrot by David Revoy, CC BY 4.0 | Painted colour art, multi-panel pages, splash |
| `arxiv-2405-20363` | *LLMGeo*, Wang et al., CC BY 4.0 | Two-column PDF |
| `aozora-rashomon` | 芥川龍之介「羅生門」, Aozora Bunko, public domain | `vertical-rl`, 129 ruby annotations, characters missing from Shift_JIS |

Not covered yet: a scanned (image-only) PDF, an EPUB with embedded fonts as its main trait, and a 50-chapter webtoon run (there are 10 chapters).

## Registry format (`manifest.json`)

- `id`, `title`, `format` (`manga`, `webtoon`, `comic`, `epub`, `pdf`), `traits`
- `license`: `Synthetic`, `Public Domain`, `CC0-1.0`, `CC-BY-4.0` or `MIT`. Anything else is refused.
- `sourceUrl`: canonical page, or `"synthetic"`
- `path`, `bytes`, `sha256`: where the file goes in the cache, and exactly what it must be
- `golden`: ground truth. Facts that can be read back from the file (page, chapter, footnote and ruby counts, direction) are measured and compared on every run.
- `goldenFile`: per-page truth, such as crop rectangles, panel order and matte sections

Real works also carry:

- `licenseEvidence`: the page that states the license and the words that do. Each download checks they are still there.
- `attribution`: the credit line
- `build`: the pinned downloads and how they become the fixture

## Notes on the real works

- **Standard Ebooks** restricts automated use of its download links, and its finished files change in place. The fixture is packed from the publisher's own CC0 source repository at a fixed commit.
- **Pepper&Carrot** pages are packed unmodified. The credit is written into `ComicInfo.xml`.
- **Aozora Bunko** text is converted to EPUB 3 as its terms allow. The source edition and volunteer credits stay in the colophon.
- Public-domain status can differ by country.

## Changing a generator

`node bench/fixtures/generate-synthetic.mjs --pin` rewrites the digests and golden files. Review the golden diff: it is the new truth. Generators use integer arithmetic and their own DEFLATE, because zlib's output varies between versions and processors.
