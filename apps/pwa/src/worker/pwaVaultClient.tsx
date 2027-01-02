/**
 * Main-thread React context wrapping the locked X25519 outbox + read-only
 * `pwaVault.worker.ts` Web Worker (`M5b`). Terminates Worker on Lock or background timeout.
 */

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  captureToLockedOutboxV2,
  type CompanionCapabilityReportV2,
  type CompanionUnlockCredentialV2,
  createSupabaseJsSyncTransportV2,
  flushLockedOutboxV2,
  type FlushOutboxResultV2,
  type LocalDevicePrfRecord,
  type PairedCompanionProfileV2,
  type PwaWorkerRequest,
  type PwaWorkerResponse,
  type SavedSupabaseSessionV2,
  type SqlValue,
} from '../../../../packages/core/src/index';
import { IndexedDbCompanionStoreV2 } from '../lib/idbCompanionStore';
import {
  checkPersistentStorage,
  detectCompanionCapabilities,
  requestPersistentStorage,
} from '../lib/pwaPlatform';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type PwaReqPayload = DistributiveOmit<PwaWorkerRequest, 'id' | 'kind'>;

const BG_LOCK_TIMEOUT_MS = 2 * 60 * 1000;
const IDLE_LOCK_TIMEOUT_MS = 10 * 60 * 1000;

class PwaWorkerClient {
  private worker: Worker | null = null;
  private pending = new Map<
    string,
    { resolve: (res: PwaWorkerResponse) => void; reject: (err: Error) => void }
  >();
  private nextId = 1;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./pwaVault.worker.ts', import.meta.url), { type: 'module' });
    worker.addEventListener('message', (event) => {
      const res = event.data as PwaWorkerResponse | null;
      if (!res || typeof res !== 'object' || !res.id) return;
      const entry = this.pending.get(res.id);
      if (!entry) return;
      this.pending.delete(res.id);
      if (res.ok) entry.resolve(res);
      else entry.reject(new Error(res.error));
    });
    this.worker = worker;
    return worker;
  }

  async request<T extends PwaWorkerResponse>(
    payload: PwaReqPayload,
  ): Promise<Extract<T, { ok: true }>> {
    const worker = this.ensureWorker();
    const id = `pwa_${this.nextId++}`;
    const res = await new Promise<PwaWorkerResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ kind: 'pwa_req', id, ...payload });
    });
    if (!res.ok) throw new Error(res.error);
    return res as Extract<T, { ok: true }>;
  }

  async terminate(): Promise<void> {
    if (this.worker) {
      try {
        await this.request({ op: 'pwa_lock' });
      } catch {
        // ignore if already stopped
      }
      this.worker.terminate();
      this.worker = null;
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Vault locked'));
    }
    this.pending.clear();
  }
}

export interface PwaSessionState {
  ready: boolean;
  profile: PairedCompanionProfileV2 | null;
  session: SavedSupabaseSessionV2 | null;
  prfRecord: LocalDevicePrfRecord | null;
  capabilities: CompanionCapabilityReportV2 | null;
  storagePersisted: boolean;
  outboxCount: number;
  unlocked: boolean;
  latestSeq: number;
  checkpointSeq: number;
  keyringVersion: number;
  fetchedAt: string | null;
  usedOfflineCache: boolean;
  revisionToken: number;
  pairAndSignIn: (params: {
    profile: PairedCompanionProfileV2;
    email: string;
    password: string;
  }) => Promise<void>;
  captureToOutbox: (params: {
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
  }) => Promise<void>;
  flushOutbox: () => Promise<FlushOutboxResultV2>;
  unlockLedger: (credential: CompanionUnlockCredentialV2, refreshOnline?: boolean) => Promise<void>;
  refreshLedger: () => Promise<void>;
  lockLedger: () => Promise<void>;
  enrollFaceId: (params: {
    rpId: string;
    credentialIdB64Url: string;
    prfOutput: Uint8Array;
  }) => Promise<void>;
  removeFaceId: () => Promise<void>;
  readDocumentBlob: (blobId: string) => Promise<Uint8Array>;
  querySql: <T extends Record<string, SqlValue> = Record<string, SqlValue>>(
    sql: string,
    params?: SqlValue[],
  ) => Promise<T[]>;
  clearOfflineCache: () => Promise<void>;
  unpairDevice: () => Promise<void>;
}

const PwaSessionContext = createContext<PwaSessionState | null>(null);

