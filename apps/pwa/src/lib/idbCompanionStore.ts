/**
 * Browser IndexedDB implementation of `CompanionLocalStoreV2` (`M5b`).
 * Stores ONLY public pairing pins, Supabase session token, monotonic trust state,
 * encrypted `Kind=2/1/3` caches, and ciphertext-only `Kind=4` outbox envelopes.
 */

import {
  type CachedBlobEntryV2,
  type CachedCloudCiphertextSnapshotV2,
  type CompanionLocalStoreV2,
  DEFAULT_BLOB_CACHE_LIMIT,
  type LocalDevicePrfRecord,
  type PairedCompanionProfileV2,
  type PwaTrustStateV2,
  type QueuedMailSlotItemV2,
  type SavedSupabaseSessionV2,
} from '../../../../packages/core/src/index';

const DB_NAME = 'hlv2_companion_v2';
const DB_VERSION = 1;

const STORES = {
  kv: 'kv',
  prf: 'prf',
  trust: 'trust',
  snapshots: 'snapshots',
  blobs: 'blobs',
  outbox: 'outbox',
} as const;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORES.kv)) db.createObjectStore(STORES.kv);
      if (!db.objectStoreNames.contains(STORES.prf)) db.createObjectStore(STORES.prf);
      if (!db.objectStoreNames.contains(STORES.trust)) db.createObjectStore(STORES.trust);
      if (!db.objectStoreNames.contains(STORES.snapshots)) db.createObjectStore(STORES.snapshots);
      if (!db.objectStoreNames.contains(STORES.blobs)) db.createObjectStore(STORES.blobs);
      if (!db.objectStoreNames.contains(STORES.outbox)) db.createObjectStore(STORES.outbox);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

function idbGet<T>(storeName: string, key: string): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result as T | undefined);
        req.onerror = () => reject(req.error ?? new Error(`IDB get failed: ${storeName}/${key}`));
        tx.oncomplete = () => db.close();
      }),
  );
}

function idbPut<T>(storeName: string, key: string, value: T): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value, key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error ?? new Error(`IDB put failed: ${storeName}/${key}`));
      }),
  );
}

function idbDelete(storeName: string, key: string): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error ?? new Error(`IDB delete failed: ${storeName}/${key}`));
      }),
  );
}

function idbGetAll<T>(storeName: string): Promise<T[]> {
  return openDb().then(
    (db) =>
      new Promise<T[]>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve((req.result ?? []) as T[]);
        req.onerror = () => reject(req.error ?? new Error(`IDB getAll failed: ${storeName}`));
        tx.oncomplete = () => db.close();
      }),
  );
}

function idbClear(storeName: string): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).clear();
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error ?? new Error(`IDB clear failed: ${storeName}`));
      }),
  );
}

function toExactArrayBuffer(src: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(src.byteLength));
  out.set(src);
  return out;
}

export class IndexedDbCompanionStoreV2 implements CompanionLocalStoreV2 {
  private maxCachedBlobs: number;

  constructor(maxCachedBlobs = DEFAULT_BLOB_CACHE_LIMIT) {
    this.maxCachedBlobs = maxCachedBlobs;
  }

  async readProfile(): Promise<PairedCompanionProfileV2 | null> {
    return (await idbGet<PairedCompanionProfileV2>(STORES.kv, 'profile')) ?? null;
  }

  async writeProfile(profile: PairedCompanionProfileV2): Promise<void> {
    await idbPut(STORES.kv, 'profile', { ...profile, householdId: profile.householdId.toLowerCase() });
  }

  async readSession(): Promise<SavedSupabaseSessionV2 | null> {
    return (await idbGet<SavedSupabaseSessionV2>(STORES.kv, 'session')) ?? null;
  }

  async writeSession(session: SavedSupabaseSessionV2 | null): Promise<void> {
    if (!session) await idbDelete(STORES.kv, 'session');
    else await idbPut(STORES.kv, 'session', session);
  }

