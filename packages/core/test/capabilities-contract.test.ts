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
  assert.equal(solo.showSignIn, false);
  assert.equal(solo.showFriendsAdmin, false);
  assert.equal(solo.showKoboSync, true);
  assert.equal(solo.showOpds, true);
  assert.equal(solo.showPushNotifications, false);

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
  const friends = resolveUiSurfaceCapabilities(friendsCaps);
  assert.equal(friends.connectionMode, 'friends-server');
  assert.equal(friends.showSignIn, true);
  assert.equal(friends.showFriendsAdmin, true);
  assert.equal(friends.showRequests, true);
  assert.equal(friends.showExternalSearch, true);
  assert.equal(friends.showSendToKindle, true);
  assert.equal(friends.showKoboSync, false);
  assert.equal(friends.showPushNotifications, true);
});

test('validatePublicationManifest accepts valid manifest and rejects malformed structures', () => {
  const valid = makeValidManifest();
  assert.deepEqual(validatePublicationManifest(valid), { valid: true, errors: [] });

  const broken: PublicationManifest = {
    editionId: ' ',
    workId: '',
    contentHash: 'not-a-hash',
    manifestRevision: 0,
    title: '',
    format: 'webtoon',
    defaultDirection: 'ltr',
    chapters: [
      {
        id: 'ch-1',
        title: 'Ch 1',
        ordinal: 2,
        pages: [
          {
            index: 1,
            width: 0,
            height: -10,
            isGreyscale: false,
            isSpread: false,
            cropRect: { x: 0.6, y: 0, w: 0.5, h: 1 },
            panels: [
              { id: 'p1', rect: { x: -0.1, y: 0, w: 0.5, h: 0.5 }, confidence: 1.5 },
              { id: 'p1', rect: { x: 0, y: 0, w: 0, h: 0.5 }, confidence: -0.1 },
            ],
            readingOrder: ['p1', 'missing-panel'],
            orderConfidence: 2,
            segments: [{ id: '', y: -1, height: 0 }],
          },
        ],
      },
      {
        id: 'ch-1',
        title: 'Duplicate + out of order',
        ordinal: 1,
        pages: [],
      },
    ],
  };

  const result = validatePublicationManifest(broken);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes('editionId')));
  assert.ok(result.errors.some((e) => e.includes('workId')));
  assert.ok(result.errors.some((e) => e.includes('contentHash')));
  assert.ok(result.errors.some((e) => e.includes('manifestRevision')));
  assert.ok(result.errors.some((e) => e.includes('title')));
  assert.ok(result.errors.some((e) => e.includes('duplicate chapter.id')));
  assert.ok(result.errors.some((e) => e.includes('ordinal must be monotonic')));
  assert.ok(result.errors.some((e) => e.includes('index mismatch')));
  assert.ok(result.errors.some((e) => e.includes('positive width and height')));
  assert.ok(result.errors.some((e) => e.includes('invalid cropRect')));
  assert.ok(result.errors.some((e) => e.includes('duplicate panel id')));
  assert.ok(result.errors.some((e) => e.includes('unknown panel missing-panel')));
  assert.ok(result.errors.some((e) => e.includes('orderConfidence')));
  assert.ok(result.errors.some((e) => e.includes('invalid webtoon segment')));

  const emptyChapters = validatePublicationManifest({ ...makeValidManifest(), chapters: [] });
  assert.equal(emptyChapters.valid, false);
  assert.ok(emptyChapters.errors.some((e) => e.includes('at least one chapter')));

  const validSegments = makeValidManifest();
  const firstPage = validSegments.chapters[0]?.pages[0];
  assert.ok(firstPage);
  firstPage.segments = [{ id: 's0', y: 0, height: 4096 }];
  assert.equal(validatePublicationManifest(validSegments).valid, true);

  const nonFiniteAndEmptyChapter = makeValidManifest();
  nonFiniteAndEmptyChapter.chapters[0]!.id = '  ';
  nonFiniteAndEmptyChapter.chapters[0]!.pages[0]!.cropRect = { x: Number.NaN, y: 0, w: 0.5, h: 0.5 };
  nonFiniteAndEmptyChapter.chapters[0]!.pages[0]!.panels = [
    { id: 'p-valid', rect: { x: 0, y: 0, w: 0.5, h: 0.5 }, confidence: 0.5 },
  ];
  delete nonFiniteAndEmptyChapter.chapters[0]!.pages[0]!.readingOrder;
  const edgeRes = validatePublicationManifest(nonFiniteAndEmptyChapter);
  assert.equal(edgeRes.valid, false);
  assert.ok(edgeRes.errors.some((e) => e.includes('chapter.id must be non-empty')));
  assert.ok(edgeRes.errors.some((e) => e.includes('invalid cropRect')));
});
