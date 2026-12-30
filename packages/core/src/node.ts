/**
 * Node.js-only adapters for HealthLedger Vault v2 (`node:sqlite`, `node:fs`).
 * Never import this entrypoint from browser, WebView2, or Web Worker bundles.
 */

export * from './engine/nodeSqliteDriver';
export * from './storage/nodeVaultFs';
