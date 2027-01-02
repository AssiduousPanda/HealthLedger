/**
 * Typed Web Worker RPC & bidirectional Storage/Trust bridge protocol (`M1` -> `M3a`).
 * Keeps HMK, VaultSubkeys, and decrypted SQLite strictly inside the Worker thread.
 */

import type { LocalDevicePrfRecord } from '../crypto/prfWrap';
import type { ForkInfo, VaultEngineStatus, WaitingForSyncInfo } from '../engine/commandEngine';
import type { SubstantiationSummaryRow } from '../engine/domainCommands';
import type { TailCommandSummary } from '../engine/m3bCommands';
import type { V1ToV2MigrationResult, V1UnlockCredential } from '../migration/v1Types';
import type { RowMutation, SqlValue } from '../recovery/offlineVault';
import type { ExternalTrustStateV2, ForkResolutionIntentV2 } from '../storage/vaultFs';
import type {
  CloudRecoveryResultV2,
  DecryptedInboxItemV2,
  QrCompanionPairingPayloadV2,
  SyncRunResultV2,
} from '../sync/syncTypesV2';

export interface MessageEndpoint {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

// ============================================================
// Worker <-> Main Thread Storage/Trust RPC Bridge
// ============================================================

export type WorkerToHostStorageRequest =
  | { kind: 'host_fs_req'; reqId: string; op: 'fs_read'; relPath: string }
  | { kind: 'host_fs_req'; reqId: string; op: 'fs_write_atomic'; relPath: string; bytes: Uint8Array }
  | { kind: 'host_fs_req'; reqId: string; op: 'fs_move'; fromRelPath: string; toRelPath: string }
  | { kind: 'host_fs_req'; reqId: string; op: 'fs_delete'; relPath: string }
  | { kind: 'host_fs_req'; reqId: string; op: 'fs_list'; prefix?: string }
  | { kind: 'host_fs_req'; reqId: string; op: 'fs_exists'; relPath: string }
  | { kind: 'host_fs_req'; reqId: string; op: 'trust_read'; householdId: string }
  | { kind: 'host_fs_req'; reqId: string; op: 'trust_write'; state: ExternalTrustStateV2 }
  | { kind: 'host_fs_req'; reqId: string; op: 'intent_read'; householdId: string }
  | { kind: 'host_fs_req'; reqId: string; op: 'intent_write'; intent: ForkResolutionIntentV2 }
  | { kind: 'host_fs_req'; reqId: string; op: 'intent_clear'; householdId: string };

export type HostToWorkerStorageResponse =
  | { kind: 'host_fs_res'; reqId: string; ok: true; data: unknown }
  | { kind: 'host_fs_res'; reqId: string; ok: false; error: string };

// ============================================================
// Worker Broadcast Events (Live SQL Subscriptions)
// ============================================================

export interface VaultWorkerBroadcastEvent {
  kind: 'vault_event';
  event: 'ledger_changed';
  seq: number;
  status: VaultEngineStatus;
  changedTables: string[];
}

// ============================================================
// Main Thread -> Worker Requests & Responses
// ============================================================

export type OpenVaultWorkerParams =
  | { deviceId: string; mode: 'passphrase'; passphrase: string }
  | { deviceId: string; mode: 'recovery'; recoveryKey: string }
  | {
      deviceId: string;
      mode: 'prf';
      prfRecord: LocalDevicePrfRecord;
      rpId: string;
      prfOutput: Uint8Array;
    };

export interface CreateVaultWorkerParams {
  deviceId: string;
  householdName: string;
  primaryPersonName: string;
  hsaCustodianName?: string;
  hsaOpenedDate?: string;
  passphrase: string;
  argon2?: { memoryKiB: number; iterations: number; parallelism: number };
}

export interface MigrateV1ZipWorkerParams {
  deviceId: string;
  zipBytes: Uint8Array;
  v1Credential: V1UnlockCredential;
  v2Passphrase: string;
  argon2?: { memoryKiB: number; iterations: number; parallelism: number };
}

export interface WriteBlobAndCommitParams {
  bytes: Uint8Array;
  blobId?: string;
  docId?: string;
  docType:
    | 'itemized_receipt'
    | 'eob'
    | 'payment_proof'
    | 'lmn'
    | 'avs_summary'
    | 'lab_report'
    | 'sbc'
    | 'benefit_booklet'
    | 'premium_notice'
    | 'other';
  filename: string;
  mimeType: string;
  documentedAmountCents?: number | null;
  linkTarget?: {
    targetType: 'expense' | 'episode' | 'payment' | 'plan' | 'distribution' | 'correction';
    targetId: string;
  };
}

export interface BackupVerifySummary {
  valid: boolean;
  householdId: string;
  checkpointSeq: number;
  latestSeq: number;
  expenseCount: number;
  documentCount: number;
  blobCount: number;
  replayedCommands: number;
}

export type VaultWorkerRequest =
  | { kind?: 'vault_req'; id: string; op: 'status' }
  | { kind?: 'vault_req'; id: string; op: 'lock' }
  | { kind?: 'vault_req'; id: string; op: 'peek_keyring' }
  | ({ kind?: 'vault_req'; id: string; op: 'create_vault' } & CreateVaultWorkerParams)
  | ({ kind?: 'vault_req'; id: string; op: 'migrate_v1_zip' } & MigrateV1ZipWorkerParams)
  | ({ kind?: 'vault_req'; id: string; op: 'open_vault' } & OpenVaultWorkerParams)
  | {
      kind?: 'vault_req';
      id: string;
      op: 'enroll_prf';
      rpId: string;
      credentialIdB64Url: string;
      prfOutput: Uint8Array;
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'rotate_passphrase';
      newPassphrase: string;
      argon2?: { memoryKiB: number; iterations: number; parallelism: number };
    }
  | { kind?: 'vault_req'; id: string; op: 'query_sql'; sql: string; params?: SqlValue[] }
  | { kind?: 'vault_req'; id: string; op: 'read_blob'; blobId: string }
  | ({ kind?: 'vault_req'; id: string; op: 'write_blob_and_commit' } & WriteBlobAndCommitParams)
  | { kind?: 'vault_req'; id: string; op: 'get_substantiation' }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'commit';
      commandType: string;
      writeSet: RowMutation[];
      domainSummary?: Record<string, unknown>;
    }
  | { kind?: 'vault_req'; id: string; op: 'undo'; commandId: string }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'resolve_fork';
      winningDeviceId: string;
      forkAncestorSeq: number;
      winningLatestSeq: number;
      winningLatestCommandHash: string;
    }
  | { kind?: 'vault_req'; id: string; op: 'checkpoint' }
  | { kind?: 'vault_req'; id: string; op: 'export_zip' }
  | { kind?: 'vault_req'; id: string; op: 'export_backup_zip' }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'verify_backup_zip';
      zipBytes: Uint8Array;
      credential: { mode: 'passphrase'; passphrase: string } | { mode: 'recovery'; recoveryKey: string };
    }
  | { kind?: 'vault_req'; id: string; op: 'list_tail_commands'; limit?: number }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'revert_import_batch';
      batchId: string;
      allowDistributionRevert?: boolean;
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'merge_persons';
      sourcePersonId: string;
      targetPersonId: string;
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'export_irs_audit_zip';
      taxYear?: number | 'all';
      hsaAccountId?: string;
      label?: string;
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'stage_blob';
      bytes: Uint8Array;
      blobId?: string;
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'commit_chunked';
      commandType: string;
      writeSet: RowMutation[];
      batchId?: string;
      maxMutationsPerPart?: number;
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'recover_from_cloud';
      deviceId: string;
      syncUrl: string;
      publishableKey: string;
      email: string;
      password: string;
      householdId: string;
      credential:
        | { mode: 'passphrase'; passphrase: string }
        | { mode: 'recovery'; recoveryKey: string };
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'sync_now';
      syncUrl: string;
      publishableKey: string;
      email?: string;
      password?: string;
      createCheckpointIfTailAtLeast?: number;
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'pull_pending_inbox';
      syncUrl: string;
      publishableKey: string;
      email?: string;
      password?: string;
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'ack_pending_inbox';
      syncUrl: string;
      publishableKey: string;
      inboxId: string;
      status: 'processed' | 'dismissed';
      email?: string;
      password?: string;
    }
  | {
      kind?: 'vault_req';
      id: string;
      op: 'get_qr_pairing_payload';
      syncUrl: string;
      publishableKey: string;
    };

