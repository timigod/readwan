import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveGesture,
  resolveNightInkMode,
  resolveFitPolicy,
  checkFriendCopyForBannedJargon,
  type InteractionContext,
} from '../interaction-contract.ts';

function baseCtx(overrides: Partial<InteractionContext> = {}): InteractionContext {
  return {
    format: 'manga',
    mode: 'paged',
    direction: 'rtl',
    deviceClass: 'phone',
    isZoomed: false,
    isFlinging: false,
    hasTextSelection: false,
    footnoteOpen: false,
    hasConfidentPanels: false,
    ...overrides,
  };
}

test('RTL manga and vertical-rl EPUB map left tap/arrow to next and right to prev', () => {
  for (const ctx of [
    baseCtx({ format: 'manga', mode: 'paged', direction: 'rtl' }),
    baseCtx({ format: 'epub', mode: 'paged', direction: 'vertical-rl' }),
  ]) {
    assert.equal(resolveGesture(ctx, { kind: 'tap', zone: 'left' }), 'turn_next');
    assert.equal(resolveGesture(ctx, { kind: 'tap', zone: 'right' }), 'turn_prev');
    assert.equal(resolveGesture(ctx, { kind: 'key', key: 'ArrowLeft' }), 'turn_next');
    assert.equal(resolveGesture(ctx, { kind: 'key', key: 'ArrowRight' }), 'turn_prev');
    assert.equal(resolveGesture(ctx, { kind: 'key', key: 'Space' }), 'turn_next');
    assert.equal(resolveGesture(ctx, { kind: 'swipe', axis: 'horizontal', delta: 40 }), 'turn_next');
    assert.equal(resolveGesture(ctx, { kind: 'swipe', axis: 'horizontal', delta: -40 }), 'turn_prev');
  }
});

test('LTR comics and EPUBs map right tap/arrow to next and left to prev', () => {
  const ctx = baseCtx({ format: 'comic', mode: 'paged', direction: 'ltr' });
  assert.equal(resolveGesture(ctx, { kind: 'tap', zone: 'right' }), 'turn_next');
  assert.equal(resolveGesture(ctx, { kind: 'tap', zone: 'left' }), 'turn_prev');
  assert.equal(resolveGesture(ctx, { kind: 'key', key: 'ArrowRight' }), 'turn_next');
  assert.equal(resolveGesture(ctx, { kind: 'key', key: 'ArrowLeft' }), 'turn_prev');
  assert.equal(resolveGesture(ctx, { kind: 'swipe', axis: 'horizontal', delta: -40 }), 'turn_next');
  assert.equal(resolveGesture(ctx, { kind: 'swipe', axis: 'horizontal', delta: 40 }), 'turn_prev');
  assert.equal(resolveGesture(ctx, { kind: 'swipe', axis: 'horizontal', delta: 0 }), 'noop');
});

test('Guided View advances panels only when confident; falls back to page turns otherwise', () => {
  const confident = baseCtx({ format: 'comic', mode: 'guided', direction: 'ltr', hasConfidentPanels: true });
  assert.equal(resolveGesture(confident, { kind: 'tap', zone: 'right' }), 'panel_next');
  assert.equal(resolveGesture(confident, { kind: 'tap', zone: 'left' }), 'panel_prev');
  assert.equal(resolveGesture(confident, { kind: 'key', key: 'Space' }), 'panel_next');
  assert.equal(resolveGesture(confident, { kind: 'double_tap', zone: 'center' }), 'zoom_reset');

  const uncertain = baseCtx({ format: 'comic', mode: 'guided', direction: 'ltr', hasConfidentPanels: false });
  assert.equal(resolveGesture(uncertain, { kind: 'tap', zone: 'right' }), 'turn_next');
  assert.equal(resolveGesture(uncertain, { kind: 'tap', zone: 'left' }), 'turn_prev');
  assert.equal(resolveGesture(uncertain, { kind: 'double_tap', zone: 'center' }), 'toggle_zoom');

  // Paged mode ignores panel stepping even when confident panels exist in metadata.
  const pagedWithPanels = baseCtx({ format: 'comic', mode: 'paged', direction: 'ltr', hasConfidentPanels: true });
  assert.equal(resolveGesture(pagedWithPanels, { kind: 'tap', zone: 'right' }), 'turn_next');
  assert.equal(resolveGesture(pagedWithPanels, { kind: 'double_tap', zone: 'center' }), 'toggle_zoom');
});

