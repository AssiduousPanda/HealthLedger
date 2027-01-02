/**
 * Read-Only Cloud Ciphertext Pull, Verification, Offline Cache Hydration &
 * On-Demand `Kind=3` Blob Decryption for the iPhone Companion PWA (`M5b`).
 */

import {
  base64ToBytes,
  bytesToHex,
  bytesToUtf8,
  hmacSha256Bytes,
  sha256Hex,
  zeroizeBytes,
} from '../crypto/bytes';
import {
  deriveVaultSubkeys,
  openHlv2Standard,
  type VaultSubkeys,
  zeroizeSubkeys,
} from '../crypto/hlv2';
import {
  type KeyringJsonV6,
  unlockVaultWithPassphrase,
  unlockVaultWithRecoveryKey,
  verifyKeyringHmac,
} from '../crypto/keyring';
import { type LocalDevicePrfRecord, unwrapHmkWithPrfOutput } from '../crypto/prfWrap';
import type { SqliteDriver, SqliteDriverFactory } from '../engine/sqliteDriver';
import {
  applyWriteSetToSqlite,
  type SqlValue,
  type VaultCommandPayloadV2,
} from '../recovery/offlineVault';
import {
  type CloudSyncTransportV2,
  type CloudVaultCommandRowV2,
  storagePathForBlob,
} from '../sync/syncTypesV2';
import type {
  CachedCloudCiphertextSnapshotV2,
  CompanionLocalStoreV2,
} from './pwaVaultStoreV2';

export type CompanionUnlockCredentialV2 =
  | { mode: 'passphrase'; passphrase: string }
  | { mode: 'recovery'; recoveryKey: string }
  | { mode: 'prf'; prfRecord: LocalDevicePrfRecord; rpId: string; prfOutput: Uint8Array }
  | { mode: 'hmk'; hmk: Uint8Array };

export interface HydratedCompanionVaultV2 {
  db: SqliteDriver;
  hmk: Uint8Array<ArrayBuffer>;
  subkeys: VaultSubkeys;
  keyring: KeyringJsonV6;
  latestSeq: number;
  checkpointSeq: number;
  fetchedAt: string;
  usedOfflineCache: boolean;
  pinnedInboxKeyUpdated: boolean;
}

function asSqliteLike(db: SqliteDriver) {
  return {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => ({
      run: (...params: unknown[]) => db.run(sql, params as SqlValue[]),
    }),
  };
}

async function fetchPaginatedTailCommands(
  transport: CloudSyncTransportV2,
  householdId: string,
  afterSeq: number,
): Promise<CloudVaultCommandRowV2[]> {
  const all: CloudVaultCommandRowV2[] = [];
  let cursor = afterSeq;
  while (true) {
    const page = await transport.listVaultCommands({ householdId, afterSeq: cursor, limit: 500 });
    if (page.length === 0) break;
    all.push(...page);
    cursor = page[page.length - 1].seq;
    if (page.length < 500) break;
  }
  return all;
}

export async function pullCloudCiphertextSnapshotV2(params: {
  store: CompanionLocalStoreV2;
  transport: CloudSyncTransportV2;
  householdId: string;
  nowIso?: string;
}): Promise<CachedCloudCiphertextSnapshotV2> {
  const hh = params.householdId.toLowerCase();
  const fetchedAt = params.nowIso ?? new Date().toISOString();
  const remoteHh = await params.transport.getHousehold(hh);
  if (!remoteHh) {
    throw new Error(`HOUSEHOLD_NOT_FOUND: ${hh}`);
  }

  const checkpoints = (await params.transport.listVaultCheckpoints(hh)).sort(
    (a, b) => b.seq - a.seq,
  );
  const newestChk = checkpoints[0];
  if (!newestChk) {
    throw new Error('REMOTE_CHECKPOINT_MISSING: sync Desktop at least once before opening on phone');
  }

  const existing = await params.store.readSnapshot(hh);
  let checkpointEnvelope: Uint8Array<ArrayBuffer>;
  if (
    existing &&
    existing.checkpointId === newestChk.checkpointId &&
    existing.checkpointSha256Hex.toLowerCase() === newestChk.sha256Hex.toLowerCase()
  ) {
    checkpointEnvelope = existing.checkpointEnvelope;
  } else {
    const downloaded = await params.transport.downloadStorageObject(newestChk.storagePath);
    if (!downloaded) {
      throw new Error(`REMOTE_CHECKPOINT_OBJECT_MISSING: ${newestChk.storagePath}`);
    }
    const sha = await sha256Hex(downloaded);
    if (sha !== newestChk.sha256Hex.toLowerCase()) {
      throw new Error('REMOTE_CHECKPOINT_HASH_MISMATCH');
    }
    checkpointEnvelope = downloaded;
  }

  const tailCommands = await fetchPaginatedTailCommands(params.transport, hh, newestChk.seq);
  const snapshot: CachedCloudCiphertextSnapshotV2 = {
    householdId: hh,
    fetchedAt,
    latestSeq: remoteHh.latestSeq,
    latestCommandHash: remoteHh.latestCommandHash,
    keyringVersion: remoteHh.keyringVersion,
    keyring: remoteHh.keyring,
    checkpointId: newestChk.checkpointId,
    checkpointSeq: newestChk.seq,
    checkpointCommandChainHash: newestChk.commandChainHash,
    checkpointSha256Hex: newestChk.sha256Hex.toLowerCase(),
    checkpointEnvelope,
    tailCommands,
  };
  await params.store.writeSnapshot(snapshot);
  return snapshot;
}

