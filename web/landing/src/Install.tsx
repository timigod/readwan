import { useState } from 'react';
import { IMAGE, REPO, SITE } from './config';

export const PROMPT = `Read ${SITE}/install.md and set up Readwan for me. Ask whether I want solo local mode or Friends & Family mode with HTTPS and passkeys, then install it, point it at my books folder, and verify it opens cleanly.`;

// One command, so that nothing pasted after the first half can be taken for the password it asks for.
const SOLO = `docker run --rm -it -v readwan-data:/data ${IMAGE} set-password &&
docker run -d --name readwan --restart unless-stopped \\
  -p 127.0.0.1:8080:8080 \\
  -v "$HOME/Books:/library:ro" -v readwan-data:/data ${IMAGE}`;
const COMPOSE = `services:
  readwan:
    image: ${IMAGE}
    user: "1000:1000"
    environment:
      READWAN_MODE: friends
      READWAN_PUBLIC_URL: https://books.example.com
    volumes:
      - ./data:/data
      - ./books:/library
      - ./incoming:/incoming
    restart: unless-stopped
  caddy:
    image: caddy:2
    command: caddy reverse-proxy --from books.example.com --to readwan:8080
    ports: ["80:80", "443:443"]
    volumes: ["caddy:/data"]
    restart: unless-stopped
volumes:
  caddy:`;
const OWNER = `mkdir -p data books incoming
docker compose up -d
docker compose exec readwan /usr/local/bin/readwan owner-link`;
const BAKE = `git clone ${REPO}.git
cd readwan
PATH="$PWD/packages/cli:$PATH" readwan bake "$HOME/Books" ./my-library`;

async function put(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Older browsers, and pages opened without HTTPS.
    const box = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(box);
    box.select();
    document.execCommand('copy');
    box.remove();
  }
}

function Copy({ text, what, className = 'button line small' }: { text: string; what: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className={className} onClick={async () => {
      await put(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }}>
      {/* Both words keep their room, so the button never changes size. */}
      <span className="copy-word">
        <span data-on={!copied || undefined} aria-hidden={copied}>{what}</span>
        <span data-on={copied || undefined} aria-hidden={!copied}>Copied</span>
      </span>
      <span className="sr" role="status">{copied ? 'Copied' : ''}</span>
    </button>
  );
}

const Command = ({ text, name }: { text: string; name: string }) => (
  <div className="command">
    <pre tabIndex={0} aria-label={name} className={text.includes('\n') ? undefined : 'one-line'}><code>{text}</code></pre>
    <Copy text={text} what="Copy" />
  </div>
);

const VIEWS = { agent: 'For an agent', self: 'Do it yourself' };
type View = keyof typeof VIEWS;

export function Install() {
  const [view, setView] = useState<View>('agent');
  const move = (event: React.KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const next = view === 'agent' ? 'self' : 'agent';
    setView(next);
    document.getElementById(`tab-${next}`)?.focus();
  };
  return (
    <div className="install">
      <div className="toggle" role="tablist" aria-label="How to install" onKeyDown={move}>
        {(Object.keys(VIEWS) as View[]).map((id) => (
          <button key={id} type="button" role="tab" id={`tab-${id}`} aria-controls={`panel-${id}`} aria-selected={view === id} tabIndex={view === id ? 0 : -1} onClick={() => setView(id)}>
            {VIEWS[id]}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="panel-agent" aria-labelledby="tab-agent" hidden={view !== 'agent'}>
        <p>Paste this prompt into your coding agent. It will install Readwan on your computer or server and check that it works.</p>
        <div className="prompt">
          <p>{PROMPT}</p>
          <Copy text={PROMPT} what="Copy prompt" className="button" />
        </div>
        <p className="quiet">You can read <a href="/install">the same instructions</a> first.</p>
      </div>
      <div role="tabpanel" id="panel-self" aria-labelledby="tab-self" hidden={view !== 'self'}>
        <h3>Just for you</h3>
        <p>Choose a password of at least 8 characters when prompted. Then open <code>http://localhost:8080</code>. In solo mode, Readwan can read your books folder but cannot change it.</p>
        <Command name="Run Readwan for yourself" text={SOLO} />
        <h3>With friends and family</h3>
        <p>Point your domain at the server. Save this as <code>compose.yaml</code> and replace <code>books.example.com</code> with your own address. In Friends & Family mode, Readwan can write to the <code>books</code> folder. It adds files, and an owner or admin can permanently delete them. <a href="/install#back-up-and-restore">Keep a backup</a>.</p>
        <Command name="compose.yaml" text={COMPOSE} />
        <p>Run these commands to start Readwan. The last command prints your private sign-in link.</p>
        <Command name="Start Readwan with friends and family" text={OWNER} />
        <h3>As a page of downloads</h3>
        <p>Create a web page where people can download your books. EPUB, CBZ and ZIP files need only Node 22.23 or later. For PDFs, run <code>npm ci --prefix web/app</code> in the repository or put Poppler’s <code>pdftoppm</code> on <code>PATH</code>. Upload the <code>my-library</code> folder to any static host.</p>
        <Command name="Make a page of downloads" text={BAKE} />
      </div>
    </div>
  );
}
