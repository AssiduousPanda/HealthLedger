import { describe, expect, it } from 'vitest';
import {
  classifyWebAuthnPrfError,
  randomBytes,
  resolveWebAuthnRpId,
  unwrapHmkWithPrfOutput,
  wrapHmkWithPrfOutput,
} from '../index';

describe('Local-only WebAuthn PRF HMK wrapping', () => {
  it('resolves valid hostnames and rejects IP literals', () => {
    expect(resolveWebAuthnRpId('localhost')).toBe('localhost');
    expect(resolveWebAuthnRpId('tauri.localhost')).toBe('tauri.localhost');
    expect(resolveWebAuthnRpId('MY-VAULT.vercel.app')).toBe('my-vault.vercel.app');
    expect(() => resolveWebAuthnRpId('127.0.0.1')).toThrow(/IP literal/);
    expect(() => resolveWebAuthnRpId('::1')).toThrow(/IP literal/);
  });

  it('wraps and unwraps HMK cleanly and rejects wrong rpId, householdId, or PRF output', async () => {
    const hh = '11111111-2222-4333-8444-555555555555';
    const hmk = randomBytes(32);
    const prfOutput = randomBytes(32);

    const rec = await wrapHmkWithPrfOutput({
      householdId: hh,
      rpId: 'tauri.localhost',
      credentialIdB64Url: 'cred-demo-id',
      prfOutput,
      hmk,
    });

    const unwrapped = await unwrapHmkWithPrfOutput({
      record: rec,
      expectedHouseholdId: hh,
      expectedRpId: 'tauri.localhost',
      prfOutput,
    });
    expect(unwrapped).toEqual(hmk);

    await expect(
      unwrapHmkWithPrfOutput({
        record: rec,
        expectedHouseholdId: hh,
        expectedRpId: 'localhost',
        prfOutput,
      }),
    ).rejects.toThrow(/rpId mismatch/);

    await expect(
      unwrapHmkWithPrfOutput({
        record: rec,
        expectedHouseholdId: '99999999-2222-4333-8444-555555555555',
        expectedRpId: 'tauri.localhost',
        prfOutput,
      }),
    ).rejects.toThrow(/household_id mismatch/);

    await expect(
      unwrapHmkWithPrfOutput({
        record: rec,
        expectedHouseholdId: hh,
        expectedRpId: 'tauri.localhost',
        prfOutput: randomBytes(32),
      }),
    ).rejects.toThrow();
  });

  it('classifies Windows Hello / WebView2 failures into clear passphrase fallbacks', () => {
    const u = new Error('does not support the WebAuthn PRF extension');
    u.name = 'PrfUnsupportedError';
    expect(classifyWebAuthnPrfError(u).kind).toBe('unsupported');

    const c = new Error('The operation was cancelled');
    c.name = 'NotAllowedError';
    expect(classifyWebAuthnPrfError(c).kind).toBe('cancelled');

    const s = new Error('Invalid rpId');
    s.name = 'SecurityError';
    expect(classifyWebAuthnPrfError(s).kind).toBe('invalid_origin');

    const i = new Error('No credential found');
    i.name = 'InvalidStateError';
    expect(classifyWebAuthnPrfError(i).kind).toBe('no_credential');
  });
});
