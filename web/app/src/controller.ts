import { startRenderer } from '../../../packages/reader-literary/epub-renderer.ts';
import { observeChapter } from './illustration';
import { noteGone, noteFrom, showNote, withoutWayBack } from './footnote';
import { kept, bytesOf } from './bytes';
import { addressesChanged, resourceURL, chapterFor } from './chapter';
import * as styles from './book-theme';

startRenderer({
  observeChapter,
  noteGone,
  noteFrom,
  showNote,
  withoutWayBack,
  noteMargin: 6,
  styles,
  io: {
    makeBlob: kept,
    readBytes: bytesOf,
    addressesChanged,
    makeURL: resourceURL,
    resolveChapter: chapterFor,
  },
});
