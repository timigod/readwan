import type { DeviceClass, ReadingFormat, ViewMode } from './interaction-contract.ts';
import type { NormRect, PublicationManifest, ServerCapabilities } from './source-adapter.ts';

export type ReaderEngineKind =
  | 'gpu-canvas'
  | 'native-webtoon-strip'
  | 'isolated-foliate-epub'
  | 'bounded-pdf-tiles';

export type GpuBackendKind = 'webgpu' | 'webgl2' | 'canvas2d';

export type OfflineStorageStrategy = 'opfs-sync-worker' | 'idb-blobs' | 'memory-only';

export interface DeviceCapabilities {
  deviceClass: DeviceClass;
  isAppleWebKit: boolean;
  hasWebGPU: boolean;
  hasWebGL2: boolean;
  maxTextureSize: number;
  hasOPFS: boolean;
  hasWorker: boolean;
  /**
   * Verified on iOS 18.1 Mobile Safari + macOS WebKit 26.4 (Lane 5 iMac probe):
   * iOS 18.1 workers do NOT expose FileSystemFileHandle.createWritable();
   * createSyncAccessHandle() is the only verified Apple WebKit OPFS write path.
   */
  opfsSyncAccessHandle: boolean;
  hasIndexedDB: boolean;
  devicePixelRatio: number;
  prefersReducedMotion: boolean;
}

export interface MemoryBudgetPolicy {
  gpuTextureBudgetBytes: number;
  decodedBitmapBudgetBytes: number;
  maxConcurrentLargeDecodes: number;
  pdfTileSizePx: number;
  allowSettledEnhancement: boolean;
}

export interface UiSurfaceCapabilities {
  connectionMode: 'local-only' | 'solo-server' | 'friends-server';
  showLibrarySync: boolean;
  showSignIn: boolean;
  showFriendsAdmin: boolean;
  showRequests: boolean;
  showExternalSearch: boolean;
  showSendToKindle: boolean;
  showKoboSync: boolean;
  showOpds: boolean;
  showPushNotifications: boolean;
  showDiscover: boolean;
  showAcquire: boolean;
  showCompanion: boolean;
}

export interface ReaderRuntimePlan {
  engine: ReaderEngineKind;
  gpuBackend: GpuBackendKind | null;
  offlineStorage: OfflineStorageStrategy;
  memoryBudget: MemoryBudgetPolicy;
  useNativeScrollPhysics: boolean;
  requireIsolatedRendererOrigin: boolean;
}

export interface ManifestValidationResult {
  valid: boolean;
  errors: string[];
}

const MIB = 1024 * 1024;
const MIN_GPU_TEXTURE_SIZE = 2048;

export function resolveReaderEngine(format: ReadingFormat, mode: ViewMode): ReaderEngineKind {
  if (format === 'epub') {
    return 'isolated-foliate-epub';
  }
  if (format === 'pdf') {
    return 'bounded-pdf-tiles';
  }
  if (format === 'webtoon' || mode === 'scroll') {
    return 'native-webtoon-strip';
  }
  return 'gpu-canvas';
}

export function resolveGpuBackend(device: DeviceCapabilities): GpuBackendKind {
  if (device.maxTextureSize < MIN_GPU_TEXTURE_SIZE) {
    return 'canvas2d';
  }
  // WebGPU is used when genuinely available; WebGL2 is first-class for Apple WebKit/iOS 18.1
  // where navigator.gpu is absent on Safari/Playwright WebKit.
  if (device.hasWebGPU) {
    return 'webgpu';
  }
  if (device.hasWebGL2) {
    return 'webgl2';
  }
  return 'canvas2d';
}

export function resolveOfflineStorageStrategy(device: DeviceCapabilities): OfflineStorageStrategy {
  if (device.hasOPFS && device.hasWorker && device.opfsSyncAccessHandle) {
    return 'opfs-sync-worker';
  }
  if (device.hasIndexedDB) {
    return 'idb-blobs';
  }
  return 'memory-only';
}

export function resolveMemoryBudget(device: DeviceCapabilities): MemoryBudgetPolicy {
  if (device.deviceClass === 'phone') {
    return {
      gpuTextureBudgetBytes: 64 * MIB,
      decodedBitmapBudgetBytes: 32 * MIB,
      maxConcurrentLargeDecodes: 1,
      pdfTileSizePx: 1024,
      allowSettledEnhancement: !device.prefersReducedMotion && !device.isAppleWebKit,
    };
  }
  if (device.deviceClass === 'tablet') {
    return {
      gpuTextureBudgetBytes: 128 * MIB,
      decodedBitmapBudgetBytes: 64 * MIB,
      maxConcurrentLargeDecodes: 2,
      pdfTileSizePx: 1024,
      allowSettledEnhancement: !device.prefersReducedMotion,
    };
  }
  return {
    gpuTextureBudgetBytes: 256 * MIB,
    decodedBitmapBudgetBytes: 128 * MIB,
    maxConcurrentLargeDecodes: 2,
    pdfTileSizePx: 1024,
    allowSettledEnhancement: !device.prefersReducedMotion,
  };
}