export async function hydrateReadOnlyCompanionSqliteV2(params: {
  store: CompanionLocalStoreV2;
  householdId: string;
  credential: CompanionUnlockCredentialV2;
  sqliteFactory: SqliteDriverFactory;
  transport?: CloudSyncTransportV2 | null;
  refreshOnline?: boolean;
}): Promise<HydratedCompanionVaultV2> {
  const hh = params.householdId.toLowerCase();
  const cached = await params.store.readSnapshot(hh);

  let snapshot: CachedCloudCiphertextSnapshotV2 | null = cached;
  let usedOfflineCache = true;

  if (params.refreshOnline && params.transport) {
    try {
      snapshot = await pullCloudCiphertextSnapshotV2({
        store: params.store,
        transport: params.transport,
        householdId: hh,
      });
      usedOfflineCache = false;
    } catch (err) {
      if (!cached) throw err;
      snapshot = cached;
      usedOfflineCache = true;
    }
  }

  if (!snapshot) {
    throw new Error('NO_CACHED_SNAPSHOT: connect online once to download your encrypted ledger');
  }

  // 1. Unwrap HMK & derive subkeys; verify keyring HMAC BEFORE trusting any metadata
  let hmk: Uint8Array<ArrayBuffer>;
  let subkeys: VaultSubkeys;
  if (params.credential.mode === 'passphrase') {
    const unlocked = await unlockVaultWithPassphrase(snapshot.keyring, params.credential.passphrase);
    hmk = unlocked.hmk;
    subkeys = unlocked.subkeys;
  } else if (params.credential.mode === 'recovery') {
    const unlocked = await unlockVaultWithRecoveryKey(snapshot.keyring, params.credential.recoveryKey);
    hmk = unlocked.hmk;
    subkeys = unlocked.subkeys;
  } else if (params.credential.mode === 'hmk') {
    hmk = new Uint8Array(new ArrayBuffer(params.credential.hmk.byteLength));
    hmk.set(params.credential.hmk);
    subkeys = await deriveVaultSubkeys(hmk, base64ToBytes(snapshot.keyring.vaultHkdfSaltB64));
    const ok = await verifyKeyringHmac(snapshot.keyring, subkeys.kMetaMac);
    if (!ok) {
      zeroizeBytes(hmk);
      zeroizeSubkeys(subkeys);
      throw new Error('KEYRING_HMAC_INVALID: remote keyring failed HMAC verification');
    }
  } else {
    hmk = await unwrapHmkWithPrfOutput({
      record: params.credential.prfRecord,
      expectedHouseholdId: hh,
      expectedRpId: params.credential.rpId,
      prfOutput: params.credential.prfOutput,
    });
    subkeys = await deriveVaultSubkeys(hmk, base64ToBytes(snapshot.keyring.vaultHkdfSaltB64));
    const ok = await verifyKeyringHmac(snapshot.keyring, subkeys.kMetaMac);
    if (!ok) {
      zeroizeBytes(hmk);
      zeroizeSubkeys(subkeys);
      throw new Error('KEYRING_HMAC_INVALID: remote keyring failed HMAC verification');
    }
  }

  try {
    // 2. Enforce monotonic high-water mark & keyring version (anti-rollback)
    const trust = await params.store.readTrustState(hh);
    if (trust) {
      if (snapshot.keyring.keyringVersion < trust.minKeyringVersion) {
        throw new Error(
          `KEYRING_ROLLBACK_DETECTED: version ${snapshot.keyring.keyringVersion} < min ${trust.minKeyringVersion}`,
        );
      }
      if (
        snapshot.latestSeq < trust.highestSeenSeq ||
        (snapshot.latestSeq === trust.highestSeenSeq &&
          snapshot.latestCommandHash !== trust.highestSeenCommandHash)
      ) {
        throw new Error(
          `CHAIN_ROLLBACK_DETECTED: seq ${snapshot.latestSeq} < trusted ${trust.highestSeenSeq}`,
        );
      }
    }

    // 3. Authenticate checkpoint & decrypt SQLite bytes
    const chkSha = await sha256Hex(snapshot.checkpointEnvelope);
    if (chkSha !== snapshot.checkpointSha256Hex.toLowerCase()) {
      throw new Error('REMOTE_CHECKPOINT_HASH_MISMATCH');
    }
    const openedChk = await openHlv2Standard({
      key: subkeys.kEnc,
      envelope: snapshot.checkpointEnvelope,
      expectedKind: 2,
      expectedHouseholdId: hh,
      expectedObjectId: snapshot.checkpointId,
    });

    const db = params.sqliteFactory(openedChk.plaintext);
    let currentSeq = snapshot.checkpointSeq;
    let currentHash = snapshot.checkpointCommandChainHash;
    try {
      const sortedTail = [...snapshot.tailCommands].sort((a, b) => a.seq - b.seq);
      for (const row of sortedTail) {
        if (row.seq !== currentSeq + 1 || row.prevCommandHash !== currentHash) {
          throw new Error(`REMOTE_CHAIN_BROKEN at seq ${row.seq}`);
        }
        const env = base64ToBytes(row.envelopeB64);
        const actualSha = await sha256Hex(env);
        if (actualSha !== row.envelopeSha256.toLowerCase()) {
          throw new Error(`REMOTE_COMMAND_HASH_MISMATCH at seq ${row.seq}`);
        }
        const openedCmd = await openHlv2Standard({
          key: subkeys.kEnc,
          envelope: env,
          expectedKind: 1,
          expectedHouseholdId: hh,
          expectedObjectId: row.commandId,
        });
        const payload = JSON.parse(bytesToUtf8(openedCmd.plaintext)) as VaultCommandPayloadV2;
        applyWriteSetToSqlite(asSqliteLike(db), payload.writeSet);
        currentSeq = row.seq;
        currentHash = actualSha;
      }

      if (currentSeq !== snapshot.latestSeq || currentHash !== snapshot.latestCommandHash) {
        throw new Error(
          `REMOTE_HEAD_MISMATCH: reconstructed seq=${currentSeq}, expected seq=${snapshot.latestSeq}`,
        );
      }

      // 4. Advance pinned inbox_pk only after HMAC verification + higher keyringVersion
      let pinnedInboxKeyUpdated = false;
      const profile = await params.store.readProfile();
      if (
        profile &&
        profile.householdId === hh &&
        profile.pinnedInboxPubKeyX25519B64 !== snapshot.keyring.inboxPubKeyX25519B64 &&
        (!trust || snapshot.keyring.keyringVersion >= trust.minKeyringVersion)
      ) {
        await params.store.writeProfile({
          ...profile,
          pinnedInboxPubKeyX25519B64: snapshot.keyring.inboxPubKeyX25519B64,
        });
        pinnedInboxKeyUpdated = true;
      }

      // 5. Persist monotonic high-water mark
      await params.store.writeTrustState({
        format: 'HLV2-PWA-TRUST',
        version: 2,
        householdId: hh,
        highestSeenSeq: currentSeq,
        highestSeenCommandHash: currentHash,
        minKeyringVersion: snapshot.keyring.keyringVersion,
        updatedAt: new Date().toISOString(),
      });

      return {
        db,
        hmk,
        subkeys,
        keyring: snapshot.keyring,
        latestSeq: currentSeq,
        checkpointSeq: snapshot.checkpointSeq,
        fetchedAt: snapshot.fetchedAt,
        usedOfflineCache,
        pinnedInboxKeyUpdated,
      };
    } catch (err) {
      db.close();
      throw err;
    }
  } catch (err) {
    zeroizeBytes(hmk);
    zeroizeSubkeys(subkeys);
    throw err;
  }
}

