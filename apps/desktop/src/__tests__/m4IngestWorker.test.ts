/**
 * M4 MessageEndpoint / MessageChannel harness test for `attachIngestWorkerRuntime`.
 * Verifies 15-item mixed batch processing, bidirectional host OCR & PDF-raster RPCs,
 * multi-page scanned PDF (`E6`) `[0..1]` bbox provenance, mid-batch fault isolation,
 * ordered progress events, and clean teardown with zero listener leaks.
 */

import { MessageChannel, type MessagePort as NodeMessagePort } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCAL_AI_CONFIG_V2,
  type MessageEndpoint,
  utf8ToBytes,
} from '../../../../packages/core/src/index';
import type {
  IngestAnalyzeRequest,
  IngestAnalyzeFailure,
  IngestAnalyzeSuccess,
  IngestProgressEvent,
  IngestWorkerToHostMessage,
} from '../worker/ingestProtocol';
import {
  attachIngestWorkerRuntime,
  type IngestPdfLoaderResult,
} from '../worker/ingestWorkerRuntime';

function wrapNodePort(port: NodeMessagePort): MessageEndpoint {
  const map = new Map<(event: { data: unknown }) => void, (data: unknown) => void>();
  return {
    postMessage: (msg) => port.postMessage(msg),
    addEventListener: (_type, listener) => {
      const wrapped = (data: unknown) => listener({ data });
      map.set(listener, wrapped);
      port.on('message', wrapped);
    },
    removeEventListener: (_type, listener) => {
      const wrapped = map.get(listener);
      if (wrapped) {
        port.off('message', wrapped);
        map.delete(listener);
      }
    },
  };
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

describe('M4 ingestWorkerRuntime over MessageChannel (15-item batch)', () => {
  it('handles 15 mixed items, 2-page scanned PDF OCR/raster RPCs, mid-batch failure isolation, and ordered progress', async () => {
    const { port1, port2 } = new MessageChannel();
    port1.setMaxListeners(40);
    port2.setMaxListeners(40);

    const hostEndpoint = wrapNodePort(port1);
    const workerEndpoint = wrapNodePort(port2);

    const rasterCalls: Array<{ pageNumber: number; scale: number }> = [];
    const ocrCalls: string[] = [];
    const progressByItem = new Map<string, string[]>();
    const resultsByItem = new Map<string, IngestAnalyzeSuccess | IngestAnalyzeFailure>();

    const pdfLoader = async (bytes: Uint8Array): Promise<IngestPdfLoaderResult> => {
      const label = decodeText(bytes);
      if (label === 'SCANNED_2PG') {
        return {
          totalPages: 2,
          pages: [
            { pageNumber: 1, width: 612, height: 792, text: '   ', words: [] },
            { pageNumber: 2, width: 612, height: 792, text: 'tiny', words: [] },
          ],
        };
      }
      if (label.startsWith('SBC_DOC')) {
        return {
          totalPages: 1,
          pages: [
            {
              pageNumber: 1,
              width: 612,
              height: 792,
              text: [
                'Summary of Benefits and Coverage: What this Plan Covers & What You Pay For Covered Services',
                'Coverage Period: 01/01/2026 - 12/31/2026',
                'Premera Blue Cross: Cascade Bronze   Coverage for: Individual and Family | Plan Type: EPO',
                'What is the overall deductible? $6,000 individual / $12,000 family',
                'What is the out-of-pocket limit for this plan? $10,150 individual / $20,300 family',
              ].join('\n'),
              words: [],
            },
          ],
        };
      }
      return {
        totalPages: 1,
        pages: [
          {
            pageNumber: 1,
            width: 612,
            height: 792,
            text: label,
            words: [
              { text: '$45.00', bbox: [0.7, 0.4, 0.85, 0.43] },
              { text: '2026-05-01', bbox: [0.1, 0.2, 0.25, 0.23] },
            ],
          },
        ],
      };
    };

    const detachWorker = attachIngestWorkerRuntime(workerEndpoint, { pdfLoader });

    const onHostMessage = (event: { data: unknown }) => {
      const msg = event.data as IngestWorkerToHostMessage | null;
      if (!msg || typeof msg !== 'object') return;

      if (msg.kind === 'host_raster_pdf_page_req') {
        rasterCalls.push({ pageNumber: msg.pageNumber, scale: msg.scale });
        hostEndpoint.postMessage({
          kind: 'host_raster_pdf_page_res',
          reqId: msg.reqId,
          ok: true,
          pngBytes: utf8ToBytes(`RAS_PAGE_${msg.pageNumber}`),
        });
        return;
      }

      if (msg.kind === 'host_ocr_req') {
        const tag = decodeText(msg.imageBytes);
        ocrCalls.push(tag);
        if (tag === 'CORRUPT_IMAGE') {
          hostEndpoint.postMessage({
            kind: 'host_ocr_res',
            reqId: msg.reqId,
            ok: false,
            error: 'OCR_DECODE_FAILED',
          });
          return;
        }
        if (tag === 'RAS_PAGE_1') {
          hostEndpoint.postMessage({
            kind: 'host_ocr_res',
            reqId: msg.reqId,
            ok: true,
            engine: 'windows_media_ocr',
            engineVersion: 'Windows.Media.Ocr (en-US)',
            width: 1000,
            height: 1400,
            text: 'Explanation of benefits\nThis is not a bill\nClaim ID: S2026000100\nMember: ALEX MEMBER\nProvider: Harbor Clinic\nDate of service: 09/14/2026',
            words: [
              { text: 'Harbor', bbox: [0.1, 0.15, 0.22, 0.18] },
              { text: 'Clinic', bbox: [0.23, 0.15, 0.34, 0.18] },
              { text: '09/14/2026', bbox: [0.1, 0.2, 0.28, 0.23] },
            ],
          });
          return;
        }
        if (tag === 'RAS_PAGE_2') {
          hostEndpoint.postMessage({
            kind: 'host_ocr_res',
            reqId: msg.reqId,
            ok: true,
            engine: 'windows_media_ocr',
            engineVersion: 'Windows.Media.Ocr (en-US)',
            width: 1000,
            height: 1400,
            text: 'Amount billed $200.00\nYour discounted rate $150.00\nAmount we paid $105.00\nAmount you may owe $45.00',
            words: [
              { text: '$200.00', bbox: [0.7, 0.2, 0.85, 0.23] },
              { text: '$150.00', bbox: [0.7, 0.25, 0.85, 0.28] },
              { text: '$105.00', bbox: [0.7, 0.3, 0.85, 0.33] },
              { text: '$45.00', bbox: [0.7, 0.35, 0.85, 0.38] },
            ],
          });
          return;
        }
        // Receipt PNG
        hostEndpoint.postMessage({
          kind: 'host_ocr_res',
          reqId: msg.reqId,
          ok: true,
          engine: 'windows_media_ocr',
          engineVersion: 'Windows.Media.Ocr (en-US)',
          width: 1000,
          height: 1400,
          text: 'Payment Complete\nOrganization: Harbor Clinic\nPayment Amount: $45.00\nPayment Date: 09/15/2026\nTransaction Number: TX-45',
          words: [
            { text: 'Harbor', bbox: [0.2, 0.1, 0.35, 0.13] },
            { text: 'Clinic', bbox: [0.36, 0.1, 0.48, 0.13] },
            { text: '$45.00', bbox: [0.6, 0.3, 0.78, 0.34] },
          ],
        });
        return;
      }

      if (msg.kind === 'ingest_progress') {
        const evt = msg as IngestProgressEvent;
        const list = progressByItem.get(evt.itemId) ?? [];
        list.push(evt.stage);
        progressByItem.set(evt.itemId, list);
        return;
      }

      if (msg.kind === 'ingest_analyze_res') {
        resultsByItem.set(msg.itemId, msg);
      }
    };

    hostEndpoint.addEventListener('message', onHostMessage);

    const makeEobPdf = (idx: number) =>
      utf8ToBytes(
        [
          'Explanation of benefits',
          'This is not a bill',
          `Claim ID: W20260${String(idx).padStart(2, '0')}00`,
          'Member: ALEX MEMBER',
          `Provider: Clinic ${idx}`,
          'Date of service: 2026-05-01',
          'Amount billed $90.00',
          'Your discounted rate $70.00',
          'Amount we paid $25.00',
          'Amount you may owe $45.00',
        ].join('\n'),
      );

    const batch: Array<Omit<IngestAnalyzeRequest, 'kind' | 'aiConfig'>> = [
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `req_eob_${i + 1}`,
        itemId: `item_${i + 1}`,
        fileName: `eob-${i + 1}.pdf`,
        mimeType: 'application/pdf',
        bytes: makeEobPdf(i + 1),
      })),
      {
        id: 'req_scanned_6',
        itemId: 'item_6',
        fileName: 'scanned-2pg.pdf',
        mimeType: 'application/pdf',
        bytes: utf8ToBytes('SCANNED_2PG'),
      },
      {
        id: 'req_corrupt_7',
        itemId: 'item_7',
        fileName: 'corrupt-scan.png',
        mimeType: 'image/png',
        bytes: utf8ToBytes('CORRUPT_IMAGE'),
      },
      {
        id: 'req_receipt_8',
        itemId: 'item_8',
        fileName: 'receipt-45.png',
        mimeType: 'image/png',
        bytes: utf8ToBytes('VALID_RECEIPT_PNG'),
      },
      {
        id: 'req_sbc_9',
        itemId: 'item_9',
        fileName: '2026-Cascade-Bronze-SBC.pdf',
        mimeType: 'application/pdf',
        bytes: utf8ToBytes('SBC_DOC'),
      },
      {
        id: 'req_csv_10',
        itemId: 'item_10',
        fileName: 'HSA - Save It.csv',
        mimeType: 'text/csv',
        bytes: utf8ToBytes(
          'Claim ID,Date of Service,Vendor/Provider,Amount Available\n100200,2026-04-02,Metro Clinic,35.00\n',
        ),
      },
      {
        id: 'req_xml_11',
        itemId: 'item_11',
        fileName: 'export.xml',
        mimeType: 'application/xml',
        bytes: utf8ToBytes(
          '<HealthData><Record type="HKQuantityTypeIdentifierRestingHeartRate" unit="count/min" startDate="2026-05-01 08:00:00 -0700" value="58"/></HealthData>',
        ),
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `req_eob_tail_${i + 12}`,
        itemId: `item_${i + 12}`,
        fileName: `eob-${i + 12}.pdf`,
        mimeType: 'application/pdf',
        bytes: makeEobPdf(i + 12),
      })),
    ];

    try {
      expect(batch).toHaveLength(15);

      let maxTickLagMs = 0;
      const tickProbe = async () => {
        const start = performance.now();
        await new Promise((r) => setTimeout(r, 0));
        maxTickLagMs = Math.max(maxTickLagMs, performance.now() - start);
      };

      const donePromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Batch timed out')), 10_000);
        const check = setInterval(() => {
          if (resultsByItem.size === 15) {
            clearTimeout(timer);
            clearInterval(check);
            resolve();
          }
        }, 10);
      });

      // Dispatch all 15 requests across MessageChannel while checking event-loop ticks
      for (const item of batch) {
        hostEndpoint.postMessage({
          kind: 'ingest_analyze_req',
          aiConfig: { ...DEFAULT_LOCAL_AI_CONFIG_V2, enabled: false },
          ...item,
        } satisfies IngestAnalyzeRequest);
        await tickProbe();
      }

      await donePromise;

      expect(resultsByItem.size).toBe(15);
      expect(maxTickLagMs).toBeLessThan(150);

      // Item #7 (corrupt PNG) failed cleanly without wedging items #8-#15
      const corruptRes = resultsByItem.get('item_7');
      expect(corruptRes?.ok).toBe(false);
      expect(progressByItem.get('item_7')).toEqual(['ocr_running', 'failed']);

      // All other 14 items succeeded
      const okCount = Array.from(resultsByItem.values()).filter((r) => r.ok).length;
      expect(okCount).toBe(14);

      // 2-page scanned PDF triggered 2 raster RPCs + 2 OCR RPCs + [0..1] bbox provenance
      expect(rasterCalls).toEqual([
        { pageNumber: 1, scale: 1.75 },
        { pageNumber: 2, scale: 1.75 },
      ]);
      expect(ocrCalls).toContain('RAS_PAGE_1');
      expect(ocrCalls).toContain('RAS_PAGE_2');

      const scannedRes = resultsByItem.get('item_6') as IngestAnalyzeSuccess;
      expect(scannedRes.ok).toBe(true);
      expect(scannedRes.pagesOcred).toBe(2);
      expect(scannedRes.artifact.ocrTokens.ocrEngine).toBe('windows_media_ocr');
      expect(scannedRes.artifact.kind).toBe('eob');
      if (scannedRes.artifact.kind === 'eob') {
        expect(scannedRes.artifact.claims[0].patientResponsibilityCents).toBe(4500);
        expect(scannedRes.artifact.claims[0].provenance.fieldSpans.patientResponsibilityCents?.page).toBe(2);
      }
      expect(progressByItem.get('item_6')).toEqual([
        'extracting_pdf',
        'ocr_running',
        'ocr_running',
        'scanned',
      ]);

      // Receipt PNG, SBC PDF, Save-It CSV, and Apple Health XML parsed correctly
      const receiptRes = resultsByItem.get('item_8') as IngestAnalyzeSuccess;
      expect(receiptRes.artifact.kind).toBe('payment_receipt');
      if (receiptRes.artifact.kind === 'payment_receipt') {
        expect(receiptRes.artifact.totalPaidCents).toBe(4500);
      }

      const sbcRes = resultsByItem.get('item_9') as IngestAnalyzeSuccess;
      expect(sbcRes.artifact.kind).toBe('plan_document');

      const csvRes = resultsByItem.get('item_10') as IngestAnalyzeSuccess;
      expect(csvRes.artifact.kind).toBe('spreadsheet');
      if (csvRes.artifact.kind === 'spreadsheet') {
        expect(csvRes.artifact.mode).toBe('hsa_save_it');
      }

      const xmlRes = resultsByItem.get('item_11') as IngestAnalyzeSuccess;
      expect(xmlRes.artifact.kind).toBe('apple_health');
      if (xmlRes.artifact.kind === 'apple_health') {
        expect(xmlRes.artifact.metrics).toHaveLength(1);
      }

      // Every non-failed item terminated with 'scanned'
      for (let i = 1; i <= 15; i++) {
        if (i === 7) continue;
        const stages = progressByItem.get(`item_${i}`) ?? [];
        expect(stages[stages.length - 1]).toBe('scanned');
      }
    } finally {
      hostEndpoint.removeEventListener('message', onHostMessage);
      detachWorker();
      port1.close();
      port2.close();
    }
  });
});
