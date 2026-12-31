/**
 * Official `@sqlite.org/sqlite-wasm` driver implementing `SqliteDriver` (`M3a`).
 * Runs identically in WebView2 Web Workers, iPhone Safari/PWA Workers, and Node tests.
 */

import sqlite3InitModule, { type Database, type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { toArrayBuffer } from '../crypto/bytes';
import type { SqlValue } from '../recovery/offlineVault';
import type { SqliteDriver, SqliteDriverFactory } from './sqliteDriver';

let sqlite3Promise: Promise<Sqlite3Static> | null = null;

export function loadSqlite3WasmModule(): Promise<Sqlite3Static> {
  if (!sqlite3Promise) {
    sqlite3Promise = sqlite3InitModule();
  }
  return sqlite3Promise;
}

function normalizeBindParam(val: SqlValue | undefined): string | number | bigint | Uint8Array | null {
  if (val === undefined || val === null) return null;
  if (val instanceof Uint8Array) return toArrayBuffer(val);
  return val;
}

function cloneRow<T extends Record<string, SqlValue>>(row: Record<string, unknown>): T {
  const out: Record<string, SqlValue> = {};
  for (const [key, val] of Object.entries(row)) {
    if (val instanceof Uint8Array) {
      out[key] = toArrayBuffer(val);
    } else if (
      val === null ||
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'bigint'
    ) {
      out[key] = val;
    } else {
      out[key] = val === undefined ? null : String(val);
    }
  }
  return out as T;
}

export class WasmSqliteDriver implements SqliteDriver {
  private readonly sqlite3: Sqlite3Static;
  private readonly db: Database;
  private _inTransaction = false;
  private closed = false;

  constructor(sqlite3: Sqlite3Static, initialBytes?: Uint8Array) {
    this.sqlite3 = sqlite3;
    this.db = new sqlite3.oo1.DB(':memory:');

    if (initialBytes && initialBytes.byteLength > 0) {
      // Allocate via sqlite3_malloc so SQLITE_DESERIALIZE_FREEONCLOSE | RESIZEABLE
      // matches SQLite's own sqlite3_free / sqlite3_realloc64 allocator.
      const byteLen = initialBytes.byteLength;
      const ptr = sqlite3.capi.sqlite3_malloc(byteLen);
      if (!ptr) {
        this.db.close();
        throw new Error(`sqlite3_malloc failed allocating ${byteLen} bytes`);
      }
      sqlite3.wasm.heap8u().set(initialBytes, ptr);
      const rc = sqlite3.capi.sqlite3_deserialize(
        this.db.pointer!,
        'main',
        ptr,
        byteLen,
        byteLen,
        sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE,
      );
      if (rc !== sqlite3.capi.SQLITE_OK) {
        sqlite3.capi.sqlite3_free(ptr);
        this.db.close();
        throw new Error(`sqlite3_deserialize failed with rc=${rc}`);
      }
    }

    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  get inTransaction(): boolean {
    return this._inTransaction;
  }

  exec(sql: string): void {
    const trimmed = sql.trim().toUpperCase();
    if (trimmed === 'BEGIN' || trimmed === 'BEGIN TRANSACTION' || trimmed === 'BEGIN IMMEDIATE') {
      this._inTransaction = true;
    } else if (trimmed === 'COMMIT' || trimmed === 'ROLLBACK' || trimmed === 'END') {
      this._inTransaction = false;
    }
    this.db.exec(sql);
  }

  run(sql: string, params: SqlValue[] = []): void {
    this.db.exec({
      sql,
      bind: params.map(normalizeBindParam),
    });
  }

  queryOne<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    sql: string,
    params: SqlValue[] = [],
  ): T | undefined {
    const rows = this.queryAll<T>(sql, params);
    return rows.length > 0 ? rows[0] : undefined;
  }

  queryAll<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    sql: string,
    params: SqlValue[] = [],
  ): T[] {
    const result = this.db.exec({
      sql,
      bind: params.map(normalizeBindParam),
      rowMode: 'object',
      returnValue: 'resultRows',
    }) as Array<Record<string, unknown>>;
    return result.map((row) => cloneRow<T>(row));
  }

  serialize(): Uint8Array<ArrayBuffer> {
    const exported = this.sqlite3.capi.sqlite3_js_db_export(this.db.pointer!, 'main');
    return toArrayBuffer(exported);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export async function createWasmSqliteDriverFactory(): Promise<SqliteDriverFactory> {
  const sqlite3 = await loadSqlite3WasmModule();
  return (initialBytes?: Uint8Array) => new WasmSqliteDriver(sqlite3, initialBytes);
}
