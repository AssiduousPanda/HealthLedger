/**
 * Single-writer local-first HLV2 Command Engine (`M1`).
 * Implements 7-step atomic commits, 512 KiB command cap, 16 KiB SQLite column ban,
 * crash replay, rollback/fork detection, non-zero checkpoints, and reversible undo.
 */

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
  createVaultKeyring,
  type KeyringJsonV6,
  unlockVaultWithPassphrase,
  unlockVaultWithRecoveryKey,
} from '../crypto/keyring';
import {
  applyWriteSetToSqlite,
  type BatchPartMeta,
  buildSignedHeadFile,
  type HeadFileV2,
  type ManifestBlobEntry,
  type ManifestCommandEntry,
  padSeq10,
  type RowMutation,
  type SqliteLikeDb,
  type SqlValue,
  type VaultCommandPayloadV2,
  type VaultFileMap,
  type VaultManifestV2,
} from '../recovery/offlineVault';
import { SCHEMA_USER_VERSION, SQLITE_V2_DDL } from '../schema/sqliteDdl';
import type {
  ExternalTrustStore,
  ForkResolutionIntentV2,
  VaultStorageAdapter,
} from '../storage/vaultFs';
import type { SqliteDriver, SqliteDriverFactory } from './sqliteDriver';

export const HLV2_MAX_COMMAND_UNPADDED_BYTES = 524_288; // 512 KiB
export const HLV2_MAX_SQLITE_COLUMN_BYTES = 16_384; // 16 KiB
export const HLV2_MAX_CHUNK_MUTATIONS = 100;

export type VaultEngineStatus =
  | 'writable'
  | 'read_only_fork_detected'
  | 'read_only_rollback_detected'
  | 'waiting_for_synced_file';

export interface DiscoveredCommandRecord {
  path: string;
  deviceId: string;
  seq: number;
  commandId: string;
  envelopeSha256: string;
  payload: VaultCommandPayloadV2;
}

export interface DiscoveredCheckpointRecord {
  path: string;
  seq: number;
  checkpointId: string;
  sha256: string;
  commandChainHash?: string;
}

export interface ForkInfo {
  forkAncestorSeq: number;
  forkAncestorHash: string;
  branches: Array<{
    deviceId: string;
    headSeq: number;
    headCommandHash: string;
    commands: DiscoveredCommandRecord[];
  }>;
  divergentPaths: string[];
}

export interface WaitingForSyncInfo {
  missingSeq: number;
  expectedCommandHash: string;
  headPath: string;
}

export interface OpenVaultOptions {
  storage: VaultStorageAdapter;
  trustStore: ExternalTrustStore;
  sqliteFactory: SqliteDriverFactory;
  deviceId: string;
  passphrase?: string;
  recoveryKey?: string;
  hmk?: Uint8Array;
  subkeys?: VaultSubkeys;
  onResumeForkIntent?: (
    intent: ForkResolutionIntentV2,
    engine: VaultEngine,
  ) => Promise<void>;
}

export interface CommitCommandOptions {
  commandType: string;
  writeSet: RowMutation[];
  commandId?: string;
  createdAt?: string;
  batchMeta?: BatchPartMeta;
  domainSummary?: Record<string, unknown>;
  /** Fault-injection hook for crash-replay tests (stops after persisting cmd-*.enc). */
  faultInjectAfterCommandFileWrite?: boolean;
}

export interface UndoConflict {
  table: string;
  pk: Record<string, string>;
  conflictingCommandId: string;
  conflictingSeq: number;
}

function asSqliteLike(db: SqliteDriver): SqliteLikeDb {
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => ({
      run: (...params) => db.run(sql, params as SqlValue[]),
    }),
  };
}

function measureSqlValueBytes(val: SqlValue): number {
  if (val === null || val === undefined) return 0;
  if (typeof val === 'string') return utf8ToBytes(val).byteLength;
  if (val instanceof Uint8Array) return val.byteLength;
  return 8;
}

function assertWriteSetRowCaps(writeSet: RowMutation[]): void {
  for (const mut of writeSet) {
    for (const side of [mut.after, mut.before]) {
      if (!side) continue;
      for (const [col, val] of Object.entries(side)) {
        const len = measureSqlValueBytes(val);
        if (len > HLV2_MAX_SQLITE_COLUMN_BYTES) {
          throw new Error(
            `SQLITE_ROW_VALUE_TOO_LARGE: ${mut.table}.${col} is ${len} bytes (max ${HLV2_MAX_SQLITE_COLUMN_BYTES})`,
          );
        }
      }
    }
  }
}

