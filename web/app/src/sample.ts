// Answers written ahead of time for the books anyone can try. No model and no server is asked.
import type { CompanionAnchor, TaskId } from '../../../packages/core/companion-contract.ts';
import { HAPPENS, SAYS, SO_FAR, subjectOf } from './rules.ts';
import type { Book } from './storage.ts';

export const SAMPLE = 'Sample answer · Connect a model on your server to ask anything';

/** What a panel says, and what happens in it. */
type Panel = [says: string, happens: string];
type Sample = {
  /** About the book up to where it opens, never about what comes later. */
  book: string;
  /** About any page, passage or part of it. */
  page: string;
  says?: string;
  who?: string;
  passage?: string;
  /** What is known page by page: the page as a whole, then its panels in the order they are read. */
  pages?: Record<number, { all: Panel; panels?: Panel[] }>;
};

const NEMO: Sample['pages'] = {
  1: {
    all: [
      '“His Majesty requests the presence of Little Nemo.”',
      'King Morpheus sends for Little Nemo. A spotted horse called Somnus is to carry him to Slumberland, if he rides gently. A race through the stars gets out of hand, Nemo falls, and he wakes in his own bed.',
    ],
    panels: [
      [
        '“His Majesty requests the presence of Little Nemo.”',
        'King Morpheus, enormous behind the title, leans on his arms while an Oomp in a red coat bows and takes his order.',
      ],
      [
        '“And I’ve brought a little spotted night horse for you to ride but you mustn’t whip him or drive him fast. Do you hear?”\n\nBelow the panel: “Little Nemo had just fallen asleep when an Oomp appeared who said, ‘You are requested to appear before His Majesty, Morpheus of Slumberland.’”',
        'The Oomp bows beside the bed and invites Nemo to Slumberland. The warning about the horse is the rule of this dream, so keep it in mind.',
      ],
      [
        '“His name is Somnus and he’s as gentle as can be.”\n\nBelow the panel: “Nemo was surprised as well as delighted to receive the king’s invitation, so he scrambled out of bed and mounted the prancing pony which now appeared.”',
        'The horse has arrived in the bedroom. Its name is a small joke: Somnus is the Roman god of sleep.',
      ],
      [
        '“Slumberland is the most wonderful place in the sky. You mustn’t miss a single thing. See it all!”',
        'Nemo is in the saddle, and the Oomp gives him a last word of advice. The bedroom is already gone from the picture.',
      ],
      [
        '“Gracious! What is that?”\n“Be kind to him, I warn you.”',
        'Far on the way, a long-legged bird crosses Nemo’s path. The text below says it is the Oomp in disguise, repeating the warning.',
      ],
      [
        '“I’ll race you to Moontown. What do you say?”',
        'A green kangaroo with a monkey on its back challenges Nemo. He accepts because he thinks it will be easy to win.',
      ],
      [
        'There is no speech in this panel. The text below it says: “When he found the race was to be a free-for-all hurdle race with all manner of strange looking creatures also contesting, he proceeded to withdraw from it.”',
        'Stars fly past, and a pig, a rabbit and a lion have joined in. Nemo would rather stop now.',
      ],
      [
        'There is no speech in this panel. The text below it says that Somnus’s spunk was up, and that Nemo could not hold her back.',
        'The horse has caught the spirit of the race. The background turns red as Nemo loses control.',
      ],
      [
        'There is no speech in this panel. The text below it says: “They fairly flew through the sky until Somnus stumbled on a star. Nemo clutched at the saddle but could not hold fast, so over he went.”',
        'Somnus trips over a star and Nemo is thrown head first out of the saddle.',
      ],
      [
        '“I wonder what the Oomp will say, oh!”',
        'Nemo drops through empty space. The panels grow narrow here, which makes the fall feel longer.',
      ],
      [
        'There is no speech in this panel. The text below it says: “Over and over he turned in his descent, causing intense anguish.”',
        'He tumbles, bent double, with fewer stars around him than before.',
      ],
      ['“Oh Papa, oh Mama!”', 'Dizzy from turning, Nemo begins to scream. The dark is almost empty now.'],
      [
        'There is no speech in this panel. The text below it says: “When he awoke.”',
        'Nemo wakes upside down, half out of bed. The fall was real enough, only much shorter.',
      ],
    ],
  },
  2: {
    all: [
      '“This child will simply cry her eyes out if you don’t bring Nemo here. You must get him.”\n“I shall send Pokoko for him at once, Your Royal Majesty.”',
      'Nemo’s bed sinks through the floor into a forest of giant mushrooms. He is told not to touch them. He stumbles, the forest topples, and he wakes up calling for his papa.',
    ],
  },
  3: {
    all: [
      '“You bring Nemo here to the king. That’s all. Just you bring him here.”',
      'A turkey as tall as a church has picked up Nemo’s house and carries it off in its beak. Nemo falls out and lands in a lake of cranberry sauce. It was drawn for Thanksgiving.',
    ],
  },
  4: {
    all: [
      '“King Morpheus can have anything I’ve got.”\n“He wants me to take Little Nemo to your home and show him around, sir.”',
      'Icicle walks Nemo over snow and sea to the home of Santa Claus. The buildings are full of dolls, drums and sweets, and Nemo is woken just as he is about to help himself.',
    ],
  },
  5: {
    all: [
      '“Yes, yes. I will do my best. Tell the king I will do my best.”',
      'Father Time shows Nemo where the years are kept. Each number he touches makes him that much older, until he tries one by himself and turns into an old man.',
    ],
  },
  6: {
    all: [
      '“Get over, Nemo! Do you want the whole bed?”',
      'Nemo’s bed grows legs and walks out into the city with Nemo and Flip in it. It climbs over the rooftops, trips on a spire, and Nemo wakes on the floor.',
    ],
    panels: [
      [
        '“Get over, Nemo! Do you want the whole bed?”',
        'An ordinary bed at an ordinary size. The voice belongs to somebody under the covers.',
      ],
      ['“Huh! Are you here, Flip? How did...”', 'Nemo sits up and finds Flip beside him.'],
      [
        '“Course I am! Don’t you suppose I ever sleep? But I want room!”',
        'Flip makes himself at home. The legs of the bed are already a little longer.',
      ],
      [
        '“I didn’t know you were here.”\n“What ails this bed? It’s growing, isn’t it?”',
        'Now the bed is clearly rising. Compare its legs with the first panel.',
      ],
      [
        '“I should say it is growing!”\n“Look at it! It’s walking with us!”',
        'The legs bend like knees and the bed takes its first step.',
      ],
      [
        '“This is the first time I ever saw a bed walking!”\n“Huh! It’s going to go outdoors and take a good one.”',
        'The bed ducks through the bedroom door. The panel is taller, because the bed needs the room.',
      ],
      [
        '“We’d better not go!”\n“Why not? Certainly we’ll go!”',
        'Nemo is afraid and Flip is delighted. That is how the two of them always are.',
      ],
      ['“It’s feeling good!”', 'The bed strides along the street under a full moon.'],
      [
        '“It acts like it’s wild! I’m afraid!”\n“Aw! It’s only playing, that’s all! Um!”',
        'The bed kicks up its legs like a young horse and nearly throws them off.',
      ],
      [
        '“A bed likes to get out once in a while!”',
        'They pass a streetcar and tall shops. The town grows larger as the bed does.',
      ],
      [
        '“I tell you, Flip, this isn’t safe! I’m going to get out!”\n“How are you going to get out? Stay where you are, Nemo!”',
        'The bed is as tall as the buildings, so there is no way down.',
      ],
      [
        '“We can ride as fast as it can run! Huh! It’s going up on the roofs!”',
        'The bed begins to climb. The legs stretch from the street to the roof.',
      ],
      [
        '“I wish I were brave like you!”\n“A whole lot of people are wishing the same thing!”',
        'High over the roofs, Flip enjoys himself more than ever.',
      ],
      [
        '“We’ve hit something! Oh! Oh!”\n“Just as I thought it would do! Stumble over something!”',
        'The long legs tangle around the top of a church spire.',
      ],
      ['“Don’t holler now, till you are hurt! Eh! Hear?”', 'The bed goes over and both of them fall out.'],
      [
        '“Whoopeee! But I was scared! I’m glad I was just dreaming.”\n“There goes that boy again, out of bed!”',
        'Every page of Little Nemo ends like this: he wakes, and the last panel is his bedroom.',
      ],
    ],
  },
};

