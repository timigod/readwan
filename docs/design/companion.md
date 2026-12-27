# In the margin

How Readwan answers a question about a word, a passage or a panel. The prototype is `web/design-system/companion.html`. It opens from disk or any static server, needs no build and asks the network for nothing. Every answer in it is written by hand.

## The idea

People have always argued with books in the margin. So a question is something you write beside the text, and the answer stays there with it.

1. **Hold what you are curious about.** A word, a passage or a panel: the same gesture every time.
2. **What you chose stays in sight.** The conversation is a slip of paper laid in the book. On a phone the page moves up so the passage sits above the slip. On a wide screen the slip covers the facing page.
3. **It leaves a brace.** A printer's brace in the margin means something is written here. It is ink. Red still only means your place.

The button says **Ask**. The place is called **Margin**. Nothing else has a name.

## Ways in

| From | What happens |
| --- | --- |
| One word | Its meaning at once, from a dictionary on the device. Under it, "What does it mean here?", then the usual colours, Note and Ask. |
| A name | "Not in the dictionary", then "Who is Linnæus?" |
| A passage | The highlight bar gains one word: Ask. |
| A panel | Press and hold. The rest of the page falls back, and printer's corners adjust the crop. Note and Ask. |
| Any page | Controls show "Ask about this page". In manga and comics, a tap then narrows it to one panel. This is the way in for anyone who cannot press and hold. |
| The book | "The story so far", in the contents sheet, and as a chip after a long time away. |
| Everything kept | Contents and Margin share the sheet behind the title. |

## Rules

**Gestures.** Press and hold is the only new gesture, for manga, comics and webtoons.

- It takes 420ms. Moving 10px cancels it, and so does a webtoon that is still scrolling.
- It never starts in the 20px edge gutter.
- A tap on a panel that has a brace still turns the page. Holding it opens what was kept.
- While a panel is held, taps choose panels and nothing turns.
- With the slip open, a tap on the page only puts the slip away.

`resolveGesture` in `packages/core/interaction-contract.ts` has no hold yet. It needs one before the app is built.

**Spoilers.** An answer uses the book up to your place and nothing after it. The limit is the ribbon, so a jump does not move it until you start reading there. The slip states the limit, and the fore-edge draws it for questions about the whole book. A question past the limit gets "That is still ahead of you."

The app must enforce this by never sending later text. Asking the model to keep a secret is not enough: it may already know a famous book. That case needs its own test.

**Sources.** Claims about the book link to their page. Following one leaves "Back to p. 112", and going back reopens the conversation.

**Notes.** One line takes both. Ask sends it, Note keeps it. A note works offline and with nothing connected.

**Keeping.** Closing the slip without writing anything leaves the page as it was. Otherwise the highlight, the notes and the conversation are one thing: one colour, one brace, one Remove.

## Who answers

| Reader | Sees |
| --- | --- |
| A friend the owner shares with | Nothing to set up. One page says what is sent, and what the owner can see. |
| Nobody shares, nothing connected | Notes and word meanings work. The slip offers Connect. |
| Connecting their own | Sign in to an account, use a key, or use their own computer. |
| The owner | A switch for each friend in Friends & invites, and one for new friends. |

- The owner sees how many questions a friend asks, not what they say. Readwan must keep that promise in its own logs, and ask the service not to store requests. Some services show an account's history to whoever owns the account. Where that cannot be turned off, the friend's page has to say so.
- Not every account plan may be shared with other people. Check the terms of each service before its sign-in is offered for sharing.
- Device sign-in fails most often because the account has it switched off. The help is on the same page, in words.
- A model that cannot see pictures says so when it is chosen. Panels then keep notes only.
- Account and model names in the prototype are placeholders.

## Screens

`companion.html` lists every screen. On a wide window it frames them at phone, iPad and desktop size. On a phone, the cloth tab at the top right opens the list and the four themes. `?go=thread&theme=sepia&bare=1` opens one screen without the review tools.

`npm run verify` covers these screens with the rest of the showcase. `node verify.mjs chromium margin` runs them alone.

## Not settled

- **Dictionary.** Which one ships, its licence and its size. The sample meanings were written for this prototype.
- **Webtoons.** A kept panel has no brace on the strip, because the art runs to both edges. It is in the Margin list.
- **Other languages.** Word choice assumes spaces between words.
- **Home page.** The held panel and the brace are the two pictures to use there.
