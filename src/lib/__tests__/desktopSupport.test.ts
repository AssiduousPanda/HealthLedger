import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getSupabaseConfig } from '@/lib/supabase/config';
import { buildCspHeader } from '@/proxy';

const require = createRequire(import.meta.url);
const configStore = require('../../../desktop/configStore.cjs') as {
  loadConfig: (dir: string, safeStorage?: unknown) => {
    supabaseUrl: string;
    supabasePublishableKey: string;
    cronSecret: string;
    serviceRoleKey: string;
    githubUpdateToken: string;
    vercelProjectName: string;
    port: number;
  };
  saveConfig: (dir: string, incoming: Record<string, unknown>, safeStorage?: unknown) => {
    supabaseUrl: string;
    supabasePublishableKey: string;
    cronSecret: string;
    serviceRoleKey: string;
    githubUpdateToken: string;
    vercelProjectName: string;
    port: number;
  };
  hasRequiredConfig: (cfg: { supabaseUrl?: string; supabasePublishableKey?: string }) => boolean;
};

describe('desktop runtime support', () => {
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const originalKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const originalAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const originalDesktop = process.env.HEALTHLEDGER_DESKTOP;
  const originalNodeEnv = process.env.NODE_ENV;
  const tempDirs: string[] = [];

  afterEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = originalKey;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalAnon;
    process.env.HEALTHLEDGER_DESKTOP = originalDesktop;
    (process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv;
    delete (globalThis as Record<string, unknown>).__HEALTHLEDGER_CONFIG__;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to globalThis.__HEALTHLEDGER_CONFIG__ when NEXT_PUBLIC env vars are unset', () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    (globalThis as Record<string, unknown>).__HEALTHLEDGER_CONFIG__ = {
      supabaseUrl: 'https://desktop-runtime.supabase.co',
      supabasePublishableKey: 'sb_publishable_runtime_123456',
    };

    expect(getSupabaseConfig()).toEqual({
      url: 'https://desktop-runtime.supabase.co',
      publishableKey: 'sb_publishable_runtime_123456',
    });
  });

  it('omits upgrade-insecure-requests in desktop production CSP and includes it otherwise', () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    delete process.env.HEALTHLEDGER_DESKTOP;
    const prodCsp = buildCspHeader('test-nonce', 'https://demo.supabase.co');
    expect(prodCsp).toContain('upgrade-insecure-requests');

    process.env.HEALTHLEDGER_DESKTOP = '1';
    const desktopCsp = buildCspHeader('test-nonce', 'https://demo.supabase.co');
    expect(desktopCsp).not.toContain('upgrade-insecure-requests');
  });

  it('encrypts secrets with safeStorage and round-trips desktop config cleanly', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hl-desktop-cfg-'));
    tempDirs.push(dir);

    const mockSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (val: string) => Buffer.from(`wrapped:${val}`, 'utf8'),
      decryptString: (buf: Buffer) => {
        const str = buf.toString('utf8');
        return str.startsWith('wrapped:') ? str.slice(8) : '';
      },
    };

    expect(configStore.hasRequiredConfig(configStore.loadConfig(dir, mockSafeStorage))).toBe(false);

    const saved = configStore.saveConfig(
      dir,
      {
        supabaseUrl: 'https://demo.supabase.co',
        supabasePublishableKey: 'sb_publishable_1234567890',
        serviceRoleKey: 'sb_secret_abc',
        githubUpdateToken: 'github_pat_xyz',
        vercelProjectName: 'healthledger-vault',
      },
      mockSafeStorage,
    );

    expect(saved.cronSecret.length).toBeGreaterThanOrEqual(32);

    const loaded = configStore.loadConfig(dir, mockSafeStorage);
    expect(configStore.hasRequiredConfig(loaded)).toBe(true);
    expect(loaded.supabaseUrl).toBe('https://demo.supabase.co');
    expect(loaded.serviceRoleKey).toBe('sb_secret_abc');
    expect(loaded.githubUpdateToken).toBe('github_pat_xyz');
    expect(loaded.cronSecret).toBe(saved.cronSecret);
  });
});
