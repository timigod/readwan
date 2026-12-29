import { startDecoder } from '../../../packages/reader-visual/worker/start.ts';
import { pageResponse, onRefused } from './archive';
startDecoder({ load: pageResponse, onRefused });
