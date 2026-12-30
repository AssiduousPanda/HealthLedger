/**
 * Single-writer HLV2 keys/keyring.json (v6), recovery key (64-hex), passphrase Argon2id wrap,
 * and Kind=6 desktop_secrets.enc management.
 */

import { argon2id } from 'hash-wasm';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  bytesToUtf8,
  randomBytes,
  toArrayBuffer,
  utf8ToBytes,
  zeroizeBytes,
} from './bytes';
import {
  deriveVaultSubkeys,
  generateInboxKeypairX25519,
  hkdfSha256,
  openHlv2Standard,
  sealHlv2Standard,
  type VaultSubkeys,
} from './hlv2';
import { canonicalizeJcs, jcsSha256Hex, signJcsHmacBase64, verifyJcsHmacBase64 } from './jcs';

export interface PassphraseWrapV6 {
  kdf: 'argon2id';
  wrapId: string;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
  saltB64: string;
  envelopeB64: string;
}

export interface RecoveryWrapV6 {
  kdf: 'hkdf-sha256';
  wrapId: string;
  saltB64: string;
  info: 'hl-v2:recovery-kek';
  envelopeB64: string;
}

export interface KeyringJsonV6 {
  format: 'HLV2-KEYRING';
  version: 6;
  keyringVersion: number;
  prevKeyringHash: string;
  householdId: string;
  vaultHkdfSaltB64: string;
  inboxPubKeyX25519B64: string;
  passphraseWrap: PassphraseWrapV6;
  recoveryWrap: RecoveryWrapV6;
  keyringHmacB64: string;
}

export interface DesktopSecretsPayloadV2 {
  format: 'HLV2-DESKTOP-SECRETS';
  version: 2;
  householdId: string;
  objectId: string;
  inboxPubKeyX25519B64: string;
  inboxPrivKeyPkcs8B64: string;
  createdAt: string;
}

export const DEFAULT_ARGON2_V2 = {
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
} as const;

export function formatRecoveryKey64Hex(bytes32: Uint8Array): string {
  if (bytes32.byteLength !== 32) {
    throw new Error('Recovery key must be 32 bytes');
  }
  const hex = bytesToHex(bytes32, true);
  const groups: string[] = [];
  for (let i = 0; i < 64; i += 8) groups.push(hex.slice(i, i + 8));
  return groups.join('-');
}

export function generateRecoveryKey64Hex(): string {
  return formatRecoveryKey64Hex(randomBytes(32));
}

export function parseRecoveryKey64Hex(formatted: string): Uint8Array<ArrayBuffer> {
  const cleaned = formatted.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (cleaned.length !== 64) {
    throw new Error('Recovery key must contain 64 hexadecimal characters');
  }
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function derivePassphraseKekBytes(
  passphrase: string,
  salt: Uint8Array,
  params: { memoryKiB: number; iterations: number; parallelism: number } = DEFAULT_ARGON2_V2,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!passphrase) throw new Error('Passphrase is required');
  const derived = await argon2id({
    password: passphrase,
    salt: toArrayBuffer(salt),
    memorySize: params.memoryKiB,
    iterations: params.iterations,
    parallelism: params.parallelism,
    hashLength: 32,
    outputType: 'binary',
  });
  return toArrayBuffer(derived);
}

export async function deriveRecoveryKekBytes(
  formattedRecoveryKey: string,
  salt: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (salt.byteLength !== 32) throw new Error('Recovery KDF salt must be 32 bytes');
  const keyBytes = parseRecoveryKey64Hex(formattedRecoveryKey);
  try {
    return await hkdfSha256(keyBytes, salt, utf8ToBytes('hl-v2:recovery-kek'), 32);
  } finally {
    zeroizeBytes(keyBytes);
  }
}

export async function verifyKeyringHmac(
  keyring: KeyringJsonV6,
  metaMacKey: Uint8Array,
): Promise<boolean> {
  return verifyJcsHmacBase64(
    metaMacKey,
    keyring as unknown as Record<string, unknown>,
    'keyringHmacB64',
  );
}

