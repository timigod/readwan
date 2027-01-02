<p align="center"><a href="https://readwan.org"><img src="web/landing/public/og.png" alt="Readwan. Read your library anywhere. Manga, a comic, a webtoon, a novel, and a PDF on dark green book cloth." width="840"></a></p>

# Readwan

Readwan is a reader and a server for the manga, webtoons, comics and books you already have. You host it. It opens in any browser, on a phone, a tablet or a computer, and saved books open without a connection.

**[Try it live](https://try.readwan.org)** with five public-domain and openly licensed books. **[See what it does](https://readwan.org)** on the project page.

## Start it

You need Docker and a folder of books. The first line asks you to choose a password of at least 8 characters.

```sh
docker run --rm -it -v readwan-data:/data ghcr.io/timigod/readwan:latest set-password &&
docker run -d --name readwan --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v "$HOME/Books:/library:ro" -v readwan-data:/data ghcr.io/timigod/readwan:latest
```

Open `http://localhost:8080` and sign in.

- `:ro` means Readwan can read your books and cannot change them.
- `127.0.0.1` keeps it on this computer. To reach it from elsewhere, use the setup below.
- The server runs as user 65532, so other users must be able to read the folder. If the shelf stays empty, check that first.

An agent can do this for you: give it [readwan.org/install.md](https://readwan.org/install.md).

## Share it with friends

This runs on a server with a domain name. Everyone signs in with a passkey, over HTTPS. There are no passwords.

1. Point your domain at the server, with ports 80 and 443 open.
2. Save this as `compose.yaml`. Replace both `books.example.com`, and set `user` to what `id -u` and `id -g` print.

   ```yaml
   services:
     readwan:
       image: ghcr.io/timigod/readwan:latest
       user: "1000:1000"
       environment:
         READWAN_MODE: friends
         READWAN_PUBLIC_URL: https://books.example.com
       volumes:
         - ./data:/data
         - ./books:/library
         - ./incoming:/incoming
       restart: unless-stopped
     caddy:
       image: caddy:2
       command: caddy reverse-proxy --from books.example.com --to readwan:8080
       ports: ["80:80", "443:443"]
       volumes: ["caddy:/data"]
       restart: unless-stopped
   volumes:
     caddy:
   ```

3. Start it. The last command prints your own sign-in link, which works once.

   ```sh
   mkdir -p data books incoming
   docker compose up -d
   docker compose exec readwan /usr/local/bin/readwan owner-link
   ```

Then invite people from **Account**, **Friends & invites**. Each link works once. You choose how many devices each person can use, and you can end their access on all of them.

Here Readwan can write to `./books`. Read the next section before you put your only copy of anything there.

## Your files

| Mount | What Readwan can do | Use it for |
| --- | --- | --- |
| `-v /your/books:/library:ro` | Read | A library you already look after |
| `-v /your/books:/library` | Read, add and delete | A library Readwan looks after |

**Delete from library deletes the original file.** On a writable library, when an owner or admin deletes a book, its file is removed from the folder. There is no bin. Keep another copy of anything you cannot replace, or mount the library read-only. Friends cannot delete books.

Reading places, highlights, notes, accounts and covers are never written into your books. They live in the data folder, `/data`, with the server's own keys. Back up that folder and your books:

```sh
docker stop readwan
docker run --rm -v readwan-data:/data:ro -v "$PWD:/backup" busybox tar czf /backup/readwan-data.tgz -C /data .
docker start readwan
```

Stop the server first, as here, so the copy is complete. Keep the backup private: it holds keys and sign-in records. [Restoring, and the steps for friends mode](web/landing/public/install.md#back-up-and-restore), are in the installation guide.

Readwan has no tracking and calls no service of its own. Find sends searches to public catalogues by default. Downloads and answers use services you connect.

## What it reads

| Kind | Files | In the reader |
| --- | --- | --- |
| Manga | `CBZ` | Right to left, double pages kept together, black and white pages inverted at night |
| Comics | `CBZ`, `PDF` | Whole pages or Guided View, one detected panel at a time |
| Comic archives | `CBR` (RAR4 and RAR5) | The server converts these to `CBZ` on folder import and download |
| Webtoons | `CBZ` | One unbroken strip |
| Books | `EPUB` | Footnotes on the page, highlights, notes, search |
| PDF | `PDF` | Sharp at any zoom, text you can select and search |

CBZ files count as manga unless they are in a folder named `webtoons`, `manhwa` or `comics`. Files with DRM do not open.

It also works with KOReader and with apps that read OPDS catalogues. That part is off until you set `READWAN_OPDS_ENABLED=true`.

## Find books, and ask about them

**Find** searches for books, manga, webtoons and comics by default. Open Library, Apple Books, MangaUpdates, AniList and MangaDex work without a key. Optional catalogues such as Grand Comics Database, Hardcover, Metron and Comic Vine can be added with credentials. If a cover is missing, Readwan can look it up on Apple Books. Find works without a download source. Set `READWAN_ACQUIRE_ENABLED=false` to turn off both Find and downloads.

To download files into your library, [connect a signed source or an indexer with a transfer service](server/crates/readwan-server/README.md#discover-and-acquire-books).

**Ask** answers questions about a word, a passage or a panel.

- Word meanings come from a dictionary on your device, and work offline.
- Answers need a service you connect in **Account**: a subscription, a secret key, or a model on the same machine.
- Readwan sends book text only up to your place. To include later pages, choose **Allow spoilers** or tell the service in your question that spoilers are fine.
- What you ask is kept as a private note beside the text.

## Security

- **Books are treated as untrusted.** EPUB pages are cleaned, then shown in sandboxed frames under a policy with `script-src 'none'` and `connect-src 'none'`, so a book cannot run code or call out. The frames share the app's own origin. This is not the separation a second domain would give.
- **Friends sign in with passkeys only.** A one-time link lets someone create their first.
- **Ending access** stops the next request from every device that person has.
- **Provider keys and private notes are encrypted** with a key kept in the data folder.

Found a security problem? [Open an issue](https://github.com/timigod/readwan/issues/new) that says so and leaves out the details, and I will arrange a private way to send them.

## How it performs

Measured on 28 December 2026 on a shared Linux machine, with a release build of the server held to 2 processors and 2 GB of memory:

| | |
| --- | --- |
| Size of the server program | 43 MB |
| Start | 73 ms |
| First byte of a page, 8 people reading | 3.9 ms median, 17 ms at the 95th percentile |
| Peak memory, 8 people reading | 38 MiB |
| Peak memory while it also adds 60 new books | 442 MiB |

`node bench/rust/server-receipts.mjs` repeats this. Every push also runs `npm run bench:ci`, which compares the server, the readers, offline storage and Ask with a [committed scorecard](bench/baselines/scorecard.json). Each number there names the machine it came from, and what has not been measured is left empty. [How the benchmarks work](bench/README.md).

## Make a page of downloads

`readwan bake` turns a folder into a static web page that lists your books for download. EPUB, CBZ and ZIP files need only Node 22.23 or later.

For PDFs, install PDF.js (`pdfjs-dist`) with `npm ci --prefix web/app` or put Poppler's `pdftoppm` on `PATH`. Bake renders every page to check the book. Without either renderer, a folder containing PDFs stops the bake and leaves any previous output untouched.

```sh
PATH="$PWD/packages/cli:$PATH" readwan bake ./books ./my-library --title "My library"
```

It makes a list of files with their details. It does not include the reader. The demo at try.readwan.org is a different build: the reader itself, with its five books. Anyone who can open a baked page can download everything on it. [More about baking](packages/cli/README.md).

## Build it

You need Node 22.23 or later, a current stable Rust, a C compiler and CMake.

```sh
rustup target add wasm32-unknown-unknown
npm ci --prefix web/app && npm run build --prefix web/app
cargo build --release --locked -p readwan-server
READWAN_WEB_DIR="$PWD/web/app/dist" READWAN_LIBRARY_DIR="$HOME/Books" ./target/release/readwan serve
```

It listens on `127.0.0.1:8080`. From the same machine it opens without a password.

```sh
npm ci
npm run verify:task                        # every test
npm run typecheck
cargo test --workspace                     # the server
npm run e2e --prefix web/app               # the app in Chromium and WebKit
npm run verify --prefix web/landing        # readwan.org in both browsers, after `npm ci` there
npm run bench:ci                           # measures, then holds the result against the scorecard
```

| Folder | What is in it |
| --- | --- |
| [`server/`](server/crates/readwan-server/README.md) | The server, in Rust: options, routes, catalogues, answering services |
| [`web/app/`](web/app/README.md) | The app |
| [`web/landing/`](web/landing/README.md) | readwan.org, and the build of the demo |
| [`web/design-system/`](docs/design/design-system.md) | Type, colour and components |
| [`packages/core/`](packages/core) | Rules shared by the app, the server's tests and the benchmarks |
| [`packages/foliate-fork/`](packages/foliate-fork) | The EPUB engine, forked from foliate-js |
| [`packages/cli/`](packages/cli/README.md) | `readwan bake` |
| [`bench/`](bench/README.md) | Benchmarks, fixtures and the scorecard |

[How it is put together](docs/ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Third-party notices](NOTICE.md)

## Licence

MIT or Apache 2.0, whichever you prefer.