export function pkKey(table: string, pk: Record<string, string>): string {
  const cols = Object.keys(pk).sort();
  return `${table}:${cols.map((c) => `${c}=${pk[c]}`).join('&')}`;
}

export function parseCheckpointFilename(relPath: string): { seq: number; checkpointId: string } | null {
  const m = relPath.match(/^checkpoints\/chk-(\d+)-([0-9a-f-]+)\.enc$/i);
  if (!m) return null;
  return { seq: Number(m[1]), checkpointId: m[2].toLowerCase() };
}

export function parseCommandFilename(relPath: string): { deviceId: string; seq: number; commandId: string } | null {
  const m = relPath.match(/^commands\/([^/]+)\/cmd-(\d+)-([0-9a-f-]+)\.enc$/i);
  if (!m) return null;
  return { deviceId: m[1], seq: Number(m[2]), commandId: m[3].toLowerCase() };
}

function reverseMutation(mut: RowMutation): RowMutation {
  if (mut.op === 'insert') {
    return { op: 'delete', table: mut.table, pk: { ...mut.pk }, before: mut.after ? { ...mut.after } : undefined };
  }
  if (mut.op === 'delete') {
    if (!mut.before) throw new Error(`Cannot undo delete on ${mut.table} without before-image`);
    return { op: 'insert', table: mut.table, pk: { ...mut.pk }, after: { ...mut.before } };
  }
  if (!mut.before) throw new Error(`Cannot undo update on ${mut.table} without before-image`);
  return { op: 'update', table: mut.table, pk: { ...mut.pk }, before: mut.after ? { ...mut.after } : undefined, after: { ...mut.before } };
}

export class VaultEngine {
  status: VaultEngineStatus = 'writable';
  forkInfo: ForkInfo | null = null;
  waitingInfo: WaitingForSyncInfo | null = null;
  currentSeq = 0;
  currentCommandHash = '';
  checkpointSeq = 0;
  checkpointId = '';
  checkpointFile = '';
  checkpointSha256 = '';
  checkpointCommandHash = '';
  commandLog: DiscoveredCommandRecord[] = [];
  blobsMeta: ManifestBlobEntry[] = [];

  readonly storage: VaultStorageAdapter;
  readonly trustStore: ExternalTrustStore;
  readonly sqliteFactory: SqliteDriverFactory;
  readonly deviceId: string;
  public keyring: KeyringJsonV6;
  readonly subkeys: VaultSubkeys;
  public db: SqliteDriver;
  public desktopSecretsEnvelope: Uint8Array<ArrayBuffer>;

  constructor(
    storage: VaultStorageAdapter,
    trustStore: ExternalTrustStore,
    sqliteFactory: SqliteDriverFactory,
    deviceId: string,
    keyring: KeyringJsonV6,
    subkeys: VaultSubkeys,
    db: SqliteDriver,
    desktopSecretsEnvelope: Uint8Array<ArrayBuffer>,
  ) {
    this.storage = storage;
    this.trustStore = trustStore;
    this.sqliteFactory = sqliteFactory;
    this.deviceId = deviceId;
    this.keyring = keyring;
    this.subkeys = subkeys;
    this.db = db;
    this.desktopSecretsEnvelope = desktopSecretsEnvelope;
  }

  get householdId(): string {
    return this.keyring.householdId;
  }

