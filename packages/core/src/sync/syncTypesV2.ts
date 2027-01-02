/**
 * Transport-abstracted types, Mail-Slot framing (`HLV2-INBOX-V2`), and 1-QR Companion
 * pairing payload validators for HealthLedger Vault v2 (`M5a` / `SPEC-v2.md` §6, §9, §11).
 */

import { base64ToBytes, bytesToUtf8, concatBytes, utf8ToBytes } from '../crypto/bytes';
import type { KeyringJsonV6 } from '../crypto/keyring';

export const PHI_VAULT_BUCKET = 'phi-vault';
export const ROLLING_CHECKPOINT_RETENTION_COUNT = 3;
export const MAIL_SLOT_FRAME_PREFIX = 'HLV2-INBOX-V2\n';

export interface CloudHouseholdRowV2 {
  id: string;
  latestSeq: number;
  latestCommandHash: string;
  keyringVersion: number;
  keyring: KeyringJsonV6;
  inboxPubKeyX25519B64: string;
  updatedAt?: string;
}

export interface CloudVaultCommandRowV2 {
  householdId: string;
  seq: number;
  commandId: string;
  prevCommandHash: string;
  envelopeSha256: string;
  envelopeB64: string;
  createdAt?: string;
}

export interface CloudVaultCheckpointRowV2 {
  householdId: string;
  checkpointId: string;
  seq: number;
  commandChainHash: string;
  storagePath: string;
  sha256Hex: string;
  byteSize: number;
  createdAt?: string;
}

export interface CloudPendingInboxRowV2 {
  id: string;
  householdId: string;
  storagePath: string;
  paddedByteSize: number;
  status: 'pending' | 'processed' | 'dismissed';
  createdAt: string;
}

export interface PushVaultCommandInputV2 {
  seq: number;
  command_id: string;
  prev_command_hash: string;
  envelope_sha256: string;
  envelope_b64: string;
}

export interface PushVaultCommandsResultV2 {
  latest_seq: number;
  latest_command_hash: string;
  accepted: number;
}

export interface CloudSyncTransportV2 {
  getHousehold(householdId: string): Promise<CloudHouseholdRowV2 | null>;
  bootstrapHousehold(params: {
    householdId: string;
    genesisHash: string;
    keyring: KeyringJsonV6;
    inboxPubKeyX25519B64: string;
  }): Promise<void>;
  updateKeyring(params: {
    householdId: string;
    expectedVersion: number;
    keyring: KeyringJsonV6;
  }): Promise<void>;
  pushVaultCommands(params: {
    householdId: string;
    commands: PushVaultCommandInputV2[];
  }): Promise<PushVaultCommandsResultV2>;
  listVaultCommands(params: {
    householdId: string;
    afterSeq: number;
    limit?: number;
  }): Promise<CloudVaultCommandRowV2[]>;
  listVaultCheckpoints(householdId: string): Promise<CloudVaultCheckpointRowV2[]>;
  upsertVaultCheckpoint(row: CloudVaultCheckpointRowV2): Promise<void>;
  deleteVaultCheckpoint(householdId: string, checkpointId: string): Promise<void>;
  listPendingInbox(
    householdId: string,
    status?: 'pending' | 'processed' | 'dismissed',
  ): Promise<CloudPendingInboxRowV2[]>;
  insertPendingInbox(row: Omit<CloudPendingInboxRowV2, 'createdAt'>): Promise<void>;
  updatePendingInboxStatus(
    householdId: string,
    inboxId: string,
    status: 'pending' | 'processed' | 'dismissed',
  ): Promise<void>;
  uploadStorageObject(
    storagePath: string,
    bytes: Uint8Array,
    opts?: { upsert?: boolean; contentType?: string },
  ): Promise<void>;
  downloadStorageObject(storagePath: string): Promise<Uint8Array<ArrayBuffer> | null>;
  deleteStorageObjects(storagePaths: string[]): Promise<void>;
  listStoragePaths(prefix: string): Promise<string[]>;
}

