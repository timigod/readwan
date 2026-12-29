// A stand-in for the service that answers. It speaks on this machine only, and keeps what it was sent.
import { createServer } from 'node:http';
import { once } from 'node:events';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const MODELS = [
  { id: 'harbour-vision', display_name: 'Harbour Vision', supportsVision: true, supportsThinkingDepth: true },
  { id: 'harbour-vision-pro', display_name: 'Harbour Pro', supportsVision: true, supportsThinkingDepth: true },
  { id: 'harbour-small', display_name: 'Harbour Small', supportsVision: false, supportsThinkingDepth: false },
];

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.find((p) => typeof p?.text === 'string')?.text ?? '';
  return '';
}

function extractImage(content) {
  if (!Array.isArray(content)) return '';
  const url = content.find((p) => p?.image_url)?.image_url;
  if (url) return url;
  const src = content.find((p) => p?.type === 'image')?.source;
  return src?.data ? `data:${src.media_type};base64,${src.data}` : '';
}

function parsePrompt(body, messages) {
  const list = messages ? (body.messages ?? []) : (body.input ?? []);
  if (!list.length) return undefined;
  const first = extractText(list[0]?.content);
  const last = list.at(-1)?.content;
  const words = extractText(last);
  const image = extractImage(last);
  const marker = '=== READER CURRENT PLACE ===\n';
  const selMarker = '\n=== SELECTION ===\n';
  const qMarker = '\n=== QUESTION ===\n';
  const iPlace = words.indexOf(marker);
  const iSel = words.indexOf(selMarker);
  const iQ = words.indexOf(qMarker);
  if (iPlace < 0 || iSel < 0 || iQ < 0) return undefined;
  const place = JSON.parse(words.slice(iPlace + marker.length, iSel));
  const selection = JSON.parse(words.slice(iSel + selMarker.length, iQ));
  const tail = words.slice(iQ + qMarker.length);
  const endIdx = tail.indexOf('\n\nEnd of reader message.');
  const question = (endIdx >= 0 ? tail.slice(0, endIdx) : tail).trim();
  const book = list.length > 1 ? first : '';
  return {
    book,
    place,
    selection,
    question,
    scope: place.scope ?? 'through_here',
    currentPage: place.currentPage,
    format: place.format,
    task: selection.taskId,
    focus: { kind: selection.kind, text: selection.text },
    before: selection.before ?? [],
    after: selection.after ?? [],
    earlier: book ? [book] : [],
    image,
  };
}

function decideScope(question, currentScope) {
  const q = question.trim();
  if (/^[“"‘'«]/.test(q)) return currentScope;
  if (
    /no spoilers|disable spoilers|turn spoilers off|keep the ending a surprise|don't tell me|on second thought, don't|don't give anything away|nothing after chapter|for chapter \d+ only|for this chapter only|up to page \d+|stick to this page|just in this scene/i.test(
      q,
    )
  ) {
    return 'through_here';
  }
  if (/i don't mind spoilers|spoilers are fine for the whole book|^tell me the ending\.?$/i.test(q)) {
    return 'spoilers_allowed';
  }
  return currentScope;
}

/** What it says, by what it was asked. */
function reply({ question, scope, currentPage }, pictured) {
  const nextScope = decideScope(question, scope);
  const allowed = nextScope === 'spoilers_allowed';
  const page = currentPage ?? 1;
  const [text, rest] = /ending|end of the book/i.test(question)
    ? allowed
      ? ['The ship is lost, and only Ishmael is left to tell it.', { cited: [] }]
      : ['The pages so far do not settle that.', { open: true }]
    : pictured
      ? ['A cat asks where the last boat went. The large letters are the sound of its horn.', {}]
      : [
          'He goes to sea when he feels low, instead of doing something worse.\n\nHe says so himself on p. 1.',
          { cited: [Math.min(1, page)], next: ['Why the sea?', 'Who is telling this?'] },
        ];
  const { cited = [], next = [], open = false } = rest;
  return {
    answer: text,
    nextScope,
    notSettledSoFar: open,
    suggestions: next,
    citations: cited,
  };
}

export async function upstream() {
  const asked = [];
  const self = { asked, held: false, broken: false, exchanged: 0 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const { pathname, searchParams } = new URL(req.url, 'http://here');
    const json = (value, status = 200) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (pathname === '/api/tags') return json({ models: [{ name: 'harbour' }, { name: 'plain' }] });
    if (pathname === '/api/show')
      return json({
        capabilities: JSON.parse(raw).model === 'harbour' ? ['completion', 'thinking'] : ['completion'],
      });
    if (pathname === '/api/chat') {
      asked.push(JSON.parse(raw));
      return res
        .writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        .end('{"message":{"content":"Test answer."},"done":false}\n{"done":true,"done_reason":"stop"}\n');
    }
    if (pathname.endsWith('/models')) return json({ data: MODELS });
    if (pathname === '/oauth/authorize')
      return res
        .writeHead(200, { 'Content-Type': 'text/plain' })
        .end('test-code#' + searchParams.get('state'));
    if (pathname === '/oauth/token') {
      if (!raw.includes('test-code')) return json({ error: 'invalid_grant' }, 400);
      self.exchanged++;
      return json({ access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600 });
    }
    const messages = pathname.endsWith('/messages');
    if (!messages && !pathname.endsWith('/responses')) return json({}, 404);
    if (self.broken) return json({ error: { message: 'Not now' } }, 500);
    const body = JSON.parse(raw);
    const parsed = parsePrompt(body, messages);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const say = (delta) =>
      res.write(
        `data: ${JSON.stringify(
          messages
            ? { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } }
            : { type: 'response.output_text.delta', delta },
        )}\n\n`,
      );
    if (parsed?.question) {
      const response = reply(parsed, !!parsed.image);
      asked.push({
        ...parsed,
        nextScope: response.nextScope,
        model: body.model,
        hasEffort:
          Object.hasOwn(body.reasoning ?? {}, 'effort') ||
          Object.hasOwn(body.output_config ?? {}, 'effort'),
        effort: body.reasoning?.effort ?? body.output_config?.effort,
        instructions: body.instructions ?? body.system,
      });
      const encoded = JSON.stringify(response);
      for (const piece of encoded.match(/.{1,18}/gs)) {
        say(piece);
        while (self.held) await pause(20);
      }
    } else say('Ready.');
    if (messages) {
      res.write('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n');
      res.write('data: {"type":"message_stop"}\n\n');
    } else {
      res.write('data: {"type":"response.completed"}\n\n');
    }
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  self.url = 'http://127.0.0.1:' + server.address().port;
  self.close = () => {
    server.close();
    server.closeAllConnections();
  };
  return self;
}
