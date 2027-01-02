/// <reference lib="webworker" />
/**
 * Thin Web Worker bootstrap wrapping `attachIngestWorkerRuntime` (`M4`, `SPEC-v2.md` §7).
 */

import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { MessageEndpoint } from '../../../../packages/core/src/index';
import { attachIngestWorkerRuntime } from './ingestWorkerRuntime';

const selfEndpoint: MessageEndpoint = {
  postMessage: (msg) => self.postMessage(msg),
  addEventListener: (type, listener) =>
    self.addEventListener(type, listener as unknown as EventListener),
  removeEventListener: (type, listener) =>
    self.removeEventListener(type, listener as unknown as EventListener),
};

attachIngestWorkerRuntime(selfEndpoint, { pdfWorkerSrc: pdfWorkerUrl });
