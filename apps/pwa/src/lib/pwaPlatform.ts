/**
 * Companion PWA platform helpers: themes, persistent storage, iOS 17/18 WebAuthn PRF
 * capability probe & Face ID calls, and QR image decoding (`M5b`).
 */

import {
  classifyWebAuthnPrfError,
  type CompanionCapabilityReportV2,
  type LocalDevicePrfRecord,
  probeCompanionCapabilitiesV2,
  randomBytes,
  resolveWebAuthnRpId,
  toArrayBuffer,
  utf8ToBytes,
} from '../../../../packages/core/src/index';

export type PwaThemeId = 'stone' | 'spruce' | 'editorial';

const THEME_STORAGE_KEY = 'hl_pwa_theme';

export function loadPwaTheme(): PwaThemeId {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'spruce' || raw === 'editorial' || raw === 'stone') return raw;
  } catch {
    // ignore
  }
  return 'stone';
}

export function savePwaTheme(theme: PwaThemeId): PwaThemeId {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // ignore
  }
  return theme;
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) return false;
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function checkPersistentStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persisted) return false;
  try {
    return await navigator.storage.persisted();
  } catch {
    return false;
  }
}

export async function detectCompanionCapabilities(): Promise<CompanionCapabilityReportV2> {
  const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const hasPublicKeyCredential =
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    Boolean(navigator.credentials);

  let platformAuthenticatorAvailable = false;
  if (
    hasPublicKeyCredential &&
    typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function'
  ) {
    try {
      platformAuthenticatorAvailable =
        await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch {
      platformAuthenticatorAvailable = false;
    }
  }

  let hasWebCryptoX25519 = false;
  if (typeof crypto !== 'undefined' && crypto.subtle?.generateKey) {
    try {
      await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
      hasWebCryptoX25519 = true;
    } catch {
      hasWebCryptoX25519 = false;
    }
  }

  return probeCompanionCapabilitiesV2({
    userAgent,
    hasWebCryptoX25519,
    hasPublicKeyCredential,
    platformAuthenticatorAvailable,
  });
}

function bytesToB64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

function b64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const b64 = input.replaceAll('-', '+').replaceAll('_', '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64ToBytesLocal(input: string): Uint8Array<ArrayBuffer> {
  const bin = atob(input);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bufToBytes(source: BufferSource): Uint8Array<ArrayBuffer> {
  if (source instanceof ArrayBuffer) return toArrayBuffer(new Uint8Array(source));
  return toArrayBuffer(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
}

export async function enrollCompanionPrf(householdId: string): Promise<{
  rpId: string;
  credentialIdB64Url: string;
  prfOutput: Uint8Array<ArrayBuffer>;
}> {
  const rpId = resolveWebAuthnRpId(window.location.hostname);
  const prfSalt = randomBytes(32);

  try {
    const cred = (await navigator.credentials.create({
      publicKey: {
        rp: { id: rpId, name: 'HealthLedger Companion' },
        user: {
          id: utf8ToBytes(householdId.toLowerCase()),
          name: 'companion@local',
          displayName: 'HealthLedger Companion',
        },
        challenge: randomBytes(32),
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'preferred',
          userVerification: 'required',
        },
        extensions: { prf: { eval: { first: prfSalt } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;

    if (!cred) throw new Error('Face ID enrollment was cancelled.');
    const credentialIdB64Url = bytesToB64Url(new Uint8Array(cred.rawId));
    const ext = cred.getClientExtensionResults() as {
      prf?: { enabled?: boolean; results?: { first?: BufferSource } };
    };
    const first = ext.prf?.results?.first;
    if (first && first.byteLength > 0) {
      return { rpId, credentialIdB64Url, prfOutput: bufToBytes(first) };
    }
    if (ext.prf?.enabled) {
      const assertion = (await navigator.credentials.get({
        publicKey: {
          rpId,
          challenge: randomBytes(32),
          allowCredentials: [{ type: 'public-key', id: b64UrlToBytes(credentialIdB64Url) }],
          userVerification: 'required',
          extensions: { prf: { eval: { first: prfSalt } } } as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential | null;
      const aExt = assertion?.getClientExtensionResults() as
        | { prf?: { results?: { first?: BufferSource } } }
        | undefined;
      const second = aExt?.prf?.results?.first;
      if (second && second.byteLength > 0) {
        return { rpId, credentialIdB64Url, prfOutput: bufToBytes(second) };
      }
    }
    const err = new Error('Authenticator does not support WebAuthn PRF');
    err.name = 'PrfUnsupportedError';
    throw err;
  } catch (err) {
    throw new Error(classifyWebAuthnPrfError(err).userMessage);
  }
}

export async function assertCompanionPrf(record: LocalDevicePrfRecord): Promise<{
  rpId: string;
  prfOutput: Uint8Array<ArrayBuffer>;
}> {
  const rpId = resolveWebAuthnRpId(window.location.hostname);
  const prfSalt = b64ToBytesLocal(record.prfSaltB64);
  try {
    const assertion = (await navigator.credentials.get({
      publicKey: {
        rpId,
        challenge: randomBytes(32),
        allowCredentials: [{ type: 'public-key', id: b64UrlToBytes(record.credentialIdB64Url) }],
        userVerification: 'required',
        extensions: { prf: { eval: { first: prfSalt } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;
    if (!assertion) throw new Error('Face ID prompt was cancelled.');
    const ext = assertion.getClientExtensionResults() as {
      prf?: { results?: { first?: BufferSource } };
    };
    const first = ext.prf?.results?.first;
    if (!first || first.byteLength === 0) {
      const err = new Error('Authenticator did not return PRF output');
      err.name = 'PrfUnsupportedError';
      throw err;
    }
    return { rpId, prfOutput: bufToBytes(first) };
  } catch (err) {
    throw new Error(classifyWebAuthnPrfError(err).userMessage);
  }
}

export async function tryDecodeQrFromImage(file: File): Promise<string | null> {
  const BarcodeDetectorCtor = (
    window as unknown as {
      BarcodeDetector?: new (opts: { formats: string[] }) => {
        detect(source: ImageBitmap): Promise<Array<{ rawValue: string }>>;
      };
    }
  ).BarcodeDetector;
  if (!BarcodeDetectorCtor) return null;
  const bitmap = await createImageBitmap(file);
  try {
    const detector = new BarcodeDetectorCtor({ formats: ['qr_code'] });
    const hits = await detector.detect(bitmap);
    return hits[0]?.rawValue ?? null;
  } finally {
    bitmap.close();
  }
}

export function formatCents(cents: number): string {
  const dollars = (cents || 0) / 100;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(dollars);
}
