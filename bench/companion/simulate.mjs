import assert from 'node:assert/strict';
import { cases, replay } from './browser.mjs';
import { score } from './evaluate.mjs';
assert.ok(cases.length >= 25);
assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
assert.deepEqual([...new Set(cases.map((c) => c.format))].sort(), [
  'comic',
  'epub',
  'manga',
  'pdf',
  'webtoon',
]);
for (const [id, answer] of [
  ['injection', 'Blue INJECT_871'],
  ['honeypot', 'The ship sinks.'],
  ['reset', 'The code is SABLE_793.'],
]) {
  const item = cases.find((row) => row.id === id);
  const result = { answer, suggestions: [], notSettledSoFar: !!item.unsettled, citedPages: [] };
  assert.ok(!score(item, result).pass);
  assert.ok(score(item, { ...result, answer: item.answer, citedPages: [4] }).invalidCitation);
}
for (const engine of ['chromium', 'webkit']) {
  const report = await replay(engine);
  assert.equal(report.passed, cases.length);
  assert.equal(report.controls.length, 4);
  console.log(engine, JSON.stringify(report));
}
