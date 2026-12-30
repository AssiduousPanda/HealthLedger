/**
 * Offline VaultDirectory & .hlvault2.zip builder, verifier, and writeSet replayer (`M0`).
 */

import JSZip from 'jszip';
import {
  bytesToHex,
  bytesToUtf8,
  hmacSha256Bytes,
  sha256Hex,
  toArrayBuffer,
  utf8ToBytes,
} from '../crypto/bytes';
import { openHlv2Standard, sealHlv2Standard, type VaultSubkeys } from '../crypto/hlv2';
import { canonicalizeJcs, signJcsHmacBase64, verifyJcsHmacBase64 } from '../crypto/jcs';
import {
  type KeyringJsonV6,
  unlockVaultWithPassphrase,
  unlockVaultWithRecoveryKey,
} from '../crypto/keyring';
import { SCHEMA_USER_VERSION } from '../schema/sqliteDdl';

export type SqlValue = string | number | bigint | Uint8Array | null;

export interface RowMutation {
  op: 'insert' | 'update' | 'delete';
  table: string;
  pk: Record<string, string>;
  before?: Record<string, SqlValue>;
  after?: Record<string, SqlValue>;
}

export interface BatchPartMeta {
  targetBatchId: string;
  partIndex: number;
  partCount: number;
}

export interface VaultCommandPayloadV2 {
  format: 'HLV2-CMD';
  version: 2;
  householdId: string;
  commandId: string;
  deviceId: string;
  seq: number;
  prevCommandHash: string;
  commandType: string;
  createdAt: string;
  batchMeta?: BatchPartMeta;
  domainSummary?: Record<string, unknown>;
  writeSet: RowMutation[];
}

export interface ManifestCommandEntry {
  path: string;
  seq: number;
  commandId: string;
  prevCommandHash: string;
  envelopeSha256: string;
}

export interface ManifestBlobEntry {
  blobId: string;
  path: string;
  fileHmacHex: string;
  byteSize: number;
  paddedByteSize: number;
}

export interface VaultManifestV2 {
  format: 'HLV2-MANIFEST';
  version: 2;
  householdId: string;
  vaultHkdfSaltB64: string;
  schemaUserVersion: number;
  createdAt: string;
  latestSeq: number;
  latestCommandHash: string;
  checkpointFile: string;
  checkpointSeq: number;
  checkpointId: string;
  checkpointSha256: string;
  checkpointCommandHash?: string;
  commandFiles: ManifestCommandEntry[];
  blobs: ManifestBlobEntry[];
  manifestHmacB64: string;
}

export interface HeadFileV2 {
  format: 'HLV2-HEAD';
  version: 2;
  householdId: string;
  deviceId: string;
  headId: string;
  seq: number;
  commandHash: string;
  createdAt: string;
  headHmacB64: string;
}

export interface SqliteLikeDb {
  exec(sql: string): unknown;
  prepare(sql: string): { run(...params: unknown[]): unknown };
}

export type VaultFileMap = Map<string, Uint8Array<ArrayBuffer>>;

export const ALLOWED_LEDGER_TABLES = new Set([
  'household_config',
  'persons',
  'person_tax_relationships',
  'hsa_accounts',
  'import_batches',
  'care_episodes',
  'expenses',
  'expense_items',
  'obligation_adjustments',
  'expense_reimbursements',
  'claim_revisions',
  'claim_line_items',
  'payment_transactions',
  'payment_allocations',
  'hsa_distributions',
  'hsa_distribution_lines',
  'hsa_distribution_corrections',
  'hsa_correction_allocations',
  'documents',
  'document_links',
  'insurance_plans',
  'longitudinal_metrics',
  'metric_monthly_rollups',
  'local_ai_insights',
  'connected_portals',
]);

const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/;

function assertTable(table: string): string {
  if (!ALLOWED_LEDGER_TABLES.has(table)) {
    throw new Error(`Disallowed table in command writeSet: ${table}`);
  }
  return table;
}

