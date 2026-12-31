/**
 * Browser / Web Worker entrypoint for `@sqlite.org/sqlite-wasm` (`M3a`).
 * Separate from `index.ts` so Node scripts without WASM bundling never load it eagerly.
 */

export * from './engine/wasmSqliteDriver';
