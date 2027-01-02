/**
 * Worker-side M5a request handlers (`recover_from_cloud`, `sync_now`, `pull_pending_inbox`,
 * `ack_pending_inbox`, `get_qr_pairing_payload`).
 * Keeps Supabase auth tokens, HMK, VaultSubkeys, and X25519 private keys strictly in Worker memory.
 */

import type { VaultEngine } from '../engine/commandEngine';
import type { SqliteDriverFactory } from '../engine/sqliteDriver';
import type { ExternalTrustStore, VaultStorageAdapter } from '../storage/vaultFs';
import { recoverVaultFromCloudOnly } from '../sync/cloudDisasterRecoveryV2';
import { acknowledgePendingInboxItem, pullAndDecryptPendingInbox } from '../sync/inboxIntakeV2';
import { createSupabaseJsSyncTransportV2 } from '../sync/supabaseJsTransportV2';
import { syncVaultWithCloud } from '../sync/syncPushPullV2';
import {
  buildQrCompanionPairingPayloadV2,
  type CloudSyncTransportV2,
} from '../sync/syncTypesV2';
import type { VaultWorkerRequest, VaultWorkerResponse } from './vaultWorkerProtocol';

export interface CachedCloudSession {
  syncUrl: string;
  publishableKey: string;
  accessToken: string;
  refreshToken: string;
  transport: CloudSyncTransportV2;
}

export interface M5aHandlerContext {
  storage: VaultStorageAdapter;
  trustStore: ExternalTrustStore;
  getSqliteFactory: () => Promise<SqliteDriverFactory>;
  getActiveEngine: () => VaultEngine | null;
  setActiveSession: (engine: VaultEngine, hmk: Uint8Array<ArrayBuffer>) => void;
  lockActiveVault: () => void;
  emitChanged: (changedTables: string[]) => void;
  getCachedCloudSession: () => CachedCloudSession | null;
  setCachedCloudSession: (session: CachedCloudSession | null) => void;
  transportFactory?: typeof createSupabaseJsSyncTransportV2;
}

type M5aRequest = Extract<
  VaultWorkerRequest,
  {
    op:
      | 'recover_from_cloud'
      | 'sync_now'
      | 'pull_pending_inbox'
      | 'ack_pending_inbox'
      | 'get_qr_pairing_payload';
  }
>;

async function resolveCloudTransport(
  ctx: M5aHandlerContext,
  params: { syncUrl: string; publishableKey: string; email?: string; password?: string },
): Promise<CloudSyncTransportV2> {
  const cached = ctx.getCachedCloudSession();
  const cleanUrl = params.syncUrl.trim().replace(/\/+$/, '');
  const cleanKey = params.publishableKey.trim();

  if (
    cached &&
    cached.syncUrl === cleanUrl &&
    cached.publishableKey === cleanKey &&
    !params.password
  ) {
    return cached.transport;
  }

  const factory = ctx.transportFactory ?? createSupabaseJsSyncTransportV2;
  if (params.email?.trim() && params.password) {
    const created = await factory({
      syncUrl: cleanUrl,
      publishableKey: cleanKey,
      auth: { mode: 'password', email: params.email, password: params.password },
    });
    ctx.setCachedCloudSession({
      syncUrl: cleanUrl,
      publishableKey: cleanKey,
      accessToken: created.accessToken,
      refreshToken: created.refreshToken,
      transport: created.transport,
    });
    return created.transport;
  }

  if (cached && cached.syncUrl === cleanUrl && cached.publishableKey === cleanKey) {
    return cached.transport;
  }

  throw new Error('CLOUD_SIGN_IN_REQUIRED: enter your Supabase email and password to connect');
}

export async function handleM5aWorkerRequest(
  req: M5aRequest,
  ctx: M5aHandlerContext,
): Promise<VaultWorkerResponse> {
  const id = req.id;

  switch (req.op) {
    case 'recover_from_cloud': {
      ctx.lockActiveVault();
      const factory = ctx.transportFactory ?? createSupabaseJsSyncTransportV2;
      const cleanUrl = req.syncUrl.trim().replace(/\/+$/, '');
      const cleanKey = req.publishableKey.trim();
      const session = await factory({
        syncUrl: cleanUrl,
        publishableKey: cleanKey,
        auth: { mode: 'password', email: req.email, password: req.password },
      });
      const sqliteFactory = await ctx.getSqliteFactory();
      const recovered = await recoverVaultFromCloudOnly({
        transport: session.transport,
        householdId: req.householdId,
        credential: req.credential,
        storage: ctx.storage,
        trustStore: ctx.trustStore,
        sqliteFactory,
        deviceId: req.deviceId,
      });
      ctx.setActiveSession(recovered.engine, recovered.hmk);
      ctx.setCachedCloudSession({
        syncUrl: cleanUrl,
        publishableKey: cleanKey,
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        transport: session.transport,
      });
      ctx.emitChanged(['household_config', 'expenses', 'payment_transactions', 'documents']);
      return {
        kind: 'vault_res',
        id,
        ok: true,
        op: 'recover_from_cloud',
        result: recovered.result,
        seq: recovered.engine.currentSeq,
        status: recovered.engine.status,
      };
    }

    case 'sync_now': {
      const engine = ctx.getActiveEngine();
      if (!engine) throw new Error('VAULT_LOCKED: unlock or create a vault first');
      const transport = await resolveCloudTransport(ctx, req);
      const result = await syncVaultWithCloud(engine, transport, {
        createCheckpointIfTailAtLeast: req.createCheckpointIfTailAtLeast,
      });
      if (result.commandsPulled > 0 || result.forkResolved || result.keyringDirection === 'pulled') {
        ctx.emitChanged(['household_config', 'expenses', 'payment_transactions', 'documents']);
      }
      return { kind: 'vault_res', id, ok: true, op: 'sync_now', result };
    }

    case 'pull_pending_inbox': {
      const engine = ctx.getActiveEngine();
      if (!engine) throw new Error('VAULT_LOCKED: unlock or create a vault first');
      const transport = await resolveCloudTransport(ctx, req);
      const pulled = await pullAndDecryptPendingInbox(engine, transport);
      return {
        kind: 'vault_res',
        id,
        ok: true,
        op: 'pull_pending_inbox',
        items: pulled.items,
        failedItems: pulled.failedItems,
      };
    }

    case 'ack_pending_inbox': {
      const engine = ctx.getActiveEngine();
      if (!engine) throw new Error('VAULT_LOCKED: unlock or create a vault first');
      const transport = await resolveCloudTransport(ctx, req);
      await acknowledgePendingInboxItem(transport, engine.householdId, req.inboxId, req.status);
      return {
        kind: 'vault_res',
        id,
        ok: true,
        op: 'ack_pending_inbox',
        inboxId: req.inboxId,
        status: req.status,
      };
    }

    case 'get_qr_pairing_payload': {
      const engine = ctx.getActiveEngine();
      if (!engine) throw new Error('VAULT_LOCKED: unlock or create a vault first');
      const payload = buildQrCompanionPairingPayloadV2({
        syncUrl: req.syncUrl,
        publishableKey: req.publishableKey,
        householdId: engine.householdId,
        inboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
      });
      return { kind: 'vault_res', id, ok: true, op: 'get_qr_pairing_payload', payload };
    }
  }
}
