export interface PdfTextExtractionResult {
  text: string;
  pageCount: number;
  isLikelyScanned: boolean;
  lowTextPages?: number[];
}

export interface MultiPageOcrOptions {
  maxPages?: number;
  scale?: number;
  onPageProgress?: (page: number, totalPages: number) => void;
}

export interface MultiPageOcrResult {
  text: string;
  pageCount: number;
  pagesOcred: number;
}

interface PositionedTextChunk {
  str: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  quadrant: number;
}

function shouldJoinWithoutSpace(prevStr: string, curStr: string, gap: number, unit: number): boolean {
  if (gap > unit * 0.16) return false;
  // Never fuse distinct dollar amounts or label->value boundaries
  const prevTrim = prevStr.trimEnd();
  const curTrim = curStr.trimStart();
  if (!prevTrim || !curTrim) return true;

  // Attach standalone colon/comma/period directly to preceding word ("Reprocessed Claim ID" + ":")
  if (/^[:;,.)\]%]/.test(curTrim)) return true;
  // Attach ".O." to "P" -> "P.O."
  if (/^[A-Z]$/.test(prevTrim) && /^\.[A-Z]\./.test(curTrim)) return true;

  // Do NOT fuse after terminal punctuation (e.g. "RIVERA, TAYLOR M." + "Provider...") or colon
  if (/[.:;,)\]]$/.test(prevTrim) && /^[A-Za-z0-9$]/.test(curTrim)) return false;
  // Do NOT fuse lowercase-to-Uppercase word boundaries ("rate" + "Amount")
  if (/[a-z]$/.test(prevTrim) && /^[A-Z$]/.test(curTrim)) return false;
  // Do NOT fuse adjacent dollar tokens ("$100.00" + "$20.00")
  if (/\d$/.test(prevTrim) && /^\$/.test(curTrim)) return false;

  return true;
}

function reconstructQuadrantLines(rawChunks: readonly PositionedTextChunk[]): string[] {
  if (rawChunks.length === 0) return [];

  const sorted = [...rawChunks].sort((a, b) => b.y - a.y || a.x - b.x);

  // Deduplicate synthetic-bold overprinted glyphs (same trimmed text within Δx, Δy < 1.5 pt)
  const chunks: PositionedTextChunk[] = [];
  for (const cand of sorted) {
    const candTrim = cand.str.trim();
    let isOverprint = false;
    for (let k = chunks.length - 1; k >= 0; k--) {
      const prev = chunks[k];
      if (prev.y - cand.y > 1.5) break;
      if (Math.abs(prev.y - cand.y) < 1.5 && prev.str.trim() === candTrim) {
        const maxW = Math.max(prev.width, cand.width);
        const xThreshold = maxW > 0 ? Math.min(1.5, Math.max(0.6, maxW * 0.65)) : 1.5;
        if (Math.abs(prev.x - cand.x) < xThreshold) {
          isOverprint = true;
          break;
        }
      }
    }
    if (!isOverprint) {
      chunks.push(cand);
    }
  }

  const rows: Array<{ y: number; fontSize: number; items: PositionedTextChunk[] }> = [];
  for (const chunk of chunks) {
    let targetRow = rows.find(
      (r) => Math.abs(r.y - chunk.y) <= Math.max(3, Math.min(r.fontSize, chunk.fontSize) * 0.45),
    );
    if (!targetRow) {
      targetRow = { y: chunk.y, fontSize: chunk.fontSize, items: [] };
      rows.push(targetRow);
    }
    targetRow.items.push(chunk);
  }

  rows.sort((a, b) => b.y - a.y);

  const lines: string[] = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    let line = '';
    let prevEnd = 0;
    let prevFont = row.fontSize;
    let prevStr = '';

    for (let idx = 0; idx < row.items.length; idx++) {
      const cur = row.items[idx];
      if (idx === 0) {
        line = cur.str;
      } else {
        const gap = cur.x - prevEnd;
        const unit = Math.max(6, Math.min(prevFont, cur.fontSize));
        if (shouldJoinWithoutSpace(prevStr, cur.str, gap, unit)) {
          line += cur.str;
        } else if (gap > unit * 1.4) {
          line += `   ${cur.str}`;
        } else {
          line += ` ${cur.str}`;
        }
      }
      prevEnd = cur.x + cur.width;
      prevFont = cur.fontSize;
      prevStr = cur.str;
    }
    const trimmed = line.trim();
    if (trimmed) lines.push(trimmed);
  }

  return lines;
}

