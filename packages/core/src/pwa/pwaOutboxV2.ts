/**
 * Locked `X25519` (`HLV2 Kind=4`) Outbox Capture & Flush (`M5b`).
 * Captures receipts/PDFs with zero `HMK` in memory using the pinned household
 * `inboxPubKeyX25519B64`, stores ONLY ciphertext in local outbox storage, and
 * flushes to Supabase Storage + `pending_inbox` when online.
 */

import { base64ToBytes, zeroizeBytes } from '../crypto/bytes';
import { sealHlv2MailSlot } from '../crypto/hlv2';
import {
  type CloudSyncTransportV2,
  encodeMailSlotPlaintextV2,
  storagePathForInboxItem,
} from '../sync/syncTypesV2';
import type {
  CompanionLocalStoreV2,
  PairedCompanionProfileV2,
  QueuedMailSlotItemV2,
} from './pwaVaultStoreV2';

export interface FlushOutboxResultV2 {
  uploaded: number;
  remaining: number;
  failed: Array<{ inboxId: string; error: string }>;
}

export async function captureToLockedOutboxV2(params: {
  store: CompanionLocalStoreV2;
  profile: PairedCompanionProfileV2;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  source?: string;
  inboxId?: string;
  capturedAt?: string;
}): Promise<QueuedMailSlotItemV2> {
  const pubRaw = base64ToBytes(params.profile.pinnedInboxPubKeyX25519B64);
  if (pubRaw.byteLength !== 32) {
    throw new Error('INVALID_PINNED_INBOX_PUBKEY: re-pair this device using the Desktop QR code');
  }
  const inboxId = (params.inboxId ?? crypto.randomUUID()).toLowerCase();
  const capturedAt = params.capturedAt ?? new Date().toISOString();
  const framed = encodeMailSlotPlaintextV2({
    fileName: params.fileName,
    mimeType: params.mimeType,
    capturedAt,
    source: params.source ?? 'iphone_pwa',
    bytes: params.bytes,
  });

  let sealed: Awaited<ReturnType<typeof sealHlv2MailSlot>>;
  try {
    sealed = await sealHlv2MailSlot({
      householdId: params.profile.householdId,
      inboxId,
      inboxPublicKeyRaw: pubRaw,
      plaintext: framed,
      compress: framed.byteLength > 256,
    });
  } finally {
    zeroizeBytes(framed);
  }

  const item: QueuedMailSlotItemV2 = {
    inboxId,
    householdId: params.profile.householdId.toLowerCase(),
    envelope: sealed.envelope,
    paddedByteSize: sealed.paddedByteSize,
    queuedAt: capturedAt,
    attempts: 0,
  };
  await params.store.putOutboxItem(item);
  return item;
}

export async function flushLockedOutboxV2(params: {
  store: CompanionLocalStoreV2;
  transport: CloudSyncTransportV2;
  householdId: string;
}): Promise<FlushOutboxResultV2> {
  const queue = await params.store.listOutbox();
  const hh = params.householdId.toLowerCase();
  let uploaded = 0;
  const failed: Array<{ inboxId: string; error: string }> = [];

  for (const item of queue) {
    if (item.householdId !== hh) continue;
    const storagePath = storagePathForInboxItem(hh, item.inboxId);
    try {
      await params.transport.uploadStorageObject(storagePath, item.envelope, { upsert: false });
      await params.transport.insertPendingInbox({
        id: item.inboxId,
        householdId: hh,
        storagePath,
        paddedByteSize: item.paddedByteSize,
        status: 'pending',
      });
      await params.store.deleteOutboxItem(item.inboxId);
      uploaded += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await params.store.putOutboxItem({
        ...item,
        attempts: item.attempts + 1,
        lastError: msg,
      });
      failed.push({ inboxId: item.inboxId, error: msg });
    }
  }

  const remaining = (await params.store.listOutbox()).filter((i) => i.householdId === hh).length;
  return { uploaded, remaining, failed };
}
