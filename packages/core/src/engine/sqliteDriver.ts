/**
 * Portable SQLite driver interface decoupling packages/core from Node vs. sqlite-wasm (`M1`).
 */

import type { SqlValue } from '../recovery/offlineVault';

export interface SqliteDriver {
  exec(sql: string): void;
  run(sql: string, params?: SqlValue[]): void;
  queryOne<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    sql: string,
    params?: SqlValue[],
  ): T | undefined;
  queryAll<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    sql: string,
    params?: SqlValue[],
  ): T[];
  serialize(): Uint8Array<ArrayBuffer>;
  close(): void;
  readonly inTransaction: boolean;
}

export type SqliteDriverFactory = (initialBytes?: Uint8Array) => SqliteDriver;