export async function createVaultKeyring(params: {
  householdId: string;
  passphrase: string;
  recoveryKey?: string;
  argon2?: { memoryKiB: number; iterations: number; parallelism: number };
  createdAt?: string;
  hmk?: Uint8Array;
  vaultHkdfSalt?: Uint8Array;
  passphraseSalt?: Uint8Array;
  recoverySalt?: Uint8Array;
}): Promise<{
  keyring: KeyringJsonV6;
  recoveryKey: string;
  hmk: Uint8Array<ArrayBuffer>;
  subkeys: VaultSubkeys;
  desktopSecretsEnvelope: Uint8Array<ArrayBuffer>;
  desktopSecretsObjectId: string;
}> {
  const argon = params.argon2 ?? DEFAULT_ARGON2_V2;
  const hmk = params.hmk ? toArrayBuffer(params.hmk) : randomBytes(32);
  const vaultHkdfSalt = params.vaultHkdfSalt ? toArrayBuffer(params.vaultHkdfSalt) : randomBytes(32);
  const passphraseSalt = params.passphraseSalt
    ? toArrayBuffer(params.passphraseSalt)
    : randomBytes(16);
  const recoverySalt = params.recoverySalt ? toArrayBuffer(params.recoverySalt) : randomBytes(32);
  const recoveryKey = params.recoveryKey ?? generateRecoveryKey64Hex();

  const subkeys = await deriveVaultSubkeys(hmk, vaultHkdfSalt);
  const passWrapId = crypto.randomUUID();
  const recWrapId = crypto.randomUUID();
  const desktopSecretsObjectId = crypto.randomUUID();

  const passKek = await derivePassphraseKekBytes(params.passphrase, passphraseSalt, argon);
  const recKek = await deriveRecoveryKekBytes(recoveryKey, recoverySalt);

  const [passSealed, recSealed, inboxKp] = await Promise.all([
    sealHlv2Standard({
      key: passKek,
      kind: 5,
      householdId: params.householdId,
      objectId: passWrapId,
      plaintext: hmk,
    }),
    sealHlv2Standard({
      key: recKek,
      kind: 5,
      householdId: params.householdId,
      objectId: recWrapId,
      plaintext: hmk,
    }),
    generateInboxKeypairX25519(),
  ]);
  zeroizeBytes(passKek);
  zeroizeBytes(recKek);

  const unsignedKeyring: Omit<KeyringJsonV6, 'keyringHmacB64'> = {
    format: 'HLV2-KEYRING',
    version: 6,
    keyringVersion: 1,
    prevKeyringHash: `GENESIS:${params.householdId.toLowerCase()}`,
    householdId: params.householdId.toLowerCase(),
    vaultHkdfSaltB64: bytesToBase64(vaultHkdfSalt),
    inboxPubKeyX25519B64: bytesToBase64(inboxKp.publicKeyRaw),
    passphraseWrap: {
      kdf: 'argon2id',
      wrapId: passWrapId,
      memoryKiB: argon.memoryKiB,
      iterations: argon.iterations,
      parallelism: argon.parallelism,
      saltB64: bytesToBase64(passphraseSalt),
      envelopeB64: bytesToBase64(passSealed.envelope),
    },
    recoveryWrap: {
      kdf: 'hkdf-sha256',
      wrapId: recWrapId,
      saltB64: bytesToBase64(recoverySalt),
      info: 'hl-v2:recovery-kek',
      envelopeB64: bytesToBase64(recSealed.envelope),
    },
  };

  const keyringHmacB64 = await signJcsHmacBase64(
    subkeys.kMetaMac,
    unsignedKeyring as unknown as Record<string, unknown>,
  );
  const keyring: KeyringJsonV6 = { ...unsignedKeyring, keyringHmacB64 };

  const secretsPayload: DesktopSecretsPayloadV2 = {
    format: 'HLV2-DESKTOP-SECRETS',
    version: 2,
    householdId: params.householdId.toLowerCase(),
    objectId: desktopSecretsObjectId,
    inboxPubKeyX25519B64: bytesToBase64(inboxKp.publicKeyRaw),
    inboxPrivKeyPkcs8B64: bytesToBase64(inboxKp.privateKeyPkcs8),
    createdAt: params.createdAt ?? new Date().toISOString(),
  };
  zeroizeBytes(inboxKp.privateKeyPkcs8);

  const secretsSealed = await sealHlv2Standard({
    key: subkeys.kEnc,
    kind: 6,
    householdId: params.householdId,
    objectId: desktopSecretsObjectId,
    plaintext: utf8ToBytes(canonicalizeJcs(secretsPayload)),
  });

  return {
    keyring,
    recoveryKey,
    hmk,
    subkeys,
    desktopSecretsEnvelope: secretsSealed.envelope,
    desktopSecretsObjectId,
  };
}

function assertKeyringShape(keyring: KeyringJsonV6): void {
  if (keyring.format !== 'HLV2-KEYRING' || keyring.version !== 6) {
    throw new Error('Unsupported keyring format or version');
  }
  if (keyring.passphraseWrap?.kdf !== 'argon2id') {
    throw new Error('Unsupported passphrase KDF in keyring');
  }
  if (keyring.recoveryWrap?.kdf !== 'hkdf-sha256') {
    throw new Error('Unsupported recovery KDF in keyring');
  }
}

