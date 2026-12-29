import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { sanitizeDocument } from '../../../../packages/foliate-fork/sanitize.js';

const { DOMParser, XMLSerializer } = new JSDOM('').window;
const XHTML = 'application/xhtml+xml';
const clean = (body: string, type: string) => {
  const doc = new DOMParser().parseFromString(
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter</title></head><body>${body}</body></html>`,
    type as DOMParserSupportedType,
  );
  assert.equal(doc.querySelector('parsererror'), null);
  sanitizeDocument(doc);
  // What the chapter is loaded from.
  return new XMLSerializer().serializeToString(doc.body);
};
const hostile = `<p onclick="steal()">Kept words</p><script>steal()</script><iframe src="https://example.org/"></iframe>
  <a href="java&#10;script:steal()">link</a><form action="https://example.org/"></form><meta http-equiv="refresh" content="0"/>`;
const wrappers = {
  'the page': (inner: string) => inner,
  'a template': (inner: string) => `<template>${inner}</template>`,
  'templates in templates': (inner: string) =>
    `<template><div><template>${inner}</template></div></template>`,
  'an open shadow root': (inner: string) => `<div><template shadowrootmode="open">${inner}</template></div>`,
  'a closed shadow root': (inner: string) =>
    `<div><template shadowrootmode="closed">${inner}</template></div>`,
  'a shadow root in a template': (inner: string) =>
    `<template><section><template shadowrootmode="open">${inner}</template></section></template>`,
};
for (const type of [XHTML, 'text/html']) {
  for (const [where, wrap] of Object.entries(wrappers)) {
    test(`nothing in ${where} can run or reach the network (${type})`, () => {
      const html = clean(wrap(hostile), type);
      assert.match(html, /<p>Kept words<\/p>/);
      assert.doesNotMatch(html, /steal|script|iframe|onclick|example\.org|http-equiv/i);
    });
  }
}
test('a link is checked under every name a book can give it', () => {
  const link = (attribute: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg"><a ${attribute}><text>Kept</text></a></svg>`;
  const xlink = 'xmlns:xl="http://www.w3.org/1999/xlink"';
  for (const type of [XHTML, 'text/html'])
    for (const attribute of [
      'href="javascript:steal()"',
      'xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="javascript:steal()"',
      `${xlink} xl:href="java&#9;script:steal()"`,
      `${xlink} xl:href="data:text/html,steal()"`,
    ]) {
      const html = clean(link(attribute), type);
      assert.match(html, /Kept/);
      assert.doesNotMatch(html, /steal/, `${type} ${attribute}`);
    }
  assert.match(clean(link(`${xlink} xl:href="#note"`), XHTML), /xl:href="#note"/);
});
test('a live shadow root is cleaned too', () => {
  const { document } = new JSDOM('<div></div>').window;
  const root = document.querySelector('div')!.attachShadow({ mode: 'open' });
  root.innerHTML =
    '<b onclick="steal()">Kept</b><script>steal()</script><template><i onload="steal()">x</i></template>';
  sanitizeDocument(document);
  assert.equal(root.innerHTML, '<b>Kept</b><template><i>x</i></template>');
});
test('ordinary templates keep their contents', () => {
  const html = clean('<template><p class="a">One</p><img src="art.jpg" alt=""/></template>', XHTML);
  assert.match(html, /<template><p class="a">One<\/p><img src="art.jpg" alt=""( )?\/><\/template>/);
});

test('scheme-like chapter names remain usable, script URLs do not', () => {
  const text = clean('<a href="javascript-basics.xhtml">chapter</a><img src="vbscript.png"/><a href="vbscript:bad">bad</a>', XHTML);
  assert.match(text, /javascript-basics.xhtml/);
  assert.match(text, /vbscript.png/);
  assert.doesNotMatch(text, /vbscript:/);
});
