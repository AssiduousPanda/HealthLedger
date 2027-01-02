/**
 * Typed Worker RPC protocol for `ingest.worker.ts` (`M4`).
 * Separates CPU-heavy PDF spatial extraction, OCR coordination, spreadsheet/XML parsing,
 * and optional gated Ollama inference cleanly from the UI thread.
 */

import type {
  IngestParsedArtifactV2,
  LocalAiConfigV2,
  OcrWordTokenV2,
} from '../../../../packages/core/src/index';

export type IngestStage =
  | 'queued'
  | 'extracting_pdf'
  | 'ocr_running'
  | 'scanning_ai'
  | 'scanned'
  | 'failed';

export interface IngestAnalyzeRequest {
  kind: 'ingest_analyze_req';
  id: string;
  itemId: string;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  aiConfig: LocalAiConfigV2;
  maxOcrPages?: number;
}

export interface IngestProgressEvent {
  kind: 'ingest_progress';
  itemId: string;
  stage: IngestStage;
  detail: string;
}

export interface IngestAnalyzeSuccess {
  kind: 'ingest_analyze_res';
  id: string;
  itemId: string;
  ok: true;
  artifact: IngestParsedArtifactV2;
  pageCount: number;
  pagesOcred: number;
  usedAi: boolean;
}

export interface IngestAnalyzeFailure {
  kind: 'ingest_analyze_res';
  id: string;
  itemId: string;
  ok: false;
  error: string;
}

export type HostOcrRequest = {
  kind: 'host_ocr_req';
  reqId: string;
  imageBytes: Uint8Array;
};

export type HostOcrResponse =
  | {
      kind: 'host_ocr_res';
      reqId: string;
      ok: true;
      engine: 'windows_media_ocr' | 'tesseract_js';
      engineVersion: string;
      width: number;
      height: number;
      text: string;
      words: OcrWordTokenV2[];
    }
  | {
      kind: 'host_ocr_res';
      reqId: string;
      ok: false;
      error: string;
    };

export type HostRasterPdfPageRequest = {
  kind: 'host_raster_pdf_page_req';
  reqId: string;
  pdfBytes: Uint8Array;
  pageNumber: number;
  scale: number;
};

export type HostRasterPdfPageResponse =
  | { kind: 'host_raster_pdf_page_res'; reqId: string; ok: true; pngBytes: Uint8Array }
  | { kind: 'host_raster_pdf_page_res'; reqId: string; ok: false; error: string };

export type IngestWorkerToHostMessage =
  | IngestProgressEvent
  | IngestAnalyzeSuccess
  | IngestAnalyzeFailure
  | HostOcrRequest
  | HostRasterPdfPageRequest;

export type IngestHostToWorkerMessage =
  | IngestAnalyzeRequest
  | HostOcrResponse
  | HostRasterPdfPageResponse;
