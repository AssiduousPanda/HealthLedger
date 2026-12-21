import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluatePassphraseCadence,
  getDefaultLockPolicy,
} from '@/lib/vault/lockPolicy';

const require = createRequire(import.meta.url);
const vaultSessionStore = require('../../../desktop/vaultSessionStore.cjs') as {
  saveTrustedSession: (
    dir: string,
    safeStorage: unknown,
    payload: {
      userId: string;
      householdId: string;
      dekBase64: string;
      lastPassphraseUnlockAt: number;
    },
  ) => { ok: boolean; error?: string; lastPassphraseUnlockAt?: number };
  getTrustedSessionMeta: (
    dir: string,
    safeStorage: unknown,
  ) => {
    hasSession: boolean;
    userId: string | null;
    householdId: string | null;
    lastPassphraseUnlockAt: number | null;
  };
  loadTrustedSessionDek: (
    dir: string,
    safeStorage: unknown,
    expected: { userId: string; householdId: string },
  ) => {
    ok: boolean;
    dekBase64?: string;
    lastPassphraseUnlockAt?: number | null;
    error?: string;
  };
  clearTrustedSession: (dir: string) => { ok: boolean; error?: string };
};

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Vault Lock Policy & 7-day Passphrase Cadence', () => {
  it('provides relaxed defaults for desktop trusted PCs and 1-hour defaults for web', () => {
    const desk = getDefaultLockPolicy(true);
    expect(desk.autoLockMinutes).toBe(0);
    expect(desk.trustedDeviceEnabled).toBe(true);
    expect(desk.passphraseCadenceDays).toBe(7);
    expect(desk.requireWindowsHelloOnUnlock).toBe(true);
    expect(desk.lockOnOsSleepOrLock).toBe(true);

    const web = getDefaultLockPolicy(false);
    expect(web.autoLockMinutes).toBe(60);
    expect(web.trustedDeviceEnabled).toBe(false);
    expect(web.passphraseCadenceDays).toBe(7);
  });

  it('evaluates 7-day master passphrase cadence cleanly', () => {
    const t0 = 1_700_000_000_000;
    const msPerDay = 86_400_000;

    // Missing timestamp -> passphrase required
    expect(evaluatePassphraseCadence(null, 7, t0).passphraseRequired).toBe(true);

    // 0-day cadence (always require) -> passphrase required
    expect(evaluatePassphraseCadence(t0, 0, t0 + 1000).passphraseRequired).toBe(true);

    // Immediately after passphrase unlock -> 7 days remaining, no passphrase required
    const fresh = evaluatePassphraseCadence(t0, 7, t0 + 1000);
    expect(fresh.passphraseRequired).toBe(false);
    expect(fresh.daysRemaining).toBe(7);

    // 6.5 days later -> still within window (1 day remaining)
    const daySixHalf = evaluatePassphraseCadence(t0, 7, t0 + 6.5 * msPerDay);
    expect(daySixHalf.passphraseRequired).toBe(false);
    expect(daySixHalf.daysRemaining).toBe(1);

    // 7+ days later -> expired, passphrase required
    const expired = evaluatePassphraseCadence(t0, 7, t0 + 7 * msPerDay + 1000);
    expect(expired.passphraseRequired).toBe(true);
    expect(expired.daysRemaining).toBe(0);
  });
});

describe('Electron DPAPI Trusted Session Store', () => {
  const mockSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`MOCK_DPAPI:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const str = buf.toString('utf8');
      if (!str.startsWith('MOCK_DPAPI:')) throw new Error('Invalid ciphertext');
      return str.slice('MOCK_DPAPI:'.length);
    },
  };

  it('refuses to save a trusted DEK if OS safeStorage encryption is unavailable', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-vault-store-'));
    tempDirs.push(tmp);

    const insecureSafeStorage = {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.from('nope'),
      decryptString: () => 'nope',
    };

    const res = vaultSessionStore.saveTrustedSession(tmp, insecureSafeStorage, {
      userId: 'user-1',
      householdId: 'hh-1',
      dekBase64: 'c2VjcmV0',
      lastPassphraseUnlockAt: 1700000000000,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('OS encryption unavailable');
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('roundtrips encrypted DEK via safeStorage, blocks mismatched accounts, and clears cleanly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-vault-store-'));
    tempDirs.push(tmp);

    const saveRes = vaultSessionStore.saveTrustedSession(tmp, mockSafeStorage, {
      userId: 'user-1',
      householdId: 'hh-1',
      dekBase64: 'AQIDBAUGBwgJCgsMDQ4PEA==',
      lastPassphraseUnlockAt: 1700000000000,
    });
    expect(saveRes.ok).toBe(true);

    const meta = vaultSessionStore.getTrustedSessionMeta(tmp, mockSafeStorage);
    expect(meta).toEqual({
      hasSession: true,
      userId: 'user-1',
      householdId: 'hh-1',
      lastPassphraseUnlockAt: 1700000000000,
    });
    expect(Object.prototype.hasOwnProperty.call(meta, 'dekBase64')).toBe(false);

    const wrongUser = vaultSessionStore.loadTrustedSessionDek(tmp, mockSafeStorage, {
      userId: 'user-2',
      householdId: 'hh-1',
    });
    expect(wrongUser.ok).toBe(false);

    const loaded = vaultSessionStore.loadTrustedSessionDek(tmp, mockSafeStorage, {
      userId: 'user-1',
      householdId: 'hh-1',
    });
    expect(loaded.ok).toBe(true);
    expect(loaded.dekBase64).toBe('AQIDBAUGBwgJCgsMDQ4PEA==');

    const cleared = vaultSessionStore.clearTrustedSession(tmp);
    expect(cleared.ok).toBe(true);
    expect(vaultSessionStore.getTrustedSessionMeta(tmp, mockSafeStorage).hasSession).toBe(
      false,
    );
  });
});
