/**
 * Desktop <-> Supabase Sync Orchestrator (`M5a` / `SPEC-v2.md` §6.1, §6.3, §6.5).
 * Handles idempotent `bootstrap_household`, `update_keyring`, batched `push_vault_commands`,
 * blob & `desktop_secrets.enc` mirroring, rolling-3 checkpoints, linear remote pull, and
 * automatic `cloud_wins` `resolveVaultFork` convergence on `HASH_OR_SEQ_CONFLICT`.
 */

import { base64ToBytes, bytesToBase64, bytesToUtf8, sha256Hex, utf8ToBytes } from '../crypto/bytes';
import { openHlv2Standard } from '../crypto/hlv2';
import { verifyKeyringHmac } from '../crypto/keyring';
import type { DiscoveredCommandRecord, VaultEngine } from '../engine/commandEngine';
import { resolveVaultFork } from '../engine/forkResolver';
import {
  applyWriteSetToSqlite,
  padSeq10,
  type VaultCommandPayloadV2,
} from '../recovery/offlineVault';
import {
  asSqliteLike,
  buildCloudForkSnapshot,
  discoverLocalCommandEnvelopes,
  ensureRemoteBlobsDownloaded,
  fetchAllRemoteCommands,
  findBlobIdsReferencedInDb,
  findTrueForkAncestorSeq,
  type LocalCommandEnvelopeRecord,
  resolveLinearChainFromDisk,
  syncMissingLocalBlobsToCloud,
} from './syncForkSnapshotV2';
import {
  type CloudSyncTransportV2,
  type PushVaultCommandInputV2,
  ROLLING_CHECKPOINT_RETENTION_COUNT,
  storagePathForCheckpoint,
  storagePathForDesktopSecrets,
  type SyncRunResultV2,
} from './syncTypesV2';

const MAX_PUSH_BATCH_SIZE = 100;

async function uploadAndPruneCheckpoints(
  engine: VaultEngine,
  transport: CloudSyncTransportV2,
): Promise<{ uploaded: boolean; pruned: number; retained: number }> {
  const hh = engine.householdId;
  const existing = await transport.listVaultCheckpoints(hh);
  let uploaded = false;
  if (!existing.some((c) => c.checkpointId === engine.checkpointId)) {
    const chkRaw = await engine.storage.readFile(engine.checkpointFile);
    if (!chkRaw) throw new Error(`Local checkpoint missing: ${engine.checkpointFile}`);
    const remotePath = storagePathForCheckpoint(hh, engine.checkpointFile);
    await transport.uploadStorageObject(remotePath, chkRaw, { upsert: false });
    await transport.upsertVaultCheckpoint({
      householdId: hh,
      checkpointId: engine.checkpointId,
      seq: engine.checkpointSeq,
      commandChainHash: engine.checkpointCommandHash,
      storagePath: remotePath,
      sha256Hex: engine.checkpointSha256,
      byteSize: chkRaw.byteLength,
    });
    uploaded = true;
  }

  const all = (await transport.listVaultCheckpoints(hh)).sort((a, b) => b.seq - a.seq);
  const toPrune = all.slice(ROLLING_CHECKPOINT_RETENTION_COUNT);
  if (toPrune.length > 0) {
    await transport.deleteStorageObjects(toPrune.map((c) => c.storagePath));
    for (const old of toPrune) {
      await transport.deleteVaultCheckpoint(hh, old.checkpointId);
    }
  }
  return {
    uploaded,
    pruned: toPrune.length,
    retained: Math.min(all.length, ROLLING_CHECKPOINT_RETENTION_COUNT),
  };
}

async function pushCommandRecordsInBatches(
  transport: CloudSyncTransportV2,
  householdId: string,
  chain: LocalCommandEnvelopeRecord[],
): Promise<number> {
  let pushed = 0;
  for (let i = 0; i < chain.length; i += MAX_PUSH_BATCH_SIZE) {
    const slice = chain.slice(i, i + MAX_PUSH_BATCH_SIZE);
    const batch: PushVaultCommandInputV2[] = slice.map((c) => ({
      seq: c.seq,
      command_id: c.commandId,
      prev_command_hash: c.prevCommandHash,
      envelope_sha256: c.envelopeSha256,
      envelope_b64: bytesToBase64(c.envelope),
    }));
    const res = await transport.pushVaultCommands({ householdId, commands: batch });
    pushed += res.accepted;
  }
  return pushed;
}

