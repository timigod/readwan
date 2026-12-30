export type ReadingFormat = 'manga' | 'webtoon' | 'comic' | 'epub' | 'pdf';
export type ViewMode = 'paged' | 'spread' | 'guided' | 'scroll';
export type ReadingDirection = 'ltr' | 'rtl' | 'vertical-rl';
export type DeviceClass = 'phone' | 'tablet' | 'desktop';
export type ReaderTheme = 'paper' | 'warm' | 'sepia' | 'oled-dark';
export type TapZone = 'left' | 'center' | 'right';

/** Taps this close to the left or right edge do nothing: that is where phones are held. */
export const EDGE_GUTTER_PX = 20;

/** Stationary hold duration before framing a comic, manga, webtoon, or PDF region. */
export const HOLD_DELAY_MS = 420;

export type GestureInput =
  | { kind: 'tap'; zone: TapZone; inInertEdgeGutter?: boolean; hitLink?: boolean; hitFootnote?: boolean; hitIllustration?: boolean }
  | { kind: 'long_press'; zone: TapZone; inInertEdgeGutter?: boolean }
  | { kind: 'double_tap'; zone: TapZone }
  | { kind: 'swipe'; axis: 'horizontal' | 'vertical'; delta: number; startedInInertEdgeGutter?: boolean }
  | { kind: 'pinch' }
  | { kind: 'key'; key: 'Space' | 'Shift+Space' | 'PageUp' | 'PageDown' | 'Home' | 'End' | 'ArrowLeft' | 'ArrowRight' | 'Escape' };

export interface InteractionContext {
  format: ReadingFormat;
  mode: ViewMode;
  direction: ReadingDirection;
  deviceClass: DeviceClass;
  isZoomed: boolean;
  isFlinging: boolean;
  hasTextSelection: boolean;
  footnoteOpen: boolean;
  hasConfidentPanels: boolean;
}

export type InteractionAction =
  | 'first_page'
  | 'last_page'
  | 'turn_next'
  | 'turn_prev'
  | 'panel_next'
  | 'panel_prev'
  | 'escape'
  | 'toggle_chrome'
  | 'toggle_zoom'
  | 'zoom_reset'
  | 'open_footnote'
  | 'dismiss_footnote'
  | 'follow_link'
  | 'open_image_viewer'
  | 'open_region_ask'
  | 'stop_fling_only'
  | 'native_scroll'
  | 'native_pinch_zoom'
  | 'noop';

export type NightInkMode = 'invert' | 'dim' | 'normal';

export interface FitPolicy {
  layout: 'single' | 'spread' | 'strip';
  stripWidthPx: number | null;
}

const BANNED_FRIEND_JARGON: ReadonlyArray<{ term: string; pattern: RegExp }> = [
  { term: 'OPDS', pattern: /\bopds\b/i },
  { term: 'CFI', pattern: /\bcfi\b/i },
  { term: 'WebPub', pattern: /\bwebpub\b/i },
  { term: 'API key', pattern: /\bapi[\s-]?key\b/i },
  { term: 'manifest', pattern: /\bmanifest\b/i },
  // How a copy is bound, in the shorthand of shops and collectors.
  { term: 'TPB', pattern: /\btpb\b/i },
  { term: 'HC', pattern: /\bHC\b/ },
  { term: 'Trade Paperback', pattern: /\btrade paperback\b/i },
  { term: 'tankobon', pattern: /\btank[o\u014d]bon\b/i },
  { term: 'doujinshi', pattern: /\bdoujinshi\b/i },
  // Where records and files come from.
  { term: 'GCD', pattern: /\bgcd\b/i },
  { term: 'ISBN', pattern: /\bisbn(?:-?1[03])?\b/i },
  { term: 'ASIN', pattern: /\basin\b/i },
  // Not again where the key above was found.
  { term: 'API', pattern: /\bapi\b(?![\s-]key)/i },
  { term: 'Newznab', pattern: /\bnewznab\b/i },
  { term: 'Torznab', pattern: /\btorznab\b/i },
  { term: 'NZB', pattern: /\bnzb\b/i },
  { term: 'Usenet', pattern: /\busenet\b/i },
  { term: 'indexer', pattern: /\bindexer\b/i },
  { term: 'Prowlarr', pattern: /\bprowlarr\b/i },
  // Names of fields and choices that belong between the app and its server.
  { term: 'provider', pattern: /\bprovider\b/i },
  { term: 'externalId', pattern: /\bexternal_?id\b/i },
  { term: 'workId', pattern: /\bwork_?id\b/i },
  { term: 'editionId', pattern: /\bedition_?id\b/i },
  { term: 'binding', pattern: /\bbinding\b/i },
  { term: 'edition_kind', pattern: /\bedition_kind\b/i },
  { term: 'unit_kind', pattern: /\bunit_kind\b/i },
  { term: 'format_family', pattern: /\bformat_family\b/i },
  { term: 'pilot_rolling', pattern: /\bpilot_rolling\b/i },
  { term: 'all_released', pattern: /\ball_released\b/i },
  { term: 'ongoing_only', pattern: /\bongoing_only\b/i },
];

function forwardOrBack(ctx: InteractionContext, isNext: boolean): InteractionAction {
  if (ctx.mode === 'guided' && ctx.hasConfidentPanels) {
    return isNext ? 'panel_next' : 'panel_prev';
  }
  return isNext ? 'turn_next' : 'turn_prev';
}

