/**
 * Helper utilities for `syncPushPullV2`: local command envelope discovery,
 * blob upload/download reconciliation, remote command pagination, and
 * `CloudForkSnapshot` construction for `cloud_wins` fork resolution (`M5a`).
 */

import { base64ToBytes, bytesToUtf8, sha256Hex, utf8ToBytes } from '../crypto/bytes';
import { openHlv2Standard } from '../crypto/hlv2';
import { signJcsHmacBase64 } from '../crypto/jcs';
import { parseCommandFilename, type VaultEngine } from '../engine/commandEngine';
import type { CloudForkSnapshot } from '../engine/forkResolver';
import type { SqliteDriver } from '../engine/sqliteDriver';
import {
  applyWriteSetToSqlite,
  buildSignedHeadFile,
  type ManifestBlobEntry,
  padSeq10,
  type SqlValue,
  type VaultCommandPayloadV2,
  type VaultManifestV2,
} from '../recovery/offlineVault';
import { SCHEMA_USER_VERSION } from '../schema/sqliteDdl';
import {
  type CloudSyncTransportV2,
  type CloudVaultCommandRowV2,
  storagePathForBlob,
} from './syncTypesV2';

export interface LocalCommandEnvelopeRecord {
  path: string;
  seq: number;
  commandId: string;
  prevCommandHash: string;
  envelopeSha256: string;
  envelope: Uint8Array<ArrayBuffer>;
}

export function asSqliteLike(db: SqliteDriver) {
  return {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => ({
      run: (...params: unknown[]) => db.run(sql, params as SqlValue[]),
    }),
  };
}

export async function discoverLocalCommandEnvelopes(
  engine: VaultEngine,
): Promise<Map<number, LocalCommandEnvelopeRecord[]>> {
  const map = new Map<number, LocalCommandEnvelopeRecord[]>();
  const paths = (await engine.storage.listFiles('commands')).filter((p) => parseCommandFilename(p));
  for (const rel of paths) {
    const parsed = parseCommandFilename(rel)!;
    const raw = await engine.storage.readFile(rel);
    if (!raw) continue;
    const sha = await sha256Hex(raw);
    const { plaintext } = await openHlv2Standard({
      key: engine.subkeys.kEnc,
      envelope: raw,
      expectedKind: 1,
      expectedHouseholdId: engine.householdId,
      expectedObjectId: parsed.commandId,
    });
    const payload = JSON.parse(bytesToUtf8(plaintext)) as VaultCommandPayloadV2;
    const rec: LocalCommandEnvelopeRecord = {
      path: rel,
      seq: payload.seq,
      commandId: payload.commandId,
      prevCommandHash: payload.prevCommandHash,
      envelopeSha256: sha,
      envelope: raw,
    };
    const bucket = map.get(rec.seq) ?? [];
    bucket.push(rec);
    map.set(rec.seq, bucket);
  }
  return map;
}

export function resolveLinearChainFromDisk(
  bySeq: Map<number, LocalCommandEnvelopeRecord[]>,
  startAfterSeq: number,
  startHash: string,
  endSeq: number,
): LocalCommandEnvelopeRecord[] | null {
  const chain: LocalCommandEnvelopeRecord[] = [];
  let prevHash = startHash;
  for (let s = startAfterSeq + 1; s <= endSeq; s++) {
    const match = (bySeq.get(s) ?? []).find((c) => c.prevCommandHash === prevHash);
    if (!match) return null;
    chain.push(match);
    prevHash = match.envelopeSha256;
  }
  return chain;
}

