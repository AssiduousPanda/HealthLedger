/**
 * HLV2 v0x02 self-authenticating binary envelope sealing, parsing, and opening.
 * Standard header: 52 bytes (Kind 1, 2, 3, 5, 6).
 * Mail-slot header: 84 bytes (Kind 4, X25519 ephemeral sender agreement).
 */

import {
  bytesToUuid,
  concatBytes,
  isAllZeroBytes,
  randomBytes,
  sha256Hex,
  toArrayBuffer,
  utf8ToBytes,
  uuidToBytes,
  zeroizeBytes,
} from './bytes';
import {
  compressZlib,
  decompressZlibBounded,
  framePlaintext,
  type Hlv2Kind,
  unframePlaintext,
} from './padding';

export const HLV2_MAGIC = new Uint8Array([0x48, 0x4c, 0x56, 0x32]); // "HLV2"
export const HLV2_VERSION = 0x02;
export const HLV2_FLAG_ZLIB = 0x0001;
export const HLV2_STANDARD_HEADER_LEN = 52;
export const HLV2_MAILSLOT_HEADER_LEN = 84;
export const HLV2_GCM_TAG_LEN = 16;

export interface VaultSubkeys {
  kEnc: Uint8Array<ArrayBuffer>;
  kBlob: Uint8Array<ArrayBuffer>;
  kHmac: Uint8Array<ArrayBuffer>;
  kMetaMac: Uint8Array<ArrayBuffer>;
}

export interface ParsedHlv2Header {
  version: number;
  kind: Hlv2Kind;
  flags: number;
  compressed: boolean;
  householdId: string;
  objectId: string;
  iv: Uint8Array<ArrayBuffer>;
  epkX25519?: Uint8Array<ArrayBuffer>;
  headerBytes: Uint8Array<ArrayBuffer>;
  headerLength: number;
  ciphertextAndTag: Uint8Array<ArrayBuffer>;
}

export interface SealedHlv2Result {
  envelope: Uint8Array<ArrayBuffer>;
  envelopeSha256: string;
  paddedByteSize: number;
  compressed: boolean;
}

// Canonical RFC 7748 §6.1 low-order Curve25519 points (masked to 255 bits)
const LOW_ORDER_X25519_HEX = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000', // 0
  '0100000000000000000000000000000000000000000000000000000000000000', // 1
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', // order 8
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157', // order 8
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // p - 1
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // p
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', // p + 1
  'cd00000000000000000000000000000000000000000000000000000000000000', // unused guard
]);

export function isLowOrderX25519PublicKey(pk32: Uint8Array): boolean {
  if (pk32.byteLength !== 32) return true;
  if (isAllZeroBytes(pk32)) return true;
  const masked = new Uint8Array(pk32);
  masked[31] &= 0x7f;
  let hex = '';
  for (let i = 0; i < 32; i++) hex += masked[i].toString(16).padStart(2, '0');
  return LOW_ORDER_X25519_HEX.has(hex);
}

export async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  byteLength = 32,
): Promise<Uint8Array<ArrayBuffer>> {
  const baseKey = await crypto.subtle.importKey('raw', toArrayBuffer(ikm), 'HKDF', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(salt),
      info: toArrayBuffer(info),
    },
    baseKey,
    byteLength * 8,
  );
  return toArrayBuffer(new Uint8Array(bits));
}

export async function deriveVaultSubkeys(
  hmk: Uint8Array,
  vaultHkdfSalt: Uint8Array,
): Promise<VaultSubkeys> {
  if (hmk.byteLength !== 32) throw new Error('HMK must be 32 bytes');
  if (vaultHkdfSalt.byteLength !== 32) throw new Error('vault_hkdf_salt must be 32 bytes');
  const [kEnc, kBlob, kHmac, kMetaMac] = await Promise.all([
    hkdfSha256(hmk, vaultHkdfSalt, utf8ToBytes('hl-v2:subkey:enc'), 32),
    hkdfSha256(hmk, vaultHkdfSalt, utf8ToBytes('hl-v2:subkey:blob'), 32),
    hkdfSha256(hmk, vaultHkdfSalt, utf8ToBytes('hl-v2:subkey:hmac'), 32),
    hkdfSha256(hmk, vaultHkdfSalt, utf8ToBytes('hl-v2:subkey:meta-mac'), 32),
  ]);
  return { kEnc, kBlob, kHmac, kMetaMac };
}

