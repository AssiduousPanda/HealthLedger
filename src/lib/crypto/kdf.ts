import { argon2id } from 'hash-wasm';
import { importAesGcmKey } from './aes';
import { base64ToBytes, bytesToBase64, toBufferSource, utf8ToBytes } from './encoding';

export interface Argon2Params {
  algorithm: string;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
}

export const DEFAULT_KDF_PARAMS: Argon2Params = {
  algorithm: 'argon2id',
  memoryKiB: 65536, // 64 MiB
  iterations: 3,
  parallelism: 1,
};

export function generateSaltBase64(byteLength = 16): string {
  const salt = new Uint8Array(new ArrayBuffer(byteLength));
  crypto.getRandomValues(salt);
  return bytesToBase64(salt);
}

export async function derivePassphraseKek(
  passphrase: string,
  saltBase64: string,
  params: Argon2Params = DEFAULT_KDF_PARAMS,
): Promise<CryptoKey> {
  if (!passphrase) {
    throw new Error('Passphrase is required');
  }
  if (params.algorithm !== 'argon2id') {
    throw new Error(`Unsupported KDF algorithm: ${params.algorithm}`);
  }

  const salt = base64ToBytes(saltBase64);
  const derived = await argon2id({
    password: passphrase,
    salt,
    parallelism: params.parallelism,
    iterations: params.iterations,
    memorySize: params.memoryKiB,
    hashLength: 32,
    outputType: 'binary',
  });

  return importAesGcmKey(derived, false);
}

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateRecoveryKey(): string {
  const bytes = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(bytes);

  // Encode 256 bits cleanly into 64 hex chars grouped as 8x8 for zero ambiguity in print/type
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0').toUpperCase();
  }
  const groups: string[] = [];
  for (let i = 0; i < hex.length; i += 8) {
    groups.push(hex.slice(i, i + 8));
  }
  return groups.join('-');
}

export function parseRecoveryKey(formatted: string): Uint8Array<ArrayBuffer> {
  const cleaned = formatted.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (cleaned.length !== 64) {
    throw new Error('Recovery key must contain 64 hexadecimal characters');
  }
  const bytes = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) {
    bytes[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export async function deriveRecoveryKek(formattedRecoveryKey: string): Promise<CryptoKey> {
  const keyBytes = parseRecoveryKey(formattedRecoveryKey);
  const baseKey = await crypto.subtle.importKey(
    'raw',
    toBufferSource(keyBytes),
    'HKDF',
    false,
    ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(new ArrayBuffer(32)),
      info: utf8ToBytes('healthledger-recovery-kek-v1'),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export { CROCKFORD_ALPHABET };
