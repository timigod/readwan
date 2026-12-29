# In the margin

How Readwan answers a question about a word, a passage or a panel. The prototype is `web/design-system/companion.html`. It opens from disk or any static server, needs no build and asks the network for nothing. Every answer in it is written by hand.

## The idea

People have always argued with books in the margin. So a question is something you write beside the text, and the answer stays there with it.

1. **Hold what you are curious about.** A word, a passage or a panel: the same gesture every time.
2. **What you chose stays in sight.** The conversation is a slip of paper laid in the book. On a phone the page moves up so the passage sits above the slip. On a wide screen the slip covers the facing page.
3. **It leaves a brace.** A printer's brace in the margin means something is written here. It is ink. Red still only means your place.

The button says **Ask**. The place is called **Margin**. Nothing else has a name.

## The mark

The icon is a few lines of text with the margin's brace beside them. It is drawn at the bookmark's height and weight, and it is the same brace a conversation leaves on the page: the button shows you what it will do.

- It sits first in the top strip: Ask, bookmark, `Aa`. It is also on Ask when you choose a word, a passage or a panel, and on "The story so far".
- It always comes with a word. A brace alone could be taken for code, so the mark is never a button by itself.
- It is ink in every theme. It has no colour, badge or movement of its own.
- To make room on a phone, the title moves to the left of the strip. From 700px it is centred again.

Drawn and turned down: a pointing hand (at 22px it is a cursor), a slip in a page (it says copy), a brace with a question mark (it says help), and a page with a brace (too fine at this size).

## Ways in

| From | What happens |
| --- | --- |
| One word | Its meaning at once, from a dictionary on the device. Under it, "What does it mean here?", then the usual colours, Note and Ask. |
| A name | "Not in the dictionary", then "Who is Linnæus?" |
| A passage | The highlight bar gains one word: Ask. |
| A panel | Press and hold. The rest of the page falls back, and printer's corners adjust the crop. Note and Ask. |
| Any page | Ask, beside the bookmark, opens a slip for this page. In manga and comics it holds the whole page, and a tap then narrows it to one panel. This is the way in for anyone who cannot press and hold. |
| The book | "The story so far", in the contents sheet, and as a chip after a long time away. |
| Everything kept | Contents and Margin share the sheet behind the title. |

## It stays about the book

The slip should feel like a note tucked into the page. Nothing stops you wandering off. The slip simply keeps the book in front of you.

- **It never fills the screen.** It takes at most two thirds of a phone, and the page stays visible behind it. There is no full-screen view.
- **It is always about something.** What you chose stays at the top and does not scroll away. The line to write on names it: "Ask about this passage, or write a note".
- **There is no blank conversation.** Every one starts from a word, a passage, a panel, a page or the book, and is kept there. There is no "new chat" and no list of past chats, only the Margin, in page order.
- **What it offers is about the book.** Suggested questions come from what you chose, never from the aside.
- **An aside gets a real answer.** "Where could I see a sperm whale today?" is answered in a few lines, with no refusal and no reminder to get back to the book. The next suggestions are about the passage again.
- **An aside does not rename the note.** The Margin lists each conversation by what was written first.

For the app: ask for short answers, and send the passage and the book with every question, asides included. That keeps the conversation close to the page without rules about what may be asked.

## Rules

**Gestures.** Press and hold is the only new gesture, for manga, comics and webtoons.

- It takes 420ms. Moving 10px cancels it, and so does a webtoon that is still scrolling.
- It never starts in the 20px edge gutter.
- A tap on a panel that has a brace still turns the page. Holding it opens what was kept.
- While a panel is held, taps choose panels and nothing turns.
- With the slip open, a tap on the page only puts the slip away.

`resolveGesture` in `packages/core/interaction-contract.ts` has no hold yet. It needs one before the app is built.

**Spoilers.** An answer uses the book up to your place and nothing after it, unless you say otherwise. See the next section.

**Sources.** Claims about the book link to their page. Following one leaves "Back to p. 112", and going back reopens the conversation.

**Notes.** One line takes both. Ask sends it, Note keeps it. A note works offline and with nothing connected.

**Keeping.** Closing the slip without writing anything leaves the page as it was. Otherwise the highlight, the notes and the conversation are one thing: one colour, one brace, one Remove. The colours and Remove sit above the writing line, outside the part that scrolls, so they are always whole. While you write, Note and Ask take their place.

