/**
 * X25519 Mail-Slot Keypair Rotation Helper (`M5a` / `SPEC-v2.md` §9).
 * Used during Cloud-Only Disaster Recovery when `<hh>/secrets/desktop_secrets.enc`
 * is missing from Supabase Storage: rotates the inbox keypair, increments `keyringVersion`,
 * re-signs `keyring.json` with `K_meta_mac`, and seals a fresh `Kind=6` envelope.
 */

import { bytesToBase64, utf8ToBytes, zeroizeBytes } from './bytes';
import { generateInboxKeypairX25519, sealHlv2Standard, type VaultSubkeys } from './hlv2';
import { canonicalizeJcs, jcsSha256Hex, signJcsHmacBase64 } from './jcs';
import {
  type DesktopSecretsPayloadV2,
  type KeyringJsonV6,
  verifyKeyringHmac,
} from './keyring';

export interface RegeneratedInboxSecretsResult {
  keyring: KeyringJsonV6;
  desktopSecretsEnvelope: Uint8Array<ArrayBuffer>;
  desktopSecretsObjectId: string;
}

export async function regenerateInboxKeypairForKeyring(params: {
  keyring: KeyringJsonV6;
  subkeys: VaultSubkeys;
  createdAt?: string;
}): Promise<RegeneratedInboxSecretsResult> {
  if (!(await verifyKeyringHmac(params.keyring, params.subkeys.kMetaMac))) {
    throw new Error('KEYRING_HMAC_INVALID: refusing to rotate inbox keypair on tampered keyring');
  }

  const inboxKp = await generateInboxKeypairX25519();
  const desktopSecretsObjectId = crypto.randomUUID().toLowerCase();
  const createdAt = params.createdAt ?? new Date().toISOString();
  const prevKeyringHash = await jcsSha256Hex(params.keyring);
  const inboxPubKeyX25519B64 = bytesToBase64(inboxKp.publicKeyRaw);

  let secretsPayloadBytes: Uint8Array;
  try {
    const secretsPayload: DesktopSecretsPayloadV2 = {
      format: 'HLV2-DESKTOP-SECRETS',
      version: 2,
      householdId: params.keyring.householdId,
      objectId: desktopSecretsObjectId,
      inboxPubKeyX25519B64,
      inboxPrivKeyPkcs8B64: bytesToBase64(inboxKp.privateKeyPkcs8),
      createdAt,
    };
    secretsPayloadBytes = utf8ToBytes(canonicalizeJcs(secretsPayload));
  } finally {
    zeroizeBytes(inboxKp.privateKeyPkcs8);
  }

  const secretsSealed = await sealHlv2Standard({
    key: params.subkeys.kEnc,
    kind: 6,
    householdId: params.keyring.householdId,
    objectId: desktopSecretsObjectId,
    plaintext: secretsPayloadBytes,
  });
  zeroizeBytes(secretsPayloadBytes);

  const unsigned: Omit<KeyringJsonV6, 'keyringHmacB64'> = {
    format: 'HLV2-KEYRING',
    version: 6,
    keyringVersion: params.keyring.keyringVersion + 1,
    prevKeyringHash,
    householdId: params.keyring.householdId,
    vaultHkdfSaltB64: params.keyring.vaultHkdfSaltB64,
    inboxPubKeyX25519B64,
    passphraseWrap: params.keyring.passphraseWrap,
    recoveryWrap: params.keyring.recoveryWrap,
  };
  const keyringHmacB64 = await signJcsHmacBase64(
    params.subkeys.kMetaMac,
    unsigned as unknown as Record<string, unknown>,
  );

  return {
    keyring: { ...unsigned, keyringHmacB64 },
    desktopSecretsEnvelope: secretsSealed.envelope,
    desktopSecretsObjectId,
  };
}