export async function fetchAllRemoteCommands(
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

export function findBlobIdsReferencedInDb(engine: VaultEngine): string[] {
  const rows = engine.db.queryAll<{ blob_id: string }>(
    'SELECT DISTINCT blob_id FROM documents WHERE blob_id IS NOT NULL',
  );
  return rows.map((r) => String(r.blob_id).toLowerCase());
}

export async function syncMissingLocalBlobsToCloud(
  engine: VaultEngine,
  transport: CloudSyncTransportV2,
): Promise<number> {
  const existing = new Set(await transport.listStoragePaths(`${engine.householdId}/blobs`));
  let uploaded = 0;
  for (const meta of engine.blobsMeta) {
    const remotePath = storagePathForBlob(engine.householdId, meta.blobId);
    if (existing.has(remotePath)) continue;
    const raw = await engine.storage.readFile(meta.path);
    if (!raw) continue;
    await transport.uploadStorageObject(remotePath, raw, { upsert: false });
    existing.add(remotePath);
    uploaded += 1;
  }
  return uploaded;
}

export async function ensureRemoteBlobsDownloaded(
  engine: VaultEngine,
  transport: CloudSyncTransportV2,
  blobIds: string[],
  targetMap?: Map<string, Uint8Array>,
): Promise<number> {
  let downloaded = 0;
  for (const blobId of new Set(blobIds.map((b) => b.toLowerCase()))) {
    const prefix = blobId.replaceAll('-', '').slice(0, 2);
    const localPath = `blobs/${prefix}/${blobId}.enc`;
    const alreadyLocal = await engine.storage.exists(localPath);
    if (alreadyLocal && !targetMap) continue;
    if (alreadyLocal && targetMap) {
      const existingBytes = await engine.storage.readFile(localPath);
      if (existingBytes) targetMap.set(localPath, existingBytes);
      continue;
    }
    const remotePath = storagePathForBlob(engine.householdId, blobId);
    const raw = await transport.downloadStorageObject(remotePath);
    if (!raw) continue;
    if (targetMap) {
      targetMap.set(localPath, raw);
    } else {
      await engine.storage.writeFileAtomic(localPath, raw);
    }
    downloaded += 1;
  }
  return downloaded;
}

export async function findTrueForkAncestorSeq(
  engine: VaultEngine,
  transport: CloudSyncTransportV2,
  localEnvelopes: Map<number, LocalCommandEnvelopeRecord[]>,
  maxSeq: number,
): Promise<number> {
  const remoteAll = await fetchAllRemoteCommands(transport, engine.householdId, 0);
  const remoteHashBySeq = new Map<number, string>();
  for (const r of remoteAll) remoteHashBySeq.set(r.seq, r.envelopeSha256.toLowerCase());

  let ancestor = 0;
  for (let s = 1; s <= maxSeq; s++) {
    const rHash = remoteHashBySeq.get(s);
    if (!rHash) break;
    const localMatch = (localEnvelopes.get(s) ?? []).some((c) => c.envelopeSha256 === rHash);
    if (!localMatch) break;
    ancestor = s;
  }
  return ancestor;
}

export async function buildCloudForkSnapshot(params: {
  engine: VaultEngine;
  transport: CloudSyncTransportV2;
  remoteLatestSeq: number;
  remoteLatestHash: string;
  nowIso: string;
}): Promise<{ snapshot: CloudForkSnapshot; blobsDownloaded: number; commandsPulled: number }> {
  const { engine, transport, remoteLatestSeq, remoteLatestHash, nowIso } = params;
  const hh = engine.householdId;
  const files = new Map<string, Uint8Array>();

  const checkpoints = (await transport.listVaultCheckpoints(hh)).sort((a, b) => b.seq - a.seq);
  const baseChk = checkpoints[0];
  if (!baseChk) {
    throw new Error('CLOUD_SNAPSHOT_MISSING_CHECKPOINT: cannot resolve fork without remote checkpoint');
  }
  const chkRaw = await transport.downloadStorageObject(baseChk.storagePath);
  if (!chkRaw) throw new Error(`Missing remote checkpoint object: ${baseChk.storagePath}`);
  const chkSha = await sha256Hex(chkRaw);
  if (chkSha !== baseChk.sha256Hex.toLowerCase()) {
    throw new Error('REMOTE_CHECKPOINT_HASH_MISMATCH');
  }
  const openedChk = await openHlv2Standard({
    key: engine.subkeys.kEnc,
    envelope: chkRaw,
    expectedKind: 2,
    expectedHouseholdId: hh,
    expectedObjectId: baseChk.checkpointId,
  });
  const chkFileName = `checkpoints/chk-${padSeq10(baseChk.seq)}-${baseChk.checkpointId}.enc`;
  files.set(chkFileName, chkRaw);

  const tailRows = await fetchAllRemoteCommands(transport, hh, baseChk.seq);
  const tempDb = engine.sqliteFactory(openedChk.plaintext);
  let prevHash = baseChk.commandChainHash;
  const manifestCommands: VaultManifestV2['commandFiles'] = [];
  let latestSeq = baseChk.seq;
  try {
    for (const row of tailRows) {
      if (row.seq !== latestSeq + 1 || row.prevCommandHash !== prevHash) {
        throw new Error(`REMOTE_CHAIN_BROKEN at seq ${row.seq}`);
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
      const devId = payload.deviceId || 'cloud';
      const cmdPath = `commands/${devId}/cmd-${padSeq10(row.seq)}-${row.commandId}.enc`;
      files.set(cmdPath, env);
      applyWriteSetToSqlite(asSqliteLike(tempDb), payload.writeSet);
      manifestCommands.push({
        path: cmdPath,
        seq: row.seq,
        commandId: row.commandId,
        prevCommandHash: row.prevCommandHash,
        envelopeSha256: actualSha,
      });
      prevHash = actualSha;
      latestSeq = row.seq;
    }

    if (latestSeq !== remoteLatestSeq || prevHash !== remoteLatestHash) {
      throw new Error(
        `REMOTE_HEAD_MISMATCH: expected seq=${remoteLatestSeq}, got seq=${latestSeq}`,
      );
    }

    const docBlobIds = tempDb
      .queryAll<{ blob_id: string }>('SELECT DISTINCT blob_id FROM documents WHERE blob_id IS NOT NULL')
      .map((r) => String(r.blob_id).toLowerCase());
    const blobsDownloaded = await ensureRemoteBlobsDownloaded(engine, transport, docBlobIds, files);

    const blobEntries: ManifestBlobEntry[] = [];
    for (const docRow of tempDb.queryAll<{
      blob_id: string;
      file_hmac: string;
      byte_size: number;
      padded_byte_size: number;
    }>('SELECT DISTINCT blob_id, file_hmac, byte_size, padded_byte_size FROM documents WHERE blob_id IS NOT NULL')) {
      const id = String(docRow.blob_id).toLowerCase();
      const prefix = id.replaceAll('-', '').slice(0, 2);
      blobEntries.push({
        blobId: id,
        path: `blobs/${prefix}/${id}.enc`,
        fileHmacHex: String(docRow.file_hmac),
        byteSize: Number(docRow.byte_size ?? 0),
        paddedByteSize: Number(docRow.padded_byte_size ?? 0),
      });
    }

    const { path: headPath, head } = await buildSignedHeadFile({
      metaMacKey: engine.subkeys.kMetaMac,
      householdId: hh,
      deviceId: 'cloud-head',
      seq: latestSeq,
      commandHash: prevHash,
      createdAt: nowIso,
    });
    files.set(headPath, utf8ToBytes(JSON.stringify(head, null, 2)));

    const unsignedManifest: Omit<VaultManifestV2, 'manifestHmacB64'> = {
      format: 'HLV2-MANIFEST',
      version: 2,
      householdId: hh,
      vaultHkdfSaltB64: engine.keyring.vaultHkdfSaltB64,
      schemaUserVersion: SCHEMA_USER_VERSION,
      createdAt: nowIso,
      latestSeq,
      latestCommandHash: prevHash,
      checkpointFile: chkFileName,
      checkpointSeq: baseChk.seq,
      checkpointId: baseChk.checkpointId,
      checkpointSha256: baseChk.sha256Hex,
      ...(baseChk.seq > 0 ? { checkpointCommandHash: baseChk.commandChainHash } : {}),
      commandFiles: manifestCommands,
      blobs: blobEntries,
    };
    const manifestHmacB64 = await signJcsHmacBase64(
      engine.subkeys.kMetaMac,
      unsignedManifest as unknown as Record<string, unknown>,
    );
    files.set('manifest.json', utf8ToBytes(JSON.stringify({ ...unsignedManifest, manifestHmacB64 }, null, 2)));

    return {
      snapshot: { files, latestSeq, latestCommandHash: prevHash },
      blobsDownloaded,
      commandsPulled: tailRows.length,
    };
  } finally {
    tempDb.close();
  }
}
