/**
 * Pure read-only Web Worker runtime for the iPhone Companion PWA (`M5b`).
 * Reuses `assertReadOnlySelectSql`, holds `HMK` + `VaultSubkeys` + SQLite strictly
 * inside the Worker, zeroizes on Lock, and never writes to cloud `keyring.json`.
 */

import { zeroizeBytes } from '../crypto/bytes';
import { zeroizeSubkeys } from '../crypto/hlv2';
import { wrapHmkWithPrfOutput } from '../crypto/prfWrap';
import type { SqliteDriver, SqliteDriverFactory } from '../engine/sqliteDriver';
import type { SqlValue } from '../recovery/offlineVault';
import { createSupabaseJsSyncTransportV2 } from '../sync/supabaseJsTransportV2';
import type { CloudSyncTransportV2 } from '../sync/syncTypesV2';
import { assertReadOnlySelectSql } from '../worker/vaultWorkerRuntime';
import {
  hydrateReadOnlyCompanionSqliteV2,
  type HydratedCompanionVaultV2,
  readAndDecryptCompanionBlobV2,
} from './pwaReadOnlyHydratorV2';
import type { CompanionLocalStoreV2 } from './pwaVaultStoreV2';
import type {
  PwaWorkerEndpoint,
  PwaWorkerRequest,
  PwaWorkerResponse,
  PwaWorkerStatusSummary,
} from './pwaWorkerProtocol';

export interface AttachPwaWorkerRuntimeOptions {
  endpoint: PwaWorkerEndpoint;
  store: CompanionLocalStoreV2;
  getSqliteFactory: () => Promise<SqliteDriverFactory>;
  transportFactory?: typeof createSupabaseJsSyncTransportV2;
}

