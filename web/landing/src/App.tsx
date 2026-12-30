import '../../design-system/tokens.css';
import '../../design-system/typography.css';
import '../../design-system/components.css';
import './landing.css';
import './scenes/scenes.css';
import receipts from '../../../bench/baselines/server-receipts.json';
import manifest from '../demo-manifest.json';
import calculus from './art/cover-calculus-made-easy.webp';
import blackjack from './art/cover-black-jack.webp';
import frankenstein from './art/cover-frankenstein.webp';
import nemo from './art/cover-little-nemo.webp';
import potion from './art/cover-potion-of-flight.webp';
import { REPO, TRY } from './config';
import { Install } from './Install';
import { Ask } from './scenes/Ask';
import { Find } from './scenes/Find';
import { Friends } from './scenes/Friends';
import { Hero } from './scenes/Hero';
import { Offline } from './scenes/Offline';
import { Icon, Try, useTheme, type IconName, type Theme } from './scenes/parts';

const THEMES: [Theme, string][] = [
  ['paper', 'Paper'],
  ['warm', 'Warm'],
  ['sepia', 'Sepia'],
  ['oled-dark', 'OLED Dark'],
];

function Swatches() {
  const theme = useTheme();
  const choose = (next: Theme) => {
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('readwan-theme', next);
    } catch {}
  };
  return (
    <div className="themes" role="group" aria-label="Page theme">
      {THEMES.map(([id, name]) => (
        <button key={id} type="button" data-theme={id} title={name} aria-label={name} aria-pressed={theme === id} onClick={() => choose(id)} />
      ))}
    </div>
  );
}

const FORMATS: [string, string, string, number][] = [
  ['Manga', 'Reads right to left. Keeps double-page spreads together. Night ink turns black and white pages dark.', blackjack, 472],
  ['Comics', 'Read the whole page, or follow one panel at a time with Guided view.', nemo, 410],
  ['Webtoons', 'Read one continuous strip. The sides of the screen match the colors in the art.', potion, 434],
  ['Books', 'EPUB books with on-page footnotes, highlights, and notes.', frankenstein, 450],
  ['PDF', 'Zoom in without losing sharpness, and select text.', calculus, 400],
];
// Measured, never estimated. bench/baselines/scorecard.json keeps the run behind them.
/** What the released program measured, straight from the file its benchmark writes. */
const MEASURED = new Date(receipts.measuredAt).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const NUMBERS = [
  [`${Math.round(receipts.programMB)} MB`, 'The entire server in one file'],
  [`${receipts.reading.firstByteP50Ms.toFixed(1)} ms`, `Median time to start sending a page with ${receipts.conditions.readers} people reading`],
  [`${Math.ceil(receipts.reading.peakMemoryMiB)} MiB`, `Peak memory with ${receipts.conditions.readers} people reading`],
  [`${Math.ceil(receipts.adding.peakMemoryMiB)} MiB`, `Peak memory while also adding ${receipts.adding.books} new books`],
];
const PLACES: [string, string][] = [
  ['#find', 'Find'],
  ['#ask', 'Ask'],
  ['#share', 'Share'],
  ['#offline', 'Offline'],
  ['#install', 'Install'],
];
const WAYS: [IconName, string, string][] = [
  ['kindle', 'Send to Kindle', 'Choose your EPUB or PDF in Amazon’s Send to Kindle.'],
  ['books', 'Apple Books', 'Open the same file on your iPhone, iPad, or Mac.'],
  ['kobo', 'KOReader', 'Browse your library on an e-reader and pick up where you left off.'],
];

// Who an answer can come from. Word meanings and notes need none of them.
const ANSWERS: [IconName, string, string][] = [
  ['account', 'Your own subscription', 'Sign in with a ChatGPT, Claude, or Google subscription you already pay for.'],
  ['key', 'Your own API key or local model', 'Use your own API key, or a model that runs on your computer.'],
  ['friends', 'Friends, if you choose', 'An owner can let friends ask questions through their connection. The owner sees how many questions they ask, not the questions.'],
];

