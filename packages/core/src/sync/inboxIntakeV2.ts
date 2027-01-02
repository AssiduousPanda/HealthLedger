/**
 * X25519 Mail-Slot (`Kind=4` `pending_inbox`) Seal, Pull, Decrypt & Acknowledge (`M5a`).
 * Desktop opens `Kind=4` items inside the Web Worker using `inboxPrivKeyPkcs8` from
 * `keys/desktop_secrets.enc` (`Kind=6`), zeroizing private key bytes immediately after use.
 */

import { base64ToBytes, zeroizeBytes } from '../crypto/bytes';
import { openHlv2MailSlot, sealHlv2MailSlot } from '../crypto/hlv2';
import { openDesktopSecrets } from '../crypto/keyring';
import type { VaultEngine } from '../engine/commandEngine';
import {
  type CloudSyncTransportV2,
  decodeMailSlotPlaintextV2,
  type DecryptedInboxItemV2,
  encodeMailSlotPlaintextV2,
  storagePathForInboxItem,
} from './syncTypesV2';

export interface PullInboxResultV2 {
  items: DecryptedInboxItemV2[];
  failedItems: Array<{ inboxId: string; error: string }>;
}

/**
 * Seals a captured file into an `HLV2 Kind=4` X25519 mail-slot envelope using only
 * the household's public X25519 key (safe for locked iPhone PWA / Shortcuts outbox).
 */
export async function sealAndUploadMailSlotItem(params: {
  transport: CloudSyncTransportV2;
  householdId: string;
  inboxPubKeyX25519B64: string;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  inboxId?: string;
  source?: string;
  capturedAt?: string;
}): Promise<{ inboxId: string; storagePath: string; paddedByteSize: number }> {
  const inboxId = (params.inboxId ?? crypto.randomUUID()).toLowerCase();
  const pubRaw = base64ToBytes(params.inboxPubKeyX25519B64);
  if (pubRaw.byteLength !== 32) {
    throw new Error('INVALID_INBOX_PUBKEY: expected 32-byte X25519 public key');
  }
  const framed = encodeMailSlotPlaintextV2({
    fileName: params.fileName,
    mimeType: params.mimeType,
    capturedAt: params.capturedAt,
    source: params.source ?? 'iphone_pwa',
    bytes: params.bytes,
  });
  const sealed = await sealHlv2MailSlot({
    householdId: params.householdId,
    inboxId,
    inboxPublicKeyRaw: pubRaw,
    plaintext: framed,
    compress: framed.byteLength > 256,
  });
  const storagePath = storagePathForInboxItem(params.householdId, inboxId);
  await params.transport.uploadStorageObject(storagePath, sealed.envelope, { upsert: false });
  await params.transport.insertPendingInbox({
    id: inboxId,
    householdId: params.householdId,
    storagePath,
    paddedByteSize: sealed.paddedByteSize,
    status: 'pending',
  });
  return { inboxId, storagePath, paddedByteSize: sealed.paddedByteSize };
}

/**
 * Lists and decrypts all `pending` mail-slot items inside the Worker.
 */
export async function pullAndDecryptPendingInbox(
  engine: VaultEngine,
  transport: CloudSyncTransportV2,
): Promise<PullInboxResultV2> {
  const pendingRows = await transport.listPendingInbox(engine.householdId, 'pending');
  if (pendingRows.length === 0) {
    return { items: [], failedItems: [] };
  }

  let secretsEnvelope = engine.desktopSecretsEnvelope;
  if (secretsEnvelope.byteLength === 0) {
    const onDisk = await engine.storage.readFile('keys/desktop_secrets.enc');
    if (onDisk) secretsEnvelope = onDisk;
  }
  if (secretsEnvelope.byteLength === 0) {
    throw new Error('DESKTOP_SECRETS_MISSING: cannot decrypt X25519 pending_inbox items');
  }

  const secrets = await openDesktopSecrets({
    kEnc: engine.subkeys.kEnc,
    householdId: engine.householdId,
    envelope: secretsEnvelope,
  });
  const privPkcs8 = base64ToBytes(secrets.inboxPrivKeyPkcs8B64);
  const pubRaw = base64ToBytes(secrets.inboxPubKeyX25519B64);

  const items: DecryptedInboxItemV2[] = [];
  const failedItems: Array<{ inboxId: string; error: string }> = [];

  try {
    for (const row of pendingRows) {
      try {
        const env = await transport.downloadStorageObject(row.storagePath);
        if (!env) {
          failedItems.push({ inboxId: row.id, error: `Missing inbox object: ${row.storagePath}` });
          continue;
        }
        const opened = await openHlv2MailSlot({
          inboxPrivateKeyPkcs8: privPkcs8,
          inboxPublicKeyRaw: pubRaw,
          envelope: env,
          expectedHouseholdId: engine.householdId,
          expectedInboxId: row.id,
        });
        items.push(decodeMailSlotPlaintextV2(opened.plaintext, row.id, row.createdAt));
      } catch (err) {
        failedItems.push({
          inboxId: row.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    zeroizeBytes(privPkcs8);
  }

  return { items, failedItems };
}

export async function acknowledgePendingInboxItem(
  transport: CloudSyncTransportV2,
  householdId: string,
  inboxId: string,
  status: 'processed' | 'dismissed',
  deleteCiphertextObject = true,
): Promise<void> {
  await transport.updatePendingInboxStatus(householdId, inboxId, status);
  if (deleteCiphertextObject) {
    await transport.deleteStorageObjects([storagePathForInboxItem(householdId, inboxId)]);
  }
}
