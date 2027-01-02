# Install Readwan

These steps are for an agent installing Readwan for someone. A person can follow them too.

Readwan is a reader for books, PDFs, comics, manga, and webtoons. One server program holds the library and serves the reader. Open EPUB, PDF, and CBZ files directly in your browser. The server converts CBR files (RAR4 and RAR5) to CBZ on folder import and download.

Source code: {{REPO}}

## Ask first

Ask the person these questions before you change anything:

1. **Solo or Friends & Family?**
   - **Solo** is for one person. It runs on their own machine.
   - **Friends & Family** is for a server on the internet. Everyone signs in with a passkey. It needs a domain name and HTTPS.
2. **Where are the books?** You need the full path of the folder. Readwan only needs to read it.
   - **Do they want to keep managing the files themselves?** Mount the folder read-only, with `:ro`. Readwan can never change it. This is the safe choice for a library they already have.
   - **Should Readwan manage the files?** Mount it writable. Readwan can then add books, and an owner or admin can delete them. See [Who can change the files](#who-can-change-the-files) first.
3. **For Friends & Family, which address?** For example `books.example.com`. Its DNS record must point to this server, and ports 80 and 443 must be open.

Do not delete, rename or move the person's books. Do not choose, print or save their password. Show the owner link only to them.

## Get Readwan

With Docker, download the ready-made image:

```sh
docker pull {{IMAGE}}
```

If that image cannot be downloaded, build it from the source code and give it the same name. The other steps stay the same.

```sh
git clone {{REPO}}.git
cd readwan
docker build -t {{IMAGE}} .
```

If the `readwan` folder is already there, use it and run `git pull --ff-only`.

## Solo with Docker

Use this when Docker is installed.

First, the password. The person runs this in their own terminal and types it when asked. It needs at least 8 characters, and they see it as they type. It is kept as a hash in the `readwan-data` volume, and never in a command, a file or the shell history.

```sh
docker run --rm -it -v readwan-data:/data {{IMAGE}} set-password
```

Then start Readwan. Replace `$HOME/Books` with the real folder.

```sh
docker run -d --name readwan --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v "$HOME/Books:/library:ro" \
  -v readwan-data:/data \
  {{IMAGE}}
```

Open `http://localhost:8080` and sign in with the password.

- The server in the container runs as user 65532, so other users must be able to read the books. If the library stays empty, check that first.
- To change the password later, run the first command again.
- `127.0.0.1` keeps Readwan on this machine. Do not change it to `0.0.0.0` without HTTPS in front.

## Solo from source, without Docker

You need Node 22.23 or later, a current stable Rust, a C compiler and CMake.

```sh
git clone {{REPO}}.git
cd readwan
rustup target add wasm32-unknown-unknown
npm ci --prefix web/app && npm run build --prefix web/app
cargo build --release --locked -p readwan-server
READWAN_WEB_DIR="$PWD/web/app/dist" \
READWAN_LIBRARY_DIR="$HOME/Books" \
READWAN_DATA_DIR="$HOME/.local/share/readwan" \
  ./target/release/readwan serve
```

Readwan listens on `127.0.0.1:8080`. On the same machine it opens without a password.

## Friends & Family

Make a folder for Readwan and work inside it. Create these folders, then save the next block as `compose.yaml` beside them. Replace both `books.example.com` values with the real address. Set `user` to the numbers printed by `id -u` and `id -g`, so files keep the right owner.

```sh
mkdir -p data books incoming
```

```yaml
services:
  readwan:
    image: {{IMAGE}}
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

If the books live somewhere else, change `./books` to that folder. If it is a library they already look after, add `:ro` after `/library`.

```sh
docker compose up -d
docker compose exec readwan /usr/local/bin/readwan owner-link
```

The last command prints a private link that works once. Give it only to the owner. They open it, type their name and create a passkey. There is no password.

After that, the owner invites people from **Account**, then **Friends & invites**. Each invite works once. The owner can set a device limit for each person, remove one device, or revoke all of a person's access.

- The address in `READWAN_PUBLIC_URL` must be exactly the one people open. Passkeys belong to that address and stop working if it changes.
- If a web server already uses ports 80 and 443, leave out the `caddy` service, add `ports: ["127.0.0.1:8080:8080"]` to `readwan`, and send the address there from the existing server.
- If the owner loses their passkey, run `owner-link` again.

## Add books

Readwan looks through the library folder when it starts, and again every 10 minutes. CBZ files count as manga unless they are inside a folder named `webtoons`, `manhwa` or `comics`.

To add books at once, use the `incoming` folder. Readwan makes three folders in it and checks them every 5 seconds:

- `incoming/temporary`: copy the file here first.
- `incoming/ready`: when the copy is complete, move the file here. Readwan checks it and moves it into the library.
- `incoming/quarantine`: files Readwan could not accept, each beside a `.error.txt` file that says why.

```sh
cp "New Book.epub" incoming/temporary/
mv incoming/temporary/"New Book.epub" incoming/ready/
```

`incoming` needs a library that Readwan may write to. With a read-only library, as in the solo Docker steps, add files to the books folder instead. Never put `incoming` inside the library, or the library inside `incoming`.

## Who can change the files

| How the folder is mounted | What Readwan can do with the books |
| --- | --- |
| `:/library:ro` | Read them. It cannot add, change or delete a file. |
| `:/library` | Read them, add new ones from `incoming`, and delete them when an owner or admin asks. |

**Delete from library** removes the book for everyone, and deletes its file from the folder. Readwan has no bin and cannot bring the file back. Friends cannot delete books. **Remove from device** only removes the copy kept on that phone or computer.

Before you mount a folder writable, make sure the person has another copy of anything they cannot replace.

## Back up and restore

There are two things to keep:

- **The books.** Back up the books folder the way you back up other files.
- **The data folder**, `/data` in the container. It holds reading places, highlights, notes, accounts, passkeys, settings and covers. It also holds the server's own keys, so keep the backup private.

Stop Readwan first, so the copy is complete.

For solo use, this saves the data as `readwan-data.tgz` in the current folder:

```sh
docker stop readwan
docker run --rm -v readwan-data:/data:ro -v "$PWD:/backup" busybox tar czf /backup/readwan-data.tgz -C /data .
docker start readwan
```

To restore it on a new machine, before the first start:

```sh
docker run --rm -v readwan-data:/data -v "$PWD:/backup:ro" busybox tar xzf /backup/readwan-data.tgz -C /data
```

For Friends & Family, the data is the `data` folder beside `compose.yaml`:

```sh
docker compose stop readwan
tar czf readwan-data.tgz data
docker compose start readwan
```

To restore it, unpack `readwan-data.tgz` beside `compose.yaml` before the first start. Use the same address as before, because passkeys belong to it.

Make a backup before each update, and try restoring one before you depend on it.

## Make a static library

This makes a web page that lists the books in a folder for people to download. It needs no server program, and it does not include the reader. The live demo at `https://try.readwan.org` is made another way: it is the reader itself with five sample books. Anyone with the address can download every file, so only include books the person may publish.

EPUB, CBZ and ZIP files need only the source code and Node 22.23 or later. For PDFs, run `npm ci --prefix web/app` in the repository to install PDF.js or put Poppler's `pdftoppm` on `PATH`. Without either renderer, a folder containing PDFs stops the bake before it replaces any previous output.

```sh
git clone {{REPO}}.git
cd readwan
PATH="$PWD/packages/cli:$PATH" readwan bake "$HOME/Books" ./my-library --title "My library"
```

Upload the contents of `my-library` to any static host. For an address with a folder, such as `https://example.com/books/`, add `--base-url /books/`.

## Check that it works

Do all of these before you say it is done:

1. **Health.** Run the line that fits. Each exits with code 0 when Readwan is healthy.

   ```sh
   docker exec readwan /usr/local/bin/readwan healthcheck
   docker compose exec readwan /usr/local/bin/readwan healthcheck
   ./target/release/readwan healthcheck
   ```

2. **The page.** For solo use:

   ```sh
   curl -fsS http://localhost:8080/ | grep -i readwan
   ```

   For Friends & Family, use the real `https://` address. It must open without a certificate warning.

3. **The library.** Sign in with the person, open one book and turn a page. Close it and open it again. It should return to the same page.

If something fails, read the log with `docker logs readwan` or `docker compose logs readwan`.

Then tell the person the address, where their books folder is, and how to stop it: `docker stop readwan`, or `docker compose down`. Their books and reading places stay on disk.