export type VaultWorkerResponse =
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'status';
      unlocked: boolean;
      status: VaultEngineStatus;
      seq: number;
      householdId: string;
      keyringVersion: number;
      checkpointSeq: number;
      forkInfo: ForkInfo | null;
      waitingInfo: WaitingForSyncInfo | null;
    }
  | { kind?: 'vault_res'; id: string; ok: true; op: 'lock' }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'peek_keyring';
      exists: boolean;
      householdId?: string;
      keyringVersion?: number;
      inboxPubKeyX25519B64?: string;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'create_vault';
      householdId: string;
      recoveryKey: string;
      seq: number;
      status: VaultEngineStatus;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'migrate_v1_zip';
      result: Omit<V1ToV2MigrationResult, 'resealedPendingInboxItems'> & {
        resealedPendingInboxCount: number;
      };
      seq: number;
      status: VaultEngineStatus;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'open_vault';
      householdId: string;
      keyringVersion: number;
      seq: number;
      checkpointSeq: number;
      status: VaultEngineStatus;
      forkInfo: ForkInfo | null;
      waitingInfo: WaitingForSyncInfo | null;
    }
  | { kind?: 'vault_res'; id: string; ok: true; op: 'enroll_prf'; prfRecord: LocalDevicePrfRecord }
  | { kind?: 'vault_res'; id: string; ok: true; op: 'rotate_passphrase'; keyringVersion: number }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'query_sql';
      rows: Array<Record<string, SqlValue>>;
    }
  | { kind?: 'vault_res'; id: string; ok: true; op: 'read_blob'; bytes: Uint8Array }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'write_blob_and_commit';
      documentId: string;
      blobId: string;
      commandId: string;
      seq: number;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'get_substantiation';
      rows: SubstantiationSummaryRow[];
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'commit';
      commandId: string;
      seq: number;
      envelopeSha256: string;
    }
  | { kind?: 'vault_res'; id: string; ok: true; op: 'undo'; commandId: string; seq: number }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'resolve_fork';
      quarantineFolder: string;
      quarantinedCount: number;
      resolutionSeq: number;
      status: VaultEngineStatus;
    }
  | { kind?: 'vault_res'; id: string; ok: true; op: 'checkpoint'; path: string; seq: number }
  | { kind?: 'vault_res'; id: string; ok: true; op: 'export_zip'; zipBytes: Uint8Array }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'export_backup_zip';
      zipBytes: Uint8Array;
      filename: string;
      checkpointSeq: number;
      exportedAt: string;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'verify_backup_zip';
      summary: BackupVerifySummary;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'list_tail_commands';
      commands: TailCommandSummary[];
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'revert_import_batch';
      partCount: number;
      resumedFromPart: number;
      revertedAt: string;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'merge_persons';
      rePointedCount: number;
      mergedAliases: string[];
      seq: number;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'export_irs_audit_zip';
      zipBytes: Uint8Array;
      filename: string;
      expenseCount: number;
      distributionCount: number;
      documentCount: number;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'stage_blob';
      blobId: string;
      fileHmacHex: string;
      byteSize: number;
      paddedByteSize: number;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'commit_chunked';
      partCount: number;
      lastCommandId: string;
      lastSeq: number;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'recover_from_cloud';
      result: CloudRecoveryResultV2;
      seq: number;
      status: VaultEngineStatus;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'sync_now';
      result: SyncRunResultV2;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'pull_pending_inbox';
      items: DecryptedInboxItemV2[];
      failedItems: Array<{ inboxId: string; error: string }>;
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'ack_pending_inbox';
      inboxId: string;
      status: 'processed' | 'dismissed';
    }
  | {
      kind?: 'vault_res';
      id: string;
      ok: true;
      op: 'get_qr_pairing_payload';
      payload: QrCompanionPairingPayloadV2;
    }
  | { kind?: 'vault_res'; id: string; ok: false; error: string };
