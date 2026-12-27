# Literary spike

EPUB and PDF reading from files on the device, with an offline store. A spike: it proves behaviour, and its library screen is only there to drive it.

```
npm ci --prefix web/spikes/literary && npm ci --prefix bench/offline
npm run build --prefix web/spikes/literary
npm start --prefix web/spikes/literary      # http://127.0.0.1:4310
npm test --prefix web/spikes/literary
node bench/offline/spike2-offline.mjs       # every browser check, see bench/offline/README.md
```

## How it fits together

- **Two origins.** The app (`src/app.ts`) has the session, the API and the storage. Books are shown by pages on another host (`epub.html`, `pdf.html`) that get no cookies and may not connect anywhere. The two talk over one `MessagePort` with the messages in `src/bridge.ts`, and the app checks each one it receives.
- **Files.** `src/download.worker.ts` writes to `/accounts/{account}/partial/`, reads the file back from disk, checks size and SHA-256, moves it to `objects/{sha256}` and only then lists it in IndexedDB. `src/archive.worker.ts` reads byte ranges from there, and `src/archive-port.ts` hands the page one entry at a time.
- **Store.** `src/offline/store.ts` saves each change and its outbox entry in one transaction. What the reader sees is the server's state with their unsent changes on top. Event ids come from a counter that never falls behind what the device has seen, so a wrong clock changes nothing.
- **Reopening.** While the library is showing, the last book waits behind it, laid out at the saved place.
- **PDF.** `pdf-viewer.ts` draws 1024 px tiles for what is on screen, over a small preview, under a selectable text layer. It keeps nothing for pages that are far away, and nothing at all after closing.

## Known limits

- No service worker yet: the app has to have been loaded once in this tab before the connection goes.
- `src/offline/reference-server.ts` keeps everything in memory. It defines the behaviour the real server needs.
- Tapping an illustration in a book does not open it larger.