export function PwaProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => new IndexedDbCompanionStoreV2());
  const [client] = useState(() => new PwaWorkerClient());

  const [ready, setReady] = useState(false);
  const [profile, setProfile] = useState<PairedCompanionProfileV2 | null>(null);
  const [session, setSession] = useState<SavedSupabaseSessionV2 | null>(null);
  const [prfRecord, setPrfRecord] = useState<LocalDevicePrfRecord | null>(null);
  const [capabilities, setCapabilities] = useState<CompanionCapabilityReportV2 | null>(null);
  const [storagePersisted, setStoragePersisted] = useState(false);
  const [outboxCount, setOutboxCount] = useState(0);

  const [unlocked, setUnlocked] = useState(false);
  const [latestSeq, setLatestSeq] = useState(0);
  const [checkpointSeq, setCheckpointSeq] = useState(0);
  const [keyringVersion, setKeyringVersion] = useState(0);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [usedOfflineCache, setUsedOfflineCache] = useState(false);
  const [revisionToken, setRevisionToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      const [p, s, caps, persisted, outbox] = await Promise.all([
        store.readProfile(),
        store.readSession(),
        detectCompanionCapabilities(),
        checkPersistentStorage(),
        store.listOutbox(),
      ]);
      const prf = p ? await store.readPrfRecord(p.householdId) : null;
      if (cancelled) return;
      setProfile(p);
      setSession(s);
      setCapabilities(caps);
      setStoragePersisted(persisted);
      setOutboxCount(outbox.length);
      setPrfRecord(prf);
      setReady(true);
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [store]);

  const lockLedger = useCallback(async () => {
    await client.terminate();
    setUnlocked(false);
    setUsedOfflineCache(false);
    setRevisionToken((n) => n + 1);
  }, [client]);

  // Auto-lock after 2m backgrounded or 10m idle
  useEffect(() => {
    if (!unlocked) return;
    let hiddenAt: number | null = null;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
      } else if (hiddenAt && Date.now() - hiddenAt >= BG_LOCK_TIMEOUT_MS) {
        void lockLedger();
      } else {
        hiddenAt = null;
      }
    };
    let idleTimer = window.setTimeout(() => void lockLedger(), IDLE_LOCK_TIMEOUT_MS);
    const resetIdle = () => {
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => void lockLedger(), IDLE_LOCK_TIMEOUT_MS);
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pointerdown', resetIdle);
    window.addEventListener('keydown', resetIdle);
    return () => {
      window.clearTimeout(idleTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pointerdown', resetIdle);
      window.removeEventListener('keydown', resetIdle);
    };
  }, [unlocked, lockLedger]);

  const syncConfig = useMemo(
    () =>
      profile && session
        ? {
            syncUrl: profile.syncUrl,
            publishableKey: profile.publishableKey,
            accessToken: session.accessToken,
            refreshToken: session.refreshToken,
          }
        : undefined,
    [profile, session],
  );

  const pairAndSignIn = useCallback(
    async (params: { profile: PairedCompanionProfileV2; email: string; password: string }) => {
      const auth = await createSupabaseJsSyncTransportV2({
        syncUrl: params.profile.syncUrl,
        publishableKey: params.profile.publishableKey,
        auth: { mode: 'password', email: params.email, password: params.password },
      });
      const nextSession: SavedSupabaseSessionV2 = {
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken,
        userId: auth.userId,
        savedAt: new Date().toISOString(),
      };
      const nextProfile: PairedCompanionProfileV2 = {
        ...params.profile,
        email: params.email.trim(),
      };
      await store.writeProfile(nextProfile);
      await store.writeSession(nextSession);
      const persisted = await requestPersistentStorage();
      setProfile(nextProfile);
      setSession(nextSession);
      setStoragePersisted(persisted);
    },
    [store],
  );

  const flushOutbox = useCallback(async (): Promise<FlushOutboxResultV2> => {
    if (!profile || !session) return { uploaded: 0, remaining: outboxCount, failed: [] };
    const auth = await createSupabaseJsSyncTransportV2({
      syncUrl: profile.syncUrl,
      publishableKey: profile.publishableKey,
      auth: {
        mode: 'session',
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
      },
    });
    const res = await flushLockedOutboxV2({
      store,
      transport: auth.transport,
      householdId: profile.householdId,
    });
    setOutboxCount(res.remaining);
    return res;
  }, [profile, session, store, outboxCount]);

  const captureToOutbox = useCallback(
    async (params: { fileName: string; mimeType: string; bytes: Uint8Array }) => {
      if (!profile) throw new Error('Pair this phone with your Desktop first.');
      await captureToLockedOutboxV2({ store, profile, ...params });
      const items = await store.listOutbox();
      setOutboxCount(items.length);
      if (navigator.onLine && session) {
        try {
          await flushOutbox();
        } catch {
          // Remains encrypted in local IndexedDB outbox for later retry
        }
      }
    },
    [profile, session, store, flushOutbox],
  );

  const unlockLedger = useCallback(
    async (credential: CompanionUnlockCredentialV2, refreshOnline = true) => {
      if (!profile) throw new Error('Pair this phone first.');
      const res = await client.request<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_unlock' }>>({
        op: 'pwa_unlock',
        householdId: profile.householdId,
        credential,
        refreshOnline: Boolean(refreshOnline && navigator.onLine && syncConfig),
        syncConfig,
      });
      if (res.pinnedInboxKeyUpdated) {
        setProfile(await store.readProfile());
      }
      setUnlocked(true);
      setLatestSeq(res.latestSeq);
      setCheckpointSeq(res.checkpointSeq);
      setKeyringVersion(res.keyringVersion);
      setFetchedAt(res.fetchedAt);
      setUsedOfflineCache(res.usedOfflineCache);
      setRevisionToken((n) => n + 1);
    },
    [profile, client, syncConfig, store],
  );

  const refreshLedger = useCallback(async () => {
    if (!syncConfig) throw new Error('Sign in online to refresh.');
    const res = await client.request<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_refresh' }>>({
      op: 'pwa_refresh',
      syncConfig,
    });
    setLatestSeq(res.latestSeq);
    setCheckpointSeq(res.checkpointSeq);
    setKeyringVersion(res.keyringVersion);
    setFetchedAt(res.fetchedAt);
    setUsedOfflineCache(res.usedOfflineCache);
    setRevisionToken((n) => n + 1);
  }, [client, syncConfig]);

  const enrollFaceId = useCallback(
    async (params: { rpId: string; credentialIdB64Url: string; prfOutput: Uint8Array }) => {
      const res = await client.request<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_enroll_prf' }>>({
        op: 'pwa_enroll_prf',
        ...params,
      });
      setPrfRecord(res.prfRecord);
    },
    [client],
  );

  const removeFaceId = useCallback(async () => {
    if (!profile) return;
    await store.deletePrfRecord(profile.householdId);
    setPrfRecord(null);
  }, [profile, store]);

  const readDocumentBlob = useCallback(
    async (blobId: string) => {
      const res = await client.request<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_read_blob' }>>({
        op: 'pwa_read_blob',
        blobId,
        syncConfig: navigator.onLine ? syncConfig : undefined,
      });
      return res.bytes;
    },
    [client, syncConfig],
  );

  const querySql = useCallback(
    async <T extends Record<string, SqlValue> = Record<string, SqlValue>>(
      sql: string,
      params: SqlValue[] = [],
    ) => {
      const res = await client.request<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_query_sql' }>>({
        op: 'pwa_query_sql',
        sql,
        params,
      });
      return res.rows as T[];
    },
    [client],
  );

  const clearOfflineCache = useCallback(async () => {
    await lockLedger();
    await store.clearAllCache();
    setLatestSeq(0);
    setCheckpointSeq(0);
    setFetchedAt(null);
  }, [lockLedger, store]);

  const unpairDevice = useCallback(async () => {
    await lockLedger();
    await store.clearAll();
    setProfile(null);
    setSession(null);
    setPrfRecord(null);
    setOutboxCount(0);
    setLatestSeq(0);
    setCheckpointSeq(0);
    setFetchedAt(null);
  }, [lockLedger, store]);

  return (
    <PwaSessionContext.Provider
      value={{
        ready,
        profile,
        session,
        prfRecord,
        capabilities,
        storagePersisted,
        outboxCount,
        unlocked,
        latestSeq,
        checkpointSeq,
        keyringVersion,
        fetchedAt,
        usedOfflineCache,
        revisionToken,
        pairAndSignIn,
        captureToOutbox,
        flushOutbox,
        unlockLedger,
        refreshLedger,
        lockLedger,
        enrollFaceId,
        removeFaceId,
        readDocumentBlob,
        querySql,
        clearOfflineCache,
        unpairDevice,
      }}
    >
      {children}
    </PwaSessionContext.Provider>
  );
}

export function usePwaSession(): PwaSessionState {
  const ctx = useContext(PwaSessionContext);
  if (!ctx) throw new Error('usePwaSession must be used inside PwaProvider');
  return ctx;
}

export function usePwaQuery<T extends Record<string, SqlValue> = Record<string, SqlValue>>(
  sql: string,
  params: SqlValue[] = [],
): { rows: T[]; error: string | null } {
  const { unlocked, revisionToken, querySql } = usePwaSession();
  const [rows, setRows] = useState<T[]>([]);
  const [error, setError] = useState<string | null>(null);
  const paramsKey = JSON.stringify(params);

  useEffect(() => {
    if (!unlocked) return;
    let cancelled = false;
    querySql<T>(sql, JSON.parse(paramsKey) as SqlValue[])
      .then((data) => {
        if (!cancelled) {
          setRows(data);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [unlocked, revisionToken, sql, paramsKey, querySql]);

  return { rows: unlocked ? rows : [], error: unlocked ? error : null };
}
