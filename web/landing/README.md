# readwan.org

The public page, and the public-domain books for the live demo.

## The page

```sh
npm ci
npm run build     # makes dist/, ready for a static host
npm run verify    # builds, then checks it in Chromium and WebKit
npm run og        # draws public/og.png again, the picture a shared link shows
```

Upload `dist/`. It includes `_headers`, `install.md` and `llms.txt`.

Set these when you build to change where the page points:

| Name | Default |
| --- | --- |
| `VITE_TRY_URL` | `https://try.readwan.org` |
| `VITE_REPO_URL` | `https://github.com/timigod/readwan` |
| `VITE_IMAGE` | `ghcr.io/timigod/readwan` |
| `VITE_SITE_URL` | `https://readwan.org` |

The five scenes are in `src/scenes/`. They run on the kit in `src/stageshow/`, which is copied unchanged. Do not edit it here.

- Each scene starts when two fifths of it are on screen, plays once, and rests on its finished picture with a `Replay` button.
- The five names above the first scene are real buttons. Pressing one opens that kind of book and plays its part.
- The Ask scene is drawn from `docs/design/companion.md`: the mark for asking, the slip, the line that says where answers stop, and the brace. Its word meaning is the one in the app's own dictionary, and its two answers were written by hand from the pages shown. It never says what answers, and the only services named on the page are in the one line about connecting an account.
- The Find scene is drawn from the app's own library: the place a coming book keeps on the shelf, and the stack a series makes. The numbers on the way are the scene's own. The books and their series are real.
- The numbers under the install steps were measured. The page reads them from `bench/baselines/server-receipts.json`, with the date and the conditions. To change them, run `bench/rust/server-receipts.mjs` and copy its report there.
- With reduced motion, every scene is its finished picture and nothing moves.
- Words a visitor needs are in the page itself. A scene is hidden from screen readers and has a written summary.

## The demo

```sh
npm ci --prefix ../app && npm run build --prefix ../app
npm run try-pack          # makes dist-try/, a complete site
npm run verify:try-pack   # opens all five books in the reader
```

`demo-manifest.json` lists each book with its source, licence and expected SHA-256. The build stops if a licence statement or a downloaded file has changed. The books are not kept in the repository.

- `--refresh` downloads everything again.
- `--pin` records new sizes and SHA-256 values after you change the manifest.
- `--art` redraws the small pictures in `src/art/`. The PDF's cover is the page named by `titlePage` printed on cream paper, and the scene's page is the one named by `picturedPage`. Both are drawn with `pdftoppm`. `pictured` lists covers that are only in the scenes.
- `--app <folder>` uses another build of the reader.
