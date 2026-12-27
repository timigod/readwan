import assert from 'node:assert/strict';
import test from 'node:test';

import {
  resolveGpuBackend,
  resolveMemoryBudget,
  resolveOfflineStorageStrategy,
  resolveReaderEngine,
  resolveReaderRuntimePlan,
  resolveUiSurfaceCapabilities,
  validatePublicationManifest,
  type DeviceCapabilities,
} from '../capabilities-contract.ts';
import type { PublicationManifest, ServerCapabilities } from '../source-adapter.ts';

const IOS_18_IPHONE: DeviceCapabilities = {
  deviceClass: 'phone',
  isAppleWebKit: true,
  hasWebGPU: false,
  hasWebGL2: true,
  maxTextureSize: 4096,
  hasOPFS: true,
  hasWorker: true,
  opfsSyncAccessHandle: true,
  hasIndexedDB: true,
  devicePixelRatio: 3,
  prefersReducedMotion: false,
};

const DESKTOP_CHROME: DeviceCapabilities = {
  deviceClass: 'desktop',
  isAppleWebKit: false,
  hasWebGPU: true,
  hasWebGL2: true,
  maxTextureSize: 16384,
  hasOPFS: true,
  hasWorker: true,
  opfsSyncAccessHandle: true,
  hasIndexedDB: true,
  devicePixelRatio: 2,
  prefersReducedMotion: false,
};

function makeValidManifest(): PublicationManifest {
  return {
    editionId: 'ed-1',
    workId: 'wk-1',
    contentHash: '0123456789abcdef0123456789abcdef',
    manifestRevision: 1,
    title: 'Sample Volume',
    format: 'manga',
    defaultDirection: 'rtl',
    chapters: [
      {
        id: 'ch-1',
        title: 'Chapter 1',
        ordinal: 1,
        pages: [
          {
            index: 0,
            width: 1400,
            height: 2000,
            isGreyscale: true,
            isSpread: false,
            cropRect: { x: 0.02, y: 0.02, w: 0.96, h: 0.96 },
            panels: [
              { id: 'p1', rect: { x: 0.5, y: 0.0, w: 0.5, h: 0.5 }, confidence: 0.92 },
              { id: 'p2', rect: { x: 0.0, y: 0.0, w: 0.5, h: 0.5 }, confidence: 0.88 },
            ],
            readingOrder: ['p1', 'p2'],
            orderConfidence: 0.9,
          },
        ],
      },
    ],
  };
}

test('resolveReaderEngine routes all 4 format families deterministically', () => {
  assert.equal(resolveReaderEngine('epub', 'paged'), 'isolated-foliate-epub');
  assert.equal(resolveReaderEngine('epub', 'scroll'), 'isolated-foliate-epub');
  assert.equal(resolveReaderEngine('pdf', 'paged'), 'bounded-pdf-tiles');
  assert.equal(resolveReaderEngine('webtoon', 'scroll'), 'native-webtoon-strip');
  assert.equal(resolveReaderEngine('webtoon', 'paged'), 'native-webtoon-strip');
  assert.equal(resolveReaderEngine('manga', 'scroll'), 'native-webtoon-strip');
  assert.equal(resolveReaderEngine('manga', 'paged'), 'gpu-canvas');
  assert.equal(resolveReaderEngine('comic', 'guided'), 'gpu-canvas');
  assert.equal(resolveReaderEngine('manga', 'spread'), 'gpu-canvas');
});

test('resolveGpuBackend treats WebGL2 as first-class on Apple WebKit and falls back safely', () => {
  assert.equal(resolveGpuBackend(IOS_18_IPHONE), 'webgl2');
  assert.equal(resolveGpuBackend(DESKTOP_CHROME), 'webgpu');
  assert.equal(
    resolveGpuBackend({ ...IOS_18_IPHONE, hasWebGL2: false }),
    'canvas2d',
  );
  assert.equal(
    resolveGpuBackend({ ...DESKTOP_CHROME, maxTextureSize: 1024 }),
    'canvas2d',
  );
  assert.equal(
    resolveGpuBackend({ ...DESKTOP_CHROME, maxTextureSize: 2048 }),
    'webgpu',
  );
});