  static async createNew(params: {
    storage: VaultStorageAdapter;
    trustStore: ExternalTrustStore;
    sqliteFactory: SqliteDriverFactory;
    deviceId: string;
    householdName: string;
    passphrase: string;
    householdId?: string;
    argon2?: { memoryKiB: number; iterations: number; parallelism: number };
    createdAt?: string;
  }): Promise<{ engine: VaultEngine; recoveryKey: string }> {
    const householdId = (params.householdId ?? crypto.randomUUID()).toLowerCase();
    const createdAt = params.createdAt ?? new Date().toISOString();
    const created = await createVaultKeyring({
      householdId,
      passphrase: params.passphrase,
      argon2: params.argon2,
      createdAt,
    });

    const db = params.sqliteFactory();
    db.exec(SQLITE_V2_DDL);
    const placeholderHash = `INIT:${householdId}`;
    db.run(
      `INSERT INTO household_config (household_id, name, last_command_seq, last_command_hash, min_keyring_version, updated_at)
       VALUES (?, ?, 0, ?, ?, ?)`,
      [householdId, params.householdName, placeholderHash, created.keyring.keyringVersion, createdAt],
    );

    const engine = new VaultEngine(
      params.storage,
      params.trustStore,
      params.sqliteFactory,
      params.deviceId,
      created.keyring,
      created.subkeys,
      db,
      created.desktopSecretsEnvelope,
    );

    await params.storage.writeFileAtomic(
      'keys/keyring.json',
      utf8ToBytes(JSON.stringify(created.keyring, null, 2)),
    );
    await params.storage.writeFileAtomic('keys/desktop_secrets.enc', created.desktopSecretsEnvelope);

    const chkId = crypto.randomUUID();
    const sqliteBytes = db.serialize();
    const sealedChk = await sealHlv2Standard({
      key: created.subkeys.kEnc,
      kind: 2,
      householdId,
      objectId: chkId,
      plaintext: sqliteBytes,
      compress: true,
    });
    const chkFile = `checkpoints/chk-${padSeq10(0)}-${chkId}.enc`;
    await params.storage.writeFileAtomic(chkFile, sealedChk.envelope);

    const genesisHash = `CHECKPOINT_GENESIS:${sealedChk.envelopeSha256}`;
    db.run(
      `UPDATE household_config SET last_command_seq = 0, last_command_hash = ?, updated_at = ? WHERE household_id = ?`,
      [genesisHash, createdAt, householdId],
    );

    engine.checkpointSeq = 0;
    engine.checkpointId = chkId;
    engine.checkpointFile = chkFile;
    engine.checkpointSha256 = sealedChk.envelopeSha256;
    engine.checkpointCommandHash = genesisHash;
    engine.currentSeq = 0;
    engine.currentCommandHash = genesisHash;

    await engine.writeHeadAndManifest(createdAt);
    await params.trustStore.writeTrustState({
      format: 'HLV2-TRUST-STATE',
      version: 2,
      householdId,
      highestSeenSeq: 0,
      highestSeenCommandHash: genesisHash,
      minKeyringVersion: created.keyring.keyringVersion,
      updatedAt: createdAt,
    });

    return { engine, recoveryKey: created.recoveryKey };
  }

  static async open(opts: OpenVaultOptions): Promise<VaultEngine> {
    const keyringBytes = await opts.storage.readFile('keys/keyring.json');
    if (!keyringBytes) throw new Error('Missing keys/keyring.json');
    const keyring = JSON.parse(bytesToUtf8(keyringBytes)) as KeyringJsonV6;

    let subkeys: VaultSubkeys;
    if (opts.subkeys) {
      subkeys = opts.subkeys;
      const ok = await verifyJcsHmacBase64(
        subkeys.kMetaMac,
        keyring as unknown as Record<string, unknown>,
        'keyringHmacB64',
      );
      if (!ok) throw new Error('KEYRING_HMAC_INVALID');
    } else if (opts.recoveryKey) {
      subkeys = (await unlockVaultWithRecoveryKey(keyring, opts.recoveryKey)).subkeys;
    } else if (opts.passphrase) {
      subkeys = (await unlockVaultWithPassphrase(keyring, opts.passphrase)).subkeys;
    } else {
      throw new Error('Provide passphrase, recoveryKey, or pre-derived subkeys');
    }

    const trust = await opts.trustStore.readTrustState(keyring.householdId);
    if (trust && keyring.keyringVersion < trust.minKeyringVersion) {
      throw new Error(
        `KEYRING_ROLLBACK_DETECTED: version ${keyring.keyringVersion} < min ${trust.minKeyringVersion}`,
      );
    }

    const secrets =
      (await opts.storage.readFile('keys/desktop_secrets.enc')) ?? new Uint8Array(new ArrayBuffer(0));
    const engine = new VaultEngine(
      opts.storage,
      opts.trustStore,
      opts.sqliteFactory,
      opts.deviceId,
      keyring,
      subkeys,
      opts.sqliteFactory(),
      secrets,
    );

    const pendingIntent = await opts.trustStore.readForkIntent(keyring.householdId);
    if (pendingIntent && opts.onResumeForkIntent) {
      await opts.onResumeForkIntent(pendingIntent, engine);
      return engine;
    }

    await engine.hydrateFromStorage(trust);
    return engine;
  }

