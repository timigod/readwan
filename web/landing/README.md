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

The page says one thing in each place: what Readwan is, with the reader open; Find; Ask; reading offline; sharing with friends; six more facts; and how to install it. `src/App.tsx` has the order and the words.

- A section's words stand either in the middle above a picture as wide as the page, or beside a picture. `src/landing.css` has both, and nothing else is placed by hand.
- The page wears the computer's own mode, light or dark, and changes with it. `public/theme.js` chooses before anything is painted. There is no switch on the page.
- The five scenes are in `src/scenes/`. They run on the kit in `src/stageshow/`, which is copied unchanged. Do not edit it here.
- A scene is never an empty plate. The built HTML holds each scene's opening picture, sized by CSS alone, and the stage takes over from it once the script has loaded.
- Each scene starts when two fifths of it are on screen, plays once, and rests on its finished picture with a `Replay` button. It rests on the screen its section is about: Find rests on Find.
- The five names above the first scene are real buttons. Pressing one opens that kind of book and plays its part, and the line under the reader says what the reader does with that kind.
- The Ask scene is drawn from `docs/design/companion.md`: the mark for asking, the slip, the line that says where answers stop, and the brace. Its word meaning is the one in the app's own dictionary, and its two answers were written by hand from the pages shown. The only services named on the page are in the one line about connecting an account.
- The Find scene is drawn from the app's own Find on a phone: the field, the filters, covers three across, the label on a cover, and the sheet for one title. The words for each step on the way are the app's. The numbers are the scene's own. The book is real.
- The numbers under the install steps were measured. The page reads them from `bench/baselines/server-receipts.json`, with the date and the conditions. To change them, run `bench/rust/server-receipts.mjs` and copy its report there.
- With reduced motion, every scene is its finished picture and nothing moves.
- Words a visitor needs are in the page itself. A scene is hidden from screen readers and has a written summary.
- `npm run verify` opens the page in Chromium and WebKit at 1440, 768 and 390 wide, light and dark. It checks the page without scripts, the theme, the width, the contrast, the console, where each section's words stand, and every scene played through.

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