test('resolveOfflineStorageStrategy requires opfsSyncAccessHandle for OPFS worker path', () => {
  assert.equal(resolveOfflineStorageStrategy(IOS_18_IPHONE), 'opfs-sync-worker');
  assert.equal(
    resolveOfflineStorageStrategy({ ...IOS_18_IPHONE, opfsSyncAccessHandle: false }),
    'idb-blobs',
  );
  assert.equal(
    resolveOfflineStorageStrategy({ ...IOS_18_IPHONE, hasWorker: false }),
    'idb-blobs',
  );
  assert.equal(
    resolveOfflineStorageStrategy({ ...IOS_18_IPHONE, hasOPFS: false }),
    'idb-blobs',
  );
  assert.equal(
    resolveOfflineStorageStrategy({ ...IOS_18_IPHONE, hasOPFS: false, hasIndexedDB: false }),
    'memory-only',
  );
});

test('resolveMemoryBudget enforces locked mobile 64/32 MiB caps and tablet/desktop tiers', () => {
  const phone = resolveMemoryBudget(IOS_18_IPHONE);
  assert.equal(phone.gpuTextureBudgetBytes, 64 * 1024 * 1024);
  assert.equal(phone.decodedBitmapBudgetBytes, 32 * 1024 * 1024);
  assert.equal(phone.maxConcurrentLargeDecodes, 1);
  assert.equal(phone.pdfTileSizePx, 1024);
  assert.equal(phone.allowSettledEnhancement, false);

  const androidPhone = resolveMemoryBudget({ ...IOS_18_IPHONE, isAppleWebKit: false });
  assert.equal(androidPhone.allowSettledEnhancement, true);

  const reducedMotionAndroid = resolveMemoryBudget({
    ...IOS_18_IPHONE,
    isAppleWebKit: false,
    prefersReducedMotion: true,
  });
  assert.equal(reducedMotionAndroid.allowSettledEnhancement, false);

  const tablet = resolveMemoryBudget({ ...DESKTOP_CHROME, deviceClass: 'tablet' });
  assert.equal(tablet.gpuTextureBudgetBytes, 128 * 1024 * 1024);
  assert.equal(tablet.decodedBitmapBudgetBytes, 64 * 1024 * 1024);
  assert.equal(tablet.maxConcurrentLargeDecodes, 2);
  assert.equal(tablet.allowSettledEnhancement, true);

  const desktop = resolveMemoryBudget(DESKTOP_CHROME);
  assert.equal(desktop.gpuTextureBudgetBytes, 256 * 1024 * 1024);
  assert.equal(desktop.decodedBitmapBudgetBytes, 128 * 1024 * 1024);
  assert.equal(desktop.maxConcurrentLargeDecodes, 2);
  assert.equal(desktop.allowSettledEnhancement, true);
});

test('resolveReaderRuntimePlan sets native scroll and isolated renderer origin flags accurately', () => {
  const webtoonPlan = resolveReaderRuntimePlan('webtoon', 'scroll', IOS_18_IPHONE);
  assert.equal(webtoonPlan.engine, 'native-webtoon-strip');
  assert.equal(webtoonPlan.gpuBackend, null);
  assert.equal(webtoonPlan.useNativeScrollPhysics, true);
  assert.equal(webtoonPlan.requireIsolatedRendererOrigin, false);

  const epubPlan = resolveReaderRuntimePlan('epub', 'paged', IOS_18_IPHONE);
  assert.equal(epubPlan.engine, 'isolated-foliate-epub');
  assert.equal(epubPlan.gpuBackend, null);
  assert.equal(epubPlan.useNativeScrollPhysics, false);
  assert.equal(epubPlan.requireIsolatedRendererOrigin, true);

  const mangaPlan = resolveReaderRuntimePlan('manga', 'paged', IOS_18_IPHONE);
  assert.equal(mangaPlan.engine, 'gpu-canvas');
  assert.equal(mangaPlan.gpuBackend, 'webgl2');
  assert.equal(mangaPlan.useNativeScrollPhysics, false);
  assert.equal(mangaPlan.requireIsolatedRendererOrigin, false);
});

