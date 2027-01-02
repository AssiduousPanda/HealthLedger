/**
 * Pure Worker-side runtime hosting `VaultEngine`, `HMK`, `VaultSubkeys`, and SQLite (`M3a`).
 * Keeps secret key bytes strictly off the UI thread and zeroizes on lock.
 */

import { base64ToBytes, bytesToUtf8, utf8ToBytes, zeroizeBytes } from '../crypto/bytes';
import { deriveVaultSubkeys, zeroizeSubkeys } from '../crypto/hlv2';
import {
  type KeyringJsonV6,
  rotateVaultPassphrase,
  unlockVaultWithPassphrase,
  unlockVaultWithRecoveryKey,
  verifyKeyringHmac,
} from '../crypto/keyring';
import { unwrapHmkWithPrfOutput, wrapHmkWithPrfOutput } from '../crypto/prfWrap';
import { VaultEngine } from '../engine/commandEngine';
import { bootstrapHouseholdLedger, getLedgerSubstantiationView } from '../engine/domainCommands';
import { resolveVaultFork } from '../engine/forkResolver';
import type { SqliteDriverFactory } from '../engine/sqliteDriver';
import { loadV1FromBackupZip } from '../migration/v1Loaders';
import { migrateV1ToV2Genesis } from '../migration/v1ToV2Migrator';
import {
  applyWriteSetToSqlite,
  exportVaultFilesToZip,
  readZipToVaultFiles,
  restoreVaultOffline,
  type RowMutation,
  type SqlValue,
} from '../recovery/offlineVault';
import type { ExternalTrustStore, VaultStorageAdapter } from '../storage/vaultFs';
import type {
  BackupVerifySummary,
  MessageEndpoint,
  VaultWorkerBroadcastEvent,
  VaultWorkerRequest,
  VaultWorkerResponse,
} from './vaultWorkerProtocol';
import { handleM3bWorkerRequest } from './vaultWorkerM3bHandlers';
import { handleM4WorkerRequest } from './vaultWorkerM4Handlers';
import { type CachedCloudSession, handleM5aWorkerRequest } from './vaultWorkerM5aHandlers';
import type { createSupabaseJsSyncTransportV2 } from '../sync/supabaseJsTransportV2';
import { createWorkerSideStorageAdapters } from './workerStorageBridge';

const READ_ONLY_MUTATION_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|VACUUM|REPLACE|REINDEX)\b/i;

export function assertReadOnlySelectSql(sql: string): void {
  const withoutComments = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim();

  if (!withoutComments) {
    throw new Error('SQL_READONLY_VIOLATION: empty SQL query');
  }
  // Reject stacked statements (any semicolon followed by non-whitespace)
  const firstSemi = withoutComments.indexOf(';');
  if (firstSemi !== -1 && withoutComments.slice(firstSemi + 1).trim().length > 0) {
    throw new Error('SQL_READONLY_VIOLATION: multiple SQL statements are not allowed');
  }
  if (!/^(SELECT|WITH)\b/i.test(withoutComments)) {
    throw new Error('SQL_READONLY_VIOLATION: only SELECT or WITH queries are permitted');
  }
  // Strip single-quoted string literals before checking for mutating keywords
  const strippedLiterals = withoutComments.replace(/'(?:''|[^'])*'/g, "''");
  if (READ_ONLY_MUTATION_KEYWORDS.test(strippedLiterals)) {
    throw new Error('SQL_READONLY_VIOLATION: mutating SQL keyword rejected');
  }
}

export interface AttachVaultWorkerRuntimeOptions {
  endpoint: MessageEndpoint;
  getSqliteFactory: () => Promise<SqliteDriverFactory>;
  storage?: VaultStorageAdapter;
  trustStore?: ExternalTrustStore;
  cloudTransportFactory?: typeof createSupabaseJsSyncTransportV2;
}

