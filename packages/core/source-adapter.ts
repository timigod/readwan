import type { ReadingDirection, ReadingFormat } from './interaction-contract.ts';

export interface NormRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DetectedPanel {
  id: string;
  rect: NormRect;
  confidence: number;
}

export interface PageManifest {
  index: number;
  width: number;
  height: number;
  isGreyscale: boolean;
  /** A complete spread, including portrait scans flagged by the publisher. */
  isSpread: boolean;
  /** Optional split-spread partner hint computed at ingest before crop. */
  pairedWithNext?: boolean;
  /** Non-destructive white-margin crop box in normalized [0, 1] coordinates. */
  cropRect?: NormRect;
  /** Ordered Guided View panel rectangles relative to original uncropped page. */
  panels?: DetectedPanel[];
  readingOrder?: string[];
  orderConfidence?: number;
  /** Pre-sliced vertical segments for ultra-tall Webtoon strips (> 8192px). */
  segments?: Array<{ id: string; y: number; height: number }>;
}

export interface ChapterManifest {
  id: string;
  title: string;
  ordinal: number;
  pages: PageManifest[];
}

export interface PublicationManifest {
  editionId: string;
  workId: string;
  contentHash: string;
  manifestRevision: number;
  title: string;
  format: ReadingFormat;
  defaultDirection: ReadingDirection;
  chapters: ChapterManifest[];
}

export interface ServerCapabilities {
  instanceName: string;
  authMode: 'local' | 'friends';
  requestsEnabled: boolean;
  externalSearchEnabled: boolean;
  sendToKindleEnabled: boolean;
  koboSyncEnabled: boolean;
  opdsEnabled: boolean;
  webPushPublicKey: string | null;
  discoverEnabled?: boolean;
  acquireEnabled?: boolean;
  companionEnabled?: boolean;
}

export interface SourceAdapter {
  readonly kind: 'local' | 'readwan' | 'komga';
  getManifest(editionId: string): Promise<PublicationManifest>;
  fetchPageBytes(editionId: string, chapterId: string, pageIndex: number, maxWidth?: number): Promise<ArrayBuffer>;
}
