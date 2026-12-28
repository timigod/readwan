// What every screen must hold to, in all four themes: contrast, width and words.
import assert from 'node:assert/strict';
import { checkFriendCopyForBannedJargon } from '../../../packages/core/interaction-contract.ts';

export async function check(p) {
  // A sheet that is still fading in cannot be read yet.
  await p.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a.effect.getComputedTiming().endTime !== Infinity)
        .map((a) => a.finished),
    ).then(() => true),
  );
  const { text, width, contrast, problems } = await p.evaluate(() => {
    const themes = ['paper', 'warm', 'sepia', 'oled-dark'];
    const out = { problems: [], contrast: {}, readings: 0 };
    const rgba = (text) => {
      const n = text.startsWith('color(srgb')
        ? text.match(/[\d.]+/g).map((v, i) => (i < 3 ? v * 255 : +v))
        : (text.match(/[\d.]+/g) ?? [0, 0, 0, 0]).map(Number);
      return [n[0], n[1], n[2], n[3] ?? 1];
    };
    const over = (top, under) =>
      top
        .slice(0, 3)
        .map((v, i) => v * top[3] + under[i] * (1 - top[3]))
        .concat(1);
    const light = (c) => {
      const [r, g, b] = c.slice(0, 3).map((v) => {
        v /= 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => {
      const x = light(a),
        y = light(b);
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };
    const name = (el) =>
      `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.split(' ')[0]}` : ''} "${(el.getAttribute('aria-label') || el.textContent).trim().slice(0, 32)}"`;
    const chain = (el) => {
      const list = [];
      for (let e = el; e; e = e.parentElement) list.push(e);
      return list;
    };
    const visible = (el) => {
      const r = el.getBoundingClientRect(),
        s = getComputedStyle(el);
      return (
        r.width > 1 &&
        r.height > 1 &&
        s.visibility !== 'hidden' &&
        !el.closest('.sr, .reveal, [hidden]') &&
        r.right > 0 &&
        r.left < innerWidth
      );
    };

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT),
      texts = new Set();
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (walker.currentNode.data.trim() && !el.closest('script, style, #pdf, .paged, .strip') && visible(el))
        texts.add(el);
    }
    const before = document.documentElement.dataset.theme;
    for (const theme of themes) {
      document.documentElement.dataset.theme = theme;
      let worst = { ratio: 99 };
      for (const el of texts) {
        if (
          el.closest('[data-theme]') !== document.documentElement &&
          el.closest('[data-theme]').dataset.theme !== theme
        )
          continue;
        const parents = chain(el);
        let ground = [255, 255, 255, 1];
        for (const e of [...parents].reverse())
          ground = over(rgba(getComputedStyle(e).backgroundColor), ground);
        const ink = rgba(getComputedStyle(el).color);
        ink[3] *= parents.reduce((a, e) => a * (e.matches('.hud') ? 1 : +getComputedStyle(e).opacity), 1);
        const value = ratio(over(ink, ground), ground);
        out.readings++;
        if (value < worst.ratio) worst = { ratio: value, at: name(el) };
        if (value < 7) out.problems.push(`${theme} contrast ${value.toFixed(2)} on ${name(el)}`);
      }
      out.contrast[theme] = worst;
    }
    document.documentElement.dataset.theme = before;

    const body = document.body.cloneNode(true);
    const allowed = body.querySelectorAll('[data-app-label]');
    if (allowed.length > 1 || (allowed.length && !allowed[0].matches('.steps strong')))
      out.problems.push('Misplaced app label');
    allowed.forEach((e) => e.remove());
    const text =
      body.textContent +
      Array.from(body.querySelectorAll('[aria-label],[placeholder]'))
        .map((e) => (e.ariaLabel || '') + (e.placeholder || ''))
        .join(' ');
    const probe = document.createElement('div');
    document.body.append(probe);
    const ratios = [];
    for (const theme of ['paper', 'warm', 'sepia', 'oled-dark']) {
      probe.dataset.theme = theme;
      const lum = (role) => {
        probe.style.color = 'var(--' + role + ')';
        const [r, g, b] = getComputedStyle(probe)
          .color.match(/\d+/g)
          .map((v) => v / 255)
          .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      for (const [a, b] of ['page', 'well', 'sheet']
        .flatMap((surface) => [
          ['ink', surface],
          ['ink-2', surface],
        ])
        .concat([
          ['on-cloth', 'cloth'],
          ['on-label', 'label'],
        ]))
        ratios.push((0.05 + Math.max(lum(a), lum(b))) / (0.05 + Math.min(lum(a), lum(b))));
    }
    probe.remove();
    return {
      text,
      problems: out.problems,
      width: Math.max(
        ...[document.documentElement, ...document.querySelectorAll('.scroll,.panel,.wrap')].map(
          (el) => el.scrollWidth - el.clientWidth,
        ),
      ),
      contrast: Math.min(...ratios),
    };
  });
  assert.deepEqual(problems, []);
  assert(!text.includes('\u2014'));
  assert(!text.includes('\u2013'));
  assert.deepEqual(checkFriendCopyForBannedJargon(text), []);
  assert(width <= 1, 'horizontal overflow ' + width);
  assert(contrast >= 7, 'contrast ' + contrast);
}
