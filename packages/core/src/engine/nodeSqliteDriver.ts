/**
 * Node.js `node:sqlite` (`DatabaseSync`) driver implementation for tests, migrators,
 * and server-free local tooling (`M1`). Never imported from browser/Worker entrypoints.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { toArrayBuffer } from '../crypto/bytes';
import type { SqlValue } from '../recovery/offlineVault';
import type { SqliteDriver } from './sqliteDriver';

export class NodeSqliteDriver implements SqliteDriver {
  private readonly db: DatabaseSync;
  private readonly tempDir: string | null;
  private _inTransaction = false;

  constructor(initialBytes?: Uint8Array) {
    if (initialBytes && initialBytes.byteLength > 0) {
      this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-db-'));
      const dbPath = path.join(this.tempDir, 'ledger.sqlite');
      fs.writeFileSync(dbPath, initialBytes);
      this.db = new DatabaseSync(dbPath);
    } else {
      this.tempDir = null;
      this.db = new DatabaseSync(':memory:');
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
    this.db.prepare(sql).run(...params);
  }

  queryOne<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    sql: string,
    params: SqlValue[] = [],
  ): T | undefined {
    const row = this.db.prepare(sql).get(...params) as Record<string, SqlValue> | undefined;
    return row ? ({ ...row } as T) : undefined;
  }

  queryAll<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    sql: string,
    params: SqlValue[] = [],
  ): T[] {
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, SqlValue>>;
    return rows.map((r) => ({ ...r }) as T);
  }

  serialize(): Uint8Array<ArrayBuffer> {
    const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-snap-'));
    const snapPath = path.join(snapDir, 'snapshot.sqlite');
    try {
      const escaped = snapPath.replaceAll('\\', '/').replaceAll("'", "''");
      this.db.exec(`VACUUM INTO '${escaped}'`);
      return toArrayBuffer(fs.readFileSync(snapPath));
    } finally {
      fs.rmSync(snapDir, { recursive: true, force: true });
    }
  }

  close(): void {
    this.db.close();
    if (this.tempDir) {
      fs.rmSync(this.tempDir, { recursive: true, force: true });
    }
  }
}
