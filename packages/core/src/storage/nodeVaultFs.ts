/**
 * Node.js atomic filesystem adapters for VaultDirectory and external trust_state.json (`M1`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { toArrayBuffer } from '../crypto/bytes';
import {
  type ExternalTrustStateV2,
  type ExternalTrustStore,
  type ForkResolutionIntentV2,
  normalizeVaultRelPath,
  type VaultStorageAdapter,
} from './vaultFs';

function resolveInside(rootDir: string, relPath: string): string {
  const norm = normalizeVaultRelPath(relPath);
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(absRoot, norm);
  if (absTarget !== absRoot && !absTarget.startsWith(`${absRoot}${path.sep}`)) {
    throw new Error(`Resolved path escaped root directory: ${relPath}`);
  }
  return absTarget;
}

function writeAtomicSync(absTarget: string, bytes: Uint8Array): void {
  fs.mkdirSync(path.dirname(absTarget), { recursive: true });
  const tmpPath = `${absTarget}.tmp-${crypto.randomUUID()}`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, absTarget);
}

export class NodeFsVaultStorageAdapter implements VaultStorageAdapter {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    fs.mkdirSync(rootDir, { recursive: true });
  }

  async readFile(relPath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const abs = resolveInside(this.rootDir, relPath);
    if (!fs.existsSync(abs)) return null;
    return toArrayBuffer(fs.readFileSync(abs));
  }

  async writeFileAtomic(relPath: string, bytes: Uint8Array): Promise<void> {
    writeAtomicSync(resolveInside(this.rootDir, relPath), bytes);
  }

  async moveFile(fromRelPath: string, toRelPath: string): Promise<void> {
    const src = resolveInside(this.rootDir, fromRelPath);
    if (!fs.existsSync(src)) return;
    const dst = resolveInside(this.rootDir, toRelPath);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
  }

  async deleteFile(relPath: string): Promise<void> {
    const abs = resolveInside(this.rootDir, relPath);
    if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
  }

  async listFiles(prefix = ''): Promise<string[]> {
    const baseAbs = prefix ? resolveInside(this.rootDir, prefix) : path.resolve(this.rootDir);
    if (!fs.existsSync(baseAbs)) return [];
    const results: string[] = [];
    const rootResolved = path.resolve(this.rootDir);

    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && !entry.name.includes('.tmp-')) {
          results.push(path.relative(rootResolved, full).replaceAll('\\', '/'));
        }
      }
    };

    const stat = fs.statSync(baseAbs);
    if (stat.isFile()) {
      return [path.relative(rootResolved, baseAbs).replaceAll('\\', '/')];
    }
    walk(baseAbs);
    return results.sort();
  }

  async exists(relPath: string): Promise<boolean> {
    return fs.existsSync(resolveInside(this.rootDir, relPath));
  }
}

export class NodeFsExternalTrustStore implements ExternalTrustStore {
  private readonly trustRootDir: string;

  constructor(trustRootDir: string) {
    this.trustRootDir = trustRootDir;
    fs.mkdirSync(trustRootDir, { recursive: true });
  }

  private trustPath(householdId: string): string {
    return resolveInside(this.trustRootDir, `${householdId.toLowerCase()}/trust_state.json`);
  }

  private intentPath(householdId: string): string {
    return resolveInside(this.trustRootDir, `${householdId.toLowerCase()}/fork_resolution_intent.json`);
  }

  async readTrustState(householdId: string): Promise<ExternalTrustStateV2 | null> {
    const p = this.trustPath(householdId);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8')) as ExternalTrustStateV2;
  }

  async writeTrustState(state: ExternalTrustStateV2): Promise<void> {
    writeAtomicSync(
      this.trustPath(state.householdId),
      new TextEncoder().encode(JSON.stringify(state, null, 2)),
    );
  }

  async readForkIntent(householdId: string): Promise<ForkResolutionIntentV2 | null> {
    const p = this.intentPath(householdId);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8')) as ForkResolutionIntentV2;
  }

  async writeForkIntent(intent: ForkResolutionIntentV2): Promise<void> {
    writeAtomicSync(
      this.intentPath(intent.householdId),
      new TextEncoder().encode(JSON.stringify(intent, null, 2)),
    );
  }

  async clearForkIntent(householdId: string): Promise<void> {
    const p = this.intentPath(householdId);
    if (fs.existsSync(p)) fs.rmSync(p, { force: true });
  }
}
