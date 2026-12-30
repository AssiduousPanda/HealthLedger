import { describe, expect, it, vi } from 'vitest';
import { TauriExternalTrustStore, type TauriInvokeFn, TauriVaultStorageAdapter } from '../tauriVaultFs';

describe('Tauri v2 IPC storage & trust-store adapters', () => {
  it('marshals atomic read/write/move/list/delete commands and rejects path traversal', async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const mockInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === 'vault_read_file') return [1, 2, 3];
      if (cmd === 'vault_list_files') return ['keys/keyring.json'];
      if (cmd === 'trust_read_file') return null;
      return undefined;
    }) as unknown as TauriInvokeFn;

    const vault = new TauriVaultStorageAdapter('C:\\Vault', mockInvoke);
    await vault.writeFileAtomic('commands/pc1/cmd-1.enc', new Uint8Array([9, 8]));
    const read = await vault.readFile('commands/pc1/cmd-1.enc');
    expect(read).toEqual(new Uint8Array([1, 2, 3]));
    await vault.moveFile('a/b.enc', 'quarantine/a/b.enc');
    expect(await vault.listFiles('keys')).toEqual(['keys/keyring.json']);
    await vault.deleteFile('a/b.enc');

    await expect(vault.readFile('../secret.txt')).rejects.toThrow(/Path traversal/);
    await expect(vault.writeFileAtomic('C:\\Windows\\bad', new Uint8Array([1]))).rejects.toThrow(/Absolute vault path/);

    const trust = new TauriExternalTrustStore(mockInvoke);
    expect(await trust.readTrustState('HH-1')).toBeNull();
    await trust.writeTrustState({
      format: 'HLV2-TRUST-STATE',
      version: 2,
      householdId: 'hh-1',
      highestSeenSeq: 5,
      highestSeenCommandHash: 'abc',
      minKeyringVersion: 1,
      updatedAt: '2026-04-01T00:00:00Z',
    });
    await trust.clearForkIntent('hh-1');

    expect(calls.some((c) => c.cmd === 'vault_write_file_atomic')).toBe(true);
    expect(calls.some((c) => c.cmd === 'trust_write_file_atomic')).toBe(true);
    expect(calls.some((c) => c.cmd === 'trust_delete_file')).toBe(true);
  });
});
