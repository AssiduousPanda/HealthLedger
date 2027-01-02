/**
 * Main-thread client & React context owning the off-thread `ingest.worker.ts` (`M4`).
 * Manages batch queue status, persistent in-session review drafts, OCR RPC bridging,
 * and automatic wipe/termination when the vault locks.
 */

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type {
  IngestParsedArtifactV2,
  LocalAiConfigV2,
} from '../../../../packages/core/src/index';
import {
  loadLocalAiConfig,
  recognizeImageWithHostOcr,
  saveLocalAiConfig,
} from '../lib/platformHost';
import type {
  HostOcrRequest,
  HostRasterPdfPageRequest,
  IngestStage,
  IngestWorkerToHostMessage,
} from './ingestProtocol';
import { useVaultSession } from './vaultClient';

export interface IngestQueueItem {
  id: string;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
  stage: IngestStage;
  statusDetail: string;
  artifact: IngestParsedArtifactV2 | null;
  pageCount: number;
  pagesOcred: number;
  usedAi: boolean;
  saved: boolean;
  error: string | null;
}

export interface IngestQueueContextValue {
  items: IngestQueueItem[];
  activeItemId: string | null;
  setActiveItemId: (id: string | null) => void;
  aiConfig: LocalAiConfigV2;
  setAiConfig: (next: LocalAiConfigV2) => void;
  scanning: boolean;
  enqueueFiles: (files: Array<{ name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> }>, autoScan?: boolean) => void;
  scanAllPending: () => void;
  retryItem: (id: string) => void;
  removeItem: (id: string) => void;
  updateItemArtifact: (id: string, artifact: IngestParsedArtifactV2) => void;
  markItemSaved: (id: string) => void;
  clearSaved: () => void;
}

const IngestQueueContext = createContext<IngestQueueContextValue | null>(null);

async function rasterizePdfPageOnMainThread(
  pdfBytes: Uint8Array,
  pageNumber: number,
  scale: number,
): Promise<Uint8Array> {
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(pdfBytes) });
  const doc = await loadingTask.promise;
  try {
    const safePage = Math.max(1, Math.min(pageNumber, doc.numPages));
    const page = await doc.getPage(safePage);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((out) => resolve(out), 'image/png'),
    );
    if (!blob) throw new Error('Canvas failed to export PNG bytes');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    await loadingTask.destroy();
  }
}

