/**
 * Main-thread client & React context wrapping the dedicated `vault.worker.ts` Worker (`M3a`).
 * Enforces idle auto-lock and terminates the Worker cleanly on Lock.
 */

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
} from 'react';
import {
  attachHostStorageBridge,
  type BackupVerifySummary,
  type CloudRecoveryResultV2,
  type CreateVaultWorkerParams,
  type DecryptedInboxItemV2,
  type ExternalTrustStore,
  type ForkInfo,
  type LocalDevicePrfRecord,
  type MessageEndpoint,
  type MigrateV1ZipWorkerParams,
  type OpenVaultWorkerParams,
  type QrCompanionPairingPayloadV2,
  type RowMutation,
  type SqlValue,
  type SyncRunResultV2,
  type TailCommandSummary,
  type VaultEngineStatus,
  type VaultStorageAdapter,
  type VaultWorkerBroadcastEvent,
  type VaultWorkerRequest,
  type VaultWorkerResponse,
  type WaitingForSyncInfo,
  type WriteBlobAndCommitParams,
} from '../../../../packages/core/src/index';
import {
  createStorageAdapters,
  loadAutoLockMinutes,
  rememberRecentVault,
  saveAutoLockMinutes,
} from '../lib/platformHost';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type VaultReqPayload = DistributiveOmit<VaultWorkerRequest, 'id' | 'kind'>;

type PendingReq = {
  resolve: (res: VaultWorkerResponse) => void;
  reject: (err: Error) => void;
};

class VaultWorkerClient {
  private worker: Worker | null = null;
  private detachBridge: (() => void) | null = null;
  private adapters: { storage: VaultStorageAdapter; trustStore: ExternalTrustStore } | null = null;
  private pending = new Map<string, PendingReq>();
  private listeners = new Set<(evt: VaultWorkerBroadcastEvent) => void>();
  private nextId = 1;

  setVaultPath(vaultPath: string): void {
    this.adapters = createStorageAdapters(vaultPath);
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./vault.worker.ts', import.meta.url), { type: 'module' });
    const endpoint: MessageEndpoint = {
      postMessage: (msg) => worker.postMessage(msg),
      addEventListener: (type, listener) =>
        worker.addEventListener(type, listener as unknown as EventListener),
      removeEventListener: (type, listener) =>
        worker.removeEventListener(type, listener as unknown as EventListener),
    };
    this.detachBridge = attachHostStorageBridge(endpoint, () => this.adapters);
    worker.addEventListener('message', (event) => {
      const raw = event.data as { kind?: unknown; event?: unknown } | null;
      if (!raw || typeof raw !== 'object') return;
      if (raw.kind === 'vault_event' && raw.event === 'ledger_changed') {
        const evt = event.data as VaultWorkerBroadcastEvent;
        for (const cb of this.listeners) cb(evt);
        return;
      }
      if (raw.kind === 'host_fs_req' || raw.kind === 'host_fs_res') return;
      const res = event.data as VaultWorkerResponse;
      const entry = this.pending.get(res.id);
      if (!entry) return;
      this.pending.delete(res.id);
      if (res.ok) entry.resolve(res);
      else entry.reject(new Error(res.error));
    });
    this.worker = worker;
    return worker;
  }

  subscribe(listener: (evt: VaultWorkerBroadcastEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async request<T extends VaultWorkerResponse>(
    payload: VaultReqPayload,
  ): Promise<Extract<T, { ok: true }>> {
    const worker = this.ensureWorker();
    const id = `req_${this.nextId++}`;
    const res = await new Promise<VaultWorkerResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ kind: 'vault_req', id, ...payload });
    });
    if (!res.ok) throw new Error(res.error);
    return res as Extract<T, { ok: true }>;
  }

  async terminate(): Promise<void> {
    if (this.worker) {
      try {
        await this.request({ op: 'lock' });
      } catch {
        // ignore if already crashed/closed
      }
    }
    this.detachBridge?.();
    this.detachBridge = null;
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Vault locked and Worker terminated'));
    }
    this.pending.clear();
  }
}