  async hydrateFromStorage(
    trustState?: Awaited<ReturnType<ExternalTrustStore['readTrustState']>>,
  ): Promise<void> {
    const trust = trustState ?? (await this.trustStore.readTrustState(this.householdId));
    const manifestBytes = await this.storage.readFile('manifest.json');
    const manifest = manifestBytes
      ? (JSON.parse(bytesToUtf8(manifestBytes)) as VaultManifestV2)
      : null;

    if (manifest) {
      const ok = await verifyJcsHmacBase64(
        this.subkeys.kMetaMac,
        manifest as unknown as Record<string, unknown>,
        'manifestHmacB64',
      );
      if (!ok) throw new Error('MANIFEST_HMAC_INVALID');
      this.blobsMeta = [...manifest.blobs];
    }

    // 1. Discover and decrypt latest valid checkpoint
    const chkPaths = (await this.storage.listFiles('checkpoints')).filter((p) =>
      parseCheckpointFilename(p),
    );
    const checkpoints: DiscoveredCheckpointRecord[] = [];
    for (const p of chkPaths) {
      const parsed = parseCheckpointFilename(p)!;
      const bytes = await this.storage.readFile(p);
      if (!bytes) continue;
      const sha = await sha256Hex(bytes);
      const isManifestChk = manifest && manifest.checkpointFile === p;
      checkpoints.push({
        path: p,
        seq: parsed.seq,
        checkpointId: parsed.checkpointId,
        sha256: sha,
        commandChainHash: isManifestChk ? manifest.checkpointCommandHash : undefined,
      });
    }
    if (checkpoints.length === 0) throw new Error('No checkpoint found in VaultDirectory');
    checkpoints.sort((a, b) => a.seq - b.seq);
    const baseChk =
      (manifest ? checkpoints.find((c) => c.path === manifest.checkpointFile) : undefined) ??
      checkpoints[0];

    const chkRaw = await this.storage.readFile(baseChk.path);
    if (!chkRaw) throw new Error(`Missing checkpoint bytes: ${baseChk.path}`);
    const openedChk = await openHlv2Standard({
      key: this.subkeys.kEnc,
      envelope: chkRaw,
      expectedKind: 2,
      expectedHouseholdId: this.householdId,
      expectedObjectId: baseChk.checkpointId,
    });
    this.db.close();
    this.db = this.sqliteFactory(openedChk.plaintext);
    this.checkpointSeq = baseChk.seq;
    this.checkpointId = baseChk.checkpointId;
    this.checkpointFile = baseChk.path;
    this.checkpointSha256 = baseChk.sha256;
    this.checkpointCommandHash =
      baseChk.commandChainHash ?? `CHECKPOINT_GENESIS:${baseChk.sha256}`;

    // 2. Discover & authenticate all command envelopes
    const cmdPaths = (await this.storage.listFiles('commands')).filter((p) =>
      parseCommandFilename(p),
    );
    const bySeq = new Map<number, DiscoveredCommandRecord[]>();
    for (const p of cmdPaths) {
      const parsed = parseCommandFilename(p)!;
      const env = await this.storage.readFile(p);
      if (!env) continue;
      const sha = await sha256Hex(env);
      const { plaintext } = await openHlv2Standard({
        key: this.subkeys.kEnc,
        envelope: env,
        expectedKind: 1,
        expectedHouseholdId: this.householdId,
        expectedObjectId: parsed.commandId,
      });
      const payload = JSON.parse(bytesToUtf8(plaintext)) as VaultCommandPayloadV2;
      const rec: DiscoveredCommandRecord = {
        path: p,
        deviceId: payload.deviceId || parsed.deviceId,
        seq: payload.seq,
        commandId: payload.commandId,
        envelopeSha256: sha,
        payload,
      };
      const bucket = bySeq.get(rec.seq) ?? [];
      bucket.push(rec);
      bySeq.set(rec.seq, bucket);
    }

    // 3. Discover & verify all signed head-*.json files
    const headPaths = (await this.storage.listFiles('heads')).filter(
      (p) => p.startsWith('heads/head-') && p.endsWith('.json'),
    );
    const heads: Array<{ path: string; head: HeadFileV2 }> = [];
    for (const hp of headPaths) {
      const raw = await this.storage.readFile(hp);
      if (!raw) continue;
      const head = JSON.parse(bytesToUtf8(raw)) as HeadFileV2;
      const ok = await verifyJcsHmacBase64(
        this.subkeys.kMetaMac,
        head as unknown as Record<string, unknown>,
        'headHmacB64',
      );
      if (!ok) throw new Error(`HEAD_HMAC_INVALID: ${hp}`);
      heads.push({ path: hp, head });
    }

    // 4. Detect forks (two distinct envelope hashes at the same seq)
    const seqs = [...bySeq.keys()].sort((a, b) => a - b);
    let forkSeq: number | null = null;
    for (const s of seqs) {
      const uniqueHashes = new Set((bySeq.get(s) ?? []).map((r) => r.envelopeSha256));
      if (uniqueHashes.size > 1) {
        forkSeq = s;
        break;
      }
    }

    if (forkSeq !== null) {
      const ancestorSeq = forkSeq - 1;
      let prevHash = this.checkpointCommandHash;
      let seq = this.checkpointSeq;
      this.commandLog = [];
      for (let s = this.checkpointSeq + 1; s <= ancestorSeq; s++) {
        const rec = (bySeq.get(s) ?? []).find((r) => r.payload.prevCommandHash === prevHash);
        if (!rec) break;
        applyWriteSetToSqlite(asSqliteLike(this.db), rec.payload.writeSet);
        this.commandLog.push(rec);
        prevHash = rec.envelopeSha256;
        seq = s;
      }
      this.currentSeq = seq;
      this.currentCommandHash = prevHash;

      // Group divergent commands by device branch
      const branchMap = new Map<string, DiscoveredCommandRecord[]>();
      const divergentPaths: string[] = [];
      for (const s of seqs.filter((x) => x > ancestorSeq)) {
        for (const rec of bySeq.get(s) ?? []) {
          const list = branchMap.get(rec.deviceId) ?? [];
          list.push(rec);
          branchMap.set(rec.deviceId, list);
          divergentPaths.push(rec.path);
        }
      }
      for (const { path: hp, head } of heads) {
        if (head.seq > ancestorSeq) divergentPaths.push(hp);
      }
      for (const chk of checkpoints) {
        if (chk.seq > ancestorSeq) divergentPaths.push(chk.path);
      }

      this.forkInfo = {
        forkAncestorSeq: ancestorSeq,
        forkAncestorHash: prevHash,
        branches: [...branchMap.entries()].map(([deviceId, cmds]) => {
          const sorted = cmds.sort((a, b) => a.seq - b.seq);
          const tail = sorted[sorted.length - 1];
          return {
            deviceId,
            headSeq: tail.seq,
            headCommandHash: tail.envelopeSha256,
            commands: sorted,
          };
        }),
        divergentPaths: [...new Set(divergentPaths)].sort(),
      };
      this.status = 'read_only_fork_detected';
      return;
    }

    // 5. Linear replay of valid hash-chained tail commands (including crash replay past head-*.json!)
    let prevHash = this.checkpointCommandHash;
    let seq = this.checkpointSeq;
    this.commandLog = [];
    for (const s of seqs) {
      if (s <= this.checkpointSeq) continue;
      if (s !== seq + 1) break;
      const rec = (bySeq.get(s) ?? [])[0];
      if (!rec || rec.payload.prevCommandHash !== prevHash) break;
      applyWriteSetToSqlite(asSqliteLike(this.db), rec.payload.writeSet);
      this.commandLog.push(rec);
      prevHash = rec.envelopeSha256;
      seq = s;
    }
    this.currentSeq = seq;
    this.currentCommandHash = prevHash;
    this.forkInfo = null;

    // 6. Check if a verified head-*.json references a command not yet synced via OneDrive
    const highestHead = heads.sort((a, b) => b.head.seq - a.head.seq)[0];
    if (highestHead && highestHead.head.seq > this.currentSeq) {
      this.waitingInfo = {
        missingSeq: this.currentSeq + 1,
        expectedCommandHash: highestHead.head.commandHash,
        headPath: highestHead.path,
      };
      this.status = 'waiting_for_synced_file';
      return;
    }
    this.waitingInfo = null;

    // 7. Check external high-water mark against rollback
    if (
      trust &&
      (this.currentSeq < trust.highestSeenSeq ||
        (this.currentSeq === trust.highestSeenSeq &&
          this.currentCommandHash !== trust.highestSeenCommandHash))
    ) {
      this.status = 'read_only_rollback_detected';
      return;
    }

    // 8. If crash replay recovered commands ahead of highest head or trust state, persist head & manifest
    const needHeadCatchup = !highestHead || highestHead.head.seq < this.currentSeq;
    const needTrustCatchup = !trust || this.currentSeq > trust.highestSeenSeq;
    if (needHeadCatchup || needTrustCatchup) {
      const now = new Date().toISOString();
      if (needHeadCatchup) await this.writeHeadAndManifest(now);
      await this.trustStore.writeTrustState({
        format: 'HLV2-TRUST-STATE',
        version: 2,
        householdId: this.householdId,
        highestSeenSeq: this.currentSeq,
        highestSeenCommandHash: this.currentCommandHash,
        minKeyringVersion: this.keyring.keyringVersion,
        updatedAt: now,
      });
    }
    this.status = 'writable';
  }

