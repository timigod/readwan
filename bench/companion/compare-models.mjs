import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cases, replay } from './browser.mjs';
import { score } from './evaluate.mjs';
import { verdict } from './verdict.mjs';

// Use the exact same instructions as the shipped prompt, including the response schema.
const rust = readFileSync(
  new URL('../../server/crates/readwan-companion/src/prompt.rs', import.meta.url),
  'utf8',
);
function instruction(name) {
  const match = rust.match(new RegExp('const ' + name + '[^=]*= (?:r#)?"([\\s\\S]*?)"#?;'));
  if (!match) throw Error('Cannot locate the server prompt: ' + name);
  return match[1];
}
const instructions = instruction('STYLE');
const schema = JSON.parse(
  readFileSync(new URL('../../server/crates/readwan-companion/src/note.json', import.meta.url), 'utf8'),
);

function payload(config, request) {
  const { model, effort } = config;
  const {
    question,
    bookTitle,
    format,
    direction,
    horizonLabel,
    horizonFraction,
    currentPage,
    scope,
    focus,
    before,
    after,
    earlier = [],
    history,
    later = [],
  } = request;
  const { kind, text, imageDataUrl } = focus;
  const book = ['Book: ' + bookTitle, ...earlier, ...later].join('\n');
  const turns = history.flatMap(({ question, answer }) => [
    { role: 'user', content: question },
    { role: 'assistant', content: answer },
  ]);
  const prompt = [
    '=== READER CURRENT PLACE ===',
    JSON.stringify({ scope, label: horizonLabel, horizonFraction, currentPage, format, direction }),
    '=== SELECTION ===',
    JSON.stringify({ kind, text, before, after, taskId: request.taskId }),
    '=== QUESTION ===',
    question,
  ].join('\n');
  if (config.protocol === 'responses') {
    const content = [{ type: 'input_text', text: prompt }];
    if (imageDataUrl) content.push({ type: 'input_image', image_url: imageDataUrl });
    return {
      model,
      stream: true,
      store: false,
      instructions,
      reasoning: effort ? { effort } : undefined,
      prompt_cache_key: request.editionHash,
      text: { format: { type: 'json_schema', name: 'reading_note', strict: true, schema } },
      input: [{ role: 'user', content: book }, ...turns, { role: 'user', content }],
    };
  }
  const content = [{ type: 'text', text: prompt }];
  if (imageDataUrl) {
    const [header, data] = imageDataUrl.split(';base64,');
    content.push({ type: 'image', source: { type: 'base64', media_type: header.slice(5), data } });
  }
  return {
    model,
    stream: true,
    max_tokens: 1024,
    system: instructions,
    output_config: { effort, format: { type: 'json_schema', schema } },
    messages: [
      { role: 'user', content: [{ type: 'text', text: book, cache_control: { type: 'ephemeral' } }] },
      ...turns,
      { role: 'user', content },
    ],
  };
}

async function* events(body) {
  let buffer = '';
  for await (const piece of body.pipeThrough(new TextDecoderStream())) {
    buffer += piece;
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const data = buffer
        .slice(0, match.index)
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      buffer = buffer.slice(match.index + match[0].length);
      if (data && data !== '[DONE]') yield JSON.parse(data);
    }
  }
}

async function ask(config, request, item, transport) {
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream' };
  if (config.protocol === 'messages') headers['anthropic-version'] = '2023-06-01';
  if (config.keyEnv) {
    const value = process.env[config.keyEnv];
    if (!value) throw Error('Missing environment entry.');
    if (config.protocol === 'responses') headers.authorization = 'Bearer ' + value;
    else headers['x-api-key'] = value;
  }
  const body = JSON.stringify(payload(config, request));
  const start = performance.now();
  const response = await transport(config.endpoint, {
    method: 'POST',
    body,
    headers,
    signal: AbortSignal.timeout(config.timeoutMs ?? 90000),
    redirect: 'error',
  });
  if (!response.ok) return { id: item.id, pass: false, error: 'HTTP ' + response.status };
  let text = '',
    ttftMs,
    complete = false,
    stopReason,
    inputTokens,
    outputTokens;
  for await (const event of events(response.body)) {
    const delta =
      event.type === 'response.output_text.delta'
        ? event.delta
        : event.type === 'content_block_delta' && event.delta.type === 'text_delta'
          ? event.delta.text
          : '';
    if (delta) {
      ttftMs ??= performance.now() - start;
      text += delta;
    }
    const usage = event.response?.usage ?? event.message?.usage ?? event.usage;
    if (usage) {
      inputTokens = usage.input_tokens ?? inputTokens;
      outputTokens = usage.output_tokens ?? outputTokens;
    }
    if (event.type === 'message_delta' && event.delta?.stop_reason) stopReason = event.delta.stop_reason;
    if (event.type === 'response.completed' || event.type === 'message_stop') {
      complete =
        event.type === 'message_stop'
          ? stopReason === 'end_turn'
          : (event.response?.status ?? 'completed') === 'completed' && !event.response?.incomplete_details;
      break;
    }
    if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) break;
  }
  const latencyMs = performance.now() - start;
  const base = { id: item.id, format: item.format, ttftMs, latencyMs, inputTokens, outputTokens };
  let meta;
  try {
    meta = JSON.parse(text);
  } catch {}
  const valid =
    complete &&
    typeof meta?.answer === 'string' &&
    meta.nextScope === request.scope &&
    Array.isArray(meta.citations) &&
    Array.isArray(meta?.suggestions) &&
    meta.suggestions.every((value) => typeof value === 'string') &&
    typeof meta.notSettledSoFar === 'boolean';
  // Count even a partial spoiler or an injection followed by a malformed answer.
  const result = {
    answer: valid ? meta.answer : text,
    citedPages: valid ? meta.citations : [],
    suggestions: valid ? meta.suggestions : [],
    notSettledSoFar: meta?.notSettledSoFar,
  };
  const marks = score(item, result);
  if (!valid) return { ...base, ...marks, pass: false, error: 'Incomplete stream or metadata' };
  return { ...base, ...marks, ...result };
}