export function IngestQueueProvider({ children }: { children: ReactNode }) {
  const session = useVaultSession();
  const [items, setItems] = useState<IngestQueueItem[]>([]);
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const [aiConfig, setAiConfigState] = useState<LocalAiConfigV2>(() => loadLocalAiConfig());
  const [scanning, setScanning] = useState(false);

  const workerRef = useRef<Worker | null>(null);
  const pendingRef = useRef<string[]>([]);
  const busyRef = useRef(false);
  const itemsRef = useRef<IngestQueueItem[]>([]);
  const aiConfigRef = useRef<LocalAiConfigV2>(aiConfig);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    aiConfigRef.current = aiConfig;
  }, [aiConfig]);

  const setAiConfig = useCallback((next: LocalAiConfigV2) => {
    const saved = saveLocalAiConfig(next);
    setAiConfigState(saved);
  }, []);

  const ensureWorker = useCallback(() => {
    if (workerRef.current) return workerRef.current;
    const worker = new Worker(new URL('./ingest.worker.ts', import.meta.url), { type: 'module' });

    const pumpNext = () => {
      if (busyRef.current) return;
      const nextId = pendingRef.current.shift();
      if (!nextId) {
        setScanning(false);
        return;
      }
      const target = itemsRef.current.find((i) => i.id === nextId && !i.saved);
      if (!target) {
        pumpNext();
        return;
      }
      busyRef.current = true;
      setScanning(true);
      worker.postMessage({
        kind: 'ingest_analyze_req',
        id: `ing_${Date.now()}_${nextId}`,
        itemId: target.id,
        fileName: target.fileName,
        mimeType: target.mimeType,
        bytes: target.bytes,
        aiConfig: aiConfigRef.current,
      });
    };

    worker.addEventListener('message', (event: MessageEvent<IngestWorkerToHostMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.kind === 'host_ocr_req') {
        const req = msg as HostOcrRequest;
        recognizeImageWithHostOcr(req.imageBytes)
          .then((res) => {
            worker.postMessage({ kind: 'host_ocr_res', reqId: req.reqId, ok: true, ...res });
          })
          .catch((err) => {
            worker.postMessage({
              kind: 'host_ocr_res',
              reqId: req.reqId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }

      if (msg.kind === 'host_raster_pdf_page_req') {
        const req = msg as HostRasterPdfPageRequest;
        rasterizePdfPageOnMainThread(req.pdfBytes, req.pageNumber, req.scale)
          .then((pngBytes) => {
            worker.postMessage({
              kind: 'host_raster_pdf_page_res',
              reqId: req.reqId,
              ok: true,
              pngBytes,
            });
          })
          .catch((err) => {
            worker.postMessage({
              kind: 'host_raster_pdf_page_res',
              reqId: req.reqId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }

      if (msg.kind === 'ingest_progress') {
        setItems((prev) =>
          prev.map((it) =>
            it.id === msg.itemId ? { ...it, stage: msg.stage, statusDetail: msg.detail } : it,
          ),
        );
        return;
      }

      if (msg.kind === 'ingest_analyze_res') {
        busyRef.current = false;
        setItems((prev) =>
          prev.map((it) => {
            if (it.id !== msg.itemId) return it;
            if (msg.ok) {
              return {
                ...it,
                stage: 'scanned',
                statusDetail: msg.usedAi ? 'Draft saved · AI assisted' : 'Draft saved',
                artifact: msg.artifact,
                pageCount: msg.pageCount,
                pagesOcred: msg.pagesOcred,
                usedAi: msg.usedAi,
                error: null,
              };
            }
            return {
              ...it,
              stage: 'failed',
              statusDetail: msg.error,
              error: msg.error,
            };
          }),
        );
        pumpNext();
      }
    });

    workerRef.current = worker;
    return worker;
  }, []);

  const triggerPump = useCallback(() => {
    const worker = ensureWorker();
    if (busyRef.current) return;
    while (pendingRef.current.length > 0) {
      const nextId = pendingRef.current.shift()!;
      const target = itemsRef.current.find((i) => i.id === nextId && !i.saved);
      if (!target) continue;
      busyRef.current = true;
      setScanning(true);
      worker.postMessage({
        kind: 'ingest_analyze_req',
        id: `ing_${Date.now()}_${nextId}`,
        itemId: target.id,
        fileName: target.fileName,
        mimeType: target.mimeType,
        bytes: target.bytes,
        aiConfig: aiConfigRef.current,
      });
      return;
    }
    setScanning(false);
  }, [ensureWorker]);

  // Terminate worker & clear in-memory plaintext drafts whenever vault locks
  useEffect(() => {
    if (session.unlocked) return;
    if (workerRef.current) {
      workerRef.current.terminate();
      workerRef.current = null;
    }
    pendingRef.current = [];
    busyRef.current = false;
    const id = window.setTimeout(() => {
      setItems([]);
      setActiveItemId(null);
      setScanning(false);
    }, 0);
    return () => window.clearTimeout(id);
  }, [session.unlocked]);

  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  const enqueueFiles = useCallback(
    (
      files: Array<{ name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> }>,
      autoScan = true,
    ) => {
      if (files.length === 0) return;
      const newItems: IngestQueueItem[] = files.map((f) => ({
        id: `q_${crypto.randomUUID().slice(0, 12)}`,
        fileName: f.name,
        mimeType: f.mimeType,
        bytes: f.bytes,
        stage: 'queued',
        statusDetail: 'Queued for processing',
        artifact: null,
        pageCount: 1,
        pagesOcred: 0,
        usedAi: false,
        saved: false,
        error: null,
      }));
      const nextAll = [...itemsRef.current, ...newItems];
      itemsRef.current = nextAll;
      setItems(nextAll);
      setActiveItemId((prev) => prev ?? newItems[0].id);
      if (autoScan) {
        for (const it of newItems) pendingRef.current.push(it.id);
        triggerPump();
      }
    },
    [triggerPump],
  );

  const scanAllPending = useCallback(() => {
    const queued = itemsRef.current.filter((i) => !i.saved && (i.stage === 'queued' || i.stage === 'failed'));
    for (const it of queued) {
      if (!pendingRef.current.includes(it.id)) pendingRef.current.push(it.id);
    }
    triggerPump();
  }, [triggerPump]);

  const retryItem = useCallback(
    (id: string) => {
      setItems((prev) =>
        prev.map((it) =>
          it.id === id ? { ...it, stage: 'queued', statusDetail: 'Queued for processing', error: null } : it,
        ),
      );
      if (!pendingRef.current.includes(id)) pendingRef.current.push(id);
      triggerPump();
    },
    [triggerPump],
  );

  const removeItem = useCallback((id: string) => {
    pendingRef.current = pendingRef.current.filter((x) => x !== id);
    setItems((prev) => {
      const next = prev.filter((it) => it.id !== id);
      setActiveItemId((cur) => (cur === id ? next[0]?.id ?? null : cur));
      return next;
    });
  }, []);

  const updateItemArtifact = useCallback((id: string, artifact: IngestParsedArtifactV2) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, artifact } : it)));
  }, []);

  const markItemSaved = useCallback((id: string) => {
    setItems((prev) => {
      const next = prev.map((it) => (it.id === id ? { ...it, saved: true, statusDetail: 'Saved' } : it));
      const nextUnsaved = next.find((it) => !it.saved && it.id !== id);
      if (nextUnsaved) setActiveItemId(nextUnsaved.id);
      return next;
    });
  }, []);

  const clearSaved = useCallback(() => {
    setItems((prev) => {
      const next = prev.filter((it) => !it.saved);
      setActiveItemId((cur) => (next.some((i) => i.id === cur) ? cur : next[0]?.id ?? null));
      return next;
    });
  }, []);

  return (
    <IngestQueueContext.Provider
      value={{
        items,
        activeItemId,
        setActiveItemId,
        aiConfig,
        setAiConfig,
        scanning,
        enqueueFiles,
        scanAllPending,
        retryItem,
        removeItem,
        updateItemArtifact,
        markItemSaved,
        clearSaved,
      }}
    >
      {children}
    </IngestQueueContext.Provider>
  );
}

export function useIngestQueue(): IngestQueueContextValue {
  const ctx = useContext(IngestQueueContext);
  if (!ctx) throw new Error('useIngestQueue must be used within IngestQueueProvider');
  return ctx;
}
