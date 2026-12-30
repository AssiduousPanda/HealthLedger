/**
 * Local-only WebAuthn PRF (`hmac-secret`) HMK wrap helpers for Windows Hello (WebView2)
 * and iOS 18+ Face ID PWA. Never stored inside synced keyring.json.
 */

import { base64ToBytes, bytesToBase64, randomBytes, utf8ToBytes, zeroizeBytes } from './bytes';
import { hkdfSha256, openHlv2Standard, sealHlv2Standard } from './hlv2';

export interface LocalDevicePrfRecord {
  format: 'HLV2-LOCAL-PRF';
  version: 2;
  householdId: string;
  rpId: string;
  credentialIdB64Url: string;
  wrapId: string;
  prfSaltB64: string;
  envelopeB64: string;
  createdAt: string;
}

export type WebAuthnPrfFailureKind =
  | 'unsupported'
  | 'cancelled'
  | 'invalid_origin'
  | 'no_credential'
  | 'unknown';

const IP_LITERAL_REGEX = /^\d{1,3}(\.\d{1,3}){3}$/;

export function resolveWebAuthnRpId(hostname: string): string {
  const clean = hostname.trim().toLowerCase();
  if (!clean) throw new Error('WebAuthn hostname is required');
  if (clean === '127.0.0.1' || clean === '::1' || clean === '[::1]' || IP_LITERAL_REGEX.test(clean)) {
    throw new Error(
      `WebAuthn PRF does not accept IP literal "${clean}". Use localhost or tauri.localhost.`,
    );
  }
  return clean;
}

export async function derivePrfKekBytes(
  prfOutput: Uint8Array,
  prfSalt: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (prfOutput.byteLength < 16) {
    throw new Error('WebAuthn PRF output must be at least 16 bytes');
  }
  if (prfSalt.byteLength < 16) {
    throw new Error('WebAuthn PRF salt must be at least 16 bytes');
  }
  return hkdfSha256(prfOutput, prfSalt, utf8ToBytes('hl-v2:prf-kek'), 32);
}

export async function wrapHmkWithPrfOutput(params: {
  householdId: string;
  rpId: string;
  credentialIdB64Url: string;
  prfOutput: Uint8Array;
  hmk: Uint8Array;
  prfSalt?: Uint8Array;
  wrapId?: string;
  createdAt?: string;
}): Promise<LocalDevicePrfRecord> {
  if (params.hmk.byteLength !== 32) throw new Error('HMK must be 32 bytes');
  const rpId = resolveWebAuthnRpId(params.rpId);
  const prfSalt = params.prfSalt ? new Uint8Array(params.prfSalt) : randomBytes(32);
  const wrapId = params.wrapId ?? crypto.randomUUID();
  const kek = await derivePrfKekBytes(params.prfOutput, prfSalt);
  try {
    const sealed = await sealHlv2Standard({
      key: kek,
      kind: 5,
      householdId: params.householdId,
      objectId: wrapId,
      plaintext: params.hmk,
    });
    return {
      format: 'HLV2-LOCAL-PRF',
      version: 2,
      householdId: params.householdId.toLowerCase(),
      rpId,
      credentialIdB64Url: params.credentialIdB64Url,
      wrapId,
      prfSaltB64: bytesToBase64(prfSalt),
      envelopeB64: bytesToBase64(sealed.envelope),
      createdAt: params.createdAt ?? new Date().toISOString(),
    };
  } finally {
    zeroizeBytes(kek);
  }
}

export async function unwrapHmkWithPrfOutput(params: {
  record: LocalDevicePrfRecord;
  expectedHouseholdId: string;
  expectedRpId: string;
  prfOutput: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  if (params.record.format !== 'HLV2-LOCAL-PRF' || params.record.version !== 2) {
    throw new Error('Unsupported LocalDevicePrfRecord format');
  }
  const expectedRpId = resolveWebAuthnRpId(params.expectedRpId);
  if (params.record.rpId !== expectedRpId) {
    throw new Error(`PRF rpId mismatch: got ${params.record.rpId}, expected ${expectedRpId}`);
  }
  if (params.record.householdId !== params.expectedHouseholdId.toLowerCase()) {
    throw new Error('PRF household_id mismatch');
  }
  const prfSalt = base64ToBytes(params.record.prfSaltB64);
  const kek = await derivePrfKekBytes(params.prfOutput, prfSalt);
  try {
    const opened = await openHlv2Standard({
      key: kek,
      envelope: base64ToBytes(params.record.envelopeB64),
      expectedKind: 5,
      expectedHouseholdId: params.expectedHouseholdId,
      expectedObjectId: params.record.wrapId,
    });
    return opened.plaintext;
  } finally {
    zeroizeBytes(kek);
  }
}

export function classifyWebAuthnPrfError(err: unknown): {
  kind: WebAuthnPrfFailureKind;
  userMessage: string;
} {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  if (/PrfUnsupported/i.test(name) || /not support.*PRF/i.test(msg)) {
    return {
      kind: 'unsupported',
      userMessage: 'This device authenticator does not support WebAuthn PRF. Use your Master Passphrase.',
    };
  }
  if (name === 'SecurityError' || /rpId|relying party|IP literal/i.test(msg)) {
    return {
      kind: 'invalid_origin',
      userMessage: 'Biometric unlock requires a valid hostname origin (localhost or tauri.localhost).',
    };
  }
  if (name === 'NotAllowedError' || /cancel|timed out|abort/i.test(msg)) {
    return {
      kind: 'cancelled',
      userMessage: 'Biometric prompt was cancelled or unavailable (e.g. RDP session). Use your Master Passphrase.',
    };
  }
  if (name === 'InvalidStateError' || /no.*credential|not found/i.test(msg)) {
    return {
      kind: 'no_credential',
      userMessage: 'No local biometric passkey found (e.g. after PIN reset). Re-enroll after passphrase unlock.',
    };
  }
  return {
    kind: 'unknown',
    userMessage: 'Biometric unlock failed. Unlock with your Master Passphrase instead.',
  };
}