test('Double-tap zoom lives only in center zone and is a no-op for EPUB', () => {
  const manga = baseCtx({ format: 'manga', mode: 'paged' });
  assert.equal(resolveGesture(manga, { kind: 'double_tap', zone: 'center' }), 'toggle_zoom');
  assert.equal(resolveGesture(manga, { kind: 'double_tap', zone: 'left' }), 'noop');
  assert.equal(resolveGesture(manga, { kind: 'double_tap', zone: 'right' }), 'noop');

  const epub = baseCtx({ format: 'epub', mode: 'paged', direction: 'ltr' });
  assert.equal(resolveGesture(epub, { kind: 'double_tap', zone: 'center' }), 'noop');
});

test('Pinch zooms visual formats and PDFs but is a no-op in reflowable EPUB', () => {
  assert.equal(resolveGesture(baseCtx({ format: 'manga' }), { kind: 'pinch' }), 'native_pinch_zoom');
  assert.equal(resolveGesture(baseCtx({ format: 'webtoon', mode: 'scroll' }), { kind: 'pinch' }), 'native_pinch_zoom');
  assert.equal(resolveGesture(baseCtx({ format: 'pdf', mode: 'scroll' }), { kind: 'pinch' }), 'native_pinch_zoom');
  assert.equal(resolveGesture(baseCtx({ format: 'epub', mode: 'paged' }), { kind: 'pinch' }), 'noop');
});

test('Webtoon scroll mode protects flings, toggles chrome on still tap, ignores horizontal swipes and arrows', () => {
  const still = baseCtx({ format: 'webtoon', mode: 'scroll', isFlinging: false });
  assert.equal(resolveGesture(still, { kind: 'tap', zone: 'left' }), 'toggle_chrome');
  assert.equal(resolveGesture(still, { kind: 'swipe', axis: 'vertical', delta: -120 }), 'native_scroll');
  assert.equal(resolveGesture(still, { kind: 'swipe', axis: 'horizontal', delta: 60 }), 'noop');
  assert.equal(resolveGesture(still, { kind: 'key', key: 'Space' }), 'native_scroll');
  assert.equal(resolveGesture(still, { kind: 'key', key: 'ArrowRight' }), 'noop');

  const flinging = baseCtx({ format: 'webtoon', mode: 'scroll', isFlinging: true });
  assert.equal(resolveGesture(flinging, { kind: 'tap', zone: 'center' }), 'stop_fling_only');

  // Fling-stop applies only in scroll mode, never in paged mode.
  const pagedFlingFlag = baseCtx({ format: 'manga', mode: 'paged', isFlinging: true });
  assert.equal(resolveGesture(pagedFlingFlag, { kind: 'tap', zone: 'left' }), 'turn_next');
});

