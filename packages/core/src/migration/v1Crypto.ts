/**
 * Read-only v1 (v0.1.24) cryptographic decryption helpers for M2 migration.
 * Byte-for-byte compatible with src/lib/crypto/{aes,kdf,hmac,rsa}.ts without importing src/.
 */

import { argon2id } from 'hash-wasm';
import {
  base64ToBytes,
  bytesToHex,
  bytesToUtf8,
  toArrayBuffer,
  utf8ToBytes,
  zeroizeBytes,
} from '../crypto/bytes';
import type { V1UnlockCredential, V1UserSecurityProfileRow } from './v1Types';

const V1_IV_LEN = 12;

export function v1AadForColumn(table: string, column: string, rowId: string): string {
  return `${table}:${column}:${rowId}`;
}

export function v1AadForBlob(documentId: string): string {
  return `phi-vault:${documentId}`;
}

export function v1AadForDekWrap(purpose: 'passphrase' | 'recovery' | 'prf', userId: string): string {
  return `dek-wrap:${purpose}:${userId}`;
}

export function v1AadForInboxBlob(inboxId: string): string {
  return `pending-inbox:${inboxId}`;
}

export function v1AadForInboxMetadata(inboxId: string): string {
  return `pending-inbox-meta:${inboxId}`;
}

function parseV1RecoveryKey(formatted: string): Uint8Array<ArrayBuffer> {
  const cleaned = formatted.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (cleaned.length !== 64) {
    throw new Error('v1 recovery key must contain 64 hexadecimal characters');
  }
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function importV1AesKey(rawBytes: Uint8Array): Promise<CryptoKey> {
  if (rawBytes.byteLength !== 32) {
    throw new Error('v1 AES-256-GCM key must be exactly 32 bytes');
  }
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(rawBytes),
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
}

export async function decryptV1Bytes(
  key: CryptoKey,
  combinedBytes: Uint8Array,
  aad: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (combinedBytes.byteLength < V1_IV_LEN + 16) {
    throw new Error('v1 encrypted payload is too short');
  }
  const iv = toArrayBuffer(combinedBytes.subarray(0, V1_IV_LEN));
  const ciphertext = toArrayBuffer(combinedBytes.subarray(V1_IV_LEN));
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: utf8ToBytes(aad),
      tagLength: 128,
    },
    key,
    ciphertext,
  );
  return toArrayBuffer(new Uint8Array(plaintext));
}

export async function decryptV1String(
  key: CryptoKey,
  ciphertextB64: string,
  aad: string,
): Promise<string> {
  return bytesToUtf8(await decryptV1Bytes(key, base64ToBytes(ciphertextB64), aad));
}

export async function decryptV1NullableString(
  key: CryptoKey,
  ciphertextB64: string | null | undefined,
  aad: string,
): Promise<string> {
  if (!ciphertextB64) return '';
  return decryptV1String(key, ciphertextB64, aad);
}

export async function computeV1FileHmacHex(
  v1HmacKey: CryptoKey,
  fileBytes: Uint8Array,
): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', v1HmacKey, toArrayBuffer(fileBytes));
  return bytesToHex(new Uint8Array(sig));
}

export interface UnlockedV1Keys {
  dek: CryptoKey;
  hmacKey: CryptoKey;
}

export async function unwrapV1Dek(
  profile: V1UserSecurityProfileRow,
  credential: V1UnlockCredential,
): Promise<UnlockedV1Keys> {
  let kek: CryptoKey;
  let wrappedB64: string;
  let wrapAad: string;

  if (credential.mode === 'passphrase') {
    if (!credential.passphrase) throw new Error('v1 passphrase is required');
    if (profile.kdf_algorithm !== 'argon2id') {
      throw new Error(`Unsupported v1 KDF algorithm: ${profile.kdf_algorithm}`);
    }
    const derived = await argon2id({
      password: credential.passphrase,
      salt: base64ToBytes(profile.kdf_salt),
      parallelism: profile.kdf_parallelism,
      iterations: profile.kdf_iterations,
      memorySize: profile.kdf_memory_kib,
      hashLength: 32,
      outputType: 'binary',
    });
    const derivedBuf = toArrayBuffer(derived);
    try {
      kek = await importV1AesKey(derivedBuf);
    } finally {
      zeroizeBytes(derivedBuf);
    }
    wrappedB64 = profile.wrapped_dek_passphrase;
    wrapAad = v1AadForDekWrap('passphrase', profile.user_id);
  } else {
    if (!profile.wrapped_dek_recovery) {
      throw new Error('v1 security profile does not contain a recovery-wrapped DEK');
    }
    const recBytes = parseV1RecoveryKey(credential.recoveryKey);
    try {
      const baseKey = await crypto.subtle.importKey('raw', recBytes, 'HKDF', false, ['deriveKey']);
      kek = await crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new Uint8Array(new ArrayBuffer(32)),
          info: utf8ToBytes('healthledger-recovery-kek-v1'),
        },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt'],
      );
    } finally {
      zeroizeBytes(recBytes);
    }
    wrappedB64 = profile.wrapped_dek_recovery;
    wrapAad = v1AadForDekWrap('recovery', profile.user_id);
  }

  const rawDek = await decryptV1Bytes(kek, base64ToBytes(wrappedB64), wrapAad);
  try {
    const dek = await importV1AesKey(rawDek);
    const hmacBase = await crypto.subtle.importKey('raw', rawDek, 'HKDF', false, ['deriveKey']);
    const hmacKey = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(new ArrayBuffer(32)),
        info: utf8ToBytes('healthledger-hmac-v1'),
      },
      hmacBase,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign'],
    );
    return { dek, hmacKey };
  } finally {
    zeroizeBytes(rawDek);
  }
}

export async function decryptV1PendingInboxPayload(params: {
  privateKeyPkcs8Base64: string;
  inboxId: string;
  wrappedAesKeyBase64: string;
  encryptedFileBytes: Uint8Array;
  metadataEncrypted: string | null;
}): Promise<{
  fileBytes: Uint8Array<ArrayBuffer>;
  metadata: { originalFilename: string; note?: string; byteLength: number };
}> {
  const rsaPriv = await crypto.subtle.importKey(
    'pkcs8',
    base64ToBytes(params.privateKeyPkcs8Base64),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt'],
  );
  const unwrapped = await crypto.subtle.decrypt(
    { name: 'RSA-OAEP' },
    rsaPriv,
    base64ToBytes(params.wrappedAesKeyBase64),
  );
  const rawAesKey = toArrayBuffer(new Uint8Array(unwrapped));
  try {
    const aesKey = await importV1AesKey(rawAesKey);
    const fileBytes = await decryptV1Bytes(
      aesKey,
      params.encryptedFileBytes,
      v1AadForInboxBlob(params.inboxId),
    );
    let metadata: { originalFilename: string; note?: string; byteLength: number } = {
      originalFilename: `inbox-${params.inboxId.slice(0, 8)}`,
      byteLength: fileBytes.byteLength,
    };
    if (params.metadataEncrypted) {
      const metaText = await decryptV1String(
        aesKey,
        params.metadataEncrypted,
        v1AadForInboxMetadata(params.inboxId),
      );
      metadata = JSON.parse(metaText) as {
        originalFilename: string;
        note?: string;
        byteLength: number;
      };
    }
    return { fileBytes, metadata };
  } finally {
    zeroizeBytes(rawAesKey);
  }
}
