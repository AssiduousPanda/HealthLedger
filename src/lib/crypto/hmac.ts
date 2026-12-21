import { bytesToHex, toBufferSource, utf8ToBytes } from './encoding';

export async function deriveHmacKey(dekRawBytes: Uint8Array): Promise<CryptoKey> {
  if (dekRawBytes.byteLength !== 32) {
    throw new Error('DEK must be 32 bytes to derive HMAC subkey');
  }
  const baseKey = await crypto.subtle.importKey(
    'raw',
    toBufferSource(dekRawBytes),
    'HKDF',
    false,
    ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(new ArrayBuffer(32)),
      info: utf8ToBytes('healthledger-hmac-v1'),
    },
    baseKey,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  );
}

export async function computeDedupHmac(
  hmacKey: CryptoKey,
  parts: ReadonlyArray<string | number | null | undefined>,
): Promise<string> {
  const canonical = parts.map((p) => String(p ?? '').trim().toLowerCase()).join('|');
  const signature = await crypto.subtle.sign('HMAC', hmacKey, utf8ToBytes(canonical));
  return bytesToHex(new Uint8Array(signature));
}

export async function computeFileHmac(
  hmacKey: CryptoKey,
  fileBytes: Uint8Array,
): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', hmacKey, toBufferSource(fileBytes));
  return bytesToHex(new Uint8Array(signature));
}