export interface VaultSessionState {
  unlocked: boolean;
  vaultPath: string;
  householdId: string;
  keyringVersion: number;
  seq: number;
  checkpointSeq: number;
  status: VaultEngineStatus;
  forkInfo: ForkInfo | null;
  waitingInfo: WaitingForSyncInfo | null;
  revisionToken: number;
  autoLockMinutes: number;
  setAutoLockMinutes: (mins: number) => void;
  peekKeyring: (vaultPath: string) => Promise<{
    exists: boolean;
    householdId?: string;
    keyringVersion?: number;
  }>;
  createVault: (
    vaultPath: string,
    params: CreateVaultWorkerParams,
  ) => Promise<{ householdId: string; recoveryKey: string }>;
  migrateV1Zip: (
    vaultPath: string,
    params: MigrateV1ZipWorkerParams,
  ) => Promise<Extract<VaultWorkerResponse, { ok: true; op: 'migrate_v1_zip' }>['result']>;
  openVault: (vaultPath: string, params: OpenVaultWorkerParams) => Promise<void>;
  lockVault: () => Promise<void>;
  querySql: <T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    sql: string,
    params?: SqlValue[],
  ) => Promise<T[]>;
  enrollPrf: (params: {
    rpId: string;
    credentialIdB64Url: string;
    prfOutput: Uint8Array;
  }) => Promise<LocalDevicePrfRecord>;
  rotatePassphrase: (newPassphrase: string) => Promise<number>;
  commit: (commandType: string, writeSet: RowMutation[], domainSummary?: Record<string, unknown>) => Promise<number>;
  writeBlobAndCommit: (params: WriteBlobAndCommitParams) => Promise<{ documentId: string; seq: number }>;
  resolveFork: (params: {
    winningDeviceId: string;
    forkAncestorSeq: number;
    winningLatestSeq: number;
    winningLatestCommandHash: string;
  }) => Promise<{ quarantineFolder: string; quarantinedCount: number; resolutionSeq: number }>;
  exportBackupZip: () => Promise<{ zipBytes: Uint8Array; filename: string; checkpointSeq: number; exportedAt: string }>;
  verifyBackupZip: (
    zipBytes: Uint8Array,
    credential: { mode: 'passphrase'; passphrase: string } | { mode: 'recovery'; recoveryKey: string },
  ) => Promise<BackupVerifySummary>;
  readBlob: (blobId: string) => Promise<Uint8Array>;
  undo: (commandId: string) => Promise<number>;
  listTailCommands: (limit?: number) => Promise<TailCommandSummary[]>;
  revertImportBatch: (
    batchId: string,
    allowDistributionRevert?: boolean,
  ) => Promise<{ partCount: number; revertedAt: string }>;
  mergePersons: (
    sourcePersonId: string,
    targetPersonId: string,
  ) => Promise<{ rePointedCount: number; mergedAliases: string[]; seq: number }>;
  exportIrsAuditZip: (opts?: {
    taxYear?: number | 'all';
    hsaAccountId?: string;
    label?: string;
  }) => Promise<{
    zipBytes: Uint8Array;
    filename: string;
    expenseCount: number;
    distributionCount: number;
    documentCount: number;
  }>;
  stageBlob: (
    bytes: Uint8Array,
    blobId?: string,
  ) => Promise<{ blobId: string; fileHmacHex: string; byteSize: number; paddedByteSize: number }>;
  commitChunked: (params: {
    commandType: string;
    writeSet: RowMutation[];
    batchId?: string;
    maxMutationsPerPart?: number;
  }) => Promise<{ partCount: number; lastCommandId: string; lastSeq: number }>;
  recoverFromCloud: (
    vaultPath: string,
    params: {
      deviceId: string;
      syncUrl: string;
      publishableKey: string;
      email: string;
      password: string;
      householdId: string;
      credential:
        | { mode: 'passphrase'; passphrase: string }
        | { mode: 'recovery'; recoveryKey: string };
    },
  ) => Promise<CloudRecoveryResultV2>;
  syncNow: (params: {
    syncUrl: string;
    publishableKey: string;
    email?: string;
    password?: string;
    createCheckpointIfTailAtLeast?: number;
  }) => Promise<SyncRunResultV2>;
  pullPendingInbox: (params: {
    syncUrl: string;
    publishableKey: string;
    email?: string;
    password?: string;
  }) => Promise<{
    items: DecryptedInboxItemV2[];
    failedItems: Array<{ inboxId: string; error: string }>;
  }>;
  ackPendingInbox: (params: {
    syncUrl: string;
    publishableKey: string;
    inboxId: string;
    status: 'processed' | 'dismissed';
    email?: string;
    password?: string;
  }) => Promise<void>;
  getQrPairingPayload: (params: {
    syncUrl: string;
    publishableKey: string;
  }) => Promise<QrCompanionPairingPayloadV2>;
}