  private captureBeforeImage(table: string, pk: Record<string, string>): Record<string, SqlValue> | undefined {
    const pkCols = Object.keys(pk);
    if (pkCols.length === 0) return undefined;
    const where = pkCols.map((c) => `${c}=?`).join(' AND ');
    return this.db.queryOne(
      `SELECT * FROM ${table} WHERE ${where}`,
      pkCols.map((c) => pk[c]),
    );
  }

  async commitCommand(opts: CommitCommandOptions): Promise<DiscoveredCommandRecord> {
    if (this.status !== 'writable') {
      throw new Error(`VAULT_NOT_WRITABLE: current status is ${this.status}`);
    }
    const now = opts.createdAt ?? new Date().toISOString();
    const commandId = (opts.commandId ?? crypto.randomUUID()).toLowerCase();
    const nextSeq = this.currentSeq + 1;

    // Auto-populate missing before-images for deterministic undo provenance
    const enriched: RowMutation[] = opts.writeSet.map((m) => {
      if ((m.op === 'update' || m.op === 'delete') && !m.before) {
        const before = this.captureBeforeImage(m.table, m.pk);
        return before ? { ...m, before } : m;
      }
      return m;
    });
    assertWriteSetRowCaps(enriched);

    const payload: VaultCommandPayloadV2 = {
      format: 'HLV2-CMD',
      version: 2,
      householdId: this.householdId,
      commandId,
      deviceId: this.deviceId,
      seq: nextSeq,
      prevCommandHash: this.currentCommandHash,
      commandType: opts.commandType,
      createdAt: now,
      ...(opts.batchMeta ? { batchMeta: opts.batchMeta } : {}),
      ...(opts.domainSummary ? { domainSummary: opts.domainSummary } : {}),
      writeSet: enriched,
    };

    const jsonBytes = utf8ToBytes(canonicalizeJcs(payload));
    if (jsonBytes.byteLength > HLV2_MAX_COMMAND_UNPADDED_BYTES) {
      throw new Error(
        `COMMAND_PAYLOAD_TOO_LARGE: ${jsonBytes.byteLength} bytes (max ${HLV2_MAX_COMMAND_UNPADDED_BYTES})`,
      );
    }

    // Step 1: Encrypt command with fresh CSPRNG IV
    const sealed = await sealHlv2Standard({
      key: this.subkeys.kEnc,
      kind: 1,
      householdId: this.householdId,
      objectId: commandId,
      plaintext: jsonBytes,
    });
    const relPath = `commands/${this.deviceId}/cmd-${padSeq10(nextSeq)}-${commandId}.enc`;

    // Step 2: Persist command file atomically BEFORE mutating live SQLite
    await this.storage.writeFileAtomic(relPath, sealed.envelope);

    if (opts.faultInjectAfterCommandFileWrite) {
      throw new Error('FAULT_INJECTED_AFTER_COMMAND_FILE_WRITE');
    }

    // Step 3: Apply writeSet to SQLite (delete uncommitted command file if any guard aborts!)
    try {
      applyWriteSetToSqlite(asSqliteLike(this.db), enriched);
    } catch (err) {
      await this.storage.deleteFile(relPath);
      throw err;
    }

    const record: DiscoveredCommandRecord = {
      path: relPath,
      deviceId: this.deviceId,
      seq: nextSeq,
      commandId,
      envelopeSha256: sealed.envelopeSha256,
      payload,
    };
    this.commandLog.push(record);
    this.currentSeq = nextSeq;
    this.currentCommandHash = sealed.envelopeSha256;

    // Step 4: Persist immutable signed head-*.json + manifest.json
    await this.writeHeadAndManifest(now);

    // Step 6: Advance external high-water mark (outside OneDrive!)
    await this.trustStore.writeTrustState({
      format: 'HLV2-TRUST-STATE',
      version: 2,
      householdId: this.householdId,
      highestSeenSeq: this.currentSeq,
      highestSeenCommandHash: this.currentCommandHash,
      minKeyringVersion: this.keyring.keyringVersion,
      updatedAt: now,
    });

    return record;
  }

