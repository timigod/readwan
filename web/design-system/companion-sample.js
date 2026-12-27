// Sample words, questions and answers for the companion prototype. Nothing here is looked up or generated live.
// {12} in an answer is a link to page 12. Moby-Dick answers use only what comes before page 112.
// Harbour Cat, Low Orbit and Moonlit Laundry are made up for the showcase, and so are their stories.

window.WORDS = {
  cogent: ['ˈkəʊdʒənt', 'adjective', ['Convincing, because the reasoning is strong.', 'Having the power to compel. Old use.']],
  amphibious: ['amˈfɪbiəs', 'adjective', ['Living both on land and in water.']],
  contracted: ['kənˈtraktɪd', 'adjective', ['Made shorter or smaller.', 'Narrow, limited.']],
  externals: ['ɪkˈstəːnlz', 'noun, plural', ['The outward features of a thing.']],
  conspicuously: ['kənˈspɪkjʊəsli', 'adverb', ['In a way that is easily seen.']],
  meditation: ['mɛdɪˈteɪʃn', 'noun', ['Long, careful thought.']],
  definition: ['dɛfɪˈnɪʃn', 'noun', ['A statement of exactly what a thing is.']],
  walrus: ['ˈwɔːlrəs', 'noun', ['A large sea mammal with two tusks, related to the seals.']],
  spouting: ['ˈspaʊtɪŋ', 'verb', ['Sending up a jet of water or vapour. Said of whales as they breathe out.']],
  landsmen: ['ˈlandzmən', 'noun, plural', ['People with no experience of the sea.']],
  invariably: ['ɪnˈvɛːrɪəbli', 'adverb', ['Always, without exception.']],
  leviathanic: ['lɪˌvʌɪəˈθanɪk', 'adjective', ['Of a leviathan, the sea monster of the Bible. Huge.']],
  grampus: ['ˈɡrampəs', 'noun', ['An old name for the killer whale and other small whales that blow loudly.']],
  octavo: ['ɒkˈtɑːvəʊ', 'noun', ['A book size made by folding each sheet into eight leaves. Smaller than a folio.']],
  folio: ['ˈfəʊlɪəʊ', 'noun', ['A book size made by folding each sheet once. The largest.']],
  duodecimo: ['djuːəʊˈdɛsɪməʊ', 'noun', ['A book size made by folding each sheet into twelve leaves. A small one.']],
  humbug: ['ˈhʌmbʌɡ', 'noun', ['Nonsense meant to deceive.']],
  whale: ['weɪl', 'noun', ['A very large sea mammal that breathes through a hole on top of its head.']],
  fish: ['fɪʃ', 'noun', ['A cold-blooded animal with gills and fins that lives in water.']],
  tail: ['teɪl', 'noun', ['The hindmost part of an animal.']],
  brotherhood: ['ˈbrʌðəhʊd', 'noun', ['A group joined by a common bond.']],
  alien: ['ˈeɪlɪən', 'adjective', ['Belonging to something else. Foreign.']]
}

const EAR = ['What happened to its other ear?', [
  'Nobody has said. It is already a stub the first time the cat appears, on {3}.',
  'On {31} Mio asks her grandfather, and he goes back to mending the net.'
]]
const RAIN = ['What does ザーッ say?', [
  'Zaa. Heavy rain, all at once.',
  'The long stroke holds the sound. The small ッ at the end cuts it off, so you hear one hard burst and not a steady patter.'
]]