function isNextFromHorizontal(direction: ReadingDirection, isRightwardMotion: boolean): boolean {
  const isRtl = direction === 'rtl' || direction === 'vertical-rl';
  return isRtl ? isRightwardMotion : !isRightwardMotion;
}

function isNextFromTapZone(direction: ReadingDirection, zone: 'left' | 'right'): boolean {
  const isRtl = direction === 'rtl' || direction === 'vertical-rl';
  return isRtl ? zone === 'left' : zone === 'right';
}

export function resolveGesture(ctx: InteractionContext, gesture: GestureInput): InteractionAction {
  if (ctx.footnoteOpen) {
    switch (gesture.kind) {
      case 'tap':
        return 'dismiss_footnote';
      case 'key':
        return gesture.key === 'Escape' ? 'dismiss_footnote' : 'noop';
      default:
        return 'noop';
    }
  }

  if (gesture.kind === 'key') {
    if (gesture.key === 'Escape') {
      if (ctx.format === 'epub') return 'escape';
      return ctx.isZoomed ? 'zoom_reset' : 'toggle_chrome';
    }
    if (gesture.key === 'Home') return 'first_page';
    if (gesture.key === 'End') return 'last_page';
    if (gesture.key === 'Space' || gesture.key === 'PageDown')
      return ctx.mode === 'scroll' ? 'native_scroll' : forwardOrBack(ctx, true);
    if (gesture.key === 'Shift+Space' || gesture.key === 'PageUp')
      return ctx.mode === 'scroll' ? 'native_scroll' : forwardOrBack(ctx, false);
    if (ctx.mode === 'scroll') {
      return 'noop';
    }
    const zone = gesture.key === 'ArrowLeft' ? 'left' : 'right';
    return forwardOrBack(ctx, isNextFromTapZone(ctx.direction, zone));
  }

  if (gesture.kind === 'pinch') {
    if (ctx.format === 'epub') {
      return 'noop';
    }
    return 'native_pinch_zoom';
  }

  if (ctx.hasTextSelection) {
    return 'noop';
  }

  if (gesture.kind === 'double_tap') {
    if (gesture.zone !== 'center') {
      return 'noop';
    }
    if (ctx.format === 'epub') {
      return 'noop';
    }
    if (ctx.mode === 'guided' && ctx.hasConfidentPanels) {
      return 'zoom_reset';
    }
    return 'toggle_zoom';
  }

  if (gesture.kind === 'swipe') {
    if (gesture.startedInInertEdgeGutter) {
      return 'noop';
    }
    if (gesture.axis === 'vertical') {
      return ctx.mode === 'scroll' ? 'native_scroll' : 'noop';
    }
    if (ctx.mode === 'scroll' || ctx.isZoomed) {
      return 'noop';
    }
    if (gesture.delta > 0) {
      return forwardOrBack(ctx, isNextFromHorizontal(ctx.direction, true));
    }
    if (gesture.delta < 0) {
      return forwardOrBack(ctx, isNextFromHorizontal(ctx.direction, false));
    }
    return 'noop';
  }

  if (gesture.kind === 'long_press') {
    if (gesture.inInertEdgeGutter || ctx.isFlinging || ctx.format === 'epub') {
      return 'noop';
    }
    return 'open_region_ask';
  }

  // Tap gesture
  if (ctx.isFlinging && ctx.mode === 'scroll') {
    return 'stop_fling_only';
  }
  if (gesture.hitFootnote && ctx.format === 'epub') {
    return 'open_footnote';
  }
  if (gesture.hitLink && (ctx.format === 'epub' || ctx.format === 'pdf')) {
    return 'follow_link';
  }
  if (gesture.hitIllustration && ctx.format === 'epub') {
    return 'open_image_viewer';
  }
  if (ctx.mode === 'scroll') {
    return 'toggle_chrome';
  }
  if (gesture.inInertEdgeGutter) {
    return 'noop';
  }
  if (gesture.zone === 'center') {
    return 'toggle_chrome';
  }
  if (ctx.isZoomed) {
    return 'noop';
  }
  return forwardOrBack(ctx, isNextFromTapZone(ctx.direction, gesture.zone));
}

export function resolveNightInkMode(
  format: ReadingFormat,
  pageIsGreyscale: boolean,
  theme: ReaderTheme,
): NightInkMode {
  if (theme !== 'oled-dark') {
    return 'normal';
  }
  if (format === 'epub') {
    return 'normal';
  }
  return pageIsGreyscale ? 'invert' : 'dim';
}

export function resolveFitPolicy(
  format: ReadingFormat,
  deviceClass: DeviceClass,
  viewportW: number,
  viewportH: number,
): FitPolicy {
  if (format === 'webtoon') {
    if (deviceClass === 'phone' && viewportH >= viewportW) {
      return { layout: 'strip', stripWidthPx: viewportW };
    }
    const ideal = Math.round(Math.min(viewportW, viewportH * 0.6));
    const capped = Math.max(480, Math.min(800, ideal));
    return { layout: 'strip', stripWidthPx: Math.min(viewportW, capped) };
  }
  if (deviceClass === 'phone' || viewportH >= viewportW) {
    return { layout: 'single', stripWidthPx: null };
  }
  return { layout: 'spread', stripWidthPx: null };
}

export function checkFriendCopyForBannedJargon(text: string): string[] {
  const hits: string[] = [];
  for (const { term, pattern } of BANNED_FRIEND_JARGON) {
    if (pattern.test(text)) {
      hits.push(term);
    }
  }
  return hits;
}