  async readPrfRecord(householdId: string): Promise<LocalDevicePrfRecord | null> {
    return (await idbGet<LocalDevicePrfRecord>(STORES.prf, householdId.toLowerCase())) ?? null;
  }

  async writePrfRecord(record: LocalDevicePrfRecord): Promise<void> {
    await idbPut(STORES.prf, record.householdId.toLowerCase(), record);
  }

  async deletePrfRecord(householdId: string): Promise<void> {
    await idbDelete(STORES.prf, householdId.toLowerCase());
  }

  async readTrustState(householdId: string): Promise<PwaTrustStateV2 | null> {
    return (await idbGet<PwaTrustStateV2>(STORES.trust, householdId.toLowerCase())) ?? null;
  }

  async writeTrustState(state: PwaTrustStateV2): Promise<void> {
    await idbPut(STORES.trust, state.householdId.toLowerCase(), state);
  }

  async readSnapshot(householdId: string): Promise<CachedCloudCiphertextSnapshotV2 | null> {
    const snap = await idbGet<CachedCloudCiphertextSnapshotV2>(
      STORES.snapshots,
      householdId.toLowerCase(),
    );
    if (!snap) return null;
    return { ...snap, checkpointEnvelope: toExactArrayBuffer(snap.checkpointEnvelope) };
  }

  async writeSnapshot(snapshot: CachedCloudCiphertextSnapshotV2): Promise<void> {
    await idbPut(STORES.snapshots, snapshot.householdId.toLowerCase(), {
      ...snapshot,
      checkpointEnvelope: toExactArrayBuffer(snapshot.checkpointEnvelope),
    });
  }

  async readCachedBlobEnvelope(blobId: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const key = blobId.toLowerCase();
    const entry = await idbGet<CachedBlobEntryV2>(STORES.blobs, key);
    if (!entry) return null;
    await idbPut(STORES.blobs, key, { ...entry, lastAccessedAt: new Date().toISOString() });
    return toExactArrayBuffer(entry.envelope);
  }

  async writeCachedBlobEnvelope(blobId: string, envelope: Uint8Array): Promise<void> {
    const key = blobId.toLowerCase();
    await idbPut<CachedBlobEntryV2>(STORES.blobs, key, {
      blobId: key,
      envelope: toExactArrayBuffer(envelope),
      lastAccessedAt: new Date().toISOString(),
    });
    const all = await idbGetAll<CachedBlobEntryV2>(STORES.blobs);
    if (all.length > this.maxCachedBlobs) {
      all.sort((a, b) => a.lastAccessedAt.localeCompare(b.lastAccessedAt));
      const excess = all.length - this.maxCachedBlobs;
      for (let i = 0; i < excess; i++) {
        await idbDelete(STORES.blobs, all[i].blobId);
      }
    }
  }

  async listOutbox(): Promise<QueuedMailSlotItemV2[]> {
    const all = await idbGetAll<QueuedMailSlotItemV2>(STORES.outbox);
    return all
      .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt))
      .map((item) => ({ ...item, envelope: toExactArrayBuffer(item.envelope) }));
  }

  async putOutboxItem(item: QueuedMailSlotItemV2): Promise<void> {
    await idbPut(STORES.outbox, item.inboxId.toLowerCase(), {
      ...item,
      inboxId: item.inboxId.toLowerCase(),
      householdId: item.householdId.toLowerCase(),
      envelope: toExactArrayBuffer(item.envelope),
    });
  }

  async deleteOutboxItem(inboxId: string): Promise<void> {
    await idbDelete(STORES.outbox, inboxId.toLowerCase());
  }

  async clearAllCache(): Promise<void> {
    await idbClear(STORES.snapshots);
    await idbClear(STORES.blobs);
  }

  async clearAll(): Promise<void> {
    await Promise.all(Object.values(STORES).map((s) => idbClear(s)));
  }
}
