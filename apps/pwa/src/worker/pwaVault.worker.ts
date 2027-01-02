/**
 * Dedicated Web Worker hosting the strictly read-only Companion SQLite engine & keys (`M5b`).
 */

import { attachPwaWorkerRuntime } from '../../../../packages/core/src/index';
import { createWasmSqliteDriverFactory } from '../../../../packages/core/src/wasm';
import { IndexedDbCompanionStoreV2 } from '../lib/idbCompanionStore';

let cachedFactory: ReturnType<typeof createWasmSqliteDriverFactory> | null = null;
const store = new IndexedDbCompanionStoreV2();

attachPwaWorkerRuntime({
  endpoint: {
    postMessage: (msg) => self.postMessage(msg),
    addEventListener: (type, listener) =>
      self.addEventListener(type, listener as unknown as EventListener),
    removeEventListener: (type, listener) =>
      self.removeEventListener(type, listener as unknown as EventListener),
  },
  store,
  getSqliteFactory: () => {
    if (!cachedFactory) cachedFactory = createWasmSqliteDriverFactory();
    return cachedFactory;
  },
});