test('Paged modes ignore vertical swipes, inert edge gutters, zoomed turns, and active text selection', () => {
  const paged = baseCtx({ format: 'manga', mode: 'paged' });
  assert.equal(resolveGesture(paged, { kind: 'swipe', axis: 'vertical', delta: 80 }), 'noop');
  assert.equal(resolveGesture(paged, { kind: 'tap', zone: 'left', inInertEdgeGutter: true }), 'noop');
  assert.equal(
    resolveGesture(paged, { kind: 'swipe', axis: 'horizontal', delta: 50, startedInInertEdgeGutter: true }),
    'noop',
  );
  assert.equal(resolveGesture(paged, { kind: 'tap', zone: 'center' }), 'toggle_chrome');
  assert.equal(resolveGesture(paged, { kind: 'key', key: 'Escape' }), 'toggle_chrome');

  const zoomed = baseCtx({ format: 'manga', mode: 'paged', isZoomed: true });
  assert.equal(resolveGesture(zoomed, { kind: 'tap', zone: 'left' }), 'noop');
  assert.equal(resolveGesture(zoomed, { kind: 'swipe', axis: 'horizontal', delta: 50 }), 'noop');
  assert.equal(resolveGesture(zoomed, { kind: 'key', key: 'Escape' }), 'zoom_reset');

  const selecting = baseCtx({ format: 'epub', mode: 'paged', hasTextSelection: true });
  assert.equal(resolveGesture(selecting, { kind: 'tap', zone: 'right' }), 'noop');
  assert.equal(resolveGesture(selecting, { kind: 'swipe', axis: 'horizontal', delta: -50 }), 'noop');
});

test('EPUB footnotes, links, and illustrations take priority over page turns; dismissing footnote never turns page', () => {
  const epub = baseCtx({ format: 'epub', mode: 'paged', direction: 'ltr' });
  assert.equal(resolveGesture(epub, { kind: 'key', key: 'Escape' }), 'escape');
  assert.equal(resolveGesture(epub, { kind: 'tap', zone: 'right', hitFootnote: true }), 'open_footnote');
  assert.equal(resolveGesture(epub, { kind: 'tap', zone: 'right', hitLink: true }), 'follow_link');
  assert.equal(resolveGesture(epub, { kind: 'tap', zone: 'right', hitIllustration: true }), 'open_image_viewer');

  const pdf = baseCtx({ format: 'pdf', mode: 'scroll', direction: 'ltr' });
  assert.equal(resolveGesture(pdf, { kind: 'tap', zone: 'center', hitLink: true }), 'follow_link');
  assert.equal(resolveGesture(pdf, { kind: 'tap', zone: 'center', hitFootnote: true }), 'toggle_chrome');
  assert.equal(resolveGesture(pdf, { kind: 'tap', zone: 'center', hitIllustration: true }), 'toggle_chrome');

  const manga = baseCtx({ format: 'manga', mode: 'paged', direction: 'rtl' });
  assert.equal(resolveGesture(manga, { kind: 'tap', zone: 'left', hitLink: true }), 'turn_next');

  const openFn = baseCtx({ format: 'epub', mode: 'paged', footnoteOpen: true });
  assert.equal(resolveGesture(openFn, { kind: 'tap', zone: 'right' }), 'dismiss_footnote');
  assert.equal(resolveGesture(openFn, { kind: 'key', key: 'Escape' }), 'dismiss_footnote');
  assert.equal(resolveGesture(openFn, { kind: 'key', key: 'ArrowRight' }), 'noop');
  assert.equal(resolveGesture(openFn, { kind: 'swipe', axis: 'horizontal', delta: -40 }), 'noop');
});

test('OLED Night-Ink inverts only greyscale visual pages and never colour pages or EPUBs', () => {
  assert.equal(resolveNightInkMode('manga', true, 'oled-dark'), 'invert');
  assert.equal(resolveNightInkMode('manga', false, 'oled-dark'), 'dim');
  assert.equal(resolveNightInkMode('comic', false, 'oled-dark'), 'dim');
  assert.equal(resolveNightInkMode('epub', true, 'oled-dark'), 'normal');
  assert.equal(resolveNightInkMode('manga', true, 'paper'), 'normal');
  assert.equal(resolveNightInkMode('manga', true, 'sepia'), 'normal');
});