export function attachVaultWorkerRuntime(opts: AttachVaultWorkerRuntimeOptions): () => void {
  const bridged =
    opts.storage && opts.trustStore ? null : createWorkerSideStorageAdapters(opts.endpoint);
  const storage = opts.storage ?? bridged!.storage;
  const trustStore = opts.trustStore ?? bridged!.trustStore;

  let activeEngine: VaultEngine | null = null;
  let activeHmk: Uint8Array<ArrayBuffer> | null = null;
  let cachedCloudSession: CachedCloudSession | null = null;

  const lockActiveVault = () => {
    cachedCloudSession = null;
    if (activeHmk) {
      zeroizeBytes(activeHmk);
      activeHmk = null;
    }
    if (activeEngine) {
      zeroizeSubkeys(activeEngine.subkeys);
      activeEngine.close();
      activeEngine = null;
    }
  };

  const emitChanged = (changedTables: string[]) => {
    if (!activeEngine) return;
    const evt: VaultWorkerBroadcastEvent = {
      kind: 'vault_event',
      event: 'ledger_changed',
      seq: activeEngine.currentSeq,
      status: activeEngine.status,
      changedTables: [...new Set(changedTables)],
    };
    opts.endpoint.postMessage(evt);
  };

  const requireEngine = (): VaultEngine => {
    if (!activeEngine) throw new Error('VAULT_LOCKED: unlock or create a vault first');
    return activeEngine;
  };

  const readKeyringFromStorage = async (): Promise<KeyringJsonV6 | null> => {
    const raw = await storage.readFile('keys/keyring.json');
    if (!raw) return null;
    return JSON.parse(bytesToUtf8(raw)) as KeyringJsonV6;
  };

  const handleRequest = async (req: VaultWorkerRequest): Promise<VaultWorkerResponse> => {
    const id = req.id;
    switch (req.op) {
      case 'status': {
        if (!activeEngine) {
          return {
            kind: 'vault_res',
            id,
            ok: true,
            op: 'status',
            unlocked: false,
            status: 'writable',
            seq: 0,
            householdId: '',
            keyringVersion: 0,
            checkpointSeq: 0,
            forkInfo: null,
            waitingInfo: null,
          };
        }
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'status',
          unlocked: true,
          status: activeEngine.status,
          seq: activeEngine.currentSeq,
          householdId: activeEngine.householdId,
          keyringVersion: activeEngine.keyring.keyringVersion,
          checkpointSeq: activeEngine.checkpointSeq,
          forkInfo: activeEngine.forkInfo,
          waitingInfo: activeEngine.waitingInfo,
        };
      }

      case 'lock': {
        lockActiveVault();
        return { kind: 'vault_res', id, ok: true, op: 'lock' };
      }

      case 'peek_keyring': {
        const keyring = await readKeyringFromStorage();
        if (!keyring) {
          return { kind: 'vault_res', id, ok: true, op: 'peek_keyring', exists: false };
        }
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'peek_keyring',
          exists: true,
          householdId: keyring.householdId,
          keyringVersion: keyring.keyringVersion,
          inboxPubKeyX25519B64: keyring.inboxPubKeyX25519B64,
        };
      }

      case 'create_vault': {
        lockActiveVault();
        const sqliteFactory = await opts.getSqliteFactory();
        const created = await VaultEngine.createNew({
          storage,
          trustStore,
          sqliteFactory,
          deviceId: req.deviceId,
          householdName: req.householdName.trim() || 'My Household',
          passphrase: req.passphrase,
          argon2: req.argon2,
        });
        const unlocked = await unlockVaultWithPassphrase(created.engine.keyring, req.passphrase);
        activeEngine = created.engine;
        activeHmk = unlocked.hmk;
        zeroizeSubkeys(unlocked.subkeys);

        const openedDate = req.hsaOpenedDate?.trim() || new Date().toISOString().slice(0, 10);
        await bootstrapHouseholdLedger(activeEngine, {
          personId: `per_${crypto.randomUUID()}`,
          displayName: req.primaryPersonName.trim() || req.householdName.trim() || 'Primary Member',
          hsaAccountId: `hsa_${crypto.randomUUID()}`,
          custodianName: req.hsaCustodianName?.trim() || 'Primary HSA',
          hsaOpenedDate: openedDate,
        });
        emitChanged(['persons', 'hsa_accounts', 'household_config']);
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'create_vault',
          householdId: activeEngine.householdId,
          recoveryKey: created.recoveryKey,
          seq: activeEngine.currentSeq,
          status: activeEngine.status,
        };
      }

      case 'migrate_v1_zip': {
        lockActiveVault();
        const sqliteFactory = await opts.getSqliteFactory();
        const snapshot = await loadV1FromBackupZip(req.zipBytes);
        const migrated = await migrateV1ToV2Genesis({
          snapshot,
          v1Credential: req.v1Credential,
          v2Passphrase: req.v2Passphrase,
          deviceId: req.deviceId,
          storage,
          trustStore,
          sqliteFactory,
          argon2: req.argon2,
        });
        const keyring = await readKeyringFromStorage();
        if (!keyring) throw new Error('Migrated keyring missing from VaultDirectory');
        const unlocked = await unlockVaultWithPassphrase(keyring, req.v2Passphrase);
        const engine = await VaultEngine.open({
          storage,
          trustStore,
          sqliteFactory,
          deviceId: req.deviceId,
          subkeys: unlocked.subkeys,
        });
        activeEngine = engine;
        activeHmk = unlocked.hmk;
        emitChanged(['expenses', 'payment_transactions', 'documents', 'persons', 'hsa_accounts']);
        const { resealedPendingInboxItems, ...rest } = migrated;
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'migrate_v1_zip',
          result: { ...rest, resealedPendingInboxCount: resealedPendingInboxItems.length },
          seq: engine.currentSeq,
          status: engine.status,
        };
      }

      case 'open_vault': {
        lockActiveVault();
        const keyring = await readKeyringFromStorage();
        if (!keyring) throw new Error('No vault found in selected folder (missing keys/keyring.json)');

        let hmk: Uint8Array<ArrayBuffer>;
        let subkeys: Awaited<ReturnType<typeof deriveVaultSubkeys>>;
        if (req.mode === 'passphrase') {
          const res = await unlockVaultWithPassphrase(keyring, req.passphrase);
          hmk = res.hmk;
          subkeys = res.subkeys;
        } else if (req.mode === 'recovery') {
          const res = await unlockVaultWithRecoveryKey(keyring, req.recoveryKey);
          hmk = res.hmk;
          subkeys = res.subkeys;
        } else {
          hmk = await unwrapHmkWithPrfOutput({
            record: req.prfRecord,
            expectedHouseholdId: keyring.householdId,
            expectedRpId: req.rpId,
            prfOutput: req.prfOutput,
          });
          subkeys = await deriveVaultSubkeys(hmk, base64ToBytes(keyring.vaultHkdfSaltB64));
          const ok = await verifyKeyringHmac(keyring, subkeys.kMetaMac);
          if (!ok) {
            zeroizeBytes(hmk);
            zeroizeSubkeys(subkeys);
            throw new Error('KEYRING_HMAC_INVALID: possible tampering of keyring metadata');
          }
        }

        const sqliteFactory = await opts.getSqliteFactory();
        try {
          activeEngine = await VaultEngine.open({
            storage,
            trustStore,
            sqliteFactory,
            deviceId: req.deviceId,
            subkeys,
          });
          activeHmk = hmk;
        } catch (err) {
          zeroizeBytes(hmk);
          zeroizeSubkeys(subkeys);
          throw err;
        }
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'open_vault',
          householdId: activeEngine.householdId,
          keyringVersion: activeEngine.keyring.keyringVersion,
          seq: activeEngine.currentSeq,
          checkpointSeq: activeEngine.checkpointSeq,
          status: activeEngine.status,
          forkInfo: activeEngine.forkInfo,
          waitingInfo: activeEngine.waitingInfo,
        };
      }

      case 'enroll_prf': {
        const engine = requireEngine();
        if (!activeHmk) throw new Error('HMK unavailable in Worker; re-unlock with passphrase');
        const prfRecord = await wrapHmkWithPrfOutput({
          householdId: engine.householdId,
          rpId: req.rpId,
          credentialIdB64Url: req.credentialIdB64Url,
          prfOutput: req.prfOutput,
          hmk: activeHmk,
        });
        return { kind: 'vault_res', id, ok: true, op: 'enroll_prf', prfRecord };
      }

      case 'rotate_passphrase': {
        const engine = requireEngine();
        if (!activeHmk) throw new Error('HMK unavailable in Worker; re-unlock with passphrase');
        const nextKeyring = await rotateVaultPassphrase({
          keyring: engine.keyring,
          hmk: activeHmk,
          subkeys: engine.subkeys,
          newPassphrase: req.newPassphrase,
          argon2: req.argon2,
        });
        await storage.writeFileAtomic(
          'keys/keyring.json',
          utf8ToBytes(JSON.stringify(nextKeyring, null, 2)),
        );
        engine.keyring = nextKeyring;
        await trustStore.writeTrustState({
          format: 'HLV2-TRUST-STATE',
          version: 2,
          householdId: engine.householdId,
          highestSeenSeq: engine.currentSeq,
          highestSeenCommandHash: engine.currentCommandHash,
          minKeyringVersion: nextKeyring.keyringVersion,
          updatedAt: new Date().toISOString(),
        });
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'rotate_passphrase',
          keyringVersion: nextKeyring.keyringVersion,
        };
      }

      case 'query_sql': {
        const engine = requireEngine();
        assertReadOnlySelectSql(req.sql);
        const rows = engine.db.queryAll<Record<string, SqlValue>>(req.sql, req.params ?? []);
        return { kind: 'vault_res', id, ok: true, op: 'query_sql', rows };
      }

      case 'read_blob': {
        const engine = requireEngine();
        const bytes = await engine.readBlob(req.blobId);
        return { kind: 'vault_res', id, ok: true, op: 'read_blob', bytes };
      }

      case 'write_blob_and_commit': {
        const engine = requireEngine();
        const now = new Date().toISOString();
        const blob = await engine.writeBlob(req.bytes, req.blobId);
        const docId = req.docId ?? `doc_${crypto.randomUUID()}`;
        const writeSet: RowMutation[] = [
          {
            op: 'insert',
            table: 'documents',
            pk: { id: docId },
            after: {
              id: docId,
              blob_id: blob.blobId,
              file_hmac: blob.fileHmacHex,
              doc_type: req.docType,
              standardized_filename: req.filename,
              original_filename: req.filename,
              mime_type: req.mimeType,
              documented_amount_cents: req.documentedAmountCents ?? null,
              byte_size: blob.byteSize,
              padded_byte_size: blob.paddedByteSize,
              created_at: now,
            },
          },
        ];
        if (req.linkTarget) {
          writeSet.push({
            op: 'insert',
            table: 'document_links',
            pk: { id: `dl_${docId}_${req.linkTarget.targetType}_${req.linkTarget.targetId}` },
            after: {
              id: `dl_${docId}_${req.linkTarget.targetType}_${req.linkTarget.targetId}`,
              document_id: docId,
              target_type: req.linkTarget.targetType,
              target_id: req.linkTarget.targetId,
            },
          });
        }
        const rec = await engine.commitCommand({
          commandType: 'AttachWatchFolderDocument',
          createdAt: now,
          domainSummary: { documentId: docId, docType: req.docType, filename: req.filename },
          writeSet,
        });
        emitChanged(writeSet.map((m) => m.table));
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'write_blob_and_commit',
          documentId: docId,
          blobId: blob.blobId,
          commandId: rec.commandId,
          seq: rec.seq,
        };
      }

      case 'get_substantiation': {
        const engine = requireEngine();
        const rows = getLedgerSubstantiationView(engine);
        return { kind: 'vault_res', id, ok: true, op: 'get_substantiation', rows };
      }

      case 'commit': {
        const engine = requireEngine();
        const rec = await engine.commitCommand({
          commandType: req.commandType,
          writeSet: req.writeSet,
          domainSummary: req.domainSummary,
        });
        emitChanged(req.writeSet.map((m) => m.table));
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'commit',
          commandId: rec.commandId,
          seq: rec.seq,
          envelopeSha256: rec.envelopeSha256,
        };
      }

      case 'undo': {
        const engine = requireEngine();
        const rec = await engine.undoCommand(req.commandId);
        emitChanged(rec.payload.writeSet.map((m) => m.table));
        return { kind: 'vault_res', id, ok: true, op: 'undo', commandId: rec.commandId, seq: rec.seq };
      }

      case 'resolve_fork': {
        const engine = requireEngine();
        const res = await resolveVaultFork(engine, {
          mode: 'local_branch',
          forkAncestorSeq: req.forkAncestorSeq,
          winningDeviceId: req.winningDeviceId,
          winningLatestSeq: req.winningLatestSeq,
          winningLatestCommandHash: req.winningLatestCommandHash,
        });
        emitChanged(['household_config']);
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'resolve_fork',
          quarantineFolder: res.quarantineFolder,
          quarantinedCount: res.quarantinedCount,
          resolutionSeq: res.resolutionSeq,
          status: engine.status,
        };
      }

      case 'checkpoint': {
        const engine = requireEngine();
        const chk = await engine.createCheckpoint();
        return { kind: 'vault_res', id, ok: true, op: 'checkpoint', path: chk.path, seq: chk.seq };
      }

      case 'export_zip': {
        const engine = requireEngine();
        const files = await engine.exportFilesSnapshot();
        const zipBytes = await exportVaultFilesToZip(files);
        return { kind: 'vault_res', id, ok: true, op: 'export_zip', zipBytes };
      }

      case 'export_backup_zip': {
        const engine = requireEngine();
        const exportedAt = new Date().toISOString();
        await engine.commitCommand({
          commandType: 'RecordBackupTimestamp',
          createdAt: exportedAt,
          writeSet: [
            {
              op: 'update',
              table: 'household_config',
              pk: { household_id: engine.householdId },
              after: { last_backup_at: exportedAt, updated_at: exportedAt },
            },
          ],
        });
        const chk = await engine.createCheckpoint(exportedAt);
        const files = await engine.exportFilesSnapshot();
        const zipBytes = await exportVaultFilesToZip(files);
        const filename = `HealthLedger_v2_Backup_${exportedAt.slice(0, 10)}.hlvault2.zip`;
        emitChanged(['household_config']);
        return {
          kind: 'vault_res',
          id,
          ok: true,
          op: 'export_backup_zip',
          zipBytes,
          filename,
          checkpointSeq: chk.seq,
          exportedAt,
        };
      }

      case 'verify_backup_zip': {
        const files = await readZipToVaultFiles(req.zipBytes);
        const restored = await restoreVaultOffline({
          files,
          passphrase: req.credential.mode === 'passphrase' ? req.credential.passphrase : undefined,
          recoveryKey: req.credential.mode === 'recovery' ? req.credential.recoveryKey : undefined,
        });
        const sqliteFactory = await opts.getSqliteFactory();
        const verifyDb = sqliteFactory(restored.checkpointSqliteBytes);
        try {
          for (const cmd of restored.replayedCommands) {
            applyWriteSetToSqlite(
              {
                exec: (s) => verifyDb.exec(s),
                prepare: (s) => ({ run: (...p) => verifyDb.run(s, p as SqlValue[]) }),
              },
              cmd.writeSet,
            );
          }
          const expRow = verifyDb.queryOne<{ c: number }>(
            'SELECT COUNT(*) AS c FROM expenses WHERE deleted_at IS NULL',
          );
          const docRow = verifyDb.queryOne<{ c: number }>(
            'SELECT COUNT(*) AS c FROM documents WHERE deleted_at IS NULL',
          );
          const summary: BackupVerifySummary = {
            valid: true,
            householdId: restored.manifest.householdId,
            checkpointSeq: restored.manifest.checkpointSeq,
            latestSeq: restored.manifest.latestSeq,
            expenseCount: Number(expRow?.c ?? 0),
            documentCount: Number(docRow?.c ?? 0),
            blobCount: restored.blobs.size,
            replayedCommands: restored.replayedCommands.length,
          };
          return { kind: 'vault_res', id, ok: true, op: 'verify_backup_zip', summary };
        } finally {
          verifyDb.close();
        }
      }

      case 'list_tail_commands':
      case 'revert_import_batch':
      case 'merge_persons':
      case 'export_irs_audit_zip': {
        return handleM3bWorkerRequest(req, requireEngine(), emitChanged);
      }

      case 'stage_blob':
      case 'commit_chunked': {
        return handleM4WorkerRequest(req, requireEngine(), emitChanged);
      }

      case 'recover_from_cloud':
      case 'sync_now':
      case 'pull_pending_inbox':
      case 'ack_pending_inbox':
      case 'get_qr_pairing_payload': {
        return handleM5aWorkerRequest(req, {
          storage,
          trustStore,
          getSqliteFactory: opts.getSqliteFactory,
          getActiveEngine: () => activeEngine,
          setActiveSession: (engine, hmk) => {
            activeEngine = engine;
            activeHmk = hmk;
          },
          lockActiveVault,
          emitChanged,
          getCachedCloudSession: () => cachedCloudSession,
          setCachedCloudSession: (session) => {
            cachedCloudSession = session;
          },
          transportFactory: opts.cloudTransportFactory,
        });
      }
    }
  };

  const onMessage = async (event: { data: unknown }) => {
    const raw = event.data as { id?: unknown; op?: unknown; kind?: unknown } | null;
    if (!raw || typeof raw.id !== 'string' || typeof raw.op !== 'string') return;
    if (raw.kind === 'host_fs_res' || raw.kind === 'host_fs_req' || raw.kind === 'vault_event') {
      return;
    }
    const req = event.data as VaultWorkerRequest;
    try {
      const response = await handleRequest(req);
      opts.endpoint.postMessage(response);
    } catch (err) {
      opts.endpoint.postMessage({
        kind: 'vault_res',
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies VaultWorkerResponse);
    }
  };

  opts.endpoint.addEventListener('message', onMessage);
  return () => {
    opts.endpoint.removeEventListener('message', onMessage);
    lockActiveVault();
    bridged?.dispose();
  };
}
