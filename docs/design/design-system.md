# Readwan design system

The showcase in `web/design-system/` is the source of truth. This page says why it looks that way and what every screen must do. Open `web/design-system/index.html` in a browser; no build is needed.

## The idea

Readwan is a book, not a media server. You see its cloth cover when you are signed out, the inside of the cover when you are invited, its spine beside your library, and nothing but the page while you read.

Three rules carry the identity:

1. **The fore-edge shows progress.** Progress is drawn as the side of a closed book: fine page lines, darker where you have read, with a silk ribbon at your place. The same drawing is the library's progress mark and the reader's scrubber. In manga it runs from the right.
2. **Red means your place, and nothing else.** `--ribbon` is used for the ribbon, the bookmark and the current chapter. It is never an error, a badge, a link or a button. Errors are said in words.
3. **The art has the only other colour.** Buttons are ink on paper, with one filled button per screen. Covers keep their own proportions and stand on a shared shelf line.

## Tokens

`tokens.css` stands alone: colour, type sizes, space, shape, motion and safe areas. `typography.css` adds the fonts. `components.css` needs both.

| Theme | `data-theme` | Page | Text | Quiet text |
| --- | --- | --- | --- | --- |
| Paper | `paper` | `#f8f7f3` | 15.8:1 | 8.6:1 |
| Warm | `warm` | `#f4e9d6` | 13.3:1 | 8.5:1 |
| Sepia | `sepia` | `#e3d0ae` | 10.9:1 | 8.7:1 |
| Dark | `oled-dark` | `#000000` | 14.9:1 | 9.5:1 |

- All text, quiet text included, is at least 7:1 on every surface and every highlight colour. Ribbons and control outlines are at least 3:1.
- Until someone picks a theme, Readwan follows the device: Paper by day, Dark at night. The choice covers the library as well as the reader.
- Paper grain is a still image (`grain.png`). A live noise filter looked the same and slowed every repaint. Dark has no grain.
- With reduced motion on, transitions take no time.

### Type

| Use | Face |
| --- | --- |
| Titles and the wordmark | Newsreader |
| Controls and labels | Inter |
| Reading (default) | Literata |
| Reading choices | Newsreader, Atkinson Hyperlegible, Inter |

Each reading face carries its own size correction and leading, so changing face does not change how large the text looks. The smallest text anywhere is 13px. Inputs are 16px, which stops iOS zooming the page. All fonts are bundled under the SIL Open Font License; licences are in `web/design-system/fonts/`.

### Highlight colours

Straw, Sage, Slate and Rose. Each has a value per theme. In Dark they are deep tints behind light text.

## Layout

| | Phone | iPad and desktop |
| --- | --- | --- |
| Navigation | Bottom bar, three tabs | 84px cloth spine, title running down it, current tab as a pasted label |
| Shelf | 3 covers across | 4, then 6 from 1000px |
| Appearance and contents | Bottom sheet | Card under the top strip |
| Manga and comics | One page | Two pages in landscape |

**The nav cannot detach.** The document never scrolls. Only `.scroll` does, and the nav is its sibling in a `100dvh` grid. There is no `position: fixed` for iOS Safari to lose. Keep it that way: do not make the body scroll, and do not put the nav inside anything transformed.

## Screens and states

Every state opens from its address, so it can be reviewed and tested directly.

| Screen | Address | What it must do |
| --- | --- | --- |
| Reading | `home.html` | Resume the last book in one tap. Exact place in words, format in quiet text. |
| Library | `home.html?view=library` | Search by title or author. Filter All, Books, Manga, Webtoons, Comics. |
| Offline | `?offline=1` | Titles that are not on the device lose their colour and say "Needs a connection". Everything else opens. |
| Empty | `?empty=1` | One action: Open on this device. |
| Reader | `reader.html?format=book\|manga\|webtoon\|comic` | Only the page. A centre tap shows the controls; in a webtoon, any tap. |
| Controls | `&state=controls` | Back, title, bookmark, Aa. Scrubber with chapter ticks and pages left. |
| Appearance | `&state=appearance` | Themes for all. Books: face and size. Manga and comics: Guided view, two pages, direction. Night ink only for greyscale pages in Dark. |
| Contents | `&state=contents` | Opens from the title. Save, Send to Kindle, Open in Apple Books, then chapters. |
| Footnote | `&state=footnote` | Opens beside its mark. Any tap puts it away. |
| Highlight | `&state=highlight`, `note` | Below the words, because iOS puts its own menu above. Four colours and Note. |
| Way back | `&state=jump` | After any jump: "Back to p. 112". It remembers where you were reading even after several jumps, and leaves when used or after three page turns. |
| Guided view | `&state=guided` | One panel at a time in reading order, with its neighbours faint around it. |
| Demo | `&demo=1` | Switch between the four formats in place. Open or drop a file. On desktop, a code to try it on a phone. |
| Demo files | `&state=drop`, `dropped`, `refused` | Drop target, opening, and a file Readwan cannot open. |
| Sign in | `signin.html` | The wordmark and one button. |
| Invite | `invite.html` | Who invited you, your name filled in, one button. "There is no password." |
| Ended invite | `invite.html?state=expired` | Names nobody. |
| Devices | `connect.html?device=…` | Five tiles, each with short steps and one-tap Copy. |

The direction chip ("Reading right to left · Change") appears when a manga opens, and for any comic file opened on this device. It blocks nothing, and leaves on the first page turn.

### Signed out

The sign-in page loads only styles, fonts and the icon. It must not request a script, cover or address that hints at a library. Every sign-in failure says the same thing: "That did not work."

## Words

- Say what a person would say: page, chapter, episode, place, device.
- The banned words in `packages/core/interaction-contract.ts` never appear. One exception: inside another app's setup steps, that app's own button name may be shown in bold and marked `data-app-label`. Today that is one word on one screen, and the check allows it nowhere else.
- No line that repeats the heading, the button or the picture.

## Checks

```sh
cd web/design-system
npm ci
npm run verify               # both engines
node verify.mjs chromium     # one engine
```

It opens every state at 390x844, 768x1024, 1024x768 and 1440x900 in Chromium and WebKit and fails on:

- anything wider than the screen, or a clipped label
- text under 7:1 in any theme, including against the darkest speck of grain and the weave
- a touch target under 44px (phone and iPad sizes)
- a banned word in text, labels, placeholders or copied values
- a tap, swipe, key, page layout or Night ink choice that differs from the interaction contract
- a nav that moves, a sign-in page that says or loads too much, or a broken main flow

Screenshots land in `web/design-system/screenshots/`, which git ignores.

## For whoever builds the app

The showcase is real HTML and CSS over sample files. It does not decode books, store anything beyond the theme, or sign anyone in. Lift the CSS; rebuild the behaviour on the real engines.

Three designs assume something the roadmap does not yet promise:

- **Kobo.** The steps use a short address and a 6-digit code typed into the Kobo's own browser. The roadmap plans Kobo sync later; this would work sooner but needs that small page built.
- **Send to Kindle and Open in Apple Books** sit in the reader's contents sheet. The Devices guides point there.
- **Double-tap zoom** is in the contract but not in the showcase.

Not drawn yet: owner screens (friends, invites, device limits), requests, account and sign-out, the illustration viewer, and PDF.

## Sample art

The covers and pages are original, made for this showcase: five illustrations in `art/src/`, laid out into pages and covers by the scripts in `tools/`. The book text is chapter 32 of *Moby-Dick*, in the public domain (Project Gutenberg 2701).
