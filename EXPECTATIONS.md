# EXPECTATIONS

## Who and where
Self-hosted solo reader and invited friends on iPhone Safari/PWA (primary), iPad, and desktop browsers, plus visitors trying `try.readwan.org` and `readwan.org`. Bar set by Apple Books, Kindle, Panels, and Strimi.

## Front door (the first three things a new person does)

1. Type a book, manga, webtoon, or comic title into Find and see a calm, covered, deduplicated result list with zero off-topic noise.
2. Open a title in any of the four formats (EPUB, PDF, Comic with Guided View, Manga/Webtoon), read naturally, exit any mode and immediately keep navigating.
3. Add a title to the shelf, ask a spoiler-safe question about what they have read so far, and hide, restore, or remove any book cleanly.

## What good looks like

- Find and catalogue: Strimi. One canonical covered card per work, matching what was typed, zero bulk blank-box walls.
- PDF comics: Guided View on detected panels, including local files. Covers and splash pages stay whole.
- Literary reader (EPUB/PDF): Apple Books and Kindle. Opens on prose (not copyright boilerplate), smooth page turns, honest offline mode.
- Comic/Manga/Webtoon reader: Panels. Clean Guided View with one-gesture exit straight into normal full-page swiping; right-to-left manga spreads; continuous webtoon scroll.
- Ask companion: Direct provider models and native thinking levels with automatic spoiler protection up to the furthest page read.

## Their words, and the real names of real things
Plain reader words (`Library`, `Find`, `On the way`, `Ask`). Real provider models and thinking levels shown verbatim with no invented wrappers.

## What people will really type
Multi-word comic/manga/book titles (`Absolute Batman`, `Ultimate Spider-Man`, `Solo Leveling`, `A Summary of the Law of Contracts`), punctuation variants (`Moby-Dick` / `Moby Dick`), typos, and partial phrases.

## Real setup (config parity contract)
Live `x.readwan.com` runs Open Library, Grand Comics Database, AniList, MangaUpdates, optional Hardcover, SABnzbd, TorBox, 6 indexers, and live Ask. Local QA mirrors keyless catalogues + live Ask; Hardcover four-catalogue search is covered in server tests (`print-search.json`).

## Cuts
None.

## Decided by Timi
- Unified Strimi-like catalogue across books, manga, webtoons, and comics with keyless defaults working cleanly out of the box and optional catalogues supported cleanly.
- Real provider models and thinking levels passed through verbatim; spoiler protection decided by the model given reading position, never regexes.
- Pure vector SVG app icon and plain-English website copy (`Read your library anywhere.`).

## Open forks
None.
