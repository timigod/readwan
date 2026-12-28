import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONNECT, parseExternalLink, parseRendererEvent, RENDERER_READY } from '../src/bridge.ts';

const anchor = { editionHash: 'h', spineHref: 's', cfiRange: 'c', exactQuote: 'q', prefix: 'p', suffix: 's', normalizedTextOffset: 3 };
const long = 'x'.repeat(20_001);
const same = (event: object) => assert.deepEqual(parseRendererEvent({ ...event, extra: 'dropped' }), event);
const refused = (...events: unknown[]) => events.forEach((event) => assert.equal(parseRendererEvent(event), null, JSON.stringify(event)?.slice(0, 80)));

test('well-formed messages pass, without anything extra', () => {
  for (const type of ['ready', 'toggle-chrome', 'hide-chrome', 'dismiss', 'closed', 'shown']) same({ type });
  same({ type: 'opened', requestId: 0, title: 'T', toc: [{ label: 'A', href: 'a', depth: 0 }] });
  same({ type: 'open-failed', requestId: 2, reason: 'r' });
  for (const fraction of [0, 0.5, 1]) same({ type: 'moved', position: 'p', fraction, atEnd: fraction === 1 });
  same({ type: 'moved', position: 'p', fraction: 0, atEnd: false, page: 1, turned: true });
  for (const open of [true, false]) same({ type: 'illustration', open });
  same({ type: 'jumped', from: 'x' });
  same({ type: 'selected', anchor });
  same({ type: 'selected', anchor: null });
  same({ type: 'highlight-tapped', id: 'i' });
  same({ type: 'external-link', href: 'https://example.org/a' });
  same({ type: 'problem', reason: 'r' });
  same({ type: 'problem', reason: long.slice(1) });
});

test('nested objects are rebuilt too', () => {
  assert.deepEqual(parseRendererEvent({ type: 'selected', anchor: { ...anchor, html: '<b>' } }), { type: 'selected', anchor });
  assert.deepEqual(parseRendererEvent({ type: 'opened', requestId: 1, title: 'T', toc: [{ label: 'A', href: 'a', depth: 1, html: '<b>' }] }),
    { type: 'opened', requestId: 1, title: 'T', toc: [{ label: 'A', href: 'a', depth: 1 }] });
  assert.deepEqual(parseRendererEvent({ type: 'moved', position: 'p', fraction: 1, atEnd: 'yes' }), { type: 'moved', position: 'p', fraction: 1, atEnd: false });
});

test('a move without a usable page number is still a move', () => {
  const moved = { type: 'moved', position: 'p', fraction: 0, atEnd: false };
  for (const page of [0, -1, 1.5, '2', null, NaN]) assert.deepEqual(parseRendererEvent({ ...moved, page, turned: 'yes' }), moved);
});

test('anything else is refused', () => {
  refused(null, undefined, 'ready', 5, {}, { type: 'unknown' }, { type: 'constructor' });
  const opened = { type: 'opened', requestId: 1, title: 'T', toc: [] };
  refused({ ...opened, requestId: -1 }, { ...opened, requestId: 1.5 }, { ...opened, requestId: '1' }, { ...opened, title: 5 }, { ...opened, title: long },
    { ...opened, toc: null }, { ...opened, toc: Array(5_001).fill({ label: '', href: '', depth: 0 }) },
    { ...opened, toc: [null] }, { ...opened, toc: [{ label: 1, href: 'a', depth: 0 }] }, { ...opened, toc: [{ label: 'a', href: 1, depth: 0 }] }, { ...opened, toc: [{ label: 'a', href: 'a', depth: -1 }] });
  assert.ok(parseRendererEvent({ ...opened, toc: Array(5_000).fill({ label: '', href: '', depth: 0 }) }));
  refused({ type: 'open-failed', requestId: 'x', reason: 'r' }, { type: 'open-failed', requestId: 1 });
  const moved = { type: 'moved', position: 'p', fraction: 0.5, atEnd: false };
  refused({ ...moved, position: null }, { ...moved, fraction: '0.5' }, { ...moved, fraction: -0.1 }, { ...moved, fraction: 1.1 }, { ...moved, fraction: NaN });
  refused({ type: 'illustration' }, { type: 'illustration', open: 1 });
  refused({ type: 'jumped' }, { type: 'selected' }, { type: 'selected', anchor: 'x' }, { type: 'highlight-tapped', id: 1 }, { type: 'problem' });
  for (const key of Object.keys(anchor)) refused({ type: 'selected', anchor: { ...anchor, [key]: null } });
  refused({ type: 'selected', anchor: { ...anchor, normalizedTextOffset: -1 } });
});

test('only web links leave the book', () => {
  assert.equal(parseExternalLink('https://example.org'), 'https://example.org/');
  assert.equal(parseExternalLink('http://example.org/a b'), 'http://example.org/a%20b');
  for (const href of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc', 'mailto:a@example.org', 'blob:https://x/y', '/relative', '', long, `https://example.org/${long}`, 5, null]) {
    assert.equal(parseExternalLink(href), null, String(href).slice(0, 40));
    refused({ type: 'external-link', href });
  }
});

test('the two greetings cannot be mistaken for each other or for anything else', () => {
  assert.deepEqual([RENDERER_READY, CONNECT], ['readwan:renderer-ready', 'readwan:connect']);
});

test('chapter progress and a verified start offer cross the bridge as bounded fields', () => {
  const moved = { type: 'moved', position: 'cfi', fraction: 0, atEnd: false };
  same({ ...moved, totalPages: 1, chapterTitle: 'One', minutesLeftInChapter: 1, reading: true });
  same({ type: 'start-offer', href: 'story', label: 'Prologue' });
  refused({ type: 'start-offer', href: 1, label: 'X' }, { type: 'start-offer', href: 'x', label: long });
  for (const bad of [0, -1, 1.5, '1']) {
    assert.deepEqual(parseRendererEvent({ ...moved, totalPages: bad, minutesLeftInChapter: bad, chapterTitle: long, reading: 1 }), moved);
  }
});
