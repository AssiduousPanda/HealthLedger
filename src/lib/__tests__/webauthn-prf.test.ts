import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  generateRandomDekBytes,
  unwrapDekRaw,
  wrapDek,
} from '@/lib/crypto/aes';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  toBufferSource,
  utf8ToBytes,
} from '@/lib/crypto/encoding';
import {
  PrfUnsupportedError,
  aadForPrfDekWrap,
  beginPrfPasskeyCreation,
  createPrfPasskeyCredential,
  derivePrfKek,
  getPrfAssertion,
} from '@/lib/crypto/webauthnPrf';

function installMockWebAuthn(handlers: {
  create?: (opts: CredentialCreationOptions) => Promise<Credential | null>;
  get?: (opts: CredentialRequestOptions) => Promise<Credential | null>;
}) {
  vi.stubGlobal('window', {
    PublicKeyCredential: function PublicKeyCredential() {},
  });
  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
    credentials: {
      create: handlers.create ?? vi.fn(),
      get: handlers.get ?? vi.fn(),
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Base64URL & WebAuthn PRF KEK Wrapping', () => {
  it('round-trips Base64URL encoding and decoding without padding', () => {
    const sample = utf8ToBytes('credential-id-bytes-with-special+chars/==');
    const encoded = bytesToBase64Url(sample);
    expect(encoded).not.toContain('+');
    expect(encoded).not.toContain('/');
    expect(encoded).not.toContain('=');
    expect(Buffer.from(base64UrlToBytes(encoded))).toEqual(Buffer.from(sample));
  });

  it('derives a PRF KEK via HKDF-SHA256 and binds wrapped DEK to user_id and credential_id', async () => {
    const rawDek = generateRandomDekBytes();
    const prfOutput = new Uint8Array(32).fill(7);
    const prfSalt = new Uint8Array(32).fill(9);
    const userId = 'user-123';
    const credId = 'cred-abc';

    const prfKek = await derivePrfKek(prfOutput, prfSalt);
    const wrapped = await wrapDek(
      prfKek,
      rawDek,
      aadForPrfDekWrap(userId, credId),
    );

    const unwrapped = await unwrapDekRaw(
      prfKek,
      wrapped,
      aadForPrfDekWrap(userId, credId),
    );
    expect(Buffer.from(unwrapped)).toEqual(Buffer.from(rawDek));

    // Different credential_id AAD must fail
    await expect(
      unwrapDekRaw(prfKek, wrapped, aadForPrfDekWrap(userId, 'cred-other')),
    ).rejects.toThrow();

    // Different PRF salt must fail
    const wrongSaltKek = await derivePrfKek(prfOutput, new Uint8Array(32).fill(1));
    await expect(
      unwrapDekRaw(wrongSaltKek, wrapped, aadForPrfDekWrap(userId, credId)),
    ).rejects.toThrow();
  });
});

describe('WebAuthn PRF Registration & Assertion Flows', () => {
  it('returns direct PRF output when create() immediately evaluates prf.results.first', async () => {
    const rawId = toBufferSource(utf8ToBytes('raw-cred-1'));
    const prfBytes = toBufferSource(new Uint8Array(32).fill(42));

    installMockWebAuthn({
      create: async () =>
        ({
          rawId: rawId.buffer,
          getClientExtensionResults: () => ({
            prf: {
              enabled: true,
              results: { first: prfBytes.buffer },
            },
          }),
        }) as unknown as PublicKeyCredential,
    });

    const result = await createPrfPasskeyCredential({
      userId: 'u-1',
      userEmail: 'alex@example.com',
      rpId: 'vault.example.com',
      prfSaltBytes: new Uint8Array(32).fill(3),
    });

    expect(result.credentialId).toBe(bytesToBase64Url(rawId));
    expect(Buffer.from(result.prfOutput)).toEqual(Buffer.from(prfBytes));
  });

  it('returns needs_assertion from beginPrfPasskeyCreation on iOS WebKit when create() enables PRF without results', async () => {
    const rawId = toBufferSource(utf8ToBytes('ios-cred-1'));
    const getSpy = vi.fn();

    installMockWebAuthn({
      create: async () =>
        ({
          rawId: rawId.buffer,
          getClientExtensionResults: () => ({
            prf: { enabled: true },
          }),
        }) as unknown as PublicKeyCredential,
      get: getSpy,
    });

    const step1 = await beginPrfPasskeyCreation({
      userId: 'u-ios',
      userEmail: 'alex@example.com',
      rpId: 'vault.example.com',
      prfSaltBytes: new Uint8Array(32).fill(5),
    });

    expect(step1.status).toBe('needs_assertion');
    expect(step1.credentialId).toBe(bytesToBase64Url(rawId));
    // Must NOT chain navigator.credentials.get() inside step 1 (preserves iOS user gesture)
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('falls back to a follow-up get() assertion when create() returns prf.enabled=true without results', async () => {
    const rawId = toBufferSource(utf8ToBytes('raw-cred-2'));
    const prfBytes = toBufferSource(new Uint8Array(32).fill(88));
    const getSpy = vi.fn(async () =>
      ({
        getClientExtensionResults: () => ({
          prf: {
            results: { first: prfBytes.buffer },
          },
        }),
      }) as unknown as PublicKeyCredential,
    );

    installMockWebAuthn({
      create: async () =>
        ({
          rawId: rawId.buffer,
          getClientExtensionResults: () => ({
            prf: { enabled: true },
          }),
        }) as unknown as PublicKeyCredential,
      get: getSpy,
    });

    const result = await createPrfPasskeyCredential({
      userId: 'u-1',
      userEmail: 'alex@example.com',
      rpId: 'vault.example.com',
      prfSaltBytes: new Uint8Array(32).fill(4),
    });

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(Buffer.from(result.prfOutput)).toEqual(Buffer.from(prfBytes));
  });

  it('throws PrfUnsupportedError when authenticator does not support PRF extension', async () => {
    const rawId = toBufferSource(utf8ToBytes('raw-cred-3'));

    installMockWebAuthn({
      create: async () =>
        ({
          rawId: rawId.buffer,
          getClientExtensionResults: () => ({
            prf: { enabled: false },
          }),
        }) as unknown as PublicKeyCredential,
      get: async () =>
        ({
          getClientExtensionResults: () => ({}),
        }) as unknown as PublicKeyCredential,
    });

    await expect(
      createPrfPasskeyCredential({
        userId: 'u-1',
        userEmail: 'alex@example.com',
        rpId: 'vault.example.com',
        prfSaltBytes: new Uint8Array(32).fill(5),
      }),
    ).rejects.toBeInstanceOf(PrfUnsupportedError);

    await expect(
      getPrfAssertion({
        credentialId: bytesToBase64Url(rawId),
        rpId: 'vault.example.com',
        prfSaltBytes: new Uint8Array(32).fill(5),
      }),
    ).rejects.toBeInstanceOf(PrfUnsupportedError);
  });
});