export async function syncVaultWithCloud(
  engine: VaultEngine,
  transport: CloudSyncTransportV2,
  opts?: { createCheckpointIfTailAtLeast?: number; nowIso?: string },
): Promise<SyncRunResultV2> {
  if (engine.status !== 'writable') {
    throw new Error(`VAULT_NOT_WRITABLE: cannot sync while status is ${engine.status}`);
  }
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  const hh = engine.householdId;
  const localEnvelopes = await discoverLocalCommandEnvelopes(engine);

  let bootstrapped = false;
  let keyringDirection: 'none' | 'pushed' | 'pulled' = 'none';
  let commandsPushed = 0;
  let commandsPulled = 0;
  let blobsUploaded = 0;
  let blobsDownloaded = 0;
  let desktopSecretsUploaded = false;
  let forkResolved = false;
  let quarantineFolder: string | undefined;
  let quarantinedCount: number | undefined;

  // 1. Bootstrap household if absent remotely
  let remote = await transport.getHousehold(hh);
  if (!remote) {
    let genesisHash = engine.currentCommandHash;
    if (engine.currentSeq > 0) {
      const seq1 = localEnvelopes.get(1)?.[0];
      if (!seq1) {
        throw new Error('BOOTSTRAP_MISSING_SEQ1_GENESIS: create a checkpoint or retain seq=1 before first sync');
      }
      genesisHash = seq1.prevCommandHash;
    }
    await transport.bootstrapHousehold({
      householdId: hh,
      genesisHash,
      keyring: engine.keyring,
      inboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
    });
    bootstrapped = true;
    remote = await transport.getHousehold(hh);
    if (!remote) throw new Error('BOOTSTRAP_HOUSEHOLD_FAILED: household missing after bootstrap');
  }

  // 2. Sync keyring.json (always HMAC-verify remote keyring before trusting!)
  if (!(await verifyKeyringHmac(remote.keyring, engine.subkeys.kMetaMac))) {
    throw new Error('REMOTE_KEYRING_HMAC_INVALID');
  }
  if (engine.keyring.keyringVersion > remote.keyringVersion) {
    for (let ver = remote.keyringVersion; ver < engine.keyring.keyringVersion; ver++) {
      await transport.updateKeyring({
        householdId: hh,
        expectedVersion: ver,
        keyring: { ...engine.keyring, keyringVersion: ver + 1 },
      });
    }
    keyringDirection = 'pushed';
  } else if (remote.keyringVersion > engine.keyring.keyringVersion) {
    if (remote.keyring.vaultHkdfSaltB64 !== engine.keyring.vaultHkdfSaltB64) {
      throw new Error('REMOTE_KEYRING_SALT_MISMATCH');
    }
    await engine.storage.writeFileAtomic('keys/keyring.json', utf8ToBytes(JSON.stringify(remote.keyring, null, 2)));
    engine.keyring = remote.keyring;
    await engine.trustStore.writeTrustState({
      format: 'HLV2-TRUST-STATE',
      version: 2,
      householdId: hh,
      highestSeenSeq: engine.currentSeq,
      highestSeenCommandHash: engine.currentCommandHash,
      minKeyringVersion: remote.keyringVersion,
      updatedAt: nowIso,
    });
    keyringDirection = 'pulled';
  }

  // 3. Mirror desktop_secrets.enc & upload missing blobs
  if (engine.desktopSecretsEnvelope.byteLength > 0) {
    await transport.uploadStorageObject(storagePathForDesktopSecrets(hh), engine.desktopSecretsEnvelope, {
      upsert: true,
    });
    desktopSecretsUploaded = true;
  }
  blobsUploaded = await syncMissingLocalBlobsToCloud(engine, transport);

  // 4. Push local tail / Pull linear remote tail / Resolve fork (Cloud always wins!)
  const handleFork = async (): Promise<void> => {
    const snap = await buildCloudForkSnapshot({
      engine,
      transport,
      remoteLatestSeq: remote!.latestSeq,
      remoteLatestHash: remote!.latestCommandHash,
      nowIso,
    });
    blobsDownloaded += snap.blobsDownloaded;
    commandsPulled += snap.commandsPulled;
    const forkAncestorSeq = await findTrueForkAncestorSeq(
      engine,
      transport,
      localEnvelopes,
      Math.min(engine.currentSeq, remote!.latestSeq),
    );
    const resolved = await resolveVaultFork(engine, {
      mode: 'cloud_wins',
      forkAncestorSeq,
      winningLatestSeq: remote!.latestSeq,
      winningLatestCommandHash: remote!.latestCommandHash,
      cloudSnapshot: snap.snapshot,
      nowIso,
    });
    forkResolved = true;
    quarantineFolder = resolved.quarantineFolder;
    quarantinedCount = resolved.quarantinedCount;

    const refreshed = await discoverLocalCommandEnvelopes(engine);
    const postChain = resolveLinearChainFromDisk(
      refreshed,
      remote!.latestSeq,
      remote!.latestCommandHash,
      engine.currentSeq,
    );
    if (postChain && postChain.length > 0) {
      commandsPushed += await pushCommandRecordsInBatches(transport, hh, postChain);
    }
  };

  if (engine.currentSeq > remote.latestSeq) {
    const chain = resolveLinearChainFromDisk(
      localEnvelopes,
      remote.latestSeq,
      remote.latestCommandHash,
      engine.currentSeq,
    );
    if (!chain) {
      await handleFork();
    } else {
      try {
        commandsPushed += await pushCommandRecordsInBatches(transport, hh, chain);
      } catch (err) {
        if (err instanceof Error && err.message.includes('HASH_OR_SEQ_CONFLICT')) {
          remote = (await transport.getHousehold(hh)) ?? remote;
          await handleFork();
        } else {
          throw err;
        }
      }
    }
  } else if (remote.latestSeq > engine.currentSeq) {
    const remoteRows = await fetchAllRemoteCommands(transport, hh, engine.currentSeq);
    const linear =
      remoteRows.length > 0 &&
      remoteRows[0].seq === engine.currentSeq + 1 &&
      remoteRows[0].prevCommandHash === engine.currentCommandHash;
    if (!linear) {
      await handleFork();
    } else {
      let prevHash = engine.currentCommandHash;
      let seq = engine.currentSeq;
      for (const row of remoteRows) {
        if (row.seq !== seq + 1 || row.prevCommandHash !== prevHash) {
          await handleFork();
          break;
        }
        const env = base64ToBytes(row.envelopeB64);
        const actualSha = await sha256Hex(env);
        if (actualSha !== row.envelopeSha256.toLowerCase()) {
          throw new Error(`REMOTE_COMMAND_HASH_MISMATCH at seq ${row.seq}`);
        }
        const opened = await openHlv2Standard({
          key: engine.subkeys.kEnc,
          envelope: env,
          expectedKind: 1,
          expectedHouseholdId: hh,
          expectedObjectId: row.commandId,
        });
        const payload = JSON.parse(bytesToUtf8(opened.plaintext)) as VaultCommandPayloadV2;
        const cmdPath = `commands/${payload.deviceId || 'cloud'}/cmd-${padSeq10(row.seq)}-${row.commandId}.enc`;
        await engine.storage.writeFileAtomic(cmdPath, env);
        applyWriteSetToSqlite(asSqliteLike(engine.db), payload.writeSet);
        const rec: DiscoveredCommandRecord = {
          path: cmdPath,
          deviceId: payload.deviceId || 'cloud',
          seq: row.seq,
          commandId: row.commandId,
          envelopeSha256: actualSha,
          payload,
        };
        engine.commandLog.push(rec);
        prevHash = actualSha;
        seq = row.seq;
        commandsPulled += 1;
      }
      if (!forkResolved) {
        engine.currentSeq = seq;
        engine.currentCommandHash = prevHash;
        await engine.writeHeadAndManifest(nowIso);
        await engine.trustStore.writeTrustState({
          format: 'HLV2-TRUST-STATE',
          version: 2,
          householdId: hh,
          highestSeenSeq: seq,
          highestSeenCommandHash: prevHash,
          minKeyringVersion: engine.keyring.keyringVersion,
          updatedAt: nowIso,
        });
        blobsDownloaded += await ensureRemoteBlobsDownloaded(
          engine,
          transport,
          findBlobIdsReferencedInDb(engine),
        );
      }
    }
  } else if (engine.currentCommandHash !== remote.latestCommandHash) {
    await handleFork();
  }

  // 5. Optional local checkpoint + upload + rolling-3 retention
  const tailLen = engine.currentSeq - engine.checkpointSeq;
  if (
    opts?.createCheckpointIfTailAtLeast !== undefined &&
    tailLen >= opts.createCheckpointIfTailAtLeast
  ) {
    await engine.createCheckpoint(nowIso);
  }
  const chkRes = await uploadAndPruneCheckpoints(engine, transport);
  const pendingInbox = await transport.listPendingInbox(hh, 'pending');

  return {
    bootstrapped,
    keyringDirection,
    commandsPushed,
    commandsPulled,
    blobsUploaded,
    blobsDownloaded,
    desktopSecretsUploaded,
    checkpointUploaded: chkRes.uploaded,
    checkpointsPruned: chkRes.pruned,
    checkpointsRetained: chkRes.retained,
    forkResolved,
    quarantineFolder,
    quarantinedCount,
    latestSeq: engine.currentSeq,
    latestCommandHash: engine.currentCommandHash,
    pendingInboxCount: pendingInbox.length,
  };
}
