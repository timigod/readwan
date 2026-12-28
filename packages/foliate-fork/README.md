# foliate-fork

A small, patched copy of [foliate-js](https://github.com/johnfactotum/foliate-js) by John Factotum, MIT licensed. See `LICENSE`.

- Upstream commit: `78914ae`.
- The unmodified files were imported in one commit (`702fffa`), so `git diff 702fffa -- packages/foliate-fork` shows every change made here.
- Unmodified: `epubcfi.js`. Modified files say so in their first line.

## What was changed

**Books are untrusted**

- `sanitize.js` (new): removes scripts, event handlers, frames, forms, refreshes and script addresses before a chapter becomes a document, also inside templates and shadow roots, and puts a policy in its head that allows no scripts and no connections.
- `css.js` (new): finds every address in a stylesheet, including escaped ones, and replaces it. Upstream's single expression missed `u\72l(...)` and `image-set("...")`.
- `epub.js`: only files listed in the book are ever loaded. Everything else becomes `about:invalid`. SVG chapters are wrapped in a page so they get the policy too.
- `sandbox.js` (new): `allow-scripts` is added to the chapter frame only in browsers that need it (WebKit bug 218086 drops the parent's listeners without it). The policy still blocks scripts there.
- `view.js`: opening archives, search and read-aloud were removed. Links to the web are reported and never followed.

**No flash, no lost place**

- `paginator.js`: each chapter is a complete layer. The next one is prepared underneath and raised once it has been painted. The old one stays until then.
- The place changes only when a chapter has loaded. A chapter that fails leaves the reader where they were.
- A font that arrives late, a new size or a rotation keeps the same words on screen. A jump to a percentage holds on to the words it landed on.
- Quick turns are queued (up to three) where upstream ignored them. Selecting text and swiping from the screen edge do not turn pages.
- `fixed-layout.js`, `viewport.js` (new): `width=1200,height=1600` in a string is parsed. Upstream returned unusable values. Failed pages are reported.
- `paginator.js`: `vw` and `vh` are still turned into pixels, but no longer inside an address. Upstream also changed the letters of `data:` fonts and pictures.
- `view.js`, `contents.js` (new): chapters are found by index with `===`. Upstream's media overlay code assigned where it meant to compare.

**Pages**

- `progress.js`: `ScreenPages` counts screens. Upstream numbers every 1500 bytes of the file, so two screens could share a number. Chapters that are not laid out yet are estimated from those that are.
- `view.js`: `past-end` is sent when a turn has nowhere left to go.
- `paginator.js`: at the first and the last chapter the neighbour on the other side is laid out ahead of time. Upstream prepared nothing after going back to the start.

**Highlights**

- `dual-anchor.ts`, `quote-locator.ts` (new): a highlight is saved as a position and as its words with what surrounds them. If the position no longer holds those words, the words are looked up. If that is uncertain, the highlight is reported as not found and never guessed.
- `overlayer.js`: `hitTestAll` returns every highlight at a point.

## Known limits

- An edited quotation is not matched approximately. It is reported as not found.
- Dragging past the end of a chapter shows an empty edge in the page colour until the finger is lifted.
- The media overlay fix was checked by reading and by the lookup's unit test. No spoken book was played.
