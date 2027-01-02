# Bake a static library

Run from the repository. EPUB, CBZ and ZIP files need only Node 22.23 or later.

For PDFs, install PDF.js (`pdfjs-dist`) with `npm ci --prefix web/app` or put Poppler's `pdftoppm` on `PATH`. Bake uses PDF.js first. If neither renderer is available and the folder contains PDFs, the command stops before replacing any previous output. `pdfinfo` alone cannot render pages.

```sh
PATH="$PWD/packages/cli:$PATH" readwan bake ./books ./dist --title "My Library" --base-url /
```

The temporary PATH selects the bake command for this invocation only. The Rust binary handles server commands. You can also run `node packages/cli/readwan-bake.mjs ./books ./dist`.

Use separate input and output folders. Start with an empty destination or update a previous bake. A successful bake replaces that output, including any publications you removed. A malformed archive stops the bake before replacement.

Baking skips encrypted PDFs, books with no visible pages, and files with broken page contents. Blank pages are fine. Every page stream is checked using bounded reads. The checker supports plain, Flate and ASCII85 streams, up to 16 MiB of decoded contents per page.

Bake renders every page to check that the book has visible content. With Poppler, Bake can recover a broken cross-reference offset even when `pdfinfo` fails or is absent.

Publish the contents of `dist` to a static host. For a site at `https://example.org/shelf/`, pass `--base-url /shelf/`. Anyone with access can download the original files and see their relative paths. Publish only material you have permission to share.

## Output

- `index.html` lists the original files for download. The reader can use `library.json` to discover the publications. Resolve its paths and each manifest’s `assetPath` against `baseUrl`.
- Each `books/<slug>-<digest>/manifest.json` points to a complete file under `assets/`, named with its full SHA-256 digest. Identical bytes appear once. The first path in sorted order determines the title and format. The timestamp uses `SOURCE_DATE_EPOCH` in seconds, defaulting to the Unix epoch for reproducible builds.
- Comic pages have a ZIP `filename`, `dataOffset`, `compressedLength` and `method` (0 for stored, 8 for raw DEFLATE). Use a byte range on the asset to retrieve a page. When `dimensionsKnown` is false, measure the decoded image before layout. No greyscale detection runs during baking. EPUB and PDF readers handle pagination themselves.
- `_headers` supplies the renderer policy and immutable asset caching for Cloudflare Pages and Netlify. Hosts that ignore this file need equivalent server configuration. Keep EPUB rendering isolated from authenticated origins. Baking copies EPUBs intact and never executes their contents.

The walk skips hidden entries, symlinks, empty files and unsupported extensions. CBZ defaults to right-to-left manga. Put CBZ files under `webtoons/` or `comics/` to change the layout. ZIP defaults to left-to-right comics. Use single-volume, unencrypted, standard ZIP archives with UTF-8 or ASCII names, stored or deflated entries and at most 32 MiB of directory metadata. ZIP64 is unsupported.