export async function unlockVaultWithPassphrase(
  keyring: KeyringJsonV6,
  passphrase: string,
): Promise<{ hmk: Uint8Array<ArrayBuffer>; subkeys: VaultSubkeys }> {
  assertKeyringShape(keyring);
  const salt = base64ToBytes(keyring.passphraseWrap.saltB64);
  const kek = await derivePassphraseKekBytes(passphrase, salt, {
    memoryKiB: keyring.passphraseWrap.memoryKiB,
    iterations: keyring.passphraseWrap.iterations,
    parallelism: keyring.passphraseWrap.parallelism,
  });
  try {
    const opened = await openHlv2Standard({
      key: kek,
      envelope: base64ToBytes(keyring.passphraseWrap.envelopeB64),
      expectedKind: 5,
      expectedHouseholdId: keyring.householdId,
      expectedObjectId: keyring.passphraseWrap.wrapId,
    });
    const vaultSalt = base64ToBytes(keyring.vaultHkdfSaltB64);
    const subkeys = await deriveVaultSubkeys(opened.plaintext, vaultSalt);
    if (!(await verifyKeyringHmac(keyring, subkeys.kMetaMac))) {
      zeroizeBytes(opened.plaintext);
      throw new Error('KEYRING_HMAC_INVALID: possible tampering of keyring metadata');
    }
    return { hmk: opened.plaintext, subkeys };
  } finally {
    zeroizeBytes(kek);
  }
}

export async function unlockVaultWithRecoveryKey(
  keyring: KeyringJsonV6,
  formattedRecoveryKey: string,
): Promise<{ hmk: Uint8Array<ArrayBuffer>; subkeys: VaultSubkeys }> {
  assertKeyringShape(keyring);
  const salt = base64ToBytes(keyring.recoveryWrap.saltB64);
  const kek = await deriveRecoveryKekBytes(formattedRecoveryKey, salt);
  try {
    const opened = await openHlv2Standard({
      key: kek,
      envelope: base64ToBytes(keyring.recoveryWrap.envelopeB64),
      expectedKind: 5,
      expectedHouseholdId: keyring.householdId,
      expectedObjectId: keyring.recoveryWrap.wrapId,
    });
    const vaultSalt = base64ToBytes(keyring.vaultHkdfSaltB64);
    const subkeys = await deriveVaultSubkeys(opened.plaintext, vaultSalt);
    if (!(await verifyKeyringHmac(keyring, subkeys.kMetaMac))) {
      zeroizeBytes(opened.plaintext);
      throw new Error('KEYRING_HMAC_INVALID: possible tampering of keyring metadata');
    }
    return { hmk: opened.plaintext, subkeys };
  } finally {
    zeroizeBytes(kek);
  }
}

export async function rotateVaultPassphrase(params: {
  keyring: KeyringJsonV6;
  hmk: Uint8Array;
  subkeys: VaultSubkeys;
  newPassphrase: string;
  argon2?: { memoryKiB: number; iterations: number; parallelism: number };
}): Promise<KeyringJsonV6> {
  if (!(await verifyKeyringHmac(params.keyring, params.subkeys.kMetaMac))) {
    throw new Error('KEYRING_HMAC_INVALID: refusing to rotate tampered keyring');
  }
  const argon = params.argon2 ?? DEFAULT_ARGON2_V2;
  const newSalt = randomBytes(16);
  const newWrapId = crypto.randomUUID();
  const kek = await derivePassphraseKekBytes(params.newPassphrase, newSalt, argon);
  const sealed = await sealHlv2Standard({
    key: kek,
    kind: 5,
    householdId: params.keyring.householdId,
    objectId: newWrapId,
    plaintext: params.hmk,
  });
  zeroizeBytes(kek);

  const prevHash = await jcsSha256Hex(params.keyring);
  const unsigned: Omit<KeyringJsonV6, 'keyringHmacB64'> = {
    format: 'HLV2-KEYRING',
    version: 6,
    keyringVersion: params.keyring.keyringVersion + 1,
    prevKeyringHash: prevHash,
    householdId: params.keyring.householdId,
    vaultHkdfSaltB64: params.keyring.vaultHkdfSaltB64,
    inboxPubKeyX25519B64: params.keyring.inboxPubKeyX25519B64,
    passphraseWrap: {
      kdf: 'argon2id',
      wrapId: newWrapId,
      memoryKiB: argon.memoryKiB,
      iterations: argon.iterations,
      parallelism: argon.parallelism,
      saltB64: bytesToBase64(newSalt),
      envelopeB64: bytesToBase64(sealed.envelope),
    },
    recoveryWrap: params.keyring.recoveryWrap,
  };
  const keyringHmacB64 = await signJcsHmacBase64(
    params.subkeys.kMetaMac,
    unsigned as unknown as Record<string, unknown>,
  );
  return { ...unsigned, keyringHmacB64 };
}

export async function openDesktopSecrets(params: {
  kEnc: Uint8Array;
  householdId: string;
  envelope: Uint8Array;
}): Promise<DesktopSecretsPayloadV2> {
  const { plaintext } = await openHlv2Standard({
    key: params.kEnc,
    envelope: params.envelope,
    expectedKind: 6,
    expectedHouseholdId: params.householdId,
  });
  const parsed = JSON.parse(bytesToUtf8(plaintext)) as DesktopSecretsPayloadV2;
  if (parsed.format !== 'HLV2-DESKTOP-SECRETS' || parsed.version !== 2) {
    throw new Error('Invalid desktop_secrets payload format');
  }
  return parsed;
}
