import '../../design-system/tokens.css';
import '../../design-system/typography.css';
import '../../design-system/components.css';
import './landing.css';
import './scenes/scenes.css';
import type { ReactNode } from 'react';
import receipts from '../../../bench/baselines/server-receipts.json';
import manifest from '../demo-manifest.json';
import { REPO, TRY } from './config';
import { Install } from './Install';
import { Ask } from './scenes/Ask';
import { Find } from './scenes/Find';
import { Friends } from './scenes/Friends';
import { Hero } from './scenes/Hero';
import { Offline } from './scenes/Offline';

/*
 * The page says one thing in each place, in this order:
 *
 *   opening   what Readwan is, with the reader itself open at five kinds of book
 *   find      it can look for the next thing to read, and fetch it
 *   ask       it answers questions and never gives away what comes next
 *   offline   a saved book opens with no connection
 *   share     friends can read from the same library, with no password
 *   more      the other facts someone choosing a reader checks
 *   install   how to run it, and what the server needs
 *
 * A wide section has its words in the middle and its picture across the page. A split section has its
 * words beside its picture. They take turns down the page.
 */

// Measured, never estimated. bench/baselines/scorecard.json keeps the run behind them.
const MEASURED = new Date(receipts.measuredAt).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const NUMBERS = [
  [`${Math.round(receipts.programMB)} MB`, 'The whole server, in one file'],
  [`${receipts.reading.firstByteP50Ms.toFixed(1)} ms`, `Median time to start sending a page, with ${receipts.conditions.readers} people reading`],
  [`${Math.ceil(receipts.reading.peakMemoryMiB)} MiB`, `Peak memory with ${receipts.conditions.readers} people reading`],
  [`${Math.ceil(receipts.adding.peakMemoryMiB)} MiB`, `Peak memory while also adding ${receipts.adding.books} new books`],
];

const MORE: [string, ReactNode][] = [
  ['Your files', 'Open EPUB, PDF, and CBZ files directly in your browser. The server converts CBR files (RAR4 and RAR5) to CBZ on folder import and download.'],
  ['KOReader and OPDS', 'Keeps your place in step with KOReader. Other reading apps can browse your library over OPDS. Both are off until you turn them on.'],
  ['A page of downloads', <><code>readwan bake</code> turns a folder of books into a web page people can download from. It needs no server.</>],
  ['Private', 'No tracking. Readwan contacts only the catalogues Find searches and the services you connect.'],
  ['Free and open source', <>MIT or Apache 2.0. <a href={REPO}>Read the code on GitHub</a>.</>],
  ['Read-only if you want', 'Give Readwan your books folder read-only and it can never change a file. Your place, highlights, and notes are kept apart from your books.'],
];

export function App() {
  return (
    <>
      <header className="bounds bar">
        <a href="/" className="wordmark"><img src="/icon.svg" alt="" width="30" height="30" />Readwan</a>
        <nav aria-label="Readwan">
          <a href="#install">Install</a>
          <a href={REPO}>GitHub</a>
          <a className="button small try" href={TRY}>Try it live</a>
        </nav>
      </header>
      <main>
        <section className="bounds opening">
          <div className="intro">
            <h1>Read your <em>library</em> anywhere.</h1>
            <p>A free, open-source reader you host yourself, for books, PDFs, comics, manga, and webtoons.</p>
            <div className="actions">
              <a className="button try" href={TRY}>Try it live</a>
              <a className="button line" href="#install">Install</a>
            </div>
          </div>
          <Hero />
        </section>

        <section className="bounds split" id="find">
          <div className="words">
            <h2>Find your next read.</h2>
            <p>Search Open Library, Apple Books, AniList, MangaUpdates, MangaDex, and the Grand Comics Database at once. It works straight away, with no account or key.</p>
            <p>Connect a download source and Readwan downloads the titles you pick into your library.</p>
          </div>
          <Find />
        </section>

        <section className="bounds wide" id="ask">
          <div className="words">
            <h2>Ask without spoilers.</h2>
            <p>Ask about a word, a passage, or a panel. Readwan shares the book only as far as you have read, so an answer cannot spoil what comes next.</p>
            <p>Answers come from a model you connect. Sign in with a ChatGPT, Claude, or Google subscription you already pay for. You can also use your own API key or a model on your computer.</p>
          </div>
          <Ask />
        </section>

        <section className="bounds split flip" id="offline">
          <div className="words">
            <h2>Read without a connection.</h2>
            <p>Save a book while you are online. It opens later with no signal, where you left off.</p>
          </div>
          <Offline />
        </section>

        <section className="bounds wide" id="share">
          <div className="words">
            <h2>Share your library, not a password.</h2>
            <p>Send a friend a link that works once. They sign in with a passkey: their face, fingerprint, or screen lock.</p>
            <p>You choose how many devices each friend can use, and you can end their access at any time.</p>
          </div>
          <Friends />
        </section>

        <section className="bounds" id="more">
          <h2>Also in Readwan</h2>
          <dl className="more">
            {MORE.map(([name, text]) => (
              <div key={name}><dt>{name}</dt><dd>{text}</dd></div>
            ))}
          </dl>
        </section>

        <section className="bounds" id="install">
          <div className="words">
            <h2>Install Readwan</h2>
            <p>You need Docker and a folder of books.</p>
          </div>
          <Install />
          <div className="receipt" id="measured">
            <h3>What the server needs</h3>
            <dl className="numbers">
              {NUMBERS.map(([n, text]) => (
                <div key={n}><dt>{n}</dt><dd>{text}</dd></div>
              ))}
            </dl>
            <p className="quiet">
              Measured on {MEASURED}, on a shared Linux machine, with the server held to {receipts.conditions.cpus} processors and {receipts.conditions.memoryLimitMiB / 1024} GB of memory. <a href={`${REPO}/blob/main/bench/rust/server-receipts.mjs`}>See how</a>.
            </p>
          </div>
        </section>
      </main>
      <footer className="cloth">
        <div className="bounds">
          <div className="colophon">
            <span className="wordmark">Readwan</span>
            <nav aria-label="Readwan elsewhere">
              <a href={TRY}>Live demo</a>
              <a href="/install">Installation steps</a>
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