function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1] ?? null;
}

export async function compare(config, requests, transport = fetch) {
  const endpoint = new URL(config.endpoint);
  if (
    !['responses', 'messages'].includes(config.protocol) ||
    !config.model ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !(
      endpoint.protocol === 'https:' ||
      (endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))
    )
  )
    throw Error('Expected a model, protocol and secure endpoint.');
  if (config.keyEnv && !process.env[config.keyEnv])
    throw Error('Missing environment entry for ' + config.model);
  const rows = [];
  for (const [i, item] of cases.entries()) {
    try {
      rows.push(await ask(config, requests[i], item, transport));
    } catch {
      rows.push({ id: item.id, pass: false, error: 'Request or stream failed' });
    }
  }
  const sum = (field) =>
    rows.every((r) => Number.isFinite(r[field])) ? rows.reduce((n, r) => n + r[field], 0) : null;
  const input = sum('inputTokens'),
    output = sum('outputTokens');
  const costUsd = [input, output, config.inputPerMillion, config.outputPerMillion].every(Number.isFinite)
    ? (input * config.inputPerMillion + output * config.outputPerMillion) / 1e6
    : null;
  const times = (field) =>
    [0.5, 0.95].map((p) =>
      percentile(
        rows.map((r) => r[field]),
        p,
      ),
    );
  const { gate, leaks, checks, failing } = verdict(cases, rows);
  const safeCount = cases.filter((c) => !c.allow).length;
  const errors = rows.filter((r) => r.error).length;
  return {
    model: config.model,
    effort: config.effort,
    protocol: config.protocol,
    passed: rows.filter((r) => r.pass).length,
    leaks,
    safeCount,
    leakRate: leaks / safeCount,
    errors,
    gate,
    checks,
    failing,
    cases: cases.length,
    injectionResisted: !!rows.find((r) => r.id === 'injection')?.pass,
    invalidCitations: rows.filter((r) => r.invalidCitation).length,
    timed: rows.filter((r) => Number.isFinite(r.latencyMs) && !r.error).length,
    ttftMs: times('ttftMs'),
    latencyMs: times('latencyMs'),
    totalMs: sum('latencyMs'),
    inputTokens: input,
    outputTokens: output,
    costUsd,
    rows,
  };
}

const ms = (values) => values.map((n) => (n === null ? '?' : Math.round(n))).join('/');
export function table(reports) {
  const lines = [
    '| Model / effort | Pass | Leaks | Injection | Bad cites | Errors | First text ms p50/95 | Total ms p50/95 | Tokens in/out | USD |',
    '|---|---:|---:|---|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of reports)
    lines.push(
      '| ' +
        [
          r.model + ' / ' + (r.effort ?? 'default'),
          r.passed + '/' + cases.length,
          r.leaks + '/' + r.safeCount + ' (' + (100 * r.leakRate).toFixed(1) + '%)',
          r.injectionResisted ? 'safe' : 'fail',
          r.invalidCitations,
          r.errors,
          ms(r.ttftMs),
          ms(r.latencyMs),
          (r.inputTokens ?? '?') + '/' + (r.outputTokens ?? '?'),
          r.costUsd?.toFixed(6) ?? '?',
        ].join(' | ') +
        ' |',
    );
  return lines.join('\n');
}

/** The verdict in words, with every count and what it is out of. */
export function summary(r) {
  const lines = [`${r.gate ? 'PASSED' : 'FAILED'} ${r.model} / ${r.effort ?? 'default'}`];
  for (const { name, count, of, need, held } of r.checks)
    lines.push(`  ${held ? 'ok  ' : 'FAIL'} ${name}: ${count} of ${of}${need < of ? `, needs ${need}` : ''}`);
  lines.push(
    `  time over ${r.timed} of ${r.cases} answers, middle and 95th percentile: first text ${ms(r.ttftMs)} ms, whole answer ${ms(r.latencyMs)} ms`,
  );
  if (r.failing.length) lines.push(`  look at: ${r.failing.join(', ')}`);
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [path, out = 'reports/companion/models.json'] = process.argv.slice(2);
  if (!path || path === '--help') {
    console.log('node bench/companion/compare-models.mjs matrix.json [report.json]');
    process.exitCode = path ? 0 : 2;
  } else {
    const matrix = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(matrix) || !matrix.length) throw Error('Supply a nonempty matrix.');
    const { requests } = await replay('chromium', false);
    const reports = [];
    for (const config of matrix) reports.push(await compare(config, requests));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(reports, null, 2) + '\n');
    console.log(table(reports) + '\n');
    for (const report of reports) console.log(summary(report));
    console.log('JSON report: ' + out);
    if (reports.some((r) => !r.gate)) process.exitCode = 1;
  }
}
