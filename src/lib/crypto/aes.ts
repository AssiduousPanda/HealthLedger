import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  toBufferSource,
  utf8ToBytes,
} from './encoding';

const IV_BYTE_LENGTH = 12;

export function aadForColumn(table: string, column: string, rowId: string): string {
  return `${table}:${column}:${rowId}`;
}

export function aadForBlob(documentId: string): string {
  return `phi-vault:${documentId}`;
}

export function aadForDekWrap(purpose: 'passphrase' | 'recovery' | 'prf', userId: string): string {
  return `dek-wrap:${purpose}:${userId}`;
}

export function generateRandomDekBytes(): Uint8Array<ArrayBuffer> {
  const raw = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(raw);
  return raw;
}

export async function importAesGcmKey(
  rawBytes: Uint8Array,
  extractable = false,
): Promise<CryptoKey> {
  if (rawBytes.byteLength !== 32) {
    throw new Error('AES-256-GCM key must be exactly 32 bytes');
  }
  return crypto.subtle.importKey(
    'raw',
    toBufferSource(rawBytes),
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptBytes(
  key: CryptoKey,
  plaintext: Uint8Array,
  aad: string,
): Promise<{ encryptedBytes: Uint8Array<ArrayBuffer>; ivBase64: string }> {
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTE_LENGTH));
  crypto.getRandomValues(iv);

  const ciphertextBuffer = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: utf8ToBytes(aad),
      tagLength: 128,
    },
    key,
    toBufferSource(plaintext),
  );

  const ciphertext = new Uint8Array(ciphertextBuffer);
  const combined = new Uint8Array(new ArrayBuffer(IV_BYTE_LENGTH + ciphertext.byteLength));
  combined.set(iv, 0);
  combined.set(ciphertext, IV_BYTE_LENGTH);

  return {
    encryptedBytes: combined,
    ivBase64: bytesToBase64(iv),
  };
}

export async function decryptBytes(
  key: CryptoKey,
  combinedBytes: Uint8Array,
  aad: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (combinedBytes.byteLength < IV_BYTE_LENGTH + 16) {
    throw new Error('Encrypted payload is too short');
  }
  const iv = toBufferSource(combinedBytes.subarray(0, IV_BYTE_LENGTH));
  const ciphertext = toBufferSource(combinedBytes.subarray(IV_BYTE_LENGTH));

  const plaintextBuffer = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: utf8ToBytes(aad),
      tagLength: 128,
    },
    key,
    ciphertext,
  );

  return toBufferSource(new Uint8Array(plaintextBuffer));
}

export async function encryptString(
  key: CryptoKey,
  plaintext: string,
  aad: string,
): Promise<string> {
  const { encryptedBytes } = await encryptBytes(key, utf8ToBytes(plaintext), aad);
  return bytesToBase64(encryptedBytes);
}

export async function decryptString(
  key: CryptoKey,
  ciphertextBase64: string,
  aad: string,
): Promise<string> {
  const combined = base64ToBytes(ciphertextBase64);
  const decrypted = await decryptBytes(key, combined, aad);
  return bytesToUtf8(decrypted);
}

export async function encryptNullableString(
  key: CryptoKey,
  plaintext: string | null | undefined,
  aad: string,
): Promise<string | null> {
  if (plaintext === null || plaintext === undefined || plaintext === '') {
    return null;
  }
  return encryptString(key, plaintext, aad);
}

export async function decryptNullableString(
  key: CryptoKey,
  ciphertextBase64: string | null | undefined,
  aad: string,
): Promise<string> {
  if (!ciphertextBase64) {
    return '';
  }
  return decryptString(key, ciphertextBase64, aad);
}

export async function wrapDek(
  kek: CryptoKey,
  dekRawBytes: Uint8Array,
  aad: string,
): Promise<string> {
  const { encryptedBytes } = await encryptBytes(kek, dekRawBytes, aad);
  return bytesToBase64(encryptedBytes);
}

export async function unwrapDekRaw(
  kek: CryptoKey,
  wrappedDekBase64: string,
  aad: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const combined = base64ToBytes(wrappedDekBase64);
  return decryptBytes(kek, combined, aad);
}