export function reconstructPageTextWithLayout(
  items: ReadonlyArray<unknown>,
  pageRotate = 0,
): string {
  const byQuadrant = new Map<number, PositionedTextChunk[]>();
  const pageRad = ((pageRotate % 360) * Math.PI) / 180;

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as { str?: unknown; transform?: unknown; width?: unknown; height?: unknown };
    if (typeof item.str !== 'string' || item.str.trim().length === 0) continue;

    if (Array.isArray(item.transform) && item.transform.length >= 6) {
      const a = Number(item.transform[0]) || 0;
      const b = Number(item.transform[1]) || 0;
      const c = Number(item.transform[2]) || 0;
      const d = Number(item.transform[3]) || 0;
      const tx = Number(item.transform[4]) || 0;
      const ty = Number(item.transform[5]) || 0;

      const scaleBaseline = Math.hypot(a, b);
      const scaleAscent = Math.hypot(c, d);
      const fontSize = Math.max(
        6,
        Math.abs(Number(item.height) || 0),
        scaleBaseline,
        scaleAscent,
        9,
      );
      const width = Math.max(0, Number(item.width) || 0);

      let ux = 1;
      let uy = 0;
      let vx = 0;
      let vy = 1;
      let quadrant = 0;

      if (scaleBaseline > 1e-4) {
        ux = a / scaleBaseline;
        uy = b / scaleBaseline;
        if (scaleAscent > 1e-4) {
          vx = c / scaleAscent;
          vy = d / scaleAscent;
        } else {
          vx = -uy;
          vy = ux;
        }
        const angle = Math.atan2(uy, ux) - pageRad;
        quadrant = ((Math.round(angle / (Math.PI / 2)) % 4) + 4) % 4;
      }

      // Project PDF user-space (tx, ty) onto the glyph's own canonical upright reading basis (u, v)
      const canonX = tx * ux + ty * uy;
      const canonY = tx * vx + ty * vy;

      const list = byQuadrant.get(quadrant);
      const chunk: PositionedTextChunk = {
        str: item.str,
        x: canonX,
        y: canonY,
        width,
        fontSize,
        quadrant,
      };
      if (list) list.push(chunk);
      else byQuadrant.set(quadrant, [chunk]);
    } else {
      const list = byQuadrant.get(0);
      const chunk: PositionedTextChunk = {
        str: item.str,
        x: 0,
        y: 0,
        width: 0,
        fontSize: 10,
        quadrant: 0,
      };
      if (list) list.push(chunk);
      else byQuadrant.set(0, [chunk]);
    }
  }

  if (byQuadrant.size === 0) return '';

  // Render dominant reading orientation first so rotated tables never interleave with margin barcodes
  const orderedQuadrants = Array.from(byQuadrant.entries()).sort(([, listA], [, listB]) => {
    const charsA = listA.reduce((s, it) => s + it.str.trim().length, 0);
    const charsB = listB.reduce((s, it) => s + it.str.trim().length, 0);
    return charsB - charsA;
  });

  const allLines: string[] = [];
  for (const [, qChunks] of orderedQuadrants) {
    allLines.push(...reconstructQuadrantLines(qChunks));
  }

  return allLines.join('\n');
}

function configurePdfWorker(pdfjs: { GlobalWorkerOptions: { workerSrc: string } }): void {
  if (typeof window !== 'undefined' && !pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';
  }
}

export async function extractTextFromPdfBytes(
  bytes: Uint8Array,
  options?: { maxPages?: number },
): Promise<PdfTextExtractionResult> {
  const pdfjs = await import('pdfjs-dist');
  configurePdfWorker(pdfjs);

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
  });
  try {
    const doc = await loadingTask.promise;
    const pageCount = doc.numPages;
    const pagesToRead =
      options?.maxPages && options.maxPages > 0
        ? Math.min(pageCount, options.maxPages)
        : pageCount;
    const pageTexts: string[] = [];
    const lowTextPages: number[] = [];
    let totalEmbeddedChars = 0;

    for (let i = 1; i <= pagesToRead; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const layoutText = reconstructPageTextWithLayout(content.items, page.rotate);
      const nonWsChars = layoutText.replace(/\s+/g, '').length;
      totalEmbeddedChars += nonWsChars;
      if (nonWsChars < 40) {
        lowTextPages.push(i);
      }
      if (layoutText) {
        pageTexts.push(`--- PAGE ${i} ---\n${layoutText}`);
      }
    }

    const combined = pageTexts.join('\n\n').trim();
    const isLikelyScanned =
      totalEmbeddedChars < 40 ||
      lowTextPages.length === pagesToRead ||
      (pagesToRead >= 2 &&
        lowTextPages.length >= Math.ceil(pagesToRead * 0.6) &&
        totalEmbeddedChars / pagesToRead < 80);

    return {
      text: combined,
      pageCount,
      isLikelyScanned,
      lowTextPages,
    };
  } finally {
    await loadingTask.destroy();
  }
}