export async function readAndDecryptCompanionBlobV2(params: {
  store: CompanionLocalStoreV2;
  transport: CloudSyncTransportV2 | null;
  householdId: string;
  subkeys: VaultSubkeys;
  db: SqliteDriver;
  blobId: string;
}): Promise<Uint8Array<ArrayBuffer>> {
  const hh = params.householdId.toLowerCase();
  const id = params.blobId.toLowerCase();
  const docRow = params.db.queryOne<{ file_hmac: string }>(
    'SELECT file_hmac FROM documents WHERE blob_id = ? LIMIT 1',
    [id],
  );
  if (!docRow?.file_hmac) {
    throw new Error(`DOCUMENT_NOT_FOUND_FOR_BLOB: ${id}`);
  }

  let envelope = await params.store.readCachedBlobEnvelope(id);
  if (!envelope) {
    if (!params.transport) {
      throw new Error('BLOB_NOT_CACHED_OFFLINE: connect online to download this document');
    }
    const downloaded = await params.transport.downloadStorageObject(storagePathForBlob(hh, id));
    if (!downloaded) {
      throw new Error(`REMOTE_BLOB_MISSING: ${id}`);
    }
    envelope = downloaded;
    await params.store.writeCachedBlobEnvelope(id, envelope);
  }

  const opened = await openHlv2Standard({
    key: params.subkeys.kBlob,
    envelope,
    expectedKind: 3,
    expectedHouseholdId: hh,
    expectedObjectId: id,
  });
  const mac = bytesToHex(await hmacSha256Bytes(params.subkeys.kHmac, opened.plaintext));
  if (mac !== String(docRow.file_hmac).toLowerCase()) {
    throw new Error(`BLOB_HMAC_MISMATCH: ${id}`);
  }
  return opened.plaintext;
}
