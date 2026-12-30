/**
 * Browser-safe VaultDirectory storage adapter, ExternalTrustStore, and in-memory implementations (`M1`).
 */

import { toArrayBuffer } from '../crypto/bytes';

export interface VaultStorageAdapter {
  readFile(relPath: string): Promise<Uint8Array<ArrayBuffer> | null>;
  writeFileAtomic(relPath: string, bytes: Uint8Array): Promise<void>;
  moveFile(fromRelPath: string, toRelPath: string): Promise<void>;
  deleteFile(relPath: string): Promise<void>;
  listFiles(prefix?: string): Promise<string[]>;
  exists(relPath: string): Promise<boolean>;
}

export interface ExternalTrustStateV2 {
  format: 'HLV2-TRUST-STATE';
  version: 2;
  householdId: string;
  highestSeenSeq: number;
  highestSeenCommandHash: string;
  minKeyringVersion: number;
  updatedAt: string;
}

export type ForkResolutionPhase =
  | 'intent_written'
  | 'files_quarantined'
  | 'sqlite_rebuilt'
  | 'resolution_appended';

export interface ForkResolutionIntentV2 {
  format: 'HLV2-FORK-INTENT';
  version: 2;
  householdId: string;
  mode: 'cloud_wins' | 'local_branch';
  forkAncestorSeq: number;
  winningLatestSeq: number;
  winningLatestCommandHash: string;
  quarantineFolder: string;
  quarantinePaths: string[];
  resolutionCommandId: string;
  phase: ForkResolutionPhase;
  startedAt: string;
}

export interface ExternalTrustStore {
  readTrustState(householdId: string): Promise<ExternalTrustStateV2 | null>;
  writeTrustState(state: ExternalTrustStateV2): Promise<void>;
  readForkIntent(householdId: string): Promise<ForkResolutionIntentV2 | null>;
  writeForkIntent(intent: ForkResolutionIntentV2): Promise<void>;
  clearForkIntent(householdId: string): Promise<void>;
}

const DRIVE_OR_UNC = /^[a-zA-Z]:|^\\\\|^\/\//;

export function normalizeVaultRelPath(raw: string): string {
  const clean = raw.replaceAll('\\', '/').trim();
  if (!clean) throw new Error('Vault path cannot be empty');
  if (clean.startsWith('/') || DRIVE_OR_UNC.test(clean)) {
    throw new Error(`Absolute vault path rejected: ${raw}`);
  }
  const parts = clean.split('/');
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') throw new Error(`Path traversal rejected: ${raw}`);
    if (part.includes('\0')) throw new Error(`NUL byte rejected in path: ${raw}`);
    normalized.push(part);
  }
  if (normalized.length === 0) throw new Error(`Vault path resolved empty: ${raw}`);
  return normalized.join('/');
}

export class MemoryVaultStorageAdapter implements VaultStorageAdapter {
  private readonly files = new Map<string, Uint8Array<ArrayBuffer>>();

  constructor(initial?: Map<string, Uint8Array>) {
    if (initial) {
      for (const [k, v] of initial.entries()) {
        this.files.set(normalizeVaultRelPath(k), toArrayBuffer(v));
      }
    }
  }

  async readFile(relPath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const found = this.files.get(normalizeVaultRelPath(relPath));
    return found ? toArrayBuffer(found) : null;
  }

  async writeFileAtomic(relPath: string, bytes: Uint8Array): Promise<void> {
    this.files.set(normalizeVaultRelPath(relPath), toArrayBuffer(bytes));
  }

  async moveFile(fromRelPath: string, toRelPath: string): Promise<void> {
    const src = normalizeVaultRelPath(fromRelPath);
    const dst = normalizeVaultRelPath(toRelPath);
    const data = this.files.get(src);
    if (!data) return; // idempotent for crash-resumed quarantine
    this.files.set(dst, data);
    this.files.delete(src);
  }

  async deleteFile(relPath: string): Promise<void> {
    this.files.delete(normalizeVaultRelPath(relPath));
  }

  async listFiles(prefix = ''): Promise<string[]> {
    const normPrefix = prefix ? normalizeVaultRelPath(prefix) : '';
    const out: string[] = [];
    for (const key of this.files.keys()) {
      if (!normPrefix || key === normPrefix || key.startsWith(`${normPrefix}/`)) {
        out.push(key);
      }
    }
    return out.sort();
  }

  async exists(relPath: string): Promise<boolean> {
    return this.files.has(normalizeVaultRelPath(relPath));
  }

  snapshot(): Map<string, Uint8Array<ArrayBuffer>> {
    const copy = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const [k, v] of this.files.entries()) {
      copy.set(k, toArrayBuffer(v));
    }
    return copy;
  }
}

export class MemoryExternalTrustStore implements ExternalTrustStore {
  private readonly trustStates = new Map<string, ExternalTrustStateV2>();
  private readonly forkIntents = new Map<string, ForkResolutionIntentV2>();

  async readTrustState(householdId: string): Promise<ExternalTrustStateV2 | null> {
    const s = this.trustStates.get(householdId.toLowerCase());
    return s ? { ...s } : null;
  }

  async writeTrustState(state: ExternalTrustStateV2): Promise<void> {
    this.trustStates.set(state.householdId.toLowerCase(), { ...state });
  }

  async readForkIntent(householdId: string): Promise<ForkResolutionIntentV2 | null> {
    const i = this.forkIntents.get(householdId.toLowerCase());
    return i ? { ...i, quarantinePaths: [...i.quarantinePaths] } : null;
  }

  async writeForkIntent(intent: ForkResolutionIntentV2): Promise<void> {
    this.forkIntents.set(intent.householdId.toLowerCase(), {
      ...intent,
      quarantinePaths: [...intent.quarantinePaths],
    });
  }

  async clearForkIntent(householdId: string): Promise<void> {
    this.forkIntents.delete(householdId.toLowerCase());
  }
}