  async commitChunkedWriteSet(params: {
    commandType: string;
    writeSet: RowMutation[];
    batchId: string;
    maxMutationsPerPart?: number;
  }): Promise<DiscoveredCommandRecord[]> {
    const maxPerPart = Math.min(params.maxMutationsPerPart ?? HLV2_MAX_CHUNK_MUTATIONS, HLV2_MAX_CHUNK_MUTATIONS);
    const chunks = splitMutationsIntoChunks(params.writeSet, maxPerPart, HLV2_MAX_COMMAND_UNPADDED_BYTES);
    const results: DiscoveredCommandRecord[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const rec = await this.commitCommand({
        commandType: params.commandType,
        writeSet: chunks[i],
        batchMeta: { targetBatchId: params.batchId, partIndex: i + 1, partCount: chunks.length },
      });
      results.push(rec);
    }
    return results;
  }

  async createCheckpoint(createdAt = new Date().toISOString()): Promise<DiscoveredCheckpointRecord> {
    if (this.status !== 'writable') {
      throw new Error(`VAULT_NOT_WRITABLE: current status is ${this.status}`);
    }
    const chkId = crypto.randomUUID().toLowerCase();
    const sqliteBytes = this.db.serialize();
    const sealed = await sealHlv2Standard({
      key: this.subkeys.kEnc,
      kind: 2,
      householdId: this.householdId,
      objectId: chkId,
      plaintext: sqliteBytes,
      compress: true,
    });
    const relPath = `checkpoints/chk-${padSeq10(this.currentSeq)}-${chkId}.enc`;
    await this.storage.writeFileAtomic(relPath, sealed.envelope);

    this.checkpointSeq = this.currentSeq;
    this.checkpointId = chkId;
    this.checkpointFile = relPath;
    this.checkpointSha256 = sealed.envelopeSha256;
    this.checkpointCommandHash = this.currentCommandHash;
    this.commandLog = [];

    await this.writeHeadAndManifest(createdAt);
    return {
      path: relPath,
      seq: this.currentSeq,
      checkpointId: chkId,
      sha256: sealed.envelopeSha256,
      commandChainHash: this.currentCommandHash,
    };
  }

