import { describe, expect, it } from 'vitest';
import {
  generateCronSecret,
  isPlaceholderOrEmpty,
  parseEnvFile,
  upsertEnvContent,
  validateEnvMap,
} from '../../../scripts/setup-lib.mjs';

describe('setup-lib', () => {
  it('detects placeholders and empty values cleanly', () => {
    expect(isPlaceholderOrEmpty('')).toBe(true);
    expect(isPlaceholderOrEmpty('   ')).toBe(true);
    expect(isPlaceholderOrEmpty(undefined)).toBe(true);
    expect(isPlaceholderOrEmpty('https://your-project-ref.supabase.co')).toBe(true);
    expect(isPlaceholderOrEmpty('sb_publishable_your-key-here')).toBe(true);
    expect(isPlaceholderOrEmpty('replace-with-a-strong-random-secret')).toBe(true);
    expect(isPlaceholderOrEmpty('sb_publishable_abc123')).toBe(false);
  });

  it('parses dotenv files ignoring comments and stripping quotes', () => {
    const raw = [
      '# Comment line',
      '',
      'NEXT_PUBLIC_SUPABASE_URL="https://demo.supabase.co"',
      "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY='sb_publishable_123'",
      'CRON_SECRET=super_secret_token_12345',
      'INVALID_LINE_WITHOUT_EQUALS',
    ].join('\n');

    const map = parseEnvFile(raw);
    expect(map.get('NEXT_PUBLIC_SUPABASE_URL')).toBe('https://demo.supabase.co');
    expect(map.get('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY')).toBe('sb_publishable_123');
    expect(map.get('CRON_SECRET')).toBe('super_secret_token_12345');
    expect(map.size).toBe(3);
  });

  it('idempotently updates existing keys and appends missing keys while preserving comments', () => {
    const initial = [
      '# Header comment',
      'NEXT_PUBLIC_SUPABASE_URL=https://old.supabase.co',
      '# Another comment',
      'UNRELATED_KEY=keep_me',
      '',
    ].join('\n');

    const updated = upsertEnvContent(initial, {
      NEXT_PUBLIC_SUPABASE_URL: 'https://new.supabase.co',
      CRON_SECRET: 'new_cron_secret_value_123',
    });

    expect(updated).toContain('# Header comment');
    expect(updated).toContain('# Another comment');
    expect(updated).toContain('UNRELATED_KEY=keep_me');
    expect(updated).toContain('NEXT_PUBLIC_SUPABASE_URL=https://new.supabase.co');
    expect(updated).toContain('CRON_SECRET=new_cron_secret_value_123');
    expect(updated).not.toContain('https://old.supabase.co');

    // Second pass with identical values should stay identical
    const secondPass = upsertEnvContent(updated, {
      NEXT_PUBLIC_SUPABASE_URL: 'https://new.supabase.co',
      CRON_SECRET: 'new_cron_secret_value_123',
    });
    expect(secondPass).toBe(updated);
  });

  it('generates URL-safe CRON secrets >= 16 characters', () => {
    const a = generateCronSecret();
    const b = generateCronSecret();
    expect(a.length).toBeGreaterThanOrEqual(32);
    expect(a).not.toBe(b);
    expect(/^[A-Za-z0-9_-]+$/.test(a)).toBe(true);
  });

  it('validates complete env config and reports missing/short/legacy fallback cases without exposing values', () => {
    const valid = new Map([
      ['NEXT_PUBLIC_SUPABASE_URL', 'https://abc.supabase.co'],
      ['NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_live_key'],
      ['CRON_SECRET', '0123456789abcdef0123'],
      ['SUPABASE_SERVICE_ROLE_KEY', 'sb_secret_live_key'],
    ]);
    const resValid = validateEnvMap(valid);
    expect(resValid.ok).toBe(true);
    expect(resValid.missing).toEqual([]);
    expect(resValid.optionalPresent).toContain('SUPABASE_SERVICE_ROLE_KEY');
    expect(JSON.stringify(resValid)).not.toContain('0123456789abcdef0123');
    expect(JSON.stringify(resValid)).not.toContain('sb_secret_live_key');

    const legacyAnon = new Map([
      ['NEXT_PUBLIC_SUPABASE_URL', 'https://abc.supabase.co'],
      ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'eyJ_legacy_anon_jwt'],
      ['CRON_SECRET', '0123456789abcdef0123'],
    ]);
    const resLegacy = validateEnvMap(legacyAnon);
    expect(resLegacy.ok).toBe(true);
    expect(resLegacy.warnings.some((w) => w.includes('NEXT_PUBLIC_SUPABASE_ANON_KEY'))).toBe(true);

    const broken = new Map([
      ['NEXT_PUBLIC_SUPABASE_URL', 'https://your-project-ref.supabase.co'],
      ['CRON_SECRET', 'too-short'],
    ]);
    const resBroken = validateEnvMap(broken);
    expect(resBroken.ok).toBe(false);
    expect(resBroken.missing).toEqual([
      'NEXT_PUBLIC_SUPABASE_URL',
      'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
      'CRON_SECRET',
    ]);
    expect(resBroken.warnings.some((w) => w.includes('16 characters'))).toBe(true);
  });
});
