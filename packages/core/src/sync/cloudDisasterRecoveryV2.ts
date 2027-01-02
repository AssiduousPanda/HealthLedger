/**
 * Cloud-Only Disaster Recovery (`M5a` / `SPEC-v2.md` §9 — PC + Local Folder Lost).
 * Rebuilds a full local `VaultDirectory` + external `trust_state.json` from Supabase alone:
 * verifies `keyring.json` HMAC before trusting any remote checkpoint/command/blob, and
 * gracefully rotates the X25519 inbox keypair if `desktop_secrets.enc` is absent on cloud.
 */

import { base64ToBytes, bytesToUtf8, sha256Hex, utf8ToBytes, zeroizeBytes } from '../crypto/bytes';
import { openHlv2Standard, zeroizeSubkeys, type VaultSubkeys } from '../crypto/hlv2';
import { regenerateInboxKeypairForKeyring } from '../crypto/inboxKeyRotation';
import { signJcsHmacBase64 } from '../crypto/jcs';
import {
  type KeyringJsonV6,
  openDesktopSecrets,
  unlockVaultWithPassphrase,
  unlockVaultWithRecoveryKey,
} from '../crypto/keyring';
import { VaultEngine } from '../engine/commandEngine';
import type { SqliteDriver, SqliteDriverFactory } from '../engine/sqliteDriver';
import {
  applyWriteSetToSqlite,
  buildSignedHeadFile,
  type ManifestBlobEntry,
  type ManifestCommandEntry,
  padSeq10,
  type SqlValue,
  type VaultCommandPayloadV2,
  type VaultManifestV2,
} from '../recovery/offlineVault';
import { SCHEMA_USER_VERSION } from '../schema/sqliteDdl';
import type { ExternalTrustStore, VaultStorageAdapter } from '../storage/vaultFs';
import {
  type CloudRecoveryResultV2,
  type CloudSyncTransportV2,
  storagePathForBlob,
  storagePathForDesktopSecrets,
} from './syncTypesV2';

export type CloudRecoveryCredential =
  | { mode: 'passphrase'; passphrase: string }
  | { mode: 'recovery'; recoveryKey: string };

export interface RecoverVaultFromCloudOptions {
  transport: CloudSyncTransportV2;
  householdId?: string;
  credential: CloudRecoveryCredential;
  storage: VaultStorageAdapter;
  trustStore: ExternalTrustStore;
  sqliteFactory: SqliteDriverFactory;
  deviceId: string;
  nowIso?: string;
}

export interface RecoverVaultFromCloudOutput {
  engine: VaultEngine;
  hmk: Uint8Array<ArrayBuffer>;
  result: CloudRecoveryResultV2;
}

function asSqliteLike(db: SqliteDriver) {
  return {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => ({
      run: (...params: unknown[]) => db.run(sql, params as SqlValue[]),
    }),
  };
}

async function discoverSingleHouseholdId(
  transport: CloudSyncTransportV2,
  explicit?: string,
): Promise<string> {
  if (explicit && explicit.trim()) return explicit.trim().toLowerCase();
  throw new Error('HOUSEHOLD_ID_REQUIRED: provide the household UUID to recover from cloud');
}