test('resolveUiSurfaceCapabilities hides every unadvertised feature across local, solo, and friends servers', () => {
  const local = resolveUiSurfaceCapabilities(null);
  assert.deepEqual(local, {
    connectionMode: 'local-only',
    showLibrarySync: false,
    showSignIn: false,
    showFriendsAdmin: false,
    showRequests: false,
    showExternalSearch: false,
    showSendToKindle: false,
    showKoboSync: false,
    showOpds: false,
    showPushNotifications: false,
    showDiscover: false,
    showAcquire: false,
    showCompanion: false,
  });

  const soloCaps: ServerCapabilities = {
    instanceName: 'Solo Readwan',
    authMode: 'local',
    requestsEnabled: false,
    externalSearchEnabled: false,
    sendToKindleEnabled: false,
    koboSyncEnabled: true,
    opdsEnabled: true,
    webPushPublicKey: '   ',
  };
  const solo = resolveUiSurfaceCapabilities(soloCaps);
  assert.equal(solo.connectionMode, 'solo-server');
  assert.equal(solo.showLibrarySync, true);
  assert.equal(solo.showDiscover, false);
  assert.equal(solo.showAcquire, false);
  assert.equal(solo.showSignIn, false);
  assert.equal(solo.showFriendsAdmin, false);
  assert.equal(solo.showKoboSync, true);
  assert.equal(solo.showOpds, true);
  assert.equal(solo.showPushNotifications, false);

  const soloNullPush = resolveUiSurfaceCapabilities({ ...soloCaps, webPushPublicKey: null });
  assert.equal(soloNullPush.showPushNotifications, false);

  const friendsCaps: ServerCapabilities = {
    instanceName: 'Timi Library',
    authMode: 'friends',
    requestsEnabled: true,
    externalSearchEnabled: true,
    sendToKindleEnabled: true,
    koboSyncEnabled: false,
    opdsEnabled: true,
    webPushPublicKey: 'BEl62iUYgUivxIkv69yViEuiBIa',
  };
  const friends = resolveUiSurfaceCapabilities({ ...friendsCaps, companionEnabled: true });
  assert.equal(friends.connectionMode, 'friends-server');
  assert.equal(friends.showSignIn, true);
  assert.equal(friends.showFriendsAdmin, true);
  assert.equal(friends.showRequests, true);
  assert.equal(friends.showExternalSearch, true);
  assert.equal(friends.showSendToKindle, true);
  assert.equal(friends.showKoboSync, false);
  assert.equal(friends.showPushNotifications, true);
  assert.equal(resolveUiSurfaceCapabilities({ ...friendsCaps, discoverEnabled: true }).showDiscover, true);
  assert.equal(resolveUiSurfaceCapabilities({ ...friendsCaps, acquireEnabled: true }).showAcquire, true);
  assert.equal(friends.showCompanion, true);
  assert.equal(resolveUiSurfaceCapabilities(friendsCaps).showCompanion, false);
});

