/**
 * Reusable `MessageEndpoint`-attached Ingestion Worker runtime (`M4`, `SPEC-v2.md` §7).
 * Allows `ingest.worker.ts` (browser Web Worker) and Node `MessageChannel` tests
 * to share identical extraction, OCR/raster RPC coordination, and fault-isolation logic.
 */

import {
  analyzeIngestDocumentV2,
  evaluatePdfScannedState,
  HLV2_PARSER_VERSION,
  maybeAssistEobClaimWithOllamaV2,
  type MessageEndpoint,
  type OcrPageTokensV2,
  type OcrWordTokenV2,
  reconstructPageLayoutAndSpans,
  toArrayBuffer,
} from '../../../../packages/core/src/index';
import type {
  HostOcrResponse,
  HostRasterPdfPageResponse,
  IngestAnalyzeRequest,
  IngestHostToWorkerMessage,
  IngestProgressEvent,
  IngestStage,
} from './ingestProtocol';

export interface ExtractedPdfPageForWorker {
  pageNumber: number;
  width: number;
  height: number;
  text: string;
  words: OcrWordTokenV2[];
  renderToPng?: (scale: number) => Promise<Uint8Array> | null;
}

export interface IngestPdfLoaderResult {
  totalPages: number;
  pages: ExtractedPdfPageForWorker[];
}

export interface IngestWorkerRuntimeOptions {
  pdfWorkerSrc?: string;
  pdfLoader?: (bytes: Uint8Array, maxPages: number) => Promise<IngestPdfLoaderResult>;
}

async function readXlsxRowsInWorker(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ headers: string[]; rows: Array<Record<string, string>> }> {
  const { readSheet } = await import('read-excel-file/browser');
  const file = new Blob([toArrayBuffer(bytes)], {
    type: mimeType || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const sheetRows = await readSheet(file);
  if (sheetRows.length === 0) return { headers: [], rows: [] };
  const headers = sheetRows[0].map((cell) => String(cell ?? '').trim());
  const rows: Array<Record<string, string>> = [];
  for (let r = 1; r < sheetRows.length; r++) {
    const raw = sheetRows[r];
    if (!raw || raw.every((c) => c === null || c === undefined || String(c).trim() === '')) continue;
    const rec: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c];
      if (!h) continue;
      const val = raw[c];
      rec[h] = val instanceof Date ? val.toISOString().slice(0, 10) : String(val ?? '').trim();
    }
    rows.push(rec);
  }
  return { headers, rows };
}

async function defaultLoadPdfPages(
  bytes: Uint8Array,
  maxOcrPages: number,
  pdfWorkerSrc?: string,
): Promise<IngestPdfLoaderResult> {
  const pdfjs = await import('pdfjs-dist');
  if (pdfWorkerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerSrc;
  }
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(bytes) });
  const doc = await loadingTask.promise;
  try {
    const totalPages = doc.numPages;
    const pagesToRead = Math.min(totalPages, maxOcrPages);
    const pages: ExtractedPdfPageForWorker[] = [];
    for (let p = 1; p <= pagesToRead; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const layout = reconstructPageLayoutAndSpans(content.items, {
        pageWidth: vp.width,
        pageHeight: vp.height,
        pageRotate: page.rotate,
        viewportTransform: vp.transform,
      });
      const capturedPage = page;
      pages.push({
        pageNumber: p,
        width: Math.round(vp.width),
        height: Math.round(vp.height),
        text: layout.text,
        words: layout.words,
        renderToPng:
          typeof OffscreenCanvas !== 'undefined'
            ? async (scale: number) => {
                const renderVp = capturedPage.getViewport({ scale });
                const canvas = new OffscreenCanvas(
                  Math.ceil(renderVp.width),
                  Math.ceil(renderVp.height),
                );
                await capturedPage.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport: renderVp }).promise;
                const blob = await canvas.convertToBlob({ type: 'image/png' });
                return new Uint8Array(await blob.arrayBuffer());
              }
            : undefined,
      });
    }
    return { totalPages, pages };
  } finally {
    await loadingTask.destroy();
  }
}