export function zeroizeSubkeys(subkeys: VaultSubkeys): void {
  zeroizeBytes(subkeys.kEnc);
  zeroizeBytes(subkeys.kBlob);
  zeroizeBytes(subkeys.kHmac);
  zeroizeBytes(subkeys.kMetaMac);
}

async function importAesGcm(keyBytes: Uint8Array, usages: KeyUsage[]): Promise<CryptoKey> {
  if (keyBytes.byteLength !== 32) throw new Error('AES-256-GCM key must be 32 bytes');
  return crypto.subtle.importKey('raw', toArrayBuffer(keyBytes), { name: 'AES-GCM' }, false, usages);
}

function buildStandardHeader(params: {
  kind: Hlv2Kind;
  flags: number;
  householdId: string;
  objectId: string;
  iv: Uint8Array;
}): Uint8Array<ArrayBuffer> {
  if (params.iv.byteLength !== 12) throw new Error('AES-GCM IV must be 12 bytes');
  const header = new Uint8Array(new ArrayBuffer(HLV2_STANDARD_HEADER_LEN));
  header.set(HLV2_MAGIC, 0);
  header[4] = HLV2_VERSION;
  header[5] = params.kind;
  const view = new DataView(header.buffer);
  view.setUint16(6, params.flags, false);
  header.set(uuidToBytes(params.householdId), 8);
  header.set(uuidToBytes(params.objectId), 24);
  header.set(params.iv, 40);
  return header;
}

export function parseHlv2Header(envelope: Uint8Array): ParsedHlv2Header {
  if (envelope.byteLength < HLV2_STANDARD_HEADER_LEN + HLV2_GCM_TAG_LEN) {
    throw new Error('HLV2 envelope too short');
  }
  for (let i = 0; i < 4; i++) {
    if (envelope[i] !== HLV2_MAGIC[i]) throw new Error('Invalid HLV2 magic bytes');
  }
  const version = envelope[4];
  if (version !== HLV2_VERSION) throw new Error(`Unsupported HLV2 version: ${version}`);
  const kindByte = envelope[5];
  if (kindByte < 1 || kindByte > 6) throw new Error(`Invalid HLV2 kind: ${kindByte}`);
  const kind = kindByte as Hlv2Kind;

  const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  const flags = view.getUint16(6, false);
  if ((flags & ~HLV2_FLAG_ZLIB) !== 0) {
    throw new Error(`Unsupported HLV2 flag bits: 0x${flags.toString(16)}`);
  }

  const headerLength = kind === 4 ? HLV2_MAILSLOT_HEADER_LEN : HLV2_STANDARD_HEADER_LEN;
  if (envelope.byteLength < headerLength + HLV2_GCM_TAG_LEN) {
    throw new Error('HLV2 envelope truncated inside header or tag');
  }

  const headerBytes = toArrayBuffer(envelope.subarray(0, headerLength));
  const householdId = bytesToUuid(headerBytes.subarray(8, 24));
  const objectId = bytesToUuid(headerBytes.subarray(24, 40));
  const iv = toArrayBuffer(headerBytes.subarray(40, 52));
  const epkX25519 = kind === 4 ? toArrayBuffer(headerBytes.subarray(52, 84)) : undefined;
  const ciphertextAndTag = toArrayBuffer(envelope.subarray(headerLength));

  return {
    version,
    kind,
    flags,
    compressed: (flags & HLV2_FLAG_ZLIB) !== 0,
    householdId,
    objectId,
    iv,
    epkX25519,
    headerBytes,
    headerLength,
    ciphertextAndTag,
  };
}

export async function sealHlv2Standard(params: {
  key: Uint8Array;
  kind: Exclude<Hlv2Kind, 4>;
  householdId: string;
  objectId: string;
  plaintext: Uint8Array;
  compress?: boolean;
  iv?: Uint8Array;
}): Promise<SealedHlv2Result> {
  const iv = params.iv ? toArrayBuffer(params.iv) : randomBytes(12);
  let body = toArrayBuffer(params.plaintext);
  let flags = 0;
  if (params.compress) {
    body = await compressZlib(body);
    flags |= HLV2_FLAG_ZLIB;
  }
  const frame = framePlaintext(body, params.kind);
  const header = buildStandardHeader({
    kind: params.kind,
    flags,
    householdId: params.householdId,
    objectId: params.objectId,
    iv,
  });
  const aesKey = await importAesGcm(params.key, ['encrypt']);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
    aesKey,
    frame,
  );
  zeroizeBytes(frame);
  const envelope = concatBytes(header, new Uint8Array(ct));
  return {
    envelope,
    envelopeSha256: await sha256Hex(envelope),
    paddedByteSize: frame.byteLength,
    compressed: flags !== 0,
  };
}

