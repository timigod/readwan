import { useState } from 'react';
import { REPO, SITE } from './config';

export const PROMPT = `Read ${SITE}/install.md and set up Readwan for me. Ask whether I want solo local mode or Friends & Family mode with HTTPS and passkeys, then install it, point it at my books folder, and verify it opens cleanly.`;

const GET = `git clone ${REPO}.git
cd readwan`;
const SOLO = `docker build -t readwan . && docker run -d --name readwan -p 127.0.0.1:8080:8080 -e READWAN_PASSWORD="choose-a-long-password" -v "$HOME/Books:/library:ro" -v readwan-data:/data readwan`;
const COMPOSE = `services:
  readwan:
    build: .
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
docker compose up -d --build
docker compose exec readwan /usr/local/bin/readwan owner-link`;
const BAKE = `PATH="$PWD/packages/cli:$PATH" readwan bake "$HOME/Books" ./my-library`;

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
        <p>Paste this into your coding agent to install and verify Readwan on your machine or server.</p>
        <div className="prompt">
          <p>{PROMPT}</p>
          <Copy text={PROMPT} what="Copy prompt" className="button" />
        </div>
        <p className="quiet">You can read <a href="/install.md">the same instructions</a> first.</p>
      </div>
      <div role="tabpanel" id="panel-self" aria-labelledby="tab-self" hidden={view !== 'self'}>
        <h3>Get the code</h3>
        <Command name="Get the code" text={GET} />
        <h3>Just for you</h3>
        <p>Choose your own password, then open <code>http://localhost:8080</code>.</p>
        <Command name="Run Readwan for yourself" text={SOLO} />
        <h3>With friends and family</h3>
        <p>Point your domain at the server. Save this as <code>compose.yaml</code> and use your own address in place of <code>books.example.com</code>.</p>
        <Command name="compose.yaml" text={COMPOSE} />
        <p>Start it. The last command prints your private sign-in link.</p>
        <Command name="Start Readwan with friends and family" text={OWNER} />
        <h3>As a page of downloads</h3>
        <p>This makes a web page where people can download your books. It needs Node 22.18 or later, and no server. Upload <code>my-library</code> to any static host.</p>
        <Command name="Make a page of downloads" text={BAKE} />
      </div>
    </div>
  );
}