export async function renderPdfPageToPngBlob(
  bytes: Uint8Array,
  pageNumber = 1,
  scale = 1.75,
): Promise<Blob> {
  const pdfjs = await import('pdfjs-dist');
  configurePdfWorker(pdfjs);

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
  });
  const doc = await loadingTask.promise;
  try {
    const safePage = Math.max(1, Math.min(pageNumber, doc.numPages));
    const page = await doc.getPage(safePage);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);

    const renderTask = page.render({
      canvas,
      viewport,
    });
    await renderTask.promise;

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((out) => resolve(out), 'image/png');
    });
    if (!blob) {
      throw new Error('Failed to render PDF page to image.');
    }
    return blob;
  } finally {
    await loadingTask.destroy();
  }
}

const OCR_TIMEOUT_MS = 45_000;

function withOcrTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`OCR timed out while ${label}. You can retry or enter fields manually.`));
    }, OCR_TIMEOUT_MS);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function createLocalOcrWorker() {
  const { createWorker } = await import('tesseract.js');
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return withOcrTimeout(
    createWorker('eng', 1, {
      workerPath: `${origin}/tesseract/worker.min.js`,
      corePath: `${origin}/tesseract/tesseract-core-lstm.wasm.js`,
      workerBlobURL: false,
    }),
    'initializing OCR engine',
  );
}

export async function extractTextWithOcr(imageBlob: Blob): Promise<string> {
  const worker = await createLocalOcrWorker();
  try {
    const result = await withOcrTimeout(worker.recognize(imageBlob), 'reading image text');
    return result.data.text.trim();
  } finally {
    await worker.terminate();
  }
}

/**
 * Multi-page hybrid PDF text + OCR extractor.
 * Keeps lossless embedded text on digital pages (>= 40 non-whitespace chars) and renders/OCRs
 * every low-text scanned page up to `maxPages` (default 8) using a single shared Tesseract worker.
 */
export async function extractMultiPageOcrFromPdfBytes(
  bytes: Uint8Array,
  options?: MultiPageOcrOptions,
): Promise<MultiPageOcrResult> {
  const maxPages = options?.maxPages && options.maxPages > 0 ? options.maxPages : 8;
  const scale = options?.scale ?? 1.75;

  const pdfjs = await import('pdfjs-dist');
  configurePdfWorker(pdfjs);

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
  });

  let worker: Awaited<ReturnType<typeof createLocalOcrWorker>> | null = null;

  try {
    const doc = await loadingTask.promise;
    const pageCount = doc.numPages;
    const pagesToRead = Math.min(pageCount, maxPages);
    const pageTexts: string[] = [];
    let pagesOcred = 0;

    for (let i = 1; i <= pagesToRead; i++) {
      options?.onPageProgress?.(i, pagesToRead);
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const layoutText = reconstructPageTextWithLayout(content.items, page.rotate);
      const nonWsChars = layoutText.replace(/\s+/g, '').length;

      if (nonWsChars >= 40) {
        pageTexts.push(`--- PAGE ${i} ---\n${layoutText}`);
        continue;
      }

      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport }).promise;

      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((out) => resolve(out), 'image/png');
      });
      if (!blob) continue;

      if (!worker) {
        worker = await createLocalOcrWorker();
      }

      const ocrResult = await withOcrTimeout(
        worker.recognize(blob),
        `scanning page ${i} of ${pagesToRead}`,
      );
      pagesOcred += 1;
      const ocrText = ocrResult.data.text.trim();
      if (ocrText) {
        pageTexts.push(`--- PAGE ${i} ---\n${ocrText}`);
      }
    }

    return {
      text: pageTexts.join('\n\n').trim(),
      pageCount,
      pagesOcred,
    };
  } finally {
    if (worker) {
      await worker.terminate();
    }
    await loadingTask.destroy();
  }
}
