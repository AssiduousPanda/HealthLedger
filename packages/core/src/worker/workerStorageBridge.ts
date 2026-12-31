/**
 * Bidirectional Storage & ExternalTrustStore RPC bridge between a Web Worker
 * and the Main Thread (where Tauri IPC or browser IndexedDB lives) (`M3a`).
 */

import { toArrayBuffer } from '../crypto/bytes';
import type {
  ExternalTrustStateV2,
  ExternalTrustStore,
  ForkResolutionIntentV2,
  VaultStorageAdapter,
} from '../storage/vaultFs';
import type {
  HostToWorkerStorageResponse,
  MessageEndpoint,
  WorkerToHostStorageRequest,
} from './vaultWorkerProtocol';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type StorageReqPayload = DistributiveOmit<WorkerToHostStorageRequest, 'kind' | 'reqId'>;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export function createWorkerSideStorageAdapters(endpoint: MessageEndpoint): {
  storage: VaultStorageAdapter;
  trustStore: ExternalTrustStore;
  dispose: () => void;
} {
  const pending = new Map<string, PendingCall>();
  let nextSeq = 1;

  const onMessage = (event: { data: unknown }) => {
    const msg = event.data as HostToWorkerStorageResponse | null;
    if (!msg || typeof msg !== 'object' || msg.kind !== 'host_fs_res' || !msg.reqId) return;
    const entry = pending.get(msg.reqId);
    if (!entry) return;
    pending.delete(msg.reqId);
    if (msg.ok) {
      entry.resolve(msg.data);
    } else {
      entry.reject(new Error(msg.error ?? 'Host storage RPC failed'));
    }
  };

  endpoint.addEventListener('message', onMessage);

  const send = <T>(payload: StorageReqPayload): Promise<T> => {
    const reqId = `fs_${nextSeq++}`;
    return new Promise<T>((resolve, reject) => {
      pending.set(reqId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      endpoint.postMessage({
        kind: 'host_fs_req',
        reqId,
        ...payload,
      } as WorkerToHostStorageRequest);
    });
  };

  const storage: VaultStorageAdapter = {
    async readFile(relPath: string): Promise<Uint8Array<ArrayBuffer> | null> {
      const res = await send<Uint8Array | null>({ op: 'fs_read', relPath });
      return res ? toArrayBuffer(res) : null;
    },
    async writeFileAtomic(relPath: string, bytes: Uint8Array): Promise<void> {
      await send<void>({ op: 'fs_write_atomic', relPath, bytes: toArrayBuffer(bytes) });
    },
    async moveFile(fromRelPath: string, toRelPath: string): Promise<void> {
      await send<void>({ op: 'fs_move', fromRelPath, toRelPath });
    },
    async deleteFile(relPath: string): Promise<void> {
      await send<void>({ op: 'fs_delete', relPath });
    },
    async listFiles(prefix?: string): Promise<string[]> {
      return send<string[]>({ op: 'fs_list', prefix });
    },
    async exists(relPath: string): Promise<boolean> {
      return send<boolean>({ op: 'fs_exists', relPath });
    },
  };

  const trustStore: ExternalTrustStore = {
    async readTrustState(householdId: string): Promise<ExternalTrustStateV2 | null> {
      return send<ExternalTrustStateV2 | null>({ op: 'trust_read', householdId });
    },
    async writeTrustState(state: ExternalTrustStateV2): Promise<void> {
      await send<void>({ op: 'trust_write', state });
    },
    async readForkIntent(householdId: string): Promise<ForkResolutionIntentV2 | null> {
      return send<ForkResolutionIntentV2 | null>({ op: 'intent_read', householdId });
    },
    async writeForkIntent(intent: ForkResolutionIntentV2): Promise<void> {
      await send<void>({ op: 'intent_write', intent });
    },
    async clearForkIntent(householdId: string): Promise<void> {
      await send<void>({ op: 'intent_clear', householdId });
    },
  };

  const dispose = () => {
    endpoint.removeEventListener('message', onMessage);
    for (const entry of pending.values()) {
      entry.reject(new Error('Worker storage bridge disposed'));
    }
    pending.clear();
  };

  return { storage, trustStore, dispose };
}

export function attachHostStorageBridge(
  endpoint: MessageEndpoint,
  getAdapters: () => { storage: VaultStorageAdapter; trustStore: ExternalTrustStore } | null,
): () => void {
  const onMessage = async (event: { data: unknown }) => {
    const raw = event.data as { kind?: unknown; reqId?: unknown; op?: unknown } | null;
    if (!raw || raw.kind !== 'host_fs_req' || typeof raw.reqId !== 'string' || typeof raw.op !== 'string') {
      return;
    }
    const req = event.data as WorkerToHostStorageRequest;
    const reqId = req.reqId;

    const reply = (msg: HostToWorkerStorageResponse) => {
      endpoint.postMessage(msg);
    };

    try {
      const adapters = getAdapters();
      if (!adapters) {
        throw new Error('No active VaultDirectory storage adapter on host');
      }
      const { storage, trustStore } = adapters;
      let data: unknown = undefined;

      switch (req.op) {
        case 'fs_read':
          data = await storage.readFile(req.relPath);
          break;
        case 'fs_write_atomic':
          await storage.writeFileAtomic(req.relPath, req.bytes);
          break;
        case 'fs_move':
          await storage.moveFile(req.fromRelPath, req.toRelPath);
          break;
        case 'fs_delete':
          await storage.deleteFile(req.relPath);
          break;
        case 'fs_list':
          data = await storage.listFiles(req.prefix);
          break;
        case 'fs_exists':
          data = await storage.exists(req.relPath);
          break;
        case 'trust_read':
          data = await trustStore.readTrustState(req.householdId);
          break;
        case 'trust_write':
          await trustStore.writeTrustState(req.state);
          break;
        case 'intent_read':
          data = await trustStore.readForkIntent(req.householdId);
          break;
        case 'intent_write':
          await trustStore.writeForkIntent(req.intent);
          break;
        case 'intent_clear':
          await trustStore.clearForkIntent(req.householdId);
          break;
        default:
          throw new Error(`Unsupported host_fs_req op: ${String((req as { op: unknown }).op)}`);
      }

      reply({ kind: 'host_fs_res', reqId, ok: true, data });
    } catch (err) {
      reply({
        kind: 'host_fs_res',
        reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  endpoint.addEventListener('message', onMessage);
  return () => {
    endpoint.removeEventListener('message', onMessage);
  };
}