const MOBY: Sample = {
  book: 'This sample is one chapter, Cetology. Ishmael puts all the whales in order, the way a librarian would, and sorts them by size as if they were books.',
  who: 'Ishmael tells the story. In this chapter the whales are the characters.',
  page: 'Ishmael borrows words from printing here. Folio, octavo and duodecimo are sizes of books, from large to small, and he uses them for whales.',
  passage:
    'Read it as half science and half joke. Ishmael is quite serious about whales, and he also knows that no list of them will ever be finished.',
};
const FRANKENSTEIN: Sample = {
  book: 'The book opens with letters. Robert Walton writes to his sister, Mrs. Saville, from the far north. He is on his way to explore the Arctic and longs for a friend who would understand him.',
  who: 'Robert Walton is the explorer who writes the letters. Margaret Saville is his sister in England, who worries about his plans.',
  page: 'The story is told by people who write to each other or speak to each other, one inside the other. Ask yourself who is speaking here, and to whom.',
  passage:
    'Feelings are described through the weather and the landscape all through this book. Cold, light and distance usually say something about the person who notices them.',
};
const NOTES: Sample = {
  book: 'A small sketchbook. Each page has one place and one line about it.',
  who: 'Nobody. These pages only have places in them.',
  page: 'One line, and the place it describes. Notes like these are made quickly, so the weather and the light come first.',
};
const CALCULUS: Sample = {
  book: 'Thompson promises that calculus is easier than it looks. First he takes the fear out of its two main signs: d means “a little bit of”, and the long S means “the sum of”.',
  who: 'Silvanus P. Thompson, the author, talks to you directly. He was a physicist who disliked books that make easy things look hard.',
  page: 'Take this page one line at a time. Thompson always starts from a small change, called dx, and asks what else changes a little because of it.',
  passage:
    'In plain words: a very small part of something small can be left out. That is what lets him simplify an expression and still reach the exact answer.',
};
const BLACK_JACK: Sample = {
  book: 'Eijiro Saito has just graduated from Eiroku University medical school and is working sixteen-hour days as an intern for 38,000 yen a month. To afford rent and food, he takes a night shift at another hospital.',
  who: 'Eijiro Saito is the idealistic 25-year-old medical intern. Around him are his senior doctors at Eiroku University Hospital and the director at Seido Hospital, where he takes his part-time night shift.',
  says: 'The dialogue follows Saito through his first rounds and his late-night shift. A connected model reads the exact panel or speech bubble you hold.',
  page: 'Shuho Sato contrasts Saito’s pride in being an Eiroku graduate with the exhausting, underpaid reality of hospital internships in Japan.',
};
const POTION: Sample = {
  book: 'Pepper, a young witch, is brewing a potion of flight. Carrot, her cat, is asleep behind her.',
  who: 'Pepper is the young witch in the hat. Carrot is her ginger cat.',
  says: '“...and the last touch.”\n“...mmm, probably not strong enough.”\n\nThat is Pepper, talking to herself over the cauldron.',
  page: 'Pepper mixes a potion of flight and is not sure that it is strong enough. Watch the cat. In this story the small things in the background matter.',
};
const drawn = (title: string): Sample => ({
  book: `${title} has only just begun. Read a few pages and ask again.`,
  who: 'The first pages introduce everybody who matters here.',
  says: 'A connected model reads the words in the part you hold, and can translate them too.',
  page: 'A connected model looks at the part you hold and explains it, without giving away what comes later.',
});