test('Fit policy enforces full-bleed phone webtoons, clamped tablet/desktop strips, and single vs spread layouts', () => {
  assert.deepEqual(resolveFitPolicy('webtoon', 'phone', 390, 844), { layout: 'strip', stripWidthPx: 390 });
  assert.deepEqual(resolveFitPolicy('webtoon', 'phone', 540, 900), { layout: 'strip', stripWidthPx: 540 });
  assert.deepEqual(resolveFitPolicy('webtoon', 'phone', 540, 540), { layout: 'strip', stripWidthPx: 540 });
  assert.deepEqual(resolveFitPolicy('webtoon', 'phone', 844, 390), { layout: 'strip', stripWidthPx: 480 });
  assert.deepEqual(resolveFitPolicy('webtoon', 'tablet', 768, 1024), { layout: 'strip', stripWidthPx: 614 });
  assert.deepEqual(resolveFitPolicy('webtoon', 'desktop', 1440, 1000), { layout: 'strip', stripWidthPx: 600 });
  assert.deepEqual(resolveFitPolicy('webtoon', 'desktop', 2560, 1600), { layout: 'strip', stripWidthPx: 800 });
  assert.deepEqual(resolveFitPolicy('webtoon', 'tablet', 400, 1000), { layout: 'strip', stripWidthPx: 400 });

  assert.deepEqual(resolveFitPolicy('manga', 'phone', 844, 390), { layout: 'single', stripWidthPx: null });
  assert.deepEqual(resolveFitPolicy('manga', 'tablet', 768, 1024), { layout: 'single', stripWidthPx: null });
  assert.deepEqual(resolveFitPolicy('manga', 'tablet', 800, 800), { layout: 'single', stripWidthPx: null });
  assert.deepEqual(resolveFitPolicy('manga', 'tablet', 1024, 768), { layout: 'spread', stripWidthPx: null });
  assert.deepEqual(resolveFitPolicy('comic', 'desktop', 1440, 900), { layout: 'spread', stripWidthPx: null });
});

test('Friend copy jargon guard catches banned technical terms case-insensitively', () => {
  assert.deepEqual(checkFriendCopyForBannedJargon('Tap Continue to read your books on Kindle or Apple Books.'), []);
  assert.deepEqual(
    checkFriendCopyForBannedJargon('Paste your OPDS manifest and API key for WebPub CFI sync.'),
    ['OPDS', 'CFI', 'WebPub', 'API key', 'manifest'],
  );
  assert.deepEqual(checkFriendCopyForBannedJargon('Use api-key for login'), ['API key']);
  assert.deepEqual(checkFriendCopyForBannedJargon('Enter your apikey here'), ['API key']);
});

test('Long-press frames a panel or region in visual formats and PDF, never in EPUB, gutters, or flings', () => {
  const mangaCtx: InteractionContext = {
    format: 'manga',
    mode: 'paged',
    direction: 'rtl',
    deviceClass: 'phone',
    isZoomed: false,
    isFlinging: false,
    hasTextSelection: false,
    footnoteOpen: false,
    hasConfidentPanels: true,
  };
  assert.equal(resolveGesture(mangaCtx, { kind: 'long_press', zone: 'center' }), 'open_region_ask');
  assert.equal(resolveGesture(mangaCtx, { kind: 'long_press', zone: 'left', inInertEdgeGutter: true }), 'noop');
  assert.equal(resolveGesture({ ...mangaCtx, isFlinging: true }, { kind: 'long_press', zone: 'center' }), 'noop');
  assert.equal(resolveGesture({ ...mangaCtx, format: 'webtoon', mode: 'scroll' }, { kind: 'long_press', zone: 'center' }), 'open_region_ask');
  assert.equal(resolveGesture({ ...mangaCtx, format: 'pdf' }, { kind: 'long_press', zone: 'center' }), 'open_region_ask');
  assert.equal(resolveGesture({ ...mangaCtx, format: 'epub' }, { kind: 'long_press', zone: 'center' }), 'noop');
});

test('logical paging and endpoints are independent of reading direction', () => {
  for (const [key, action] of [['Home','first_page'],['End','last_page'],['PageUp','turn_prev'],['Shift+Space','turn_prev'],['PageDown','turn_next']] as const) {
    assert.equal(resolveGesture(baseCtx(), {kind:'key',key}),action);
    if (key !== 'Home' && key !== 'End')
      assert.equal(resolveGesture(baseCtx({mode:'scroll'}),{kind:'key',key}),'native_scroll');
  }
});