export interface SyncRunResultV2 {
  bootstrapped: boolean;
  keyringDirection: 'none' | 'pushed' | 'pulled';
  commandsPushed: number;
  commandsPulled: number;
  blobsUploaded: number;
  blobsDownloaded: number;
  desktopSecretsUploaded: boolean;
  checkpointUploaded: boolean;
  checkpointsPruned: number;
  checkpointsRetained: number;
  forkResolved: boolean;
  quarantineFolder?: string;
  quarantinedCount?: number;
  latestSeq: number;
  latestCommandHash: string;
  pendingInboxCount: number;
}

export interface CloudRecoveryResultV2 {
  householdId: string;
  checkpointSeq: number;
  latestSeq: number;
  keyringVersion: number;
  commandsReplayed: number;
  blobsRestored: number;
  desktopSecretsRestored: boolean;
  inboxKeyRegenerated: boolean;
  legacyInboxDismissedCount: number;
  pendingInboxCount: number;
}

export interface QrCompanionPairingPayloadV2 {
  format: 'HLV2-QR-PAIRING';
  version: 2;
  syncUrl: string;
  publishableKey: string;
  householdId: string;
  inboxPubKeyX25519B64: string;
}

export interface DecryptedInboxItemV2 {
  inboxId: string;
  fileName: string;
  mimeType: string;
  capturedAt: string;
  source: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface MailSlotFrameMetadataV2 {
  fileName: string;
  mimeType: string;
  capturedAt: string;
  source?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sniffMimeTypeAndExt(bytes: Uint8Array): { mimeType: string; ext: string } {
  if (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return { mimeType: 'application/pdf', ext: 'pdf' };
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  return { mimeType: 'application/octet-stream', ext: 'bin' };
}

export function encodeMailSlotPlaintextV2(params: {
  fileName: string;
  mimeType: string;
  capturedAt?: string;
  source?: string;
  bytes: Uint8Array;
}): Uint8Array<ArrayBuffer> {
  const prefix = utf8ToBytes(MAIL_SLOT_FRAME_PREFIX);
  const meta: MailSlotFrameMetadataV2 = {
    fileName: params.fileName.trim() || 'mobile-capture.bin',
    mimeType: params.mimeType.trim() || 'application/octet-stream',
    capturedAt: params.capturedAt ?? new Date().toISOString(),
    source: params.source ?? 'iphone_pwa',
  };
  const metaBytes = utf8ToBytes(JSON.stringify(meta));
  const lenBytes = new Uint8Array(new ArrayBuffer(4));
  new DataView(lenBytes.buffer).setUint32(0, metaBytes.byteLength, false);
  return concatBytes(prefix, lenBytes, metaBytes, params.bytes);
}

export function decodeMailSlotPlaintextV2(
  plaintext: Uint8Array,
  fallbackInboxId: string,
  fallbackCreatedAt = new Date().toISOString(),
): DecryptedInboxItemV2 {
  const prefix = utf8ToBytes(MAIL_SLOT_FRAME_PREFIX);
  const hasPrefix =
    plaintext.byteLength >= prefix.byteLength + 4 &&
    prefix.every((b, idx) => plaintext[idx] === b);

  if (hasPrefix) {
    const metaOffset = prefix.byteLength;
    const view = new DataView(plaintext.buffer, plaintext.byteOffset + metaOffset, 4);
    const metaLen = view.getUint32(0, false);
    const dataStart = metaOffset + 4 + metaLen;
    if (metaLen > 0 && metaLen <= 65_536 && dataStart <= plaintext.byteLength) {
      try {
        const metaRaw = bytesToUtf8(plaintext.subarray(metaOffset + 4, dataStart));
        const meta = JSON.parse(metaRaw) as Partial<MailSlotFrameMetadataV2>;
        const body = new Uint8Array(new ArrayBuffer(plaintext.byteLength - dataStart));
        body.set(plaintext.subarray(dataStart));
        return {
          inboxId: fallbackInboxId,
          fileName: (meta.fileName && meta.fileName.trim()) || `inbox-${fallbackInboxId.slice(0, 8)}.bin`,
          mimeType: (meta.mimeType && meta.mimeType.trim()) || sniffMimeTypeAndExt(body).mimeType,
          capturedAt: meta.capturedAt ?? fallbackCreatedAt,
          source: meta.source ?? 'iphone_pwa',
          bytes: body,
        };
      } catch {
        // Fall through to raw-byte sniffing if metadata JSON is malformed
      }
    }
  }

  // Raw-byte Kind=4 compatibility (e.g., M2 resealed v1 pending_inbox items)
  const copy = new Uint8Array(new ArrayBuffer(plaintext.byteLength));
  copy.set(plaintext);
  const sniffed = sniffMimeTypeAndExt(copy);
  return {
    inboxId: fallbackInboxId,
    fileName: `inbox-${fallbackInboxId.slice(0, 8)}.${sniffed.ext}`,
    mimeType: sniffed.mimeType,
    capturedAt: fallbackCreatedAt,
    source: 'legacy_inbox',
    bytes: copy,
  };
}

export function validateSyncUrlV2(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('INVALID_SYNC_URL: enter a valid https:// Supabase project URL');
  }
  const isLocal =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocal) {
    throw new Error('INVALID_SYNC_URL: sync URL must use https:// (or http://localhost for testing)');
  }
  return trimmed;
}

export function buildQrCompanionPairingPayloadV2(params: {
  syncUrl: string;
  publishableKey: string;
  householdId: string;
  inboxPubKeyX25519B64: string;
}): QrCompanionPairingPayloadV2 {
  const syncUrl = validateSyncUrlV2(params.syncUrl);
  const publishableKey = params.publishableKey.trim();
  if (!publishableKey) throw new Error('PUBLISHABLE_KEY_REQUIRED');
  const householdId = params.householdId.trim().toLowerCase();
  if (!UUID_RE.test(householdId)) throw new Error('INVALID_HOUSEHOLD_ID');
  const pubRaw = base64ToBytes(params.inboxPubKeyX25519B64.trim());
  if (pubRaw.byteLength !== 32) {
    throw new Error('INVALID_INBOX_PUBKEY: expected 32-byte X25519 public key');
  }
  return {
    format: 'HLV2-QR-PAIRING',
    version: 2,
    syncUrl,
    publishableKey,
    householdId,
    inboxPubKeyX25519B64: params.inboxPubKeyX25519B64.trim(),
  };
}

export function parseQrCompanionPairingPayloadV2(rawJson: string): QrCompanionPairingPayloadV2 {
  const parsed = JSON.parse(rawJson) as Partial<QrCompanionPairingPayloadV2>;
  if (parsed.format !== 'HLV2-QR-PAIRING' || parsed.version !== 2) {
    throw new Error('INVALID_QR_PAIRING_PAYLOAD: unsupported format or version');
  }
  return buildQrCompanionPairingPayloadV2({
    syncUrl: String(parsed.syncUrl ?? ''),
    publishableKey: String(parsed.publishableKey ?? ''),
    householdId: String(parsed.householdId ?? ''),
    inboxPubKeyX25519B64: String(parsed.inboxPubKeyX25519B64 ?? ''),
  });
}

export function storagePathForBlob(householdId: string, blobId: string): string {
  const hh = householdId.toLowerCase();
  const id = blobId.toLowerCase();
  const prefix = id.replaceAll('-', '').slice(0, 2);
  return `${hh}/blobs/${prefix}/${id}.enc`;
}

export function storagePathForCheckpoint(householdId: string, checkpointFile: string): string {
  const base = checkpointFile.replace(/^checkpoints\//, '');
  return `${householdId.toLowerCase()}/checkpoints/${base}`;
}

export function storagePathForDesktopSecrets(householdId: string): string {
  return `${householdId.toLowerCase()}/secrets/desktop_secrets.enc`;
}

export function storagePathForInboxItem(householdId: string, inboxId: string): string {
  return `${householdId.toLowerCase()}/inbox/${inboxId.toLowerCase()}.enc`;
}