const ANSWERS: Record<string, Sample> = {
  'try-little-nemo': {
    book: 'Each page is one dream. King Morpheus wants Little Nemo in Slumberland, and sends somebody to fetch him.',
    who: 'Nemo is the boy in bed. King Morpheus rules Slumberland, and the people in red coats and costumes are his messengers.',
    page: 'Winsor McCay drew one of these pages for the newspaper every week. The size of each panel follows the dream.',
    pages: NEMO,
  },
  'try-frankenstein': FRANKENSTEIN,
  'try-calculus-made-easy': CALCULUS,
  'try-black-jack': BLACK_JACK,
  'try-potion-of-flight': POTION,
  'demo-moby-dick': MOBY,
  'demo-walden': NOTES,
  'demo-harbour-cat': drawn('Harbour Cat'),
  'demo-moonlit-laundry': drawn('Moonlit Laundry'),
  'demo-low-orbit': drawn('Low Orbit'),
};

export const sampled = (book: Book) => !!book.file && book.editionId in ANSWERS;

/** `panel` is the place of the held panel in the order they are read. */
export function sampleAnswer(
  book: Book,
  anchor: CompanionAnchor,
  question: string,
  panel: number | undefined,
  task: TaskId | 'who' | undefined = new Map<string, TaskId | 'who'>([
    [SO_FAR, 'story_so_far'],
    [SAYS, 'read_text'],
    [HAPPENS, 'explain_panel'],
    ['Who is who so far?', 'who'],
  ]).get(question),
) {
  const sample = ANSWERS[book.editionId];
  if (!task) return SAMPLE;
  if (task === 'story_so_far') return sample.book;
  if (task === 'who') return sample.who ?? sample.book;
  const subject = subjectOf(anchor);
  if (subject === 'book') return sample.book;
  const known = sample.pages?.[(anchor.pageIndex ?? 0) + 1];
  const [says, happens] = (panel === undefined ? undefined : known?.panels?.[panel]) ?? known?.all ?? [];
  if (task === 'read_text') return says ?? sample.says ?? sample.page;
  if (task === 'explain_panel' && happens) return happens;
  // The dictionary has what a word means. Only a model could say what it means in this line.
  if (subject === 'word')
    return `Here you would read what “${anchor.quote}” means in this line, told without what comes later.`;
  if (subject === 'passage') return sample.passage ?? sample.page;
  return happens ?? sample.page;
}
