/**
 * Local storage contract & in-memory implementation for the read-only
 * iPhone Companion PWA (`M5b` / `SPEC-v2.md` §3.3, §4.1–§4.3).
 * Stores ONLY public pairing pins, session tokens, monotonic trust state,
 * encrypted `Kind=2/1/3` caches, and ciphertext-only `Kind=4` outbox envelopes.
 */

import type { KeyringJsonV6 } from '../crypto/keyring';
import type { LocalDevicePrfRecord } from '../crypto/prfWrap';
import type { CloudVaultCommandRowV2 } from '../sync/syncTypesV2';

export const DEFAULT_BLOB_CACHE_LIMIT = 32;

export interface PairedCompanionProfileV2 {
  format: 'HLV2-COMPANION-PROFILE';
  version: 2;
  syncUrl: string;
  publishableKey: string;
  householdId: string;
  pinnedInboxPubKeyX25519B64: string;
  pairedAt: string;
  email?: string;
}

export interface SavedSupabaseSessionV2 {
  accessToken: string;
  refreshToken: string;
  userId: string;
  savedAt: string;
}

export interface PwaTrustStateV2 {
  format: 'HLV2-PWA-TRUST';
  version: 2;
  householdId: string;
  highestSeenSeq: number;
  highestSeenCommandHash: string;
  minKeyringVersion: number;
  updatedAt: string;
}

export interface CachedCloudCiphertextSnapshotV2 {
  householdId: string;
  fetchedAt: string;
  latestSeq: number;
  latestCommandHash: string;
  keyringVersion: number;
  keyring: KeyringJsonV6;
  checkpointId: string;
  checkpointSeq: number;
  checkpointCommandChainHash: string;
  checkpointSha256Hex: string;
  checkpointEnvelope: Uint8Array<ArrayBuffer>;
  tailCommands: CloudVaultCommandRowV2[];
}

/** Ciphertext-only outbox record — NEVER stores plaintext bytes or filenames. */
export interface QueuedMailSlotItemV2 {
  inboxId: string;
  householdId: string;
  envelope: Uint8Array<ArrayBuffer>;
  paddedByteSize: number;
  queuedAt: string;
  attempts: number;
  lastError?: string;
}

export interface CachedBlobEntryV2 {
  blobId: string;
  envelope: Uint8Array<ArrayBuffer>;
  lastAccessedAt: string;
}

export interface CompanionLocalStoreV2 {
  readProfile(): Promise<PairedCompanionProfileV2 | null>;
  writeProfile(profile: PairedCompanionProfileV2): Promise<void>;
  readSession(): Promise<SavedSupabaseSessionV2 | null>;
  writeSession(session: SavedSupabaseSessionV2 | null): Promise<void>;
  readPrfRecord(householdId: string): Promise<LocalDevicePrfRecord | null>;
  writePrfRecord(record: LocalDevicePrfRecord): Promise<void>;
  deletePrfRecord(householdId: string): Promise<void>;
  readTrustState(householdId: string): Promise<PwaTrustStateV2 | null>;
  writeTrustState(state: PwaTrustStateV2): Promise<void>;
  readSnapshot(householdId: string): Promise<CachedCloudCiphertextSnapshotV2 | null>;
  writeSnapshot(snapshot: CachedCloudCiphertextSnapshotV2): Promise<void>;
  readCachedBlobEnvelope(blobId: string): Promise<Uint8Array<ArrayBuffer> | null>;
  writeCachedBlobEnvelope(blobId: string, envelope: Uint8Array): Promise<void>;
  listOutbox(): Promise<QueuedMailSlotItemV2[]>;
  putOutboxItem(item: QueuedMailSlotItemV2): Promise<void>;
  deleteOutboxItem(inboxId: string): Promise<void>;
  clearAllCache(): Promise<void>;
  clearAll(): Promise<void>;
}

function copyBytes(src: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(src.byteLength));
  out.set(src);
  return out;
}

export class MemoryCompanionLocalStoreV2 implements CompanionLocalStoreV2 {
  private profile: PairedCompanionProfileV2 | null = null;
  private session: SavedSupabaseSessionV2 | null = null;
  private prfRecords = new Map<string, LocalDevicePrfRecord>();
  private trustStates = new Map<string, PwaTrustStateV2>();
  private snapshots = new Map<string, CachedCloudCiphertextSnapshotV2>();
  private blobs = new Map<string, CachedBlobEntryV2>();
  private outbox = new Map<string, QueuedMailSlotItemV2>();
  private maxCachedBlobs: number;