test('validatePublicationManifest accepts valid manifest and rejects each malformed field individually', () => {
  const valid = makeValidManifest();
  assert.deepEqual(validatePublicationManifest(valid), { valid: true, errors: [] });

  const expectInvalid = (mutate: (m: PublicationManifest) => void, fragment: string) => {
    const m = makeValidManifest();
    mutate(m);
    const res = validatePublicationManifest(m);
    assert.equal(res.valid, false, `expected invalid for ${fragment}`);
    assert.ok(
      res.errors.some((e) => e.includes(fragment)),
      `expected error matching "${fragment}", got ${JSON.stringify(res.errors)}`,
    );
  };

  expectInvalid((m) => { m.editionId = '  '; }, 'editionId');
  expectInvalid((m) => { m.workId = '  '; }, 'workId');
  expectInvalid((m) => { m.contentHash = 'not-a-hash'; }, 'contentHash');
  expectInvalid((m) => { m.contentHash = '0123456789abcde'; }, 'contentHash');
  expectInvalid((m) => { m.contentHash = '!0123456789abcdef'; }, 'contentHash');
  expectInvalid((m) => { m.contentHash = '0123456789abcdef!'; }, 'contentHash');
  expectInvalid((m) => { m.manifestRevision = 0; }, 'manifestRevision');
  expectInvalid((m) => { m.manifestRevision = 1.5; }, 'manifestRevision');
  expectInvalid((m) => { m.title = '  '; }, 'title');
  expectInvalid((m) => { m.chapters = []; }, 'at least one chapter');
  expectInvalid((m) => { m.chapters[0]!.id = '  '; }, 'chapter.id must be non-empty');
  expectInvalid((m) => {
    m.chapters.push({ id: 'ch-1', title: 'Dup', ordinal: 2, pages: [] });
  }, 'duplicate chapter.id');
  expectInvalid((m) => { m.chapters[0]!.ordinal = Number.NaN; }, 'ordinal must be monotonic');
  expectInvalid((m) => {
    m.chapters.push({ id: 'ch-2', title: 'Backwards', ordinal: 0, pages: [] });
  }, 'ordinal must be monotonic');

  // Same ordinal is monotonic (allowed)
  const sameOrdinal = makeValidManifest();
  sameOrdinal.chapters.push({ id: 'ch-2', title: 'Same ordinal', ordinal: 1, pages: [] });
  assert.equal(validatePublicationManifest(sameOrdinal).valid, true);

  // Page index & dimensions
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.index = 1; }, 'index mismatch');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.width = 0; }, 'positive width and height');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.width = Number.POSITIVE_INFINITY; }, 'positive width and height');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.height = 0; }, 'positive width and height');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.height = Number.POSITIVE_INFINITY; }, 'positive width and height');

  // NormRect exact boundaries (cropRect)
  const exactUnitRect = makeValidManifest();
  exactUnitRect.chapters[0]!.pages[0]!.cropRect = { x: 0, y: 0, w: 1.0001, h: 1.0001 };
  delete exactUnitRect.chapters[0]!.pages[0]!.panels;
  delete exactUnitRect.chapters[0]!.pages[0]!.orderConfidence;
  assert.equal(validatePublicationManifest(exactUnitRect).valid, true);

  expectInvalid((m) => { m.chapters[0]!.pages[0]!.cropRect = { x: -0.01, y: 0, w: 0.5, h: 0.5 }; }, 'invalid cropRect');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.cropRect = { x: 0, y: -0.01, w: 0.5, h: 0.5 }; }, 'invalid cropRect');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.cropRect = { x: 0, y: 0, w: 0, h: 0.5 }; }, 'invalid cropRect');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.cropRect = { x: 0, y: 0, w: 0.5, h: 0 }; }, 'invalid cropRect');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.cropRect = { x: 0.6, y: 0, w: 0.5, h: 0.5 }; }, 'invalid cropRect');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.cropRect = { x: 0, y: 0.6, w: 0.5, h: 0.5 }; }, 'invalid cropRect');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.cropRect = { x: Number.NaN, y: 0, w: 0.5, h: 0.5 }; }, 'invalid cropRect');

  // Panel id, rect, confidence, readingOrder
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.panels![0]!.id = '  '; }, 'empty or duplicate panel id');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.panels![1]!.id = 'p1'; }, 'empty or duplicate panel id');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.panels![0]!.rect = { x: 0, y: 0, w: 0, h: 0.5 }; }, 'has invalid rect');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.panels![0]!.confidence = -0.01; }, 'confidence must be in [0, 1]');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.panels![0]!.confidence = 1.01; }, 'confidence must be in [0, 1]');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.readingOrder = ['p1', 'missing']; }, 'unknown panel missing');

  // Boundary confidence 0 and 1 are valid
  const unitBounds = makeValidManifest();
  unitBounds.chapters[0]!.pages[0]!.panels![0]!.confidence = 0;
  unitBounds.chapters[0]!.pages[0]!.panels![1]!.confidence = 1;
  unitBounds.chapters[0]!.pages[0]!.orderConfidence = 0;
  delete unitBounds.chapters[0]!.pages[0]!.readingOrder;
  assert.equal(validatePublicationManifest(unitBounds).valid, true);
  unitBounds.chapters[0]!.pages[0]!.orderConfidence = 1;
  assert.equal(validatePublicationManifest(unitBounds).valid, true);

  expectInvalid((m) => { m.chapters[0]!.pages[0]!.orderConfidence = -0.01; }, 'orderConfidence');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.orderConfidence = 1.01; }, 'orderConfidence');

  // Webtoon segments
  const validSegments = makeValidManifest();
  validSegments.chapters[0]!.pages[0]!.segments = [{ id: 's0', y: 0, height: 4096 }];
  assert.equal(validatePublicationManifest(validSegments).valid, true);

  expectInvalid((m) => { m.chapters[0]!.pages[0]!.segments = [{ id: '  ', y: 0, height: 100 }]; }, 'invalid webtoon segment');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.segments = [{ id: 's0', y: -1, height: 100 }]; }, 'invalid webtoon segment');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.segments = [{ id: 's0', y: Number.POSITIVE_INFINITY, height: 100 }]; }, 'invalid webtoon segment');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.segments = [{ id: 's0', y: 0, height: 0 }]; }, 'invalid webtoon segment');
  expectInvalid((m) => { m.chapters[0]!.pages[0]!.segments = [{ id: 's0', y: 0, height: Number.POSITIVE_INFINITY }]; }, 'invalid webtoon segment');
});