  async writeBlob(bytes: Uint8Array, blobId = crypto.randomUUID().toLowerCase()): Promise<ManifestBlobEntry> {
    const prefix = blobId.replaceAll('-', '').slice(0, 2).toLowerCase();
    const relPath = `blobs/${prefix}/${blobId}.enc`;
    const fileHmacHex = bytesToHex(await hmacSha256Bytes(this.subkeys.kHmac, bytes));
    const sealed = await sealHlv2Standard({
      key: this.subkeys.kBlob,
      kind: 3,
      householdId: this.householdId,
      objectId: blobId,
      plaintext: bytes,
      compress: bytes.byteLength > 256,
    });
    await this.storage.writeFileAtomic(relPath, sealed.envelope);
    const entry: ManifestBlobEntry = {
      blobId,
      path: relPath,
      fileHmacHex,
      byteSize: bytes.byteLength,
      paddedByteSize: sealed.paddedByteSize,
    };
    this.blobsMeta = [...this.blobsMeta.filter((b) => b.blobId !== blobId), entry];
    return entry;
  }

  async readBlob(blobId: string): Promise<Uint8Array<ArrayBuffer>> {
    const entry = this.blobsMeta.find((b) => b.blobId === blobId);
    const prefix = blobId.replaceAll('-', '').slice(0, 2).toLowerCase();
    const relPath = entry?.path ?? `blobs/${prefix}/${blobId}.enc`;
    const enc = await this.storage.readFile(relPath);
    if (!enc) throw new Error(`Blob not found: ${relPath}`);
    const { plaintext } = await openHlv2Standard({
      key: this.subkeys.kBlob,
      envelope: enc,
      expectedKind: 3,
      expectedHouseholdId: this.householdId,
      expectedObjectId: blobId,
    });
    if (entry) {
      const mac = bytesToHex(await hmacSha256Bytes(this.subkeys.kHmac, plaintext));
      if (mac !== entry.fileHmacHex) throw new Error(`BLOB_HMAC_MISMATCH: ${blobId}`);
    }
    return plaintext;
  }

