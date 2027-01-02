/**
 * Typed protocol for the strictly read-only iPhone Companion Web Worker (`M5b`).
 * Keeps `HMK`, `VaultSubkeys`, and decrypted SQLite off the UI thread.
 */

import type { LocalDevicePrfRecord } from '../crypto/prfWrap';
import type { SqlValue } from '../recovery/offlineVault';
import type { MessageEndpoint } from '../worker/vaultWorkerProtocol';
import type { CompanionUnlockCredentialV2 } from './pwaReadOnlyHydratorV2';

export interface PwaWorkerStatusSummary {
  unlocked: boolean;
  householdId: string;
  latestSeq: number;
  checkpointSeq: number;
  keyringVersion: number;
  fetchedAt: string | null;
  usedOfflineCache: boolean;
}

export type PwaWorkerRequest =
  | { kind?: 'pwa_req'; id: string; op: 'pwa_status' }
  | { kind?: 'pwa_req'; id: string; op: 'pwa_lock' }
  | {
      kind?: 'pwa_req';
      id: string;
      op: 'pwa_unlock';
      householdId: string;
      credential: CompanionUnlockCredentialV2;
      refreshOnline: boolean;
      syncConfig?: {
        syncUrl: string;
        publishableKey: string;
        accessToken: string;
        refreshToken: string;
      };
    }
  | {
      kind?: 'pwa_req';
      id: string;
      op: 'pwa_refresh';
      syncConfig: {
        syncUrl: string;
        publishableKey: string;
        accessToken: string;
        refreshToken: string;
      };
    }
  | {
      kind?: 'pwa_req';
      id: string;
      op: 'pwa_enroll_prf';
      rpId: string;
      credentialIdB64Url: string;
      prfOutput: Uint8Array;
    }
  | {
      kind?: 'pwa_req';
      id: string;
      op: 'pwa_query_sql';
      sql: string;
      params?: SqlValue[];
    }
  | {
      kind?: 'pwa_req';
      id: string;
      op: 'pwa_read_blob';
      blobId: string;
      syncConfig?: {
        syncUrl: string;
        publishableKey: string;
        accessToken: string;
        refreshToken: string;
      };
    };

export type PwaWorkerResponse =
  | ({ kind?: 'pwa_res'; id: string; ok: true; op: 'pwa_status' } & PwaWorkerStatusSummary)
  | { kind?: 'pwa_res'; id: string; ok: true; op: 'pwa_lock' }
  | ({
      kind?: 'pwa_res';
      id: string;
      ok: true;
      op: 'pwa_unlock';
      pinnedInboxKeyUpdated: boolean;
    } & PwaWorkerStatusSummary)
  | ({ kind?: 'pwa_res'; id: string; ok: true; op: 'pwa_refresh' } & PwaWorkerStatusSummary)
  | { kind?: 'pwa_res'; id: string; ok: true; op: 'pwa_enroll_prf'; prfRecord: LocalDevicePrfRecord }
  | {
      kind?: 'pwa_res';
      id: string;
      ok: true;
      op: 'pwa_query_sql';
      rows: Array<Record<string, SqlValue>>;
    }
  | { kind?: 'pwa_res'; id: string; ok: true; op: 'pwa_read_blob'; bytes: Uint8Array }
  | { kind?: 'pwa_res'; id: string; ok: false; error: string };

export type PwaWorkerEndpoint = MessageEndpoint;
