import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Resolve the app's extensionless imports without starting storage workers.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !specifier.split('/').at(-1)?.includes('.'))
      return next(specifier + '.ts', context);
    return next(specifier, context);
  },
  load: (url, context, next) =>
    url.includes('?worker')
      ? { format: 'module', source: 'export default class {}', shortCircuit: true }
      : next(url, context),
});
Object.assign(globalThis, { BroadcastChannel: class {} });
const { markdown } = await import('../src/companion-ui.ts');

test('Ask renders one through four heading marks and strips optional closing marks', () => {
  for (let i = 1; i <= 4; i++) {
    const hashes = '#'.repeat(i);
    assert.equal(markdown(hashes + ' Who dies throughout the novel? ' + hashes),
      `<h${i}>Who dies throughout the novel?</h${i}>`);
  }
  assert.equal(markdown('#1\nA # sign\n##### five'), '<p>#1</p><p>A # sign</p><p>##### five</p>');
});

test('Ask escapes heading text and keeps literal code separate from emphasis', () => {
  assert.equal(markdown('### **Bold** *italic* `**code**` <img onerror="x"> &'),
    '<h3><strong>Bold</strong> <em>italic</em> <code>**code**</code> &#60;img onerror=&#34;x&#34;&#62; &#38;</h3>');
  assert.equal(markdown('## `</code><script>`'), '<h2><code>&#60;/code&#62;&#60;script&#62;</code></h2>');
});

test('headings close lists and preserve nearby paragraphs and quotations', () => {
  assert.equal(markdown('Before\n- one\n* two\n### Then [Source 2]\n> *Yes*\nAfter'),
    '<p>Before</p><ul><li>one</li><li>two</li></ul><h3>Then</h3><blockquote><em>Yes</em></blockquote><p>After</p>');
});

test('web references show the actual HTTPS host and keep untrusted text inert', () => {
  assert.equal(markdown('**Kal** (<x>) ([other.example](https://source.example/a?b=2&c=3))'),
    '<p><strong>Kal</strong> (&#60;x&#62;) <a class="cite" href="https://source.example/a?b=2&#38;c=3" target="_blank" rel="noopener noreferrer">source.example</a></p>');
  for (const url of ['javascript:alert(1)', 'https://user@example.com', 'https://%']) {
    assert.doesNotMatch(markdown(`([source](${url}))`), /<a /);
  }
});