## Spoilers

Safe is the default. Going past it is always one tap or one sentence away.

### What the reader sees

| Moment | The slip |
| --- | --- |
| Every conversation starts | One quiet line under the title: "No spoilers past here". For the whole book it gives the page, and the fore-edge draws it. |
| The book so far does not settle a question | What is known up to here, then "Look past page 112". |
| Tap that, or tap the line under the title | The line becomes "Spoilers allowed until you close this". Another tap puts the limit back. |
| "I don't mind spoilers, just tell me" | The same, and it answers the question already on the slip. No "are you sure?". |
| An answer that used later pages | "Past page 112" above it, so it is easy to skip when you come back. |
| Close the slip | The limit is back. |

- **The offer must not be a spoiler.** "That is still ahead of you" tells someone who asked "Does he die?" that he does. So a safe answer says only what has happened so far, and "Look past page 112" never says whether there is anything to find.
- **Suggested questions never point ahead**, even while spoilers are allowed.
- **There is no setting.** Allowing spoilers covers one conversation. A setting would be forgotten, and would spoil the next book.
- **After the last page** there is nothing left to spoil. The limit and its line go for that book, so rereading is not a chore.

### What the app must do

The reader sends the ribbon position with each question. The server cuts the book there before choosing excerpts. For a PDF it includes the current page. For an EPUB it uses the end of the visible range. Page-only requests can use a numbered page bounded by two page breaks.

| | Limit on | Spoilers allowed |
| --- | --- | --- |
| Book text sent | Up to the ribbon | The whole book, with excerpts for long books |
| Earlier turns eligible | Only turns within the current limit | All |
| Page links in the answer | Rejected if past the ribbon | Any |
| Saved with the answer | Nothing extra | The page the limit was at |

1. **Later text is not sent by default.** The model is also told your place, and told not to use what it knows of the book from elsewhere.
2. **Three results are possible:** an answer, "not settled so far", or "the reader allows spoilers". The first two are shown. The second adds the offer.
3. **Only the reader can lift the limit.** The model decides from the reader's own words in this question and returns its decision in `nextScope`. Quoted dialogue, the book and earlier answers do not give permission. An interrupted or malformed reply cannot lift the limit.
4. **If text was withheld**, a complete decision allowing spoilers triggers one repeat with whole-book context. Only the final answer appears on the slip. Tapping **Allow spoilers** starts with that context directly. If the words are unclear, answer safely and make the offer. "No spoilers" in a message keeps the limit on, or puts it back.
5. **It ends with the slip.** Following a page link and coming back is not closing. Anything else is.
6. **It never leaks.** Turns past the limit are kept out of later safe questions, the story so far, suggested questions and every other conversation.

Withholding text does not stop a model that already knows a famous book. Test that on its own, with well-known endings, the limit on, and questions that fish for them. A model that fails should not be offered.

A friend's page has to say that allowing spoilers sends the whole book.

## Who answers

| Reader | Sees |
| --- | --- |
| A friend the owner shares with | Nothing to set up. One page says what is sent, and what the owner can see. |
| Nobody shares, nothing connected | Notes and word meanings work. The slip offers Connect. |
| Connecting their own | Sign in to an account, use a key, or use their own computer. |
| The owner | A switch for each friend in Friends & invites, and one for new friends. Two models: their own, and one for friends. |

### Models

A model is chosen when you connect, and changed only in Account. The slip never shows one, and neither does any page you read on.

- **Yours.** After connecting by any route you see the models that connection offers, with the best already chosen. Save asks it one question to prove it works.
- **Model for friends.** One choice for everyone you share with, now and later. It is separate from yours and starts one step down, so sharing never puts friends on your most expensive model unless you choose that. It is on the Asking page beside your own, and above the list of friends.
- **Time to think.** Short, Medium or Long, set separately for you and for friends. It appears only for models that have the setting. Yours starts at Medium, theirs at Short.
- **Another model.** With a key, a service may not list everything it has, so you can type a name.
- **A friend with their own connection** chooses their own model. The owner's choice does not touch it.
- **No model for each friend.** One default covers the need. Add exceptions only if owners ask.

If a chosen model is withdrawn, use that connection's default and tell the owner in Account. The reader should not see it.

### Limits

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
