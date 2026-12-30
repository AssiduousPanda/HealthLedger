/**
 * Tauri v2 IPC adapters implementing VaultStorageAdapter and ExternalTrustStore (`M1`).
 */

import {
  type ExternalTrustStateV2,
  type ExternalTrustStore,
  type ForkResolutionIntentV2,
  normalizeVaultRelPath,
  toArrayBuffer,
  type VaultStorageAdapter,
} from '../../../packages/core/src/index';

export type TauriInvokeFn = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

function defaultTauriInvoke(): TauriInvokeFn {
  const internals = (
    globalThis as unknown as {
      __TAURI_INTERNALS__?: { invoke?: TauriInvokeFn };
    }
  ).__TAURI_INTERNALS__;
  if (!internals?.invoke) {
    throw new Error('Tauri IPC runtime is not available in this environment');
  }
  return internals.invoke;
}

export class TauriVaultStorageAdapter implements VaultStorageAdapter {
  private readonly invoke: TauriInvokeFn;

  constructor(
    private readonly vaultRoot: string,
    invokeFn?: TauriInvokeFn,
  ) {
    this.invoke = invokeFn ?? defaultTauriInvoke();
  }

  async readFile(relPath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const norm = normalizeVaultRelPath(relPath);
    const result = await this.invoke<number[] | null>('vault_read_file', {
      vaultRoot: this.vaultRoot,
      relPath: norm,
    });
    return result ? toArrayBuffer(new Uint8Array(result)) : null;
  }

  async writeFileAtomic(relPath: string, bytes: Uint8Array): Promise<void> {
    const norm = normalizeVaultRelPath(relPath);
    await this.invoke('vault_write_file_atomic', {
      vaultRoot: this.vaultRoot,
      relPath: norm,
      bytes: Array.from(bytes),
    });
  }

  async moveFile(fromRelPath: string, toRelPath: string): Promise<void> {
    await this.invoke('vault_move_file', {
      vaultRoot: this.vaultRoot,
      fromRelPath: normalizeVaultRelPath(fromRelPath),
      toRelPath: normalizeVaultRelPath(toRelPath),
    });
  }

  async deleteFile(relPath: string): Promise<void> {
    await this.invoke('vault_delete_file', {
      vaultRoot: this.vaultRoot,
      relPath: normalizeVaultRelPath(relPath),
    });
  }

  async listFiles(prefix = ''): Promise<string[]> {
    const normPrefix = prefix ? normalizeVaultRelPath(prefix) : undefined;
    return this.invoke<string[]>('vault_list_files', {
      vaultRoot: this.vaultRoot,
      prefix: normPrefix,
    });
  }

  async exists(relPath: string): Promise<boolean> {
    return (await this.readFile(relPath)) !== null;
  }
}

export class TauriExternalTrustStore implements ExternalTrustStore {
  private readonly invoke: TauriInvokeFn;

  constructor(invokeFn?: TauriInvokeFn) {
    this.invoke = invokeFn ?? defaultTauriInvoke();
  }

  private trustPath(householdId: string): string {
    return normalizeVaultRelPath(`${householdId.toLowerCase()}/trust_state.json`);
  }

  private intentPath(householdId: string): string {
    return normalizeVaultRelPath(`${householdId.toLowerCase()}/fork_resolution_intent.json`);
  }

  async readTrustState(householdId: string): Promise<ExternalTrustStateV2 | null> {
    const raw = await this.invoke<string | null>('trust_read_file', {
      relPath: this.trustPath(householdId),
    });
    return raw ? (JSON.parse(raw) as ExternalTrustStateV2) : null;
  }

  async writeTrustState(state: ExternalTrustStateV2): Promise<void> {
    await this.invoke('trust_write_file_atomic', {
      relPath: this.trustPath(state.householdId),
      content: JSON.stringify(state, null, 2),
    });
  }

  async readForkIntent(householdId: string): Promise<ForkResolutionIntentV2 | null> {
    const raw = await this.invoke<string | null>('trust_read_file', {
      relPath: this.intentPath(householdId),
    });
    return raw ? (JSON.parse(raw) as ForkResolutionIntentV2) : null;
  }

  async writeForkIntent(intent: ForkResolutionIntentV2): Promise<void> {
    await this.invoke('trust_write_file_atomic', {
      relPath: this.intentPath(intent.householdId),
      content: JSON.stringify(intent, null, 2),
    });
  }

  async clearForkIntent(householdId: string): Promise<void> {
    await this.invoke('trust_delete_file', {
      relPath: this.intentPath(householdId),
    });
  }
}
