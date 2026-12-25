import {
  base64UrlToBytes,
  bytesToBase64Url,
  toBufferSource,
  utf8ToBytes,
} from './encoding';

export class PrfUnsupportedError extends Error {
  constructor(
    message = 'This browser or authenticator does not support the WebAuthn PRF extension. Use your Master Passphrase to unlock the vault.',
  ) {
    super(message);
    this.name = 'PrfUnsupportedError';
  }
}

function bufferSourceToBytes(source: BufferSource): Uint8Array<ArrayBuffer> {
  if (source instanceof ArrayBuffer) {
    return toBufferSource(new Uint8Array(source));
  }
  return toBufferSource(
    new Uint8Array(source.buffer, source.byteOffset, source.byteLength),
  );
}

export function isWebAuthnAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials)
  );
}

export function suggestDeviceName(): string {
  if (typeof navigator === 'undefined') {
    return 'This device';
  }
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return 'iPhone (Face ID)';
  if (/iPad/i.test(ua)) return 'iPad (Touch/Face ID)';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac (Touch ID)';
  if (/Windows/i.test(ua)) return 'Windows (Edge / Hello)';
  if (/Android/i.test(ua)) return 'Android (Biometrics)';
  return 'This device';
}

export function aadForPrfDekWrap(userId: string, credentialId: string): string {
  return `dek-wrap:prf:${userId}:${credentialId}`;
}

export async function derivePrfKek(
  prfOutput: Uint8Array,
  prfSalt: Uint8Array,
): Promise<CryptoKey> {
  if (prfOutput.byteLength < 16) {
    throw new Error('WebAuthn PRF output must be at least 16 bytes');
  }
  const baseKey = await crypto.subtle.importKey(
    'raw',
    toBufferSource(prfOutput),
    'HKDF',
    false,
    ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toBufferSource(prfSalt),
      info: utf8ToBytes('healthledger-prf-kek-v1'),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function randomChallenge(byteLength = 32): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(byteLength));
  crypto.getRandomValues(buf);
  return buf;
}

export async function getPrfAssertion(options: {
  credentialId: string;
  rpId: string;
  prfSaltBytes: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  if (!isWebAuthnAvailable()) {
    throw new PrfUnsupportedError('WebAuthn is not available in this browser.');
  }

  const extensions: AuthenticationExtensionsClientInputs = {
    prf: {
      eval: {
        first: toBufferSource(options.prfSaltBytes),
      },
    },
  };

  const assertion = (await navigator.credentials.get({
    publicKey: {
      rpId: options.rpId,
      challenge: randomChallenge(),
      allowCredentials: [
        {
          type: 'public-key',
          id: base64UrlToBytes(options.credentialId),
        },
      ],
      userVerification: 'required',
      extensions,
    },
  })) as PublicKeyCredential | null;

  if (!assertion) {
    throw new Error('Passkey authentication was cancelled.');
  }

  const extResults = assertion.getClientExtensionResults();
  const firstResult = extResults.prf?.results?.first;
  if (!firstResult || firstResult.byteLength === 0) {
    throw new PrfUnsupportedError();
  }

  return bufferSourceToBytes(firstResult);
}

export type BeginPrfPasskeyCreationResult =
  | {
      status: 'complete';
      credentialId: string;
      prfOutput: Uint8Array<ArrayBuffer>;
    }
  | {
      status: 'needs_assertion';
      credentialId: string;
    };

/**
 * Phase 1 of WebAuthn PRF enrollment: calls `navigator.credentials.create()`
 * immediately so iOS Safari / iOS PWA never expires the user tap gesture.
 *
 * - On Chrome/Edge/macOS that evaluate `prf.eval.first` during `create()`,
 *   returns `{ status: 'complete', credentialId, prfOutput }`.
 * - On iOS 18+ WebKit (Safari & Home Screen PWA), `create()` returns
 *   `prf.enabled === true` without `results.first`; returns
 *   `{ status: 'needs_assertion', credentialId }` so the UI can prompt a
 *   fresh user tap before calling `getPrfAssertion()`.
 */
export async function beginPrfPasskeyCreation(options: {
  userId: string;
  userEmail: string;
  rpId: string;
  prfSaltBytes: Uint8Array;
}): Promise<BeginPrfPasskeyCreationResult> {
  if (!isWebAuthnAvailable()) {
    throw new PrfUnsupportedError('WebAuthn is not available in this browser.');
  }

  const extensions: AuthenticationExtensionsClientInputs = {
    prf: {
      eval: {
        first: toBufferSource(options.prfSaltBytes),
      },
    },
  };

  const credential = (await navigator.credentials.create({
    publicKey: {
      rp: {
        id: options.rpId,
        name: 'HealthLedger Vault',
      },
      user: {
        id: utf8ToBytes(options.userId),
        name: options.userEmail,
        displayName: options.userEmail,
      },
      challenge: randomChallenge(),
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        residentKey: 'preferred',
        userVerification: 'required',
      },
      extensions,
    },
  })) as PublicKeyCredential | null;

  if (!credential) {
    throw new Error('Passkey creation was cancelled.');
  }

  const credentialId = bytesToBase64Url(new Uint8Array(credential.rawId));
  const extResults = credential.getClientExtensionResults();
  const directFirst = extResults.prf?.results?.first;

  if (directFirst && directFirst.byteLength > 0) {
    return {
      status: 'complete',
      credentialId,
      prfOutput: bufferSourceToBytes(directFirst),
    };
  }

  if (extResults.prf?.enabled === true) {
    return {
      status: 'needs_assertion',
      credentialId,
    };
  }

  throw new PrfUnsupportedError();
}

export async function createPrfPasskeyCredential(options: {
  userId: string;
  userEmail: string;
  rpId: string;
  prfSaltBytes: Uint8Array;
}): Promise<{ credentialId: string; prfOutput: Uint8Array<ArrayBuffer> }> {
  const firstStep = await beginPrfPasskeyCreation(options);
  if (firstStep.status === 'complete') {
    return {
      credentialId: firstStep.credentialId,
      prfOutput: firstStep.prfOutput,
    };
  }

  const prfOutput = await getPrfAssertion({
    credentialId: firstStep.credentialId,
    rpId: options.rpId,
    prfSaltBytes: options.prfSaltBytes,
  });
  return { credentialId: firstStep.credentialId, prfOutput };
}