const VaultSessionContext = createContext<VaultSessionState | null>(null);

export function VaultProvider({ children }: { children: ReactNode }) {
  const [client] = useState(() => new VaultWorkerClient());

  const [unlocked, setUnlocked] = useState(false);
  const [vaultPath, setVaultPath] = useState('');
  const [householdId, setHouseholdId] = useState('');
  const [keyringVersion, setKeyringVersion] = useState(0);
  const [seq, setSeq] = useState(0);
  const [checkpointSeq, setCheckpointSeq] = useState(0);
  const [status, setStatus] = useState<VaultEngineStatus>('writable');
  const [forkInfo, setForkInfo] = useState<ForkInfo | null>(null);
  const [waitingInfo, setWaitingInfo] = useState<WaitingForSyncInfo | null>(null);
  const [revisionToken, setRevisionToken] = useState(0);
  const [autoLockMinutes, setAutoLockMinutesState] = useState<number>(() => loadAutoLockMinutes());

  const setAutoLockMinutes = useCallback((mins: number) => {
    saveAutoLockMinutes(mins);
    setAutoLockMinutesState(mins);
  }, []);

  const refreshStatus = useCallback(async () => {
    const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'status' }>>({
      op: 'status',
    });
    setUnlocked(res.unlocked);
    setHouseholdId(res.householdId);
    setKeyringVersion(res.keyringVersion);
    setSeq(res.seq);
    setCheckpointSeq(res.checkpointSeq);
    setStatus(res.status);
    setForkInfo(res.forkInfo);
    setWaitingInfo(res.waitingInfo);
  }, [client]);

  useEffect(() => {
    return client.subscribe((evt) => {
      setSeq(evt.seq);
      setStatus(evt.status);
      setRevisionToken((n) => n + 1);
    });
  }, [client]);

  const lockVault = useCallback(async () => {
    await client.terminate();
    setUnlocked(false);
    setHouseholdId('');
    setKeyringVersion(0);
    setSeq(0);
    setCheckpointSeq(0);
    setStatus('writable');
    setForkInfo(null);
    setWaitingInfo(null);
    setRevisionToken((n) => n + 1);
  }, [client]);

  // Idle auto-lock timer
  useEffect(() => {
    if (!unlocked || autoLockMinutes <= 0) return;
    let timer = window.setTimeout(() => {
      void lockVault();
    }, autoLockMinutes * 60_000);
    const reset = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void lockVault();
      }, autoLockMinutes * 60_000);
    };
    window.addEventListener('pointerdown', reset);
    window.addEventListener('keydown', reset);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointerdown', reset);
      window.removeEventListener('keydown', reset);
    };
  }, [unlocked, autoLockMinutes, lockVault]);

  const peekKeyring = useCallback(async (targetPath: string) => {
    client.setVaultPath(targetPath);
    const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'peek_keyring' }>>({
      op: 'peek_keyring',
    });
    return {
      exists: res.exists,
      householdId: res.householdId,
      keyringVersion: res.keyringVersion,
    };
  }, [client]);

  const createVault = useCallback(
    async (targetPath: string, params: CreateVaultWorkerParams) => {
      client.setVaultPath(targetPath);
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'create_vault' }>>({
        op: 'create_vault',
        ...params,
      });
      setVaultPath(targetPath);
      rememberRecentVault({
        path: targetPath,
        label: params.householdName || targetPath,
        householdId: res.householdId,
        lastOpenedAt: new Date().toISOString(),
      });
      await refreshStatus();
      setRevisionToken((n) => n + 1);
      return { householdId: res.householdId, recoveryKey: res.recoveryKey };
    },
    [client, refreshStatus],
  );

  const migrateV1Zip = useCallback(
    async (targetPath: string, params: MigrateV1ZipWorkerParams) => {
      client.setVaultPath(targetPath);
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'migrate_v1_zip' }>>({
        op: 'migrate_v1_zip',
        ...params,
      });
      setVaultPath(targetPath);
      rememberRecentVault({
        path: targetPath,
        label: targetPath,
        householdId: res.result.v2HouseholdId,
        lastOpenedAt: new Date().toISOString(),
      });
      await refreshStatus();
      setRevisionToken((n) => n + 1);
      return res.result;
    },
    [client, refreshStatus],
  );

  const openVault = useCallback(
    async (targetPath: string, params: OpenVaultWorkerParams) => {
      client.setVaultPath(targetPath);
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'open_vault' }>>({
        op: 'open_vault',
        ...params,
      });
      setVaultPath(targetPath);
      rememberRecentVault({
        path: targetPath,
        label: targetPath,
        householdId: res.householdId,
        lastOpenedAt: new Date().toISOString(),
      });
      setUnlocked(true);
      setHouseholdId(res.householdId);
      setKeyringVersion(res.keyringVersion);
      setSeq(res.seq);
      setCheckpointSeq(res.checkpointSeq);
      setStatus(res.status);
      setForkInfo(res.forkInfo);
      setWaitingInfo(res.waitingInfo);
      setRevisionToken((n) => n + 1);
    },
    [client],
  );

  const querySql = useCallback(
    async <T extends Record<string, SqlValue> = Record<string, SqlValue>>(
      sql: string,
      params?: SqlValue[],
    ) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'query_sql' }>>({
        op: 'query_sql',
        sql,
        params,
      });
      return res.rows as T[];
    },
    [client],
  );

  const enrollPrf = useCallback(
    async (params: { rpId: string; credentialIdB64Url: string; prfOutput: Uint8Array }) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'enroll_prf' }>>({
        op: 'enroll_prf',
        ...params,
      });
      return res.prfRecord;
    },
    [client],
  );

  const rotatePassphrase = useCallback(async (newPassphrase: string) => {
    const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'rotate_passphrase' }>>({
      op: 'rotate_passphrase',
      newPassphrase,
    });
    setKeyringVersion(res.keyringVersion);
    return res.keyringVersion;
  }, [client]);

  const commit = useCallback(
    async (commandType: string, writeSet: RowMutation[], domainSummary?: Record<string, unknown>) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'commit' }>>({
        op: 'commit',
        commandType,
        writeSet,
        domainSummary,
      });
      return res.seq;
    },
    [client],
  );

  const writeBlobAndCommit = useCallback(async (params: WriteBlobAndCommitParams) => {
    const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'write_blob_and_commit' }>>({
      op: 'write_blob_and_commit',
      ...params,
    });
    return { documentId: res.documentId, seq: res.seq };
  }, [client]);

  const resolveFork = useCallback(
    async (params: {
      winningDeviceId: string;
      forkAncestorSeq: number;
      winningLatestSeq: number;
      winningLatestCommandHash: string;
    }) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'resolve_fork' }>>({
        op: 'resolve_fork',
        ...params,
      });
      await refreshStatus();
      setRevisionToken((n) => n + 1);
      return {
        quarantineFolder: res.quarantineFolder,
        quarantinedCount: res.quarantinedCount,
        resolutionSeq: res.resolutionSeq,
      };
    },
    [client, refreshStatus],
  );

  const exportBackupZip = useCallback(async () => {
    const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'export_backup_zip' }>>({
      op: 'export_backup_zip',
    });
    await refreshStatus();
    return {
      zipBytes: res.zipBytes,
      filename: res.filename,
      checkpointSeq: res.checkpointSeq,
      exportedAt: res.exportedAt,
    };
  }, [client, refreshStatus]);

  const verifyBackupZip = useCallback(
    async (
      zipBytes: Uint8Array,
      credential: { mode: 'passphrase'; passphrase: string } | { mode: 'recovery'; recoveryKey: string },
    ) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'verify_backup_zip' }>>({
        op: 'verify_backup_zip',
        zipBytes,
        credential,
      });
      return res.summary;
    },
    [client],
  );

  const readBlob = useCallback(
    async (blobId: string) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'read_blob' }>>({
        op: 'read_blob',
        blobId,
      });
      return res.bytes;
    },
    [client],
  );

  const undo = useCallback(
    async (commandId: string) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'undo' }>>({
        op: 'undo',
        commandId,
      });
      return res.seq;
    },
    [client],
  );

  const listTailCommands = useCallback(
    async (limit = 25) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'list_tail_commands' }>>({
        op: 'list_tail_commands',
        limit,
      });
      return res.commands;
    },
    [client],
  );

  const revertImportBatch = useCallback(
    async (batchId: string, allowDistributionRevert?: boolean) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'revert_import_batch' }>>({
        op: 'revert_import_batch',
        batchId,
        allowDistributionRevert,
      });
      return { partCount: res.partCount, revertedAt: res.revertedAt };
    },
    [client],
  );

  const mergePersons = useCallback(
    async (sourcePersonId: string, targetPersonId: string) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'merge_persons' }>>({
        op: 'merge_persons',
        sourcePersonId,
        targetPersonId,
      });
      return {
        rePointedCount: res.rePointedCount,
        mergedAliases: res.mergedAliases,
        seq: res.seq,
      };
    },
    [client],
  );

  const exportIrsAuditZip = useCallback(
    async (opts?: { taxYear?: number | 'all'; hsaAccountId?: string; label?: string }) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'export_irs_audit_zip' }>>({
        op: 'export_irs_audit_zip',
        ...opts,
      });
      return {
        zipBytes: res.zipBytes,
        filename: res.filename,
        expenseCount: res.expenseCount,
        distributionCount: res.distributionCount,
        documentCount: res.documentCount,
      };
    },
    [client],
  );

  const stageBlob = useCallback(
    async (bytes: Uint8Array, blobId?: string) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'stage_blob' }>>({
        op: 'stage_blob',
        bytes,
        blobId,
      });
      return {
        blobId: res.blobId,
        fileHmacHex: res.fileHmacHex,
        byteSize: res.byteSize,
        paddedByteSize: res.paddedByteSize,
      };
    },
    [client],
  );

  const commitChunked = useCallback(
    async (params: {
      commandType: string;
      writeSet: RowMutation[];
      batchId?: string;
      maxMutationsPerPart?: number;
    }) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'commit_chunked' }>>({
        op: 'commit_chunked',
        ...params,
      });
      return {
        partCount: res.partCount,
        lastCommandId: res.lastCommandId,
        lastSeq: res.lastSeq,
      };
    },
    [client],
  );

  const recoverFromCloud = useCallback(
    async (
      targetPath: string,
      params: {
        deviceId: string;
        syncUrl: string;
        publishableKey: string;
        email: string;
        password: string;
        householdId: string;
        credential:
          | { mode: 'passphrase'; passphrase: string }
          | { mode: 'recovery'; recoveryKey: string };
      },
    ) => {
      client.setVaultPath(targetPath);
      const res = await client.request<
        Extract<VaultWorkerResponse, { ok: true; op: 'recover_from_cloud' }>
      >({
        op: 'recover_from_cloud',
        ...params,
      });
      setVaultPath(targetPath);
      rememberRecentVault({
        path: targetPath,
        label: targetPath,
        householdId: res.result.householdId,
        lastOpenedAt: new Date().toISOString(),
      });
      await refreshStatus();
      setRevisionToken((n) => n + 1);
      return res.result;
    },
    [client, refreshStatus],
  );

  const syncNow = useCallback(
    async (params: {
      syncUrl: string;
      publishableKey: string;
      email?: string;
      password?: string;
      createCheckpointIfTailAtLeast?: number;
    }) => {
      const res = await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'sync_now' }>>({
        op: 'sync_now',
        ...params,
      });
      await refreshStatus();
      return res.result;
    },
    [client, refreshStatus],
  );

  const pullPendingInbox = useCallback(
    async (params: {
      syncUrl: string;
      publishableKey: string;
      email?: string;
      password?: string;
    }) => {
      const res = await client.request<
        Extract<VaultWorkerResponse, { ok: true; op: 'pull_pending_inbox' }>
      >({
        op: 'pull_pending_inbox',
        ...params,
      });
      return { items: res.items, failedItems: res.failedItems };
    },
    [client],
  );

  const ackPendingInbox = useCallback(
    async (params: {
      syncUrl: string;
      publishableKey: string;
      inboxId: string;
      status: 'processed' | 'dismissed';
      email?: string;
      password?: string;
    }) => {
      await client.request<Extract<VaultWorkerResponse, { ok: true; op: 'ack_pending_inbox' }>>({
        op: 'ack_pending_inbox',
        ...params,
      });
    },
    [client],
  );

  const getQrPairingPayload = useCallback(
    async (params: { syncUrl: string; publishableKey: string }) => {
      const res = await client.request<
        Extract<VaultWorkerResponse, { ok: true; op: 'get_qr_pairing_payload' }>
      >({
        op: 'get_qr_pairing_payload',
        ...params,
      });
      return res.payload;
    },
    [client],
  );

  return (
    <VaultSessionContext.Provider
      value={{
        unlocked,
        vaultPath,
        householdId,
        keyringVersion,
        seq,
        checkpointSeq,
        status,
        forkInfo,
        waitingInfo,
        revisionToken,
        autoLockMinutes,
        setAutoLockMinutes,
        peekKeyring,
        createVault,
        migrateV1Zip,
        openVault,
        lockVault,
        querySql,
        enrollPrf,
        rotatePassphrase,
        commit,
        writeBlobAndCommit,
        resolveFork,
        exportBackupZip,
        verifyBackupZip,
        readBlob,
        undo,
        listTailCommands,
        revertImportBatch,
        mergePersons,
        exportIrsAuditZip,
        stageBlob,
        commitChunked,
        recoverFromCloud,
        syncNow,
        pullPendingInbox,
        ackPendingInbox,
        getQrPairingPayload,
      }}
    >
      {children}
    </VaultSessionContext.Provider>
  );
}

export function useVaultSession(): VaultSessionState {
  const ctx = useContext(VaultSessionContext);
  if (!ctx) throw new Error('useVaultSession must be used within VaultProvider');
  return ctx;
}

export function useVaultQuery<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
  sql: string,
  params: SqlValue[] = [],
): { rows: T[]; loading: boolean; error: string | null } {
  const { unlocked, revisionToken, querySql } = useVaultSession();
  const [rows, setRows] = useState<T[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const paramsKey = JSON.stringify(params);

  useEffect(() => {
    if (!unlocked) return;
    let cancelled = false;
    querySql<T>(sql, JSON.parse(paramsKey) as SqlValue[])
      .then((data) => {
        if (cancelled) return;
        setRows(data);
        setError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [unlocked, revisionToken, sql, paramsKey, querySql]);

  return {
    rows: unlocked ? rows : [],
    loading: unlocked ? loading : false,
    error: unlocked ? error : null,
  };
}
