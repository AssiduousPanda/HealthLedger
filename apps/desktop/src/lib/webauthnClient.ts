/**
 * Local-only WebAuthn PRF (`hmac-secret`) client helpers for Windows Hello (`M3a`).
 * Only stores `LocalDevicePrfRecord` locally; `HMK` wrapping stays inside the Worker.
 */

import {
  classifyWebAuthnPrfError,
  type LocalDevicePrfRecord,
  randomBytes,
  resolveWebAuthnRpId,
  toArrayBuffer,
  utf8ToBytes,
} from '../../../../packages/core/src/index';

const PRF_STORAGE_PREFIX = 'hlv2_local_prf_';

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const b64 = input.replaceAll('-', '+').replaceAll('_', '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function base64ToBytesLocal(input: string): Uint8Array<ArrayBuffer> {
  const bin = atob(input);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bufferSourceToBytes(source: BufferSource): Uint8Array<ArrayBuffer> {
  if (source instanceof ArrayBuffer) return toArrayBuffer(new Uint8Array(source));
  return toArrayBuffer(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
}

export function isWebAuthnPrfSupportedRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials)
  );
}

export function loadLocalPrfRecord(householdId: string): LocalDevicePrfRecord | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(`${PRF_STORAGE_PREFIX}${householdId.toLowerCase()}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalDevicePrfRecord;
    if (parsed.format !== 'HLV2-LOCAL-PRF' || parsed.version !== 2) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveLocalPrfRecord(record: LocalDevicePrfRecord): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(
    `${PRF_STORAGE_PREFIX}${record.householdId.toLowerCase()}`,
    JSON.stringify(record),
  );
}

export function removeLocalPrfRecord(householdId: string): void {
  if (typeof window === 'undefined') return;
  window.localStorage.removeItem(`${PRF_STORAGE_PREFIX}${householdId.toLowerCase()}`);
}

export async function assertWindowsHelloPrf(record: LocalDevicePrfRecord): Promise<{
  rpId: string;
  prfOutput: Uint8Array<ArrayBuffer>;
}> {
  if (!isWebAuthnPrfSupportedRuntime()) {
    throw new Error('This device authenticator does not support WebAuthn PRF. Use your Master Passphrase.');
  }
  const rpId = resolveWebAuthnRpId(window.location.hostname);
  const prfSalt = base64ToBytesLocal(record.prfSaltB64);

  try {
    const assertion = (await navigator.credentials.get({
      publicKey: {
        rpId,
        challenge: randomBytes(32),
        allowCredentials: [
          {
            type: 'public-key',
            id: base64UrlToBytes(record.credentialIdB64Url),
          },
        ],
        userVerification: 'required',
        extensions: {
          prf: {
            eval: { first: prfSalt },
          },
        } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;

    if (!assertion) throw new Error('Biometric prompt was cancelled.');
    const ext = assertion.getClientExtensionResults() as {
      prf?: { results?: { first?: BufferSource } };
    };
    const first = ext.prf?.results?.first;
    if (!first || first.byteLength === 0) {
      const err = new Error('Authenticator did not return PRF output');
      err.name = 'PrfUnsupportedError';
      throw err;
    }
    return { rpId, prfOutput: bufferSourceToBytes(first) };
  } catch (err) {
    throw new Error(classifyWebAuthnPrfError(err).userMessage);
  }
}

export async function enrollWindowsHelloPrf(
  householdId: string,
  displayName: string,
): Promise<{
  rpId: string;
  credentialIdB64Url: string;
  prfOutput: Uint8Array<ArrayBuffer>;
  prfSalt: Uint8Array<ArrayBuffer>;
}> {
  if (!isWebAuthnPrfSupportedRuntime()) {
    throw new Error('This device authenticator does not support WebAuthn PRF. Use your Master Passphrase.');
  }
  const rpId = resolveWebAuthnRpId(window.location.hostname);
  const prfSalt = randomBytes(32);

  try {
    const cred = (await navigator.credentials.create({
      publicKey: {
        rp: { id: rpId, name: 'HealthLedger Vault' },
        user: {
          id: utf8ToBytes(householdId.toLowerCase()),
          name: displayName || 'household@local',
          displayName: displayName || 'HealthLedger Household',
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
        extensions: {
          prf: {
            eval: { first: prfSalt },
          },
        } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;

    if (!cred) throw new Error('Passkey enrollment was cancelled.');
    const credentialIdB64Url = bytesToBase64Url(new Uint8Array(cred.rawId));
    const ext = cred.getClientExtensionResults() as {
      prf?: { enabled?: boolean; results?: { first?: BufferSource } };
    };
    const directFirst = ext.prf?.results?.first;
    if (directFirst && directFirst.byteLength > 0) {
      return {
        rpId,
        credentialIdB64Url,
        prfOutput: bufferSourceToBytes(directFirst),
        prfSalt,
      };
    }
    if (ext.prf?.enabled) {
      const assertion = (await navigator.credentials.get({
        publicKey: {
          rpId,
          challenge: randomBytes(32),
          allowCredentials: [{ type: 'public-key', id: base64UrlToBytes(credentialIdB64Url) }],
          userVerification: 'required',
          extensions: { prf: { eval: { first: prfSalt } } } as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential | null;
      const assertExt = assertion?.getClientExtensionResults() as
        | { prf?: { results?: { first?: BufferSource } } }
        | undefined;
      const secondFirst = assertExt?.prf?.results?.first;
      if (secondFirst && secondFirst.byteLength > 0) {
        return {
          rpId,
          credentialIdB64Url,
          prfOutput: bufferSourceToBytes(secondFirst),
          prfSalt,
        };
      }
    }
    const err = new Error('Authenticator does not support WebAuthn PRF');
    err.name = 'PrfUnsupportedError';
    throw err;
  } catch (err) {
    throw new Error(classifyWebAuthnPrfError(err).userMessage);
  }
}
