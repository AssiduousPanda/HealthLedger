/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) + HMAC-SHA256 helpers for HLV2 metadata.
 */

import {
  base64ToBytes,
  bytesToBase64,
  constantTimeEqual,
  hmacSha256Bytes,
  sha256Hex,
  utf8ToBytes,
} from './bytes';

function compareUtf16CodeUnits(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) return ca - cb;
  }
  return a.length - b.length;
}

function serializeNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new RangeError(`RFC 8785 JCS rejects non-finite number: ${value}`);
  }
  if (Object.is(value, -0) || value === 0) return '0';
  return JSON.stringify(value);
}

function serializeValue(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') return serializeNumber(value as number);
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'undefined' || kind === 'function' || kind === 'symbol' || kind === 'bigint') {
    throw new TypeError(`RFC 8785 JCS cannot serialize value of type ${kind}`);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? 'null' : serializeValue(item)));
    return `[${items.join(',')}]`;
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return serializeValue((value as { toJSON: () => unknown }).toJSON());
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort(compareUtf16CodeUnits);
  const entries = keys.map((key) => `${JSON.stringify(key)}:${serializeValue(obj[key])}`);
  return `{${entries.join(',')}}`;
}

export function canonicalizeJcs(value: unknown): string {
  return serializeValue(value);
}

export async function jcsSha256Hex(value: unknown): Promise<string> {
  return sha256Hex(utf8ToBytes(canonicalizeJcs(value)));
}

export async function signJcsHmacBase64(
  metaMacKey: Uint8Array,
  objWithoutMac: Record<string, unknown>,
): Promise<string> {
  const canonical = canonicalizeJcs(objWithoutMac);
  const mac = await hmacSha256Bytes(metaMacKey, utf8ToBytes(canonical));
  return bytesToBase64(mac);
}

export async function verifyJcsHmacBase64(
  metaMacKey: Uint8Array,
  fullObj: Record<string, unknown>,
  macField: string,
): Promise<boolean> {
  const stored = fullObj[macField];
  if (typeof stored !== 'string' || stored.length === 0) return false;
  let storedBytes: Uint8Array<ArrayBuffer>;
  try {
    storedBytes = base64ToBytes(stored);
  } catch {
    return false;
  }
  if (storedBytes.byteLength !== 32) return false;

  const unsigned: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(fullObj)) {
    if (key !== macField) unsigned[key] = val;
  }
  const expected = await hmacSha256Bytes(metaMacKey, utf8ToBytes(canonicalizeJcs(unsigned)));
  return constantTimeEqual(storedBytes, expected);
}