export async function recoverVaultFromCloudOnly(
  opts: RecoverVaultFromCloudOptions,
): Promise<RecoverVaultFromCloudOutput> {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const householdId = await discoverSingleHouseholdId(opts.transport, opts.householdId);

  // 1. Fetch remote household & unwrap HMK (also verifies keyring HMAC-SHA256!)
  const remoteHh = await opts.transport.getHousehold(householdId);
  if (!remoteHh) {
    throw new Error(`HOUSEHOLD_NOT_FOUND: ${householdId}`);
  }

  let hmk: Uint8Array<ArrayBuffer>;
  let subkeys: VaultSubkeys;
  let keyring: KeyringJsonV6 = remoteHh.keyring;

  if (opts.credential.mode === 'passphrase') {
    const unlocked = await unlockVaultWithPassphrase(keyring, opts.credential.passphrase);
    hmk = unlocked.hmk;
    subkeys = unlocked.subkeys;
  } else {
    const unlocked = await unlockVaultWithRecoveryKey(keyring, opts.credential.recoveryKey);
    hmk = unlocked.hmk;
    subkeys = unlocked.subkeys;
  }

  try {
    // 2. Download & authenticate latest checkpoint
    const checkpoints = (await opts.transport.listVaultCheckpoints(householdId)).sort(
      (a, b) => b.seq - a.seq,
    );
    const baseChk = checkpoints[0];
    if (!baseChk) {
      throw new Error('REMOTE_CHECKPOINT_MISSING: no checkpoint found in vault_checkpoints');
    }
    const chkRaw = await opts.transport.downloadStorageObject(baseChk.storagePath);
    if (!chkRaw) {
      throw new Error(`REMOTE_CHECKPOINT_OBJECT_MISSING: ${baseChk.storagePath}`);
    }
    const chkSha = await sha256Hex(chkRaw);
    if (chkSha !== baseChk.sha256Hex.toLowerCase()) {
      throw new Error('REMOTE_CHECKPOINT_HASH_MISMATCH');
    }
    const openedChk = await openHlv2Standard({
      key: subkeys.kEnc,
      envelope: chkRaw,
      expectedKind: 2,
      expectedHouseholdId: householdId,
      expectedObjectId: baseChk.checkpointId,
    });
    const chkFile = `checkpoints/chk-${padSeq10(baseChk.seq)}-${baseChk.checkpointId}.enc`;
    await opts.storage.writeFileAtomic(chkFile, chkRaw);

    // 3. Download, verify & replay paginated tail commands up to remoteHh.latestSeq
    const tempDb = opts.sqliteFactory(openedChk.plaintext);
    let currentSeq = baseChk.seq;
    let currentHash = baseChk.commandChainHash;
    let commandsReplayed = 0;
    const manifestCommands: ManifestCommandEntry[] = [];
    let blobEntries: ManifestBlobEntry[] = [];
    let blobsRestored = 0;

    try {
      while (true) {
        const page = await opts.transport.listVaultCommands({
          householdId,
          afterSeq: currentSeq,
          limit: 500,
        });
        if (page.length === 0) break;
        for (const row of page) {
          if (row.seq !== currentSeq + 1 || row.prevCommandHash !== currentHash) {
            throw new Error(`REMOTE_CHAIN_BROKEN at seq ${row.seq}`);
          }
          const env = base64ToBytes(row.envelopeB64);
          const actualSha = await sha256Hex(env);
          if (actualSha !== row.envelopeSha256.toLowerCase()) {
            throw new Error(`REMOTE_COMMAND_HASH_MISMATCH at seq ${row.seq}`);
          }
          const opened = await openHlv2Standard({
            key: subkeys.kEnc,
            envelope: env,
            expectedKind: 1,
            expectedHouseholdId: householdId,
            expectedObjectId: row.commandId,
          });
          const payload = JSON.parse(bytesToUtf8(opened.plaintext)) as VaultCommandPayloadV2;
          const cmdPath = `commands/${payload.deviceId || 'cloud'}/cmd-${padSeq10(row.seq)}-${row.commandId}.enc`;
          await opts.storage.writeFileAtomic(cmdPath, env);
          applyWriteSetToSqlite(asSqliteLike(tempDb), payload.writeSet);
          manifestCommands.push({
            path: cmdPath,
            seq: row.seq,
            commandId: row.commandId,
            prevCommandHash: row.prevCommandHash,
            envelopeSha256: actualSha,
          });
          currentSeq = row.seq;
          currentHash = actualSha;
          commandsReplayed += 1;
        }
        if (page.length < 500) break;
      }

      if (currentSeq !== remoteHh.latestSeq || currentHash !== remoteHh.latestCommandHash) {
        throw new Error(
          `REMOTE_HEAD_MISMATCH: reconstructed seq=${currentSeq}, expected seq=${remoteHh.latestSeq}`,
        );
      }

      // 4. Download & verify all referenced document blobs
      const docRows = tempDb.queryAll<{
        blob_id: string;
        file_hmac: string;
        byte_size: number;
        padded_byte_size: number;
      }>(
        'SELECT DISTINCT blob_id, file_hmac, byte_size, padded_byte_size FROM documents WHERE blob_id IS NOT NULL',
      );
      blobEntries = [];
      for (const doc of docRows) {
        const blobId = String(doc.blob_id).toLowerCase();
        const prefix = blobId.replaceAll('-', '').slice(0, 2);
        const localPath = `blobs/${prefix}/${blobId}.enc`;
        const remotePath = storagePathForBlob(householdId, blobId);
        const rawBlob = await opts.transport.downloadStorageObject(remotePath);
        if (!rawBlob) {
          throw new Error(`REMOTE_BLOB_MISSING: ${remotePath}`);
        }
        // Verify Kind=3 AEAD tag & household/blob identity binding
        await openHlv2Standard({
          key: subkeys.kBlob,
          envelope: rawBlob,
          expectedKind: 3,
          expectedHouseholdId: householdId,
          expectedObjectId: blobId,
        });
        await opts.storage.writeFileAtomic(localPath, rawBlob);
        blobEntries.push({
          blobId,
          path: localPath,
          fileHmacHex: String(doc.file_hmac),
          byteSize: Number(doc.byte_size ?? 0),
          paddedByteSize: Number(doc.padded_byte_size ?? 0),
        });
        blobsRestored += 1;
      }
    } finally {
      tempDb.close();
    }

    // 5. Restore desktop_secrets.enc OR execute §9 graceful X25519 regeneration
    let desktopSecretsRestored = false;
    let inboxKeyRegenerated = false;
    let legacyInboxDismissedCount = 0;

    const remoteSecretsPath = storagePathForDesktopSecrets(householdId);
    const remoteSecrets = await opts.transport.downloadStorageObject(remoteSecretsPath);
    if (remoteSecrets && remoteSecrets.byteLength > 0) {
      await openDesktopSecrets({
        kEnc: subkeys.kEnc,
        householdId,
        envelope: remoteSecrets,
      });
      await opts.storage.writeFileAtomic('keys/desktop_secrets.enc', remoteSecrets);
      desktopSecretsRestored = true;
    } else {
      const rotated = await regenerateInboxKeypairForKeyring({
        keyring,
        subkeys,
        createdAt: nowIso,
      });
      await opts.transport.updateKeyring({
        householdId,
        expectedVersion: remoteHh.keyringVersion,
        keyring: rotated.keyring,
      });
      await opts.transport.uploadStorageObject(remoteSecretsPath, rotated.desktopSecretsEnvelope, {
        upsert: true,
      });
      await opts.storage.writeFileAtomic('keys/desktop_secrets.enc', rotated.desktopSecretsEnvelope);
      keyring = rotated.keyring;
      inboxKeyRegenerated = true;

      const legacyPending = await opts.transport.listPendingInbox(householdId, 'pending');
      for (const item of legacyPending) {
        await opts.transport.updatePendingInboxStatus(householdId, item.id, 'dismissed');
        legacyInboxDismissedCount += 1;
      }
    }

    // 6. Write keyring.json, signed head, signed manifest & fresh external trust_state.json
    await opts.storage.writeFileAtomic(
      'keys/keyring.json',
      utf8ToBytes(JSON.stringify(keyring, null, 2)),
    );
    const { path: headPath, head } = await buildSignedHeadFile({
      metaMacKey: subkeys.kMetaMac,
      householdId,
      deviceId: opts.deviceId,
      seq: currentSeq,
      commandHash: currentHash,
      createdAt: nowIso,
    });
    await opts.storage.writeFileAtomic(headPath, utf8ToBytes(JSON.stringify(head, null, 2)));

    const unsignedManifest: Omit<VaultManifestV2, 'manifestHmacB64'> = {
      format: 'HLV2-MANIFEST',
      version: 2,
      householdId,
      vaultHkdfSaltB64: keyring.vaultHkdfSaltB64,
      schemaUserVersion: SCHEMA_USER_VERSION,
      createdAt: nowIso,
      latestSeq: currentSeq,
      latestCommandHash: currentHash,
      checkpointFile: chkFile,
      checkpointSeq: baseChk.seq,
      checkpointId: baseChk.checkpointId,
      checkpointSha256: baseChk.sha256Hex,
      ...(baseChk.seq > 0 ? { checkpointCommandHash: baseChk.commandChainHash } : {}),
      commandFiles: manifestCommands,
      blobs: blobEntries,
    };
    const manifestHmacB64 = await signJcsHmacBase64(
      subkeys.kMetaMac,
      unsignedManifest as unknown as Record<string, unknown>,
    );
    await opts.storage.writeFileAtomic(
      'manifest.json',
      utf8ToBytes(JSON.stringify({ ...unsignedManifest, manifestHmacB64 }, null, 2)),
    );

    await opts.trustStore.writeTrustState({
      format: 'HLV2-TRUST-STATE',
      version: 2,
      householdId,
      highestSeenSeq: currentSeq,
      highestSeenCommandHash: currentHash,
      minKeyringVersion: keyring.keyringVersion,
      updatedAt: nowIso,
    });

    const engine = await VaultEngine.open({
      storage: opts.storage,
      trustStore: opts.trustStore,
      sqliteFactory: opts.sqliteFactory,
      deviceId: opts.deviceId,
      subkeys,
    });

    const pendingInbox = await opts.transport.listPendingInbox(householdId, 'pending');
    return {
      engine,
      hmk,
      result: {
        householdId,
        checkpointSeq: baseChk.seq,
        latestSeq: currentSeq,
        keyringVersion: keyring.keyringVersion,
        commandsReplayed,
        blobsRestored,
        desktopSecretsRestored,
        inboxKeyRegenerated,
        legacyInboxDismissedCount,
        pendingInboxCount: pendingInbox.length,
      },
    };
  } catch (err) {
    zeroizeBytes(hmk);
    zeroizeSubkeys(subkeys);
    throw err;
  }
}