export async function openHlv2Standard(params: {
  key: Uint8Array;
  envelope: Uint8Array;
  expectedKind?: Exclude<Hlv2Kind, 4>;
  expectedHouseholdId?: string;
  expectedObjectId?: string;
}): Promise<{ header: ParsedHlv2Header; plaintext: Uint8Array<ArrayBuffer> }> {
  const header = parseHlv2Header(params.envelope);
  if (header.kind === 4) throw new Error('Use openHlv2MailSlot for Kind=4 envelopes');
  if (params.expectedKind !== undefined && header.kind !== params.expectedKind) {
    throw new Error(`HLV2 kind mismatch: got ${header.kind}, expected ${params.expectedKind}`);
  }
  if (
    params.expectedHouseholdId &&
    header.householdId !== params.expectedHouseholdId.toLowerCase()
  ) {
    throw new Error('HLV2 household_id mismatch');
  }
  if (params.expectedObjectId && header.objectId !== params.expectedObjectId.toLowerCase()) {
    throw new Error('HLV2 object_id mismatch');
  }

  const aesKey = await importAesGcm(params.key, ['decrypt']);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: header.iv, additionalData: header.headerBytes, tagLength: 128 },
    aesKey,
    header.ciphertextAndTag,
  );
  const frame = toArrayBuffer(new Uint8Array(decrypted));
  const body = unframePlaintext(frame, header.kind);
  zeroizeBytes(frame);
  const plaintext = header.compressed ? await decompressZlibBounded(body) : body;
  return { header, plaintext };
}

export interface X25519KeypairRaw {
  publicKeyRaw: Uint8Array<ArrayBuffer>;
  privateKeyPkcs8: Uint8Array<ArrayBuffer>;
}

export async function generateInboxKeypairX25519(): Promise<X25519KeypairRaw> {
  const kp = (await crypto.subtle.generateKey({ name: 'X25519' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const publicKeyRaw = toArrayBuffer(
    new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)),
  );
  const privateKeyPkcs8 = toArrayBuffer(
    new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey)),
  );
  return { publicKeyRaw, privateKeyPkcs8 };
}

// Derive PKCS#8 DER wrapper for raw 32B X25519 scalar (RFC 8410 §7)
const X25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

export async function x25519KeypairFromPrivateRaw(
  privateKeyRaw32: Uint8Array,
): Promise<X25519KeypairRaw> {
  if (privateKeyRaw32.byteLength !== 32) {
    throw new Error('X25519 raw private key must be 32 bytes');
  }
  const pkcs8 = concatBytes(X25519_PKCS8_PREFIX, privateKeyRaw32);
  const privKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'X25519' }, true, [
    'deriveBits',
  ]);
  const jwk = await crypto.subtle.exportKey('jwk', privKey);
  if (!jwk.x) throw new Error('Failed to derive X25519 public coordinate');
  const b64 = jwk.x.replaceAll('-', '+').replaceAll('_', '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const pubRaw = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) pubRaw[i] = bin.charCodeAt(i);
  return { publicKeyRaw: pubRaw, privateKeyPkcs8: pkcs8 };
}

async function deriveMailSlotKey(params: {
  privateKeyPkcs8: Uint8Array;
  peerPublicKeyRaw: Uint8Array;
  epkPublicKeyRaw: Uint8Array;
  inboxPublicKeyRaw: Uint8Array;
  headerPrefix40: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  if (isLowOrderX25519PublicKey(params.peerPublicKeyRaw)) {
    throw new Error('Rejected low-order X25519 public key');
  }
  const privKey = await crypto.subtle.importKey(
    'pkcs8',
    toArrayBuffer(params.privateKeyPkcs8),
    { name: 'X25519' },
    false,
    ['deriveBits'],
  );
  const peerKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(params.peerPublicKeyRaw),
    { name: 'X25519' },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'X25519', public: peerKey }, privKey, 256),
  );
  if (isAllZeroBytes(shared)) {
    throw new Error('Rejected all-zero X25519 shared secret');
  }
  const salt = concatBytes(params.epkPublicKeyRaw, params.inboxPublicKeyRaw);
  const info = concatBytes(utf8ToBytes('hl-v2:inbox-msg'), params.headerPrefix40);
  const kMsg = await hkdfSha256(shared, salt, info, 32);
  zeroizeBytes(shared);
  return kMsg;
}

