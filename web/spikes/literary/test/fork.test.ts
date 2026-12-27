import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findContents } from '../../../../packages/foliate-fork/contents.js';
import { isScriptURL, PUBLICATION_CSP } from '../../../../packages/foliate-fork/sanitize.js';

test('a chapter is found by its number, not by whatever is truthy', () => {
  const contents = [{ index: 4 }, { index: 0 }, { index: 5 }];
  assert.equal(findContents(contents, 0), contents[1]);
  assert.equal(findContents(contents, 5), contents[2]);
  assert.equal(findContents(contents, 3), undefined);
});

test('script addresses are recognised however they are spelled', () => {
  for (const url of ['javascript:x', 'JavaScript:x', ' java\nscript:x', '\u0001javascript:x', 'java\tscript\u0000:x', 'vbscript:x', 'livescript:x',
    'data:text/html,x', 'data:application/xhtml+xml,x', 'data:image/svg+xml,x', '\u0085javascript:x']) {
    assert.equal(isScriptURL(url), true, JSON.stringify(url));
  }
  for (const url of ['chapter.xhtml#javascript:', 'https://example.org/javascript:x', 'data:image/png;base64,x', 'data:text/plain,x', '', '#a']) {
    assert.equal(isScriptURL(url), false, JSON.stringify(url));
  }
});

test('the policy for books allows no scripts, no connections and no network', () => {
  const policy = Object.fromEntries(PUBLICATION_CSP.split('; ').map((rule) => {
    const [name, ...sources] = rule.split(' ');
    return [name, sources];
  }));
  for (const name of ['default-src', 'script-src', 'connect-src', 'frame-src', 'object-src', 'form-action', 'base-uri']) {
    assert.deepEqual(policy[name], ["'none'"], name);
  }
  assert.deepEqual(policy['img-src'], ['blob:', 'data:', "'self'"]);
  assert.doesNotMatch(PUBLICATION_CSP, /https?:|\*|unsafe-eval/);
});