window.ASKS = {
  cogent: [
    ['What does it mean here?', ['Stronger, as proof. His test has two parts: the spout, then the level tail.', 'A walrus spouts too. The tail is what settles it.']],
    ['Would he say it aloud?', ['Probably. He borrows the voice of a lecturer all through this chapter, and “cogent” is a lecturer’s word.']]
  ],
  linnaeus: [
    ['Who is Linnæus?', ['Carl Linnæus, a Swedish naturalist of the 1700s. He set out the system still used to name living things.', 'He matters here because he took whales out of the fish. Ishmael is about to put them back.']]
  ],
  spouting: [
    ['Is he being serious?', ['Half. He knows better. On {111} he quotes Linnæus, who separated whales from fish, and gives the reasons himself: lungs and warm blood.', 'Then he calls on “holy Jonah” to back him and takes the sailor’s side. A man at the mast-head cannot see lungs. He can see a spout and a tail.']],
    ['Why bring up the walrus?', ['It is the hard case. A walrus spouts much like a whale, so the spout alone will not do.', 'He rules it out because it also lives on land. Then he leans on the tail.']],
    ['So is he wrong?', ['As zoology, yes. A whale breathes air, is warm-blooded and nurses its young.', 'As a way to know one at sea, it works. A whale’s tail lies flat, and the fish a sailor knows have upright ones.']],
    ['Where could I see a sperm whale today?', ['Kaikōura, in New Zealand, in any season. They feed in a deep canyon close to the shore.', 'Around the Azores in summer, and Dominica in winter.'], { aside: true }]
  ],
  passage: [
    ['Who is speaking?', ['Ishmael. He tells the whole story, looking back on it, and here he plays the scholar.']],
    ['Why is this chapter here?', ['It stops the voyage to sort whales as if they were books: Folio, Octavo, Duodecimo, the printers’ names for large, middling and small.', 'You have met the crew and the captain by {104}. Now you meet what they are hunting.']]
  ],
  here: [
    ['Who is speaking?', ['Ishmael. He tells the whole story, looking back on it, and here he plays the scholar.']],
    ['What are Folio, Octavo and Duodecimo?', ['Printers’ names for book sizes: large, middling and small. He sorts the whales the same way.']],
    ['Where are we in the story?', ['At sea. The Pequod left Nantucket on Christmas Day, and Ahab has only just come on deck {104}.', 'The chapter stops there to explain whales.']]
  ],
  mobySoFar: [
    ['The story so far', [
      'Ishmael, short of money and low in spirits, decides to go to sea {1}. In New Bedford he has to share a bed with Queequeg, a tattooed harpooneer {11}. They become close friends.',
      'In Nantucket the two sign on to the Pequod, an old whaler trimmed with whalebone {70}. A stranger named Elijah hints that something is wrong with her captain. She sails on Christmas Day.',
      'Captain Ahab stays below for days. When he comes on deck he is standing on a leg made from a sperm whale’s jaw {104}. He has not said what he wants, but he has told the lookouts to shout if they see a white whale {108}.',
      'Now Ishmael stops the story to explain whales.'
    ]],
    ['Who is Queequeg?', ['A harpooneer, and Ishmael’s closest friend aboard. His father is a king on Kokovoko, an island he left to see the world.', 'They met at the Spouter-Inn {11}. On the Pequod he is harpooneer to Starbuck, the first mate.']],
    ['Does Ahab find the white whale?', ['Not so far. There is only what he shouted to the lookouts on {108}.'], { ahead: [
      'Yes, but not until the last chapters. The chase begins on {540} and lasts three days.',
      'It ends badly. The whale sinks the Pequod, Ahab is lost, and only Ishmael lives to tell it.'
    ] }]
  ],
  harbourSoFar: [
    ['The story so far', [
      'Mio comes to live with her grandfather, who keeps the lighthouse {3}. A cat with one ear waits on the quay every evening, and nobody will say whose it is {14}.',
      'When the storm starts, the last boat has not come in {41}. Mio has gone down to the harbour with a lantern.'
    ]],
    ['Who is the cat waiting for?', ['Nobody has said yet. It always faces the same way, out past the lighthouse {14}.']]
  ],
  orbitSoFar: [['The story so far', ['Ines is alone on the station until the relief crew arrives {2}. She has started a garden in the dome, against orders {8}.']]],
  laundrySoFar: [['The story so far', ['Joon does his washing on the roof at night, to avoid his neighbours. For three episodes somebody has been taking his sheets down and folding them.', 'Tonight he stayed up to see who.']]],
  ear: [EAR, ['Why show the lighthouse next?', ['The page reads right to left. The cat looks up, and the panel to its left is what it sees.']]],
  rain: [RAIN, ['What would soft rain be?', ['しとしと, shito shito. A quiet drizzle.', 'ぽつぽつ, potsu potsu, is the first few drops.']]],
  'manga-rain/1': 'ear',
  'manga-rain/0': 'rain',
  'manga-rain/2': [['Is anyone in the lighthouse?', ['Her grandfather should be. He went up at dusk on {41}.']]],
  'manga-rain/3': [['Whose lantern is this?', ['Mio’s. She takes it from its hook on {41}.']]],
  'manga-rain/4': [['Why is it sitting on the rope?', ['It is the last coil left on the quay. The boat it belongs to is still out {41}.']]],
  comic: [['What is she growing?', ['Tomatoes, tied to canes in a planter. They are the first thing in the dome to fruit.']], ['Why the pink band?', ['It marks her as crew. The visitors on {2} have plain sleeves.']]],
  webtoon: [['Who is behind the sheet?', ['The drawing keeps it from you: only a shape, long hair and a light behind.', 'It has the same outline as the figure on the stairs in episode 12.']]],
  page: [['What should I look at first?', ['Start with the largest panel, then follow where the eyes in it point.']]],
  other: ['This prototype answers only the suggested questions.']
}

// What the margins already hold when a saved journey opens.
window.KEPT = {
  book: [
    { id: 'k1', kind: 'passage', page: 11, quote: 'Better sleep with a sober cannibal than a drunken Christian.', hl: 'sage', turns: [{ note: 'Read this one to Theo.' }] },
    { id: 'k2', kind: 'passage', page: 104, quote: 'Reality outran apprehension; Captain Ahab stood upon his quarter-deck.', hl: 'slate', turns: [{ q: 'Why has nobody seen him until now?', a: ['The mates give orders as if from him, but say nothing about it. Ishmael has looked aft for him at every watch.'] }] },
    { id: 'k3', kind: 'word', page: 109, quote: 'fain', hl: 'straw', turns: [{ q: 'What does it mean here?', a: ['Gladly. He would like to set the whales in order, if only they would let him.'] }] }
  ],
  manga: [
    { id: 'm1', kind: 'panel', page: 14, image: 'manga-2', box: [0.5, 0.0333, 0.45, 0.5733], turns: [{ note: 'Same pose as the statue on the cover?' }] }
  ]
}