  async undoCommand(commandId: string): Promise<DiscoveredCommandRecord> {
    const idx = this.commandLog.findIndex((r) => r.commandId === commandId.toLowerCase());
    if (idx === -1) throw new Error(`Command not found in tail log: ${commandId}`);
    const target = this.commandLog[idx];

    const touched = new Set(target.payload.writeSet.map((m) => pkKey(m.table, m.pk)));
    const conflicts: UndoConflict[] = [];
    for (let i = idx + 1; i < this.commandLog.length; i++) {
      const later = this.commandLog[i];
      for (const mut of later.payload.writeSet) {
        if (touched.has(pkKey(mut.table, mut.pk))) {
          conflicts.push({
            table: mut.table,
            pk: mut.pk,
            conflictingCommandId: later.commandId,
            conflictingSeq: later.seq,
          });
        }
      }
    }
    if (conflicts.length > 0) {
      throw new Error(
        `UNDO_CONFLICT: ${conflicts.length} later mutation(s) touch rows from command ${commandId}`,
      );
    }

    const reversed = [...target.payload.writeSet].reverse().map(reverseMutation);
    return this.commitCommand({
      commandType: 'UndoCommand',
      domainSummary: { undoneCommandId: target.commandId, undoneSeq: target.seq },
      writeSet: reversed,
    });
  }

  async exportFilesSnapshot(): Promise<VaultFileMap> {
    const map: VaultFileMap = new Map();
    const keepPrefixes = ['manifest.json', 'keys/', 'heads/', 'blobs/', this.checkpointFile];
    for (const rel of await this.storage.listFiles()) {
      const isCmd = this.commandLog.some((c) => c.path === rel);
      const isKeep = keepPrefixes.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p));
      if (isKeep || isCmd) {
        const bytes = await this.storage.readFile(rel);
        if (bytes) map.set(rel, toArrayBuffer(bytes));
      }
    }
    return map;
  }

  async writeHeadAndManifest(createdAt = new Date().toISOString()): Promise<void> {
    const { path: headPath, head } = await buildSignedHeadFile({
      metaMacKey: this.subkeys.kMetaMac,
      householdId: this.householdId,
      deviceId: this.deviceId,
      seq: this.currentSeq,
      commandHash: this.currentCommandHash,
      createdAt,
    });
    await this.storage.writeFileAtomic(headPath, utf8ToBytes(JSON.stringify(head, null, 2)));

    const commandFiles: ManifestCommandEntry[] = this.commandLog.map((c) => ({
      path: c.path,
      seq: c.seq,
      commandId: c.commandId,
      prevCommandHash: c.payload.prevCommandHash,
      envelopeSha256: c.envelopeSha256,
    }));
    const unsigned: Omit<VaultManifestV2, 'manifestHmacB64'> = {
      format: 'HLV2-MANIFEST',
      version: 2,
      householdId: this.householdId,
      vaultHkdfSaltB64: this.keyring.vaultHkdfSaltB64,
      schemaUserVersion: SCHEMA_USER_VERSION,
      createdAt,
      latestSeq: this.currentSeq,
      latestCommandHash: this.currentCommandHash,
      checkpointFile: this.checkpointFile,
      checkpointSeq: this.checkpointSeq,
      checkpointId: this.checkpointId,
      checkpointSha256: this.checkpointSha256,
      ...(this.checkpointSeq > 0 ? { checkpointCommandHash: this.checkpointCommandHash } : {}),
      commandFiles,
      blobs: this.blobsMeta,
    };
    const manifestHmacB64 = await signJcsHmacBase64(
      this.subkeys.kMetaMac,
      unsigned as unknown as Record<string, unknown>,
    );
    await this.storage.writeFileAtomic(
      'manifest.json',
      utf8ToBytes(JSON.stringify({ ...unsigned, manifestHmacB64 }, null, 2)),
    );
  }

  close(): void {
    this.db.close();
  }
}

export function splitMutationsIntoChunks(
  writeSet: RowMutation[],
  maxCount = HLV2_MAX_CHUNK_MUTATIONS,
  maxBytes = HLV2_MAX_COMMAND_UNPADDED_BYTES,
): RowMutation[][] {
  if (writeSet.length === 0) return [[]];
  const chunks: RowMutation[][] = [];
  let current: RowMutation[] = [];
  let currentBytes = 512; // envelope metadata headroom

  for (const mut of writeSet) {
    const mutBytes = utf8ToBytes(canonicalizeJcs(mut)).byteLength + 2;
    if (mutBytes > maxBytes - 512) {
      throw new Error(`SINGLE_MUTATION_TOO_LARGE: ${mutBytes} bytes`);
    }
    if (
      current.length > 0 &&
      (current.length >= maxCount || currentBytes + mutBytes > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 512;
    }
    current.push(mut);
    currentBytes += mutBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
