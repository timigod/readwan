# readwan.org

The public page, and the public-domain books for the live demo.

## The page

```sh
npm ci
npm run build     # makes dist/, ready for a static host
npm run verify    # builds, then checks it in Chromium and WebKit
```

Upload `dist/`. It includes `_headers`, `install.md` and `llms.txt`.

Set these when you build to change where the page points:

| Name | Default |
| --- | --- |
| `VITE_TRY_URL` | `https://try.readwan.org` |
| `VITE_REPO_URL` | `https://github.com/timigod/readwan` |
| `VITE_IMAGE` | `ghcr.io/timigod/readwan` |
| `VITE_SITE_URL` | `https://readwan.org` |

The three scenes are in `src/scenes/`. They run on the kit in `src/stageshow/`, which is copied unchanged. Do not edit it here.

## The demo

```sh
npm ci --prefix ../app && npm run build --prefix ../app
npm run try-pack          # makes dist-try/, a complete site
npm run verify:try-pack   # opens all five books in the reader
```

`demo-manifest.json` lists each book with its source, licence and expected SHA-256. The build stops if a licence statement or a downloaded file has changed. The books are not kept in the repository.

- `--refresh` downloads everything again.
- `--pin` records new sizes and SHA-256 values after you change the manifest.
- `--art` redraws the small pictures in `src/art/`.
- `--app <folder>` uses another build of the reader.