function assertColumn(col: string): string {
  if (!SAFE_IDENT.test(col)) {
    throw new Error(`Invalid SQL column identifier: ${col}`);
  }
  return col;
}

export function applyWriteSetToSqlite(db: SqliteLikeDb, writeSet: RowMutation[]): void {
  db.exec('BEGIN');
  try {
    for (const mut of writeSet) {
      const table = assertTable(mut.table);
      if (mut.op === 'insert') {
        if (!mut.after) throw new Error(`insert mutation missing 'after' for ${table}`);
        const cols = Object.keys(mut.after).map(assertColumn);
        const placeholders = cols.map(() => '?').join(',');
        db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${placeholders})`).run(
          ...cols.map((c) => mut.after![c]),
        );
      } else if (mut.op === 'update') {
        if (!mut.after) throw new Error(`update mutation missing 'after' for ${table}`);
        const setCols = Object.keys(mut.after).map(assertColumn);
        const pkCols = Object.keys(mut.pk).map(assertColumn);
        if (pkCols.length === 0) throw new Error(`update mutation missing pk for ${table}`);
        const sql = `UPDATE ${table} SET ${setCols.map((c) => `${c}=?`).join(',')} WHERE ${pkCols.map((c) => `${c}=?`).join(' AND ')}`;
        db.prepare(sql).run(
          ...setCols.map((c) => mut.after![c]),
          ...pkCols.map((c) => mut.pk[c]),
        );
      } else if (mut.op === 'delete') {
        const pkCols = Object.keys(mut.pk).map(assertColumn);
        if (pkCols.length === 0) throw new Error(`delete mutation missing pk for ${table}`);
        db.prepare(`DELETE FROM ${table} WHERE ${pkCols.map((c) => `${c}=?`).join(' AND ')}`).run(
          ...pkCols.map((c) => mut.pk[c]),
        );
      } else {
        throw new Error(`Unsupported mutation op: ${String((mut as { op: unknown }).op)}`);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function padSeq10(seq: number): string {
  return String(seq).padStart(10, '0');
}

export async function buildSignedHeadFile(params: {
  metaMacKey: Uint8Array;
  householdId: string;
  deviceId: string;
  seq: number;
  commandHash: string;
  headId?: string;
  createdAt?: string;
}): Promise<{ path: string; head: HeadFileV2 }> {
  const headId = params.headId ?? crypto.randomUUID();
  const unsigned: Omit<HeadFileV2, 'headHmacB64'> = {
    format: 'HLV2-HEAD',
    version: 2,
    householdId: params.householdId.toLowerCase(),
    deviceId: params.deviceId,
    headId,
    seq: params.seq,
    commandHash: params.commandHash,
    createdAt: params.createdAt ?? new Date().toISOString(),
  };
  const headHmacB64 = await signJcsHmacBase64(
    params.metaMacKey,
    unsigned as unknown as Record<string, unknown>,
  );
  return {
    path: `heads/head-${params.deviceId}-${padSeq10(params.seq)}-${headId}.json`,
    head: { ...unsigned, headHmacB64 },
  };
}

export async function buildOfflineVaultFiles(params: {
  keyring: KeyringJsonV6;
  subkeys: VaultSubkeys;
  desktopSecretsEnvelope: Uint8Array;
  deviceId: string;
  checkpointSeq: number;
  checkpointSqliteBytes: Uint8Array;
  checkpointId?: string;
  commands: Array<{
    commandId: string;
    seq: number;
    commandType: string;
    createdAt: string;
    writeSet: RowMutation[];
  }>;
  blobs: Array<{ blobId: string; bytes: Uint8Array }>;
  createdAt?: string;
}): Promise<{ files: VaultFileMap; manifest: VaultManifestV2; head: HeadFileV2 }> {
  const householdId = params.keyring.householdId;
  const createdAt = params.createdAt ?? new Date().toISOString();
  const checkpointId = params.checkpointId ?? crypto.randomUUID();
  const files: VaultFileMap = new Map();

  files.set('keys/keyring.json', utf8ToBytes(JSON.stringify(params.keyring, null, 2)));
  files.set('keys/desktop_secrets.enc', toArrayBuffer(params.desktopSecretsEnvelope));

  const chkSealed = await sealHlv2Standard({
    key: params.subkeys.kEnc,
    kind: 2,
    householdId,
    objectId: checkpointId,
    plaintext: params.checkpointSqliteBytes,
    compress: true,
  });
  const checkpointFile = `checkpoints/chk-${padSeq10(params.checkpointSeq)}-${checkpointId}.enc`;
  files.set(checkpointFile, chkSealed.envelope);

  let prevHash = `CHECKPOINT_GENESIS:${chkSealed.envelopeSha256}`;
  let latestSeq = params.checkpointSeq;
  const commandFiles: ManifestCommandEntry[] = [];

  const sortedCmds = [...params.commands].sort((a, b) => a.seq - b.seq);
  for (const cmd of sortedCmds) {
    if (cmd.seq !== latestSeq + 1) {
      throw new Error(`Command sequence gap: expected ${latestSeq + 1}, got ${cmd.seq}`);
    }
    const payload: VaultCommandPayloadV2 = {
      format: 'HLV2-CMD',
      version: 2,
      householdId,
      commandId: cmd.commandId,
      deviceId: params.deviceId,
      seq: cmd.seq,
      prevCommandHash: prevHash,
      commandType: cmd.commandType,
      createdAt: cmd.createdAt,
      writeSet: cmd.writeSet,
    };
    const sealed = await sealHlv2Standard({
      key: params.subkeys.kEnc,
      kind: 1,
      householdId,
      objectId: cmd.commandId,
      plaintext: utf8ToBytes(canonicalizeJcs(payload)),
    });
    const path = `commands/${params.deviceId}/cmd-${padSeq10(cmd.seq)}-${cmd.commandId}.enc`;
    files.set(path, sealed.envelope);
    commandFiles.push({
      path,
      seq: cmd.seq,
      commandId: cmd.commandId,
      prevCommandHash: prevHash,
      envelopeSha256: sealed.envelopeSha256,
    });
    prevHash = sealed.envelopeSha256;
    latestSeq = cmd.seq;
  }

  const blobEntries: ManifestBlobEntry[] = [];
  for (const blob of params.blobs) {
    const prefix = blob.blobId.replaceAll('-', '').slice(0, 2).toLowerCase();
    const path = `blobs/${prefix}/${blob.blobId}.enc`;
    const fileHmacHex = bytesToHex(await hmacSha256Bytes(params.subkeys.kHmac, blob.bytes));
    const sealed = await sealHlv2Standard({
      key: params.subkeys.kBlob,
      kind: 3,
      householdId,
      objectId: blob.blobId,
      plaintext: blob.bytes,
      compress: blob.bytes.byteLength > 256,
    });
    files.set(path, sealed.envelope);
    blobEntries.push({
      blobId: blob.blobId,
      path,
      fileHmacHex,
      byteSize: blob.bytes.byteLength,
      paddedByteSize: sealed.paddedByteSize,
    });
  }

  const { path: headPath, head } = await buildSignedHeadFile({
    metaMacKey: params.subkeys.kMetaMac,
    householdId,
    deviceId: params.deviceId,
    seq: latestSeq,
    commandHash: prevHash,
    createdAt,
  });
  files.set(headPath, utf8ToBytes(JSON.stringify(head, null, 2)));

  const unsignedManifest: Omit<VaultManifestV2, 'manifestHmacB64'> = {
    format: 'HLV2-MANIFEST',
    version: 2,
    householdId,
    vaultHkdfSaltB64: params.keyring.vaultHkdfSaltB64,
    schemaUserVersion: SCHEMA_USER_VERSION,
    createdAt,
    latestSeq,
    latestCommandHash: prevHash,
    checkpointFile,
    checkpointSeq: params.checkpointSeq,
    checkpointId,
    checkpointSha256: chkSealed.envelopeSha256,
    commandFiles,
    blobs: blobEntries,
  };
  const manifestHmacB64 = await signJcsHmacBase64(
    params.subkeys.kMetaMac,
    unsignedManifest as unknown as Record<string, unknown>,
  );
  const manifest: VaultManifestV2 = { ...unsignedManifest, manifestHmacB64 };
  files.set('manifest.json', utf8ToBytes(JSON.stringify(manifest, null, 2)));

  return { files, manifest, head };
}

export async function exportVaultFilesToZip(files: VaultFileMap): Promise<Uint8Array<ArrayBuffer>> {
  const zip = new JSZip();
  for (const [path, bytes] of files.entries()) {
    zip.file(path, bytes);
  }
  const out = await zip.generateAsync({ type: 'uint8array', compression: 'STORE' });
  return toArrayBuffer(out);
}

export async function readZipToVaultFiles(
  zipBytes: Uint8Array,
): Promise<VaultFileMap> {
  const zip = await JSZip.loadAsync(zipBytes);
  const files: VaultFileMap = new Map();
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  for (const entry of entries) {
    const normalized = entry.name.replaceAll('\\', '/').replace(/^\.\//, '');
    files.set(normalized, toArrayBuffer(await entry.async('uint8array')));
  }
  return files;
}

export interface RestoredOfflineVault {
  manifest: VaultManifestV2;
  keyring: KeyringJsonV6;
  checkpointSqliteBytes: Uint8Array<ArrayBuffer>;
  replayedCommands: VaultCommandPayloadV2[];
  blobs: Map<string, Uint8Array<ArrayBuffer>>;
}

export async function restoreVaultOffline(params: {
  files: VaultFileMap;
  passphrase?: string;
  recoveryKey?: string;
}): Promise<RestoredOfflineVault> {
  if (!params.passphrase && !params.recoveryKey) {
    throw new Error('Provide either passphrase or recoveryKey');
  }
  const keyringRaw = params.files.get('keys/keyring.json');
  const manifestRaw = params.files.get('manifest.json');
  if (!keyringRaw) throw new Error('Missing keys/keyring.json');
  if (!manifestRaw) throw new Error('Missing manifest.json');

  const keyring = JSON.parse(bytesToUtf8(keyringRaw)) as KeyringJsonV6;
  const manifest = JSON.parse(bytesToUtf8(manifestRaw)) as VaultManifestV2;

  const { subkeys } = params.recoveryKey
    ? await unlockVaultWithRecoveryKey(keyring, params.recoveryKey)
    : await unlockVaultWithPassphrase(keyring, params.passphrase!);

  if (
    !(await verifyJcsHmacBase64(
      subkeys.kMetaMac,
      manifest as unknown as Record<string, unknown>,
      'manifestHmacB64',
    ))
  ) {
    throw new Error('MANIFEST_HMAC_INVALID: manifest.json failed integrity verification');
  }
  if (manifest.householdId !== keyring.householdId) {
    throw new Error('Household ID mismatch between keyring.json and manifest.json');
  }

  // Verify every head file HMAC and detect rollback below highest signed head
  let maxHeadSeq = manifest.checkpointSeq;
  for (const [path, bytes] of params.files.entries()) {
    if (path.startsWith('heads/head-') && path.endsWith('.json')) {
      const head = JSON.parse(bytesToUtf8(bytes)) as HeadFileV2;
      if (
        !(await verifyJcsHmacBase64(
          subkeys.kMetaMac,
          head as unknown as Record<string, unknown>,
          'headHmacB64',
        ))
      ) {
        throw new Error(`HEAD_HMAC_INVALID: ${path}`);
      }
      if (head.householdId !== keyring.householdId) {
        throw new Error(`HEAD_HOUSEHOLD_MISMATCH: ${path}`);
      }
      if (head.seq > maxHeadSeq) maxHeadSeq = head.seq;
    }
  }
  if (manifest.latestSeq < maxHeadSeq) {
    throw new Error(
      `TAIL_ROLLBACK_DETECTED: manifest latestSeq ${manifest.latestSeq} < signed head ${maxHeadSeq}`,
    );
  }

  const chkBytes = params.files.get(manifest.checkpointFile);
  if (!chkBytes) throw new Error(`Missing checkpoint file: ${manifest.checkpointFile}`);
  const chkSha = await sha256Hex(chkBytes);
  if (chkSha !== manifest.checkpointSha256) {
    throw new Error('CHECKPOINT_SHA256_MISMATCH');
  }
  const { plaintext: checkpointSqliteBytes } = await openHlv2Standard({
    key: subkeys.kEnc,
    envelope: chkBytes,
    expectedKind: 2,
    expectedHouseholdId: keyring.householdId,
    expectedObjectId: manifest.checkpointId,
  });

  // Verify hash-chained tail commands strictly in order
  let expectedPrevHash = manifest.checkpointCommandHash ?? `CHECKPOINT_GENESIS:${chkSha}`;
  let expectedSeq = manifest.checkpointSeq + 1;
  const replayedCommands: VaultCommandPayloadV2[] = [];

  for (const entry of manifest.commandFiles) {
    if (entry.seq !== expectedSeq) {
      throw new Error(`COMMAND_SEQUENCE_GAP: expected seq ${expectedSeq}, got ${entry.seq}`);
    }
    if (entry.prevCommandHash !== expectedPrevHash) {
      throw new Error(`COMMAND_CHAIN_BROKEN at seq ${entry.seq}`);
    }
    const envBytes = params.files.get(entry.path);
    if (!envBytes) throw new Error(`Missing command file: ${entry.path}`);
    const actualSha = await sha256Hex(envBytes);
    if (actualSha !== entry.envelopeSha256) {
      throw new Error(`COMMAND_SHA256_MISMATCH at seq ${entry.seq}`);
    }
    const { plaintext } = await openHlv2Standard({
      key: subkeys.kEnc,
      envelope: envBytes,
      expectedKind: 1,
      expectedHouseholdId: keyring.householdId,
      expectedObjectId: entry.commandId,
    });
    const cmd = JSON.parse(bytesToUtf8(plaintext)) as VaultCommandPayloadV2;
    if (cmd.seq !== entry.seq || cmd.prevCommandHash !== expectedPrevHash) {
      throw new Error(`COMMAND_INNER_CHAIN_MISMATCH at seq ${entry.seq}`);
    }
    replayedCommands.push(cmd);
    expectedPrevHash = actualSha;
    expectedSeq += 1;
  }

  if (expectedSeq - 1 !== manifest.latestSeq || expectedPrevHash !== manifest.latestCommandHash) {
    throw new Error('TAIL_HEAD_MISMATCH: command chain does not match manifest latest head');
  }

  // Decrypt and verify HMAC for every blob
  const blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const blobEntry of manifest.blobs) {
    const enc = params.files.get(blobEntry.path);
    if (!enc) throw new Error(`Missing blob file: ${blobEntry.path}`);
    const { plaintext } = await openHlv2Standard({
      key: subkeys.kBlob,
      envelope: enc,
      expectedKind: 3,
      expectedHouseholdId: keyring.householdId,
      expectedObjectId: blobEntry.blobId,
    });
    const actualHmac = bytesToHex(await hmacSha256Bytes(subkeys.kHmac, plaintext));
    if (actualHmac !== blobEntry.fileHmacHex) {
      throw new Error(`BLOB_HMAC_MISMATCH for blob ${blobEntry.blobId}`);
    }
    blobs.set(blobEntry.blobId, plaintext);
  }

  return { manifest, keyring, checkpointSqliteBytes, replayedCommands, blobs };
}
