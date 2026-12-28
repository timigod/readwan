import '../../design-system/tokens.css';
import '../../design-system/typography.css';
import '../../design-system/components.css';
import './landing.css';
import './scenes/scenes.css';
import receipts from '../../../bench/baselines/server-receipts.json';
import manifest from '../demo-manifest.json';
import calculus from './art/cover-calculus-made-easy.webp';
import demons from './art/cover-one-hundred-demons.webp';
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
  ['Manga', 'Turns right to left. Keeps double pages together. Night ink turns black and white pages dark.', demons, 472],
  ['Comics', 'Follow it one panel at a time, or read the whole page.', nemo, 410],
  ['Webtoons', 'One unbroken strip. The sides of the screen match the colour of the art.', potion, 434],
  ['Books', 'EPUB with footnotes that open on the page, highlights and notes.', frankenstein, 450],
  ['PDF', 'Sharp at any zoom, with text you can select.', calculus, 400],
];
// Measured, never estimated. bench/baselines/scorecard.json keeps the run behind them.
/** What the released program measured, straight from the file its benchmark writes. */
const MEASURED = new Date(receipts.measuredAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const NUMBERS = [
  [`${Math.round(receipts.programMB)} MB`, 'The whole server, in one file'],
  [`${receipts.reading.firstByteP50Ms.toFixed(1)} ms`, `To start sending a page, at the median, with ${receipts.conditions.readers} people reading`],
  [`${Math.ceil(receipts.reading.peakMemoryMiB)} MiB`, `Peak memory with ${receipts.conditions.readers} people reading`],
  [`${Math.ceil(receipts.adding.peakMemoryMiB)} MiB`, `Peak memory while it also adds ${receipts.adding.books} new books`],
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
  ['books', 'Apple Books', 'Open the same file on your iPhone, iPad or Mac.'],
  ['kobo', 'KOReader', 'Browse your library on an e-reader and keep your place.'],
];

// Who an answer can come from. Word meanings and notes need none of them.
const ANSWERS: [IconName, string, string][] = [
  ['account', 'Your own subscription', 'Sign in with a ChatGPT, Claude or Google subscription you already pay for.'],
  ['key', 'A secret key or a local model', 'Use a secret key, or a model that runs on your own computer.'],
  ['friends', 'Friends, if you choose', 'An owner can let friends ask through their connection. The owner sees how many questions they ask, not what they say.'],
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
            <h1>One reader for <em>every shelf.</em></h1>
            <p>Read your own manga, webtoons, comics and books in any browser. Free, open source, and it works offline.</p>
            <div className="actions">
              <a className="button try" href={TRY}>Try it live</a>
              <a className="button line" href="#install">Host it yourself</a>
            </div>
          </div>
          <Hero />
        </section>

        <section className="bounds" id="find">
          <div className="lead">
            <h2>Type a title. Watch it arrive.</h2>
            <p>One search for books, manga, webtoons and comics. What you add shows how far it is, then joins its series on your shelf.</p>
            <p className="after">Readwan looks for copies only in the sources you connect. It comes with none.</p>
          </div>
          <Find />
        </section>

        <section className="bounds" id="ask">
          <div className="lead">
            <h2>Ask the page.</h2>
            <p>Hold a word for its meaning, at once and offline. Ask about a passage or a panel, and Readwan shares the book only up to your place.</p>
            <p className="after">What you ask stays beside the text, as a private note in your Margin.</p>
          </div>
          <Ask />
          <div className="who">
            <p>Meanings and notes work with nothing connected. Answers come from a service you choose.</p>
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
            <h2>Share your shelf without sharing a password.</h2>
            <p>Send a friend a link that works once. They create a passkey and start reading.</p>
            <p className="after">You set how many devices they can use. You can end their access on all of them at any time.</p>
          </div>
          <Friends />
        </section>

        <section className="bounds" id="offline">
          <div className="lead">
            <h2>Yours even without signal.</h2>
            <p>Save a book while you are online. Later, it opens at the page you left.</p>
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
            <h2>What it reads</h2>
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
          <h2>Install it on your own machine</h2>
          <Install />
          <div className="receipt" id="measured">
            <h3>What the server needs</h3>
            <dl className="numbers">
              {NUMBERS.map(([n, text]) => (
                <div key={n}><dt>{n}</dt><dd>{text}</dd></div>
              ))}
            </dl>
            <p className="quiet">
              Measured on {MEASURED} on a shared Linux machine, with the server held to {receipts.conditions.cpus} processors and {receipts.conditions.memoryLimitMiB / 1024} GB of memory. <a href={`${REPO}/blob/main/bench/rust/server-receipts.mjs`}>See how</a>.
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
                  <a href={book.licenseUrl}>Licence</a>. {book.changes !== 'None.' && `Changes: ${book.changes}`}
                </li>
              ))}
              {manifest.pictured.map((book) => (
                <li key={book.name}>
                  <a href={book.sourceUrl}>{book.title}</a> by {book.creator}. {book.credit} <a href={book.licenseUrl}>Licence</a>.
                </li>
              ))}
            </ul>
          </details>
          <p className="legal">
            <span>MIT or Apache 2.0</span>
            <a href="/licenses.txt">Licences for fonts and code used here</a>
          </p>
        </div>
      </footer>
    </>
  );
}