export function attachIngestWorkerRuntime(
  endpoint: MessageEndpoint,
  options: IngestWorkerRuntimeOptions = {},
): () => void {
  const pendingOcr = new Map<
    string,
    { resolve: (res: Extract<HostOcrResponse, { ok: true }>) => void; reject: (err: Error) => void }
  >();
  const pendingRaster = new Map<
    string,
    { resolve: (png: Uint8Array) => void; reject: (err: Error) => void }
  >();
  let nextRpcId = 1;

  const emitProgress = (itemId: string, stage: IngestStage, detail: string): void => {
    const evt: IngestProgressEvent = { kind: 'ingest_progress', itemId, stage, detail };
    endpoint.postMessage(evt);
  };

  const callHostOcr = (
    imageBytes: Uint8Array,
  ): Promise<Extract<HostOcrResponse, { ok: true }>> => {
    const reqId = `ocr_${nextRpcId++}`;
    return new Promise((resolve, reject) => {
      pendingOcr.set(reqId, { resolve, reject });
      endpoint.postMessage({ kind: 'host_ocr_req', reqId, imageBytes });
    });
  };

  const callHostRasterPdfPage = (
    pdfBytes: Uint8Array,
    pageNumber: number,
    scale: number,
  ): Promise<Uint8Array> => {
    const reqId = `ras_${nextRpcId++}`;
    return new Promise((resolve, reject) => {
      pendingRaster.set(reqId, { resolve, reject });
      endpoint.postMessage({ kind: 'host_raster_pdf_page_req', reqId, pdfBytes, pageNumber, scale });
    });
  };

  const handleAnalyze = async (req: IngestAnalyzeRequest): Promise<void> => {
    const lower = req.fileName.toLowerCase();
    const maxOcrPages = Math.max(1, Math.min(20, req.maxOcrPages ?? 8));
    let pageCount = 1;
    let pagesOcred = 0;
    let ocrEngine = 'pdf_text';
    let ocrEngineVersion = `pdfjs-dist (${HLV2_PARSER_VERSION})`;
    let combinedText = '';
    let pages: OcrPageTokensV2[] = [];
    let spreadsheetRows: { headers: string[]; rows: Array<Record<string, string>> } | undefined;

    if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
      emitProgress(req.itemId, 'extracting_pdf', 'Reading spreadsheet rows...');
      spreadsheetRows = await readXlsxRowsInWorker(req.bytes, req.mimeType);
      ocrEngine = 'spreadsheet_parser';
      ocrEngineVersion = HLV2_PARSER_VERSION;
    } else if (lower.endsWith('.csv') || lower.endsWith('.tsv') || req.mimeType === 'text/csv') {
      emitProgress(req.itemId, 'extracting_pdf', 'Parsing CSV rows...');
      combinedText = new TextDecoder('utf-8').decode(req.bytes);
      ocrEngine = 'csv_parser';
      ocrEngineVersion = HLV2_PARSER_VERSION;
    } else if (
      lower.endsWith('.xml') ||
      req.mimeType === 'application/xml' ||
      req.mimeType === 'text/xml'
    ) {
      emitProgress(req.itemId, 'extracting_pdf', 'Streaming Apple Health XML...');
      combinedText = new TextDecoder('utf-8').decode(req.bytes);
      ocrEngine = 'apple_health_xml';
      ocrEngineVersion = HLV2_PARSER_VERSION;
    } else if (lower.endsWith('.txt') || req.mimeType === 'text/plain') {
      combinedText = new TextDecoder('utf-8').decode(req.bytes);
      ocrEngine = 'plain_text';
      ocrEngineVersion = HLV2_PARSER_VERSION;
    } else if (req.mimeType.startsWith('image/') || /\.(png|jpe?g|webp|heic)$/.test(lower)) {
      emitProgress(req.itemId, 'ocr_running', 'Running local OCR on image...');
      const ocr = await callHostOcr(req.bytes);
      pagesOcred = 1;
      ocrEngine = ocr.engine;
      ocrEngineVersion = ocr.engineVersion;
      combinedText = ocr.text;
      pages = [
        {
          page: 1,
          width: ocr.width,
          height: ocr.height,
          source: ocr.engine,
          words: ocr.words,
        },
      ];
    } else if (lower.endsWith('.pdf') || req.mimeType === 'application/pdf') {
      emitProgress(req.itemId, 'extracting_pdf', 'Extracting PDF layout & coordinates...');
      const loaded = options.pdfLoader
        ? await options.pdfLoader(req.bytes, maxOcrPages)
        : await defaultLoadPdfPages(req.bytes, maxOcrPages, options.pdfWorkerSrc);

      pageCount = loaded.totalPages;
      const pagesToRead = loaded.pages.length;
      const pageTexts = loaded.pages.map((p) => p.text);
      const extractedPages: OcrPageTokensV2[] = loaded.pages.map((p) => ({
        page: p.pageNumber,
        width: p.width,
        height: p.height,
        source: 'pdf_text',
        words: p.words,
      }));
      const usedEngines = new Set<string>();
      const usedVersions = new Set<string>();
      const scanState = evaluatePdfScannedState(pageTexts);
      const pageSections: string[] = [];

      for (let idx = 0; idx < pagesToRead; idx++) {
        const pageMeta = loaded.pages[idx];
        const p = pageMeta.pageNumber;
        if (scanState.lowTextPages.includes(idx + 1)) {
          emitProgress(req.itemId, 'ocr_running', `OCR running (page ${p} of ${pagesToRead})...`);
          let png: Uint8Array | null = null;
          if (pageMeta.renderToPng) {
            try {
              png = (await pageMeta.renderToPng(1.75)) ?? null;
            } catch {
              png = null;
            }
          }
          if (!png) {
            png = await callHostRasterPdfPage(req.bytes, p, 1.75);
          }
          const ocr = await callHostOcr(png);
          pagesOcred += 1;
          usedEngines.add(ocr.engine);
          usedVersions.add(ocr.engineVersion);
          if (ocr.text.trim()) {
            pageSections.push(`--- PAGE ${p} ---\n${ocr.text.trim()}`);
            extractedPages[idx] = {
              page: p,
              width: ocr.width,
              height: ocr.height,
              source: ocr.engine,
              words: ocr.words,
            };
          }
        } else {
          usedEngines.add('pdf_text');
          usedVersions.add('pdfjs-dist 6.5');
          if (pageTexts[idx].trim()) {
            pageSections.push(`--- PAGE ${p} ---\n${pageTexts[idx]}`);
          }
        }
      }

      combinedText = pageSections.join('\n\n').trim();
      pages = extractedPages;
      ocrEngine =
        pagesOcred > 0 && usedEngines.has('pdf_text')
          ? 'hybrid_pdf_ocr'
          : pagesOcred > 0
            ? (Array.from(usedEngines).find((e) => e !== 'pdf_text') ?? 'windows_media_ocr')
            : 'pdf_text';
      ocrEngineVersion = Array.from(usedVersions).join(' + ') || 'pdfjs-dist 6.5';
    } else {
      throw new Error(`Unsupported file type: ${req.fileName}`);
    }

    let artifact = analyzeIngestDocumentV2({
      fileName: req.fileName,
      mimeType: req.mimeType,
      text: combinedText,
      pages,
      ocrEngine,
      ocrEngineVersion,
      spreadsheetRows,
    });

    let usedAi = false;
    if (
      req.aiConfig.enabled &&
      artifact.kind === 'eob' &&
      artifact.claims.length === 1 &&
      !artifact.claims[0].deterministicComplete
    ) {
      emitProgress(req.itemId, 'scanning_ai', `Scanning AI (${req.aiConfig.textModel})...`);
      try {
        const assisted = await maybeAssistEobClaimWithOllamaV2({
          config: req.aiConfig,
          rawText: combinedText,
          claim: artifact.claims[0],
        });
        if (assisted.usedAi) {
          usedAi = true;
          artifact = { ...artifact, claims: [assisted.claim] };
        }
      } catch {
        // Deterministic result stays intact if Ollama is unreachable
      }
    }

    emitProgress(req.itemId, 'scanned', usedAi ? 'Draft saved · AI assisted' : 'Draft saved');
    endpoint.postMessage({
      kind: 'ingest_analyze_res',
      id: req.id,
      itemId: req.itemId,
      ok: true,
      artifact,
      pageCount,
      pagesOcred,
      usedAi,
    });
  };

  const onMessage = (event: { data: unknown }) => {
    const msg = event.data as IngestHostToWorkerMessage | null;
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'host_ocr_res') {
      const entry = pendingOcr.get(msg.reqId);
      if (!entry) return;
      pendingOcr.delete(msg.reqId);
      if (msg.ok) entry.resolve(msg);
      else entry.reject(new Error(msg.error));
      return;
    }
    if (msg.kind === 'host_raster_pdf_page_res') {
      const entry = pendingRaster.get(msg.reqId);
      if (!entry) return;
      pendingRaster.delete(msg.reqId);
      if (msg.ok) entry.resolve((msg as Extract<HostRasterPdfPageResponse, { ok: true }>).pngBytes);
      else entry.reject(new Error(msg.error));
      return;
    }
    if (msg.kind === 'ingest_analyze_req') {
      handleAnalyze(msg).catch((err) => {
        emitProgress(msg.itemId, 'failed', err instanceof Error ? err.message : String(err));
        endpoint.postMessage({
          kind: 'ingest_analyze_res',
          id: msg.id,
          itemId: msg.itemId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  };

  endpoint.addEventListener('message', onMessage);
  return () => {
    endpoint.removeEventListener('message', onMessage);
    for (const p of pendingOcr.values()) p.reject(new Error('Ingest worker detached'));
    for (const p of pendingRaster.values()) p.reject(new Error('Ingest worker detached'));
    pendingOcr.clear();
    pendingRaster.clear();
  };
}