  constructor(maxCachedBlobs = DEFAULT_BLOB_CACHE_LIMIT) {
    this.maxCachedBlobs = maxCachedBlobs;
  }

  async readProfile(): Promise<PairedCompanionProfileV2 | null> {
    return this.profile ? { ...this.profile } : null;
  }

  async writeProfile(profile: PairedCompanionProfileV2): Promise<void> {
    this.profile = { ...profile, householdId: profile.householdId.toLowerCase() };
  }

  async readSession(): Promise<SavedSupabaseSessionV2 | null> {
    return this.session ? { ...this.session } : null;
  }

  async writeSession(session: SavedSupabaseSessionV2 | null): Promise<void> {
    this.session = session ? { ...session } : null;
  }

  async readPrfRecord(householdId: string): Promise<LocalDevicePrfRecord | null> {
    const rec = this.prfRecords.get(householdId.toLowerCase());
    return rec ? { ...rec } : null;
  }

  async writePrfRecord(record: LocalDevicePrfRecord): Promise<void> {
    this.prfRecords.set(record.householdId.toLowerCase(), { ...record });
  }

  async deletePrfRecord(householdId: string): Promise<void> {
    this.prfRecords.delete(householdId.toLowerCase());
  }

  async readTrustState(householdId: string): Promise<PwaTrustStateV2 | null> {
    const state = this.trustStates.get(householdId.toLowerCase());
    return state ? { ...state } : null;
  }

  async writeTrustState(state: PwaTrustStateV2): Promise<void> {
    this.trustStates.set(state.householdId.toLowerCase(), { ...state });
  }

  async readSnapshot(householdId: string): Promise<CachedCloudCiphertextSnapshotV2 | null> {
    const snap = this.snapshots.get(householdId.toLowerCase());
    if (!snap) return null;
    return {
      ...snap,
      keyring: structuredClone(snap.keyring),
      checkpointEnvelope: copyBytes(snap.checkpointEnvelope),
      tailCommands: snap.tailCommands.map((c) => ({ ...c })),
    };
  }

  async writeSnapshot(snapshot: CachedCloudCiphertextSnapshotV2): Promise<void> {
    this.snapshots.set(snapshot.householdId.toLowerCase(), {
      ...snapshot,
      keyring: structuredClone(snapshot.keyring),
      checkpointEnvelope: copyBytes(snapshot.checkpointEnvelope),
      tailCommands: snapshot.tailCommands.map((c) => ({ ...c })),
    });
  }

  async readCachedBlobEnvelope(blobId: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const key = blobId.toLowerCase();
    const entry = this.blobs.get(key);
    if (!entry) return null;
    entry.lastAccessedAt = new Date().toISOString();
    return copyBytes(entry.envelope);
  }

  async writeCachedBlobEnvelope(blobId: string, envelope: Uint8Array): Promise<void> {
    const key = blobId.toLowerCase();
    this.blobs.set(key, {
      blobId: key,
      envelope: copyBytes(envelope),
      lastAccessedAt: new Date().toISOString(),
    });
    if (this.blobs.size > this.maxCachedBlobs) {
      const oldest = [...this.blobs.values()].sort((a, b) =>
        a.lastAccessedAt.localeCompare(b.lastAccessedAt),
      );
      while (this.blobs.size > this.maxCachedBlobs && oldest.length > 0) {
        const drop = oldest.shift()!;
        this.blobs.delete(drop.blobId);
      }
    }
  }

  async listOutbox(): Promise<QueuedMailSlotItemV2[]> {
    return [...this.outbox.values()]
      .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt))
      .map((item) => ({ ...item, envelope: copyBytes(item.envelope) }));
  }

  async putOutboxItem(item: QueuedMailSlotItemV2): Promise<void> {
    this.outbox.set(item.inboxId.toLowerCase(), {
      ...item,
      inboxId: item.inboxId.toLowerCase(),
      householdId: item.householdId.toLowerCase(),
      envelope: copyBytes(item.envelope),
    });
  }

  async deleteOutboxItem(inboxId: string): Promise<void> {
    this.outbox.delete(inboxId.toLowerCase());
  }

  async clearAllCache(): Promise<void> {
    this.snapshots.clear();
    this.blobs.clear();
  }

  async clearAll(): Promise<void> {
    this.profile = null;
    this.session = null;
    this.prfRecords.clear();
    this.trustStates.clear();
    this.snapshots.clear();
    this.blobs.clear();
    this.outbox.clear();
  }
}