export function attachPwaWorkerRuntime(opts: AttachPwaWorkerRuntimeOptions): () => void {
  let activeVault: HydratedCompanionVaultV2 | null = null;
  let activeHouseholdId = '';

  const closeActive = () => {
    if (activeVault) {
      zeroizeBytes(activeVault.hmk);
      zeroizeSubkeys(activeVault.subkeys);
      activeVault.db.close();
      activeVault = null;
    }
    activeHouseholdId = '';
  };

  const getStatus = (): PwaWorkerStatusSummary => {
    if (!activeVault) {
      return {
        unlocked: false,
        householdId: '',
        latestSeq: 0,
        checkpointSeq: 0,
        keyringVersion: 0,
        fetchedAt: null,
        usedOfflineCache: false,
      };
    }
    return {
      unlocked: true,
      householdId: activeHouseholdId,
      latestSeq: activeVault.latestSeq,
      checkpointSeq: activeVault.checkpointSeq,
      keyringVersion: activeVault.keyring.keyringVersion,
      fetchedAt: activeVault.fetchedAt,
      usedOfflineCache: activeVault.usedOfflineCache,
    };
  };

  const requireVault = (): HydratedCompanionVaultV2 => {
    if (!activeVault) throw new Error('VAULT_LOCKED: unlock the companion ledger first');
    return activeVault;
  };

  const makeTransport = async (syncConfig?: {
    syncUrl: string;
    publishableKey: string;
    accessToken: string;
    refreshToken: string;
  }): Promise<CloudSyncTransportV2 | null> => {
    if (!syncConfig) return null;
    const factory = opts.transportFactory ?? createSupabaseJsSyncTransportV2;
    const session = await factory({
      syncUrl: syncConfig.syncUrl,
      publishableKey: syncConfig.publishableKey,
      auth: {
        mode: 'session',
        accessToken: syncConfig.accessToken,
        refreshToken: syncConfig.refreshToken,
      },
    });
    return session.transport;
  };

  const handleRequest = async (req: PwaWorkerRequest): Promise<PwaWorkerResponse> => {
    switch (req.op) {
      case 'pwa_status':
        return { kind: 'pwa_res', id: req.id, ok: true, op: 'pwa_status', ...getStatus() };

      case 'pwa_lock':
        closeActive();
        return { kind: 'pwa_res', id: req.id, ok: true, op: 'pwa_lock' };

      case 'pwa_unlock': {
        closeActive();
        let transport: CloudSyncTransportV2 | null = null;
        if (req.refreshOnline && req.syncConfig) {
          try {
            transport = await makeTransport(req.syncConfig);
          } catch {
            transport = null;
          }
        }
        const sqliteFactory = await opts.getSqliteFactory();
        const hydrated = await hydrateReadOnlyCompanionSqliteV2({
          store: opts.store,
          householdId: req.householdId,
          credential: req.credential,
          sqliteFactory,
          transport,
          refreshOnline: req.refreshOnline && Boolean(transport),
        });
        activeVault = hydrated;
        activeHouseholdId = req.householdId.toLowerCase();
        return {
          kind: 'pwa_res',
          id: req.id,
          ok: true,
          op: 'pwa_unlock',
          pinnedInboxKeyUpdated: hydrated.pinnedInboxKeyUpdated,
          ...getStatus(),
        };
      }

      case 'pwa_refresh': {
        const cur = requireVault();
        const hh = activeHouseholdId;
        const hmkCopy = new Uint8Array(new ArrayBuffer(cur.hmk.byteLength));
        hmkCopy.set(cur.hmk);
        try {
          const transport = await makeTransport(req.syncConfig);
          if (!transport) throw new Error('CLOUD_SESSION_MISSING: sign in again to refresh');
          const sqliteFactory = await opts.getSqliteFactory();
          const refreshed = await hydrateReadOnlyCompanionSqliteV2({
            store: opts.store,
            householdId: hh,
            credential: { mode: 'hmk', hmk: hmkCopy },
            sqliteFactory,
            transport,
            refreshOnline: true,
          });
          closeActive();
          activeVault = refreshed;
          activeHouseholdId = hh;
          return { kind: 'pwa_res', id: req.id, ok: true, op: 'pwa_refresh', ...getStatus() };
        } finally {
          zeroizeBytes(hmkCopy);
        }
      }

      case 'pwa_enroll_prf': {
        const cur = requireVault();
        const prfRecord = await wrapHmkWithPrfOutput({
          householdId: activeHouseholdId,
          rpId: req.rpId,
          credentialIdB64Url: req.credentialIdB64Url,
          prfOutput: req.prfOutput,
          hmk: cur.hmk,
        });
        await opts.store.writePrfRecord(prfRecord);
        return { kind: 'pwa_res', id: req.id, ok: true, op: 'pwa_enroll_prf', prfRecord };
      }

      case 'pwa_query_sql': {
        const cur = requireVault();
        assertReadOnlySelectSql(req.sql);
        const db: SqliteDriver = cur.db;
        const rows = db.queryAll<Record<string, SqlValue>>(req.sql, req.params ?? []);
        return { kind: 'pwa_res', id: req.id, ok: true, op: 'pwa_query_sql', rows };
      }

      case 'pwa_read_blob': {
        const cur = requireVault();
        let transport: CloudSyncTransportV2 | null = null;
        if (req.syncConfig) {
          try {
            transport = await makeTransport(req.syncConfig);
          } catch {
            transport = null;
          }
        }
        const bytes = await readAndDecryptCompanionBlobV2({
          store: opts.store,
          transport,
          householdId: activeHouseholdId,
          subkeys: cur.subkeys,
          db: cur.db,
          blobId: req.blobId,
        });
        return { kind: 'pwa_res', id: req.id, ok: true, op: 'pwa_read_blob', bytes };
      }
    }
  };

  const onMessage = async (event: { data: unknown }) => {
    const raw = event.data as { id?: unknown; op?: unknown; kind?: unknown } | null;
    if (!raw || typeof raw.id !== 'string' || typeof raw.op !== 'string') return;
    if (raw.kind !== undefined && raw.kind !== 'pwa_req') return;
    const req = event.data as PwaWorkerRequest;
    try {
      const response = await handleRequest(req);
      opts.endpoint.postMessage(response);
    } catch (err) {
      opts.endpoint.postMessage({
        kind: 'pwa_res',
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies PwaWorkerResponse);
    }
  };

  opts.endpoint.addEventListener('message', onMessage);
  return () => {
    opts.endpoint.removeEventListener('message', onMessage);
    closeActive();
  };
}
