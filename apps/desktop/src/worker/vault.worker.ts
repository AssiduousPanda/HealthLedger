/// <reference lib="webworker" />
/**
 * Dedicated Web Worker hosting HealthLedger Vault v2 (`VaultEngine` + `sqlite-wasm`).
 * Secret keys (`HMK`, `VaultSubkeys`) and decrypted SQLite live strictly inside this Worker.
 */

import { attachVaultWorkerRuntime, type MessageEndpoint } from '../../../../packages/core/src/index';
import { createWasmSqliteDriverFactory } from '../../../../packages/core/src/wasm';

const endpoint: MessageEndpoint = {
  postMessage: (msg) => self.postMessage(msg),
  addEventListener: (type, listener) =>
    self.addEventListener(type, listener as unknown as EventListener),
  removeEventListener: (type, listener) =>
    self.removeEventListener(type, listener as unknown as EventListener),
};

attachVaultWorkerRuntime({
  endpoint,
  getSqliteFactory: createWasmSqliteDriverFactory,
});
