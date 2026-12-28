// A stand-in for the service that answers. It speaks on this machine only, and keeps what it was sent.
import { createServer } from 'node:http';
import { once } from 'node:events';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const MODELS = [
  { id: 'harbour-vision', display_name: 'Harbour Vision', supportsVision: true, supportsThinkingDepth: true },
  { id: 'harbour-vision-pro', display_name: 'Harbour Pro', supportsVision: true, supportsThinkingDepth: true },
  { id: 'harbour-small', display_name: 'Harbour Small', supportsVision: false, supportsThinkingDepth: false },
];

/** What it says, by what it was asked. `later` is only there when spoilers were allowed. */
function reply({ question, later, currentPage }, pictured) {
  const page = currentPage ?? 1;
  const [text, rest] = /ending|end of the book/i.test(question)
    ? later?.length
      ? ['The ship is lost, and only Ishmael is left to tell it.', { cited: [] }]
      : ['The pages so far do not settle that.', { open: true }]
    : pictured
      ? ['A cat asks where the last boat went. The large letters are the sound of its horn.', {}]
      : [
          'He goes to sea when he feels low, instead of doing something worse.\n\nHe says so himself on p. 1.',
          { cited: [Math.min(1, page)], next: ['Why the sea?', 'Who is telling this?'] },
        ];
  const { cited = [], next = [], open = false } = rest;
  return [text, { notSettledSoFar: open, suggestions: next, citedPages: cited }];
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
    if (pathname === '/api/show') return json({
      capabilities: JSON.parse(raw).model === 'harbour' ? ['completion', 'thinking'] : ['completion'],
    });
    if (pathname === '/api/chat') {
      asked.push(JSON.parse(raw));
      return res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
        .end('{"message":{"content":"Test answer."},"done":false}\n{"done":true}\n');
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
    const parts = (messages ? body.messages.at(-1).content : body.input?.[0]?.content) ?? [];
    const words = typeof parts === 'string' ? parts : (parts.find((p) => p.text)?.text ?? '');
    const image = Array.isArray(parts) ? (parts.find((p) => p.image_url)?.image_url ?? '') : '';
    let question;
    try {
      question = JSON.parse(words);
    } catch {
      question = undefined;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const say = (delta) =>
      res.write(
        `data: ${JSON.stringify(messages ? { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } } : { type: 'response.output_text.delta', delta })}\n\n`,
      );
    if (question?.question) {
      asked.push({
        ...question, image, model: body.model,
        hasEffort: Object.hasOwn(body.reasoning ?? {}, 'effort') || Object.hasOwn(body.output_config ?? {}, 'effort'),
        effort: body.reasoning?.effort ?? body.output_config?.effort,
        instructions: body.instructions ?? body.system,
      });
      const [text, trailer] = reply(question, !!image);
      for (const piece of text.match(/.{1,16}|\n+/gs)) {
        say(piece);
        while (self.held) await pause(20);
      }
      say('\n<margin>' + JSON.stringify(trailer));
    } else say('Ready.');
    if (messages) res.write('data: {"type":"message_stop"}\n\n');
    else res.write('data: {"type":"response.completed"}\n\n');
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