export function App() {
  return (
    <>
      <header className="bounds bar">
        <a href="/" className="wordmark"><Icon name="reading" />Readwan</a>
        <nav aria-label="On this page">
          {PLACES.map(([to, name]) => <a key={to} href={to}>{name}</a>)}
        </nav>
        <Swatches />
        <a href={REPO} className="source">GitHub</a>
      </header>
      <main>
        <section className="bounds opening">
          <div className="intro">
            <h1>Read your <em>library</em> anywhere.</h1>
            <p style={{ maxWidth: '42rem' }}>Read the manga, webtoons, comics, ebooks, and PDFs you already own. Readwan is free, open source, private, and works offline.</p>
            <div className="actions">
              <a className="button try" href={TRY}>Try it live</a>
              <a className="button line" href="#install">Host it yourself</a>
            </div>
          </div>
          <Hero />
        </section>

        <section className="bounds" id="find">
          <div className="lead">
            <h2>Find your next read.</h2>
            <p>Search books, manga, webtoons, and comics in one place. Add what you want to your Library, watch it download, and see it join the rest of its series.</p>
            <p className="after">Readwan comes with no sources, so it searches only the ones you connect.</p>
          </div>
          <Find />
        </section>

        <section className="bounds" id="ask">
          <div className="lead">
            <h2>Look up words. Ask about the page.</h2>
            <p>Hold a word to see its meaning right away, even offline. Ask about a passage or panel, and Readwan shares the book only up to where you are.</p>
            <p className="after">Your questions stay beside the text as private notes in your Margin.</p>
          </div>
          <Ask />
          <div className="who">
            <p>You do not need to connect anything for word meanings or notes. To get answers, choose one of these options.</p>
            <ul className="answers">
              {ANSWERS.map(([icon, name, text]) => (
                <li key={name}>
                  <Icon name={icon} />
                  <div>
                    <h3>{name}</h3>
                    <p>{text}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="bounds" id="share">
          <div className="lead">
            <h2>Share your library, not a password.</h2>
            <p>Send a friend a link that works once. They create a passkey, which lets them sign in with their face, fingerprint, or device lock. No password to remember or share.</p>
            <p className="after">You choose how many devices they can use. You can end their access on every device at any time.</p>
          </div>
          <Friends />
        </section>

        <section className="bounds" id="offline">
          <div className="lead">
            <h2>Keep reading without a connection.</h2>
            <p>Choose Save offline while you are online. Later, the book opens at the page you left.</p>
          </div>
          <div className="beside">
            <Offline />
            <ul className="ways">
              {WAYS.map(([icon, name, text]) => (
                <li key={name}>
                  <Icon name={icon} />
                  <div>
                    <h3>{name}</h3>
                    <p>{text}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="bounds" id="formats">
          <div className="heading-row">
            <h2>What you can read</h2>
            <Try>Open these five books</Try>
          </div>
          <ul className="kinds">
            {FORMATS.map(([name, text, art, height]) => (
              <li key={name}>
                <span><img src={art} alt="" width="300" height={height} /></span>
                <h3>{name}</h3>
                <p>{text}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className="bounds" id="install">
          <h2>Install Readwan on your own machine</h2>
          <Install />
          <div className="receipt" id="measured">
            <h3>What the server needs</h3>
            <dl className="numbers">
              {NUMBERS.map(([n, text]) => (
                <div key={n}><dt>{n}</dt><dd>{text}</dd></div>
              ))}
            </dl>
            <p className="quiet">
              Measured on {MEASURED} using a shared Linux machine. The server was limited to {receipts.conditions.cpus} processors and {receipts.conditions.memoryLimitMiB / 1024} GB of memory. <a href={`${REPO}/blob/main/bench/rust/server-receipts.mjs`}>See how</a>.
            </p>
          </div>
        </section>
      </main>
      <footer className="cloth">
        <div className="bounds">
          <div className="colophon">
            <div>
              <span className="wordmark">Readwan</span>
              <p>No tracking. No account needed to read on your own device.</p>
            </div>
            <nav aria-label="Readwan elsewhere">
              <a href={TRY}>Live demo</a>
              <a href="/install.md">Installation steps</a>
              <a href={REPO}>Source code</a>
              <a href={`${REPO}/issues`}>Report a problem</a>
            </nav>
          </div>
          <details>
            <summary>Books shown here and in the demo</summary>
            <ul>
              {manifest.books.map((book) => (
                <li key={book.name}>
                  <a href={book.sourceUrl}>{book.title}</a> by {book.creator}. {book.credit}{' '}
                  <a href={book.licenseUrl}>License</a>. {book.changes !== 'None.' && `Changes: ${book.changes}`}
                </li>
              ))}
              {manifest.pictured.map((book) => (
                <li key={book.name}>
                  <a href={book.sourceUrl}>{book.title}</a> by {book.creator}. {book.credit} <a href={book.licenseUrl}>License</a>.
                </li>
              ))}
            </ul>
          </details>
          <p className="legal">
            <span>MIT or Apache 2.0</span>
            <a href="/licenses.txt">Licenses for fonts and code used here</a>
          </p>
        </div>
      </footer>
    </>
  );
}