export async function sealHlv2MailSlot(params: {
  householdId: string;
  inboxId: string;
  inboxPublicKeyRaw: Uint8Array;
  plaintext: Uint8Array;
  compress?: boolean;
  ephemeralPrivateKeyRaw?: Uint8Array;
  iv?: Uint8Array;
}): Promise<SealedHlv2Result> {
  if (isLowOrderX25519PublicKey(params.inboxPublicKeyRaw)) {
    throw new Error('Rejected low-order recipient X25519 public key');
  }
  const epk = params.ephemeralPrivateKeyRaw
    ? await x25519KeypairFromPrivateRaw(params.ephemeralPrivateKeyRaw)
    : await generateInboxKeypairX25519();
  const iv = params.iv ? toArrayBuffer(params.iv) : randomBytes(12);
  let body = toArrayBuffer(params.plaintext);
  let flags = 0;
  if (params.compress) {
    body = await compressZlib(body);
    flags |= HLV2_FLAG_ZLIB;
  }
  const frame = framePlaintext(body, 4);
  const baseHeader = buildStandardHeader({
    kind: 4,
    flags,
    householdId: params.householdId,
    objectId: params.inboxId,
    iv,
  });
  const header84 = concatBytes(baseHeader, epk.publicKeyRaw);
  const kMsg = await deriveMailSlotKey({
    privateKeyPkcs8: epk.privateKeyPkcs8,
    peerPublicKeyRaw: params.inboxPublicKeyRaw,
    epkPublicKeyRaw: epk.publicKeyRaw,
    inboxPublicKeyRaw: params.inboxPublicKeyRaw,
    headerPrefix40: header84.subarray(0, 40),
  });
  const aesKey = await importAesGcm(kMsg, ['encrypt']);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header84, tagLength: 128 },
    aesKey,
    frame,
  );
  zeroizeBytes(kMsg);
  zeroizeBytes(frame);
  zeroizeBytes(epk.privateKeyPkcs8);
  const envelope = concatBytes(header84, new Uint8Array(ct));
  return {
    envelope,
    envelopeSha256: await sha256Hex(envelope),
    paddedByteSize: frame.byteLength,
    compressed: flags !== 0,
  };
}

export async function openHlv2MailSlot(params: {
  inboxPrivateKeyPkcs8: Uint8Array;
  inboxPublicKeyRaw: Uint8Array;
  envelope: Uint8Array;
  expectedHouseholdId?: string;
  expectedInboxId?: string;
}): Promise<{ header: ParsedHlv2Header; plaintext: Uint8Array<ArrayBuffer> }> {
  const header = parseHlv2Header(params.envelope);
  if (header.kind !== 4 || !header.epkX25519) {
    throw new Error('Expected HLV2 Kind=4 mail-slot envelope');
  }
  if (
    params.expectedHouseholdId &&
    header.householdId !== params.expectedHouseholdId.toLowerCase()
  ) {
    throw new Error('HLV2 mail-slot household_id mismatch');
  }
  if (params.expectedInboxId && header.objectId !== params.expectedInboxId.toLowerCase()) {
    throw new Error('HLV2 mail-slot inbox_id mismatch');
  }
  const kMsg = await deriveMailSlotKey({
    privateKeyPkcs8: params.inboxPrivateKeyPkcs8,
    peerPublicKeyRaw: header.epkX25519,
    epkPublicKeyRaw: header.epkX25519,
    inboxPublicKeyRaw: params.inboxPublicKeyRaw,
    headerPrefix40: header.headerBytes.subarray(0, 40),
  });
  const aesKey = await importAesGcm(kMsg, ['decrypt']);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: header.iv, additionalData: header.headerBytes, tagLength: 128 },
    aesKey,
    header.ciphertextAndTag,
  );
  zeroizeBytes(kMsg);
  const frame = toArrayBuffer(new Uint8Array(decrypted));
  const body = unframePlaintext(frame, 4);
  zeroizeBytes(frame);
  const plaintext = header.compressed ? await decompressZlibBounded(body) : body;
  return { header, plaintext };
}