export function resolveReaderRuntimePlan(
  format: ReadingFormat,
  mode: ViewMode,
  device: DeviceCapabilities,
): ReaderRuntimePlan {
  const engine = resolveReaderEngine(format, mode);
  const gpuBackend = engine === 'gpu-canvas' ? resolveGpuBackend(device) : null;
  const offlineStorage = resolveOfflineStorageStrategy(device);
  const memoryBudget = resolveMemoryBudget(device);

  return {
    engine,
    gpuBackend,
    offlineStorage,
    memoryBudget,
    useNativeScrollPhysics: engine === 'native-webtoon-strip',
    requireIsolatedRendererOrigin: engine === 'isolated-foliate-epub',
  };
}

export function resolveUiSurfaceCapabilities(
  server: ServerCapabilities | null,
): UiSurfaceCapabilities {
  if (server === null) {
    return {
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
    };
  }

  const isFriends = server.authMode === 'friends';
  return {
    connectionMode: isFriends ? 'friends-server' : 'solo-server',
    showLibrarySync: true,
    showSignIn: isFriends,
    showFriendsAdmin: isFriends,
    showRequests: server.requestsEnabled,
    showExternalSearch: server.externalSearchEnabled,
    showSendToKindle: server.sendToKindleEnabled,
    showKoboSync: server.koboSyncEnabled,
    showOpds: server.opdsEnabled,
    showPushNotifications: server.webPushPublicKey !== null && server.webPushPublicKey.trim().length > 0,
    showDiscover: Boolean(server.discoverEnabled),
    showAcquire: Boolean(server.acquireEnabled),
    showCompanion: Boolean(server.companionEnabled),
  };
}

function isValidNormRect(rect: NormRect): boolean {
  return (
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.w > 0 &&
    rect.h > 0 &&
    rect.x + rect.w <= 1.0001 &&
    rect.y + rect.h <= 1.0001
  );
}

function isUnitInterval(value: number): boolean {
  return value >= 0 && value <= 1;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function validatePublicationManifest(manifest: PublicationManifest): ManifestValidationResult {
  const errors: string[] = [];

  if (manifest.editionId.trim().length === 0) {
    errors.push('editionId must be non-empty');
  }
  if (manifest.workId.trim().length === 0) {
    errors.push('workId must be non-empty');
  }
  if (!/^[a-f0-9]{16,128}$/i.test(manifest.contentHash)) {
    errors.push('contentHash must be a valid hex digest (16-128 hex chars)');
  }
  if (!Number.isInteger(manifest.manifestRevision) || manifest.manifestRevision < 1) {
    errors.push('manifestRevision must be a positive integer');
  }
  if (manifest.title.trim().length === 0) {
    errors.push('title must be non-empty');
  }
  if (manifest.chapters.length === 0) {
    errors.push('chapters must contain at least one chapter');
  }

  const seenChapterIds = new Set<string>();
  let prevOrdinal = -Infinity;

  for (const chapter of manifest.chapters) {
    if (chapter.id.trim().length === 0) {
      errors.push('chapter.id must be non-empty');
    } else if (seenChapterIds.has(chapter.id)) {
      errors.push(`duplicate chapter.id: ${chapter.id}`);
    } else {
      seenChapterIds.add(chapter.id);
    }

    if (!Number.isFinite(chapter.ordinal) || chapter.ordinal < prevOrdinal) {
      errors.push(`chapter ${chapter.id} ordinal must be monotonic`);
    }
    prevOrdinal = chapter.ordinal;

    for (const [i, page] of chapter.pages.entries()) {
      if (page.index !== i) {
        errors.push(`chapter ${chapter.id} page ${i} index mismatch (${page.index})`);
      }
      if (!isPositiveFinite(page.width) || !isPositiveFinite(page.height)) {
        errors.push(`chapter ${chapter.id} page ${i} must have positive width and height`);
      }
      if (page.cropRect && !isValidNormRect(page.cropRect)) {
        errors.push(`chapter ${chapter.id} page ${i} has invalid cropRect`);
      }
      if (page.panels) {
        const panelIds = new Set<string>();
        for (const panel of page.panels) {
          if (panel.id.trim().length === 0 || panelIds.has(panel.id)) {
            errors.push(`chapter ${chapter.id} page ${i} has empty or duplicate panel id`);
          }
          panelIds.add(panel.id);
          if (!isValidNormRect(panel.rect)) {
            errors.push(`chapter ${chapter.id} page ${i} panel ${panel.id} has invalid rect`);
          }
          if (!isUnitInterval(panel.confidence)) {
            errors.push(`chapter ${chapter.id} page ${i} panel ${panel.id} confidence must be in [0, 1]`);
          }
        }
        if (page.readingOrder) {
          for (const orderedId of page.readingOrder) {
            if (!panelIds.has(orderedId)) {
              errors.push(`chapter ${chapter.id} page ${i} readingOrder references unknown panel ${orderedId}`);
            }
          }
        }
      }
      if (page.orderConfidence !== undefined && !isUnitInterval(page.orderConfidence)) {
        errors.push(`chapter ${chapter.id} page ${i} orderConfidence must be in [0, 1]`);
      }
      if (page.segments) {
        for (const seg of page.segments) {
          if (seg.id.trim().length === 0 || !Number.isFinite(seg.y) || seg.y < 0 || !isPositiveFinite(seg.height)) {
            errors.push(`chapter ${chapter.id} page ${i} has invalid webtoon segment`);
          }
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
