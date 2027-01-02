/**
 * Pure Node/Worker-safe 5-Stage Spatial PDF Normalizer (`E1`, `E3`, `E6`).
 * Un-rotates 90° CCW sideways tables, deduplicates 4x synthetic-bold overprints,
 * and projects every retained text run into normalized `[0..1]` top-left visual bbox tokens.
 */

import { type NormalizedBbox, type OcrWordTokenV2, roundBbox } from './provenance';

interface PositionedChunkV2 {
  str: string;
  canonX: number;
  canonY: number;
  width: number;
  fontSize: number;
  quadrant: number;
  bbox: NormalizedBbox;
}

export interface SpatialLayoutOptions {
  pageWidth?: number;
  pageHeight?: number;
  pageRotate?: number;
  /** Optional pdf.js viewport.transform (scale=1) mapping PDF user space to top-left display space. */
  viewportTransform?: readonly number[];
}

export interface SpatialPageResult {
  text: string;
  words: OcrWordTokenV2[];
}

function shouldJoinWithoutSpace(prevStr: string, curStr: string, gap: number, unit: number): boolean {
  if (gap > unit * 0.16) return false;
  const prevTrim = prevStr.trimEnd();
  const curTrim = curStr.trimStart();
  if (!prevTrim || !curTrim) return true;
  if (/^[:;,.)\]%]/.test(curTrim)) return true;
  if (/^[A-Z]$/.test(prevTrim) && /^\.[A-Z]\./.test(curTrim)) return true;
  if (/[.:;,)\]]$/.test(prevTrim) && /^[A-Za-z0-9$]/.test(curTrim)) return false;
  if (/[a-z]$/.test(prevTrim) && /^[A-Z$]/.test(curTrim)) return false;
  if (/\d$/.test(prevTrim) && /^\$/.test(curTrim)) return false;
  return true;
}

function projectPointToDisplay(
  x: number,
  y: number,
  pageWidth: number,
  pageHeight: number,
  viewportTransform?: readonly number[],
): [number, number] {
  if (viewportTransform && viewportTransform.length >= 6) {
    const [m0, m1, m2, m3, m4, m5] = viewportTransform;
    return [m0 * x + m2 * y + m4, m1 * x + m3 * y + m5];
  }
  return [x, pageHeight - y];
}

function computeNormalizedChunkBbox(
  tx: number,
  ty: number,
  ux: number,
  uy: number,
  vx: number,
  vy: number,
  width: number,
  height: number,
  pageWidth: number,
  pageHeight: number,
  viewportTransform?: readonly number[],
): NormalizedBbox {
  const safeW = pageWidth > 0 ? pageWidth : 612;
  const safeH = pageHeight > 0 ? pageHeight : 792;
  const cornersPdf: Array<[number, number]> = [
    [tx, ty],
    [tx + ux * width, ty + uy * width],
    [tx + vx * height, ty + vy * height],
    [tx + ux * width + vx * height, ty + uy * width + vy * height],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [cx, cy] of cornersPdf) {
    const [dx, dy] = projectPointToDisplay(cx, cy, safeW, safeH, viewportTransform);
    if (dx < minX) minX = dx;
    if (dy < minY) minY = dy;
    if (dx > maxX) maxX = dx;
    if (dy > maxY) maxY = dy;
  }
  return roundBbox([minX / safeW, minY / safeH, maxX / safeW, maxY / safeH]);
}

function deduplicateOverprints(rawChunks: readonly PositionedChunkV2[]): PositionedChunkV2[] {
  const sorted = [...rawChunks].sort((a, b) => b.canonY - a.canonY || a.canonX - b.canonX);
  const chunks: PositionedChunkV2[] = [];
  for (const cand of sorted) {
    const candTrim = cand.str.trim();
    let isOverprint = false;
    for (let k = chunks.length - 1; k >= 0; k--) {
      const prev = chunks[k];
      if (prev.canonY - cand.canonY > 1.5) break;
      if (Math.abs(prev.canonY - cand.canonY) < 1.5 && prev.str.trim() === candTrim) {
        const maxW = Math.max(prev.width, cand.width);
        const xThreshold = maxW > 0 ? Math.min(1.5, Math.max(0.6, maxW * 0.65)) : 1.5;
        if (Math.abs(prev.canonX - cand.canonX) < xThreshold) {
          isOverprint = true;
          break;
        }
      }
    }
    if (!isOverprint) chunks.push(cand);
  }
  return chunks;
}

function reconstructQuadrantLines(chunks: readonly PositionedChunkV2[]): string[] {
  if (chunks.length === 0) return [];
  const rows: Array<{ y: number; fontSize: number; items: PositionedChunkV2[] }> = [];
  for (const chunk of chunks) {
    let targetRow = rows.find(
      (r) => Math.abs(r.y - chunk.canonY) <= Math.max(3, Math.min(r.fontSize, chunk.fontSize) * 0.45),
    );
    if (!targetRow) {
      targetRow = { y: chunk.canonY, fontSize: chunk.fontSize, items: [] };
      rows.push(targetRow);
    }
    targetRow.items.push(chunk);
  }
  rows.sort((a, b) => b.y - a.y);

  const lines: string[] = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.canonX - b.canonX);
    let line = '';
    let prevEnd = 0;
    let prevFont = row.fontSize;
    let prevStr = '';
    for (let idx = 0; idx < row.items.length; idx++) {
      const cur = row.items[idx];
      if (idx === 0) {
        line = cur.str;
      } else {
        const gap = cur.canonX - prevEnd;
        const unit = Math.max(6, Math.min(prevFont, cur.fontSize));
        if (shouldJoinWithoutSpace(prevStr, cur.str, gap, unit)) {
          line += cur.str;
        } else if (gap > unit * 1.4) {
          line += `   ${cur.str}`;
        } else {
          line += ` ${cur.str}`;
        }
      }
      prevEnd = cur.canonX + cur.width;
      prevFont = cur.fontSize;
      prevStr = cur.str;
    }
    const trimmed = line.trim();
    if (trimmed) lines.push(trimmed);
  }
  return lines;
}

export function reconstructPageLayoutAndSpans(
  items: ReadonlyArray<unknown>,
  opts: SpatialLayoutOptions = {},
): SpatialPageResult {
  const pageWidth = opts.pageWidth && opts.pageWidth > 0 ? opts.pageWidth : 612;
  const pageHeight = opts.pageHeight && opts.pageHeight > 0 ? opts.pageHeight : 792;
  const pageRad = (((opts.pageRotate ?? 0) % 360) * Math.PI) / 180;
  const byQuadrant = new Map<number, PositionedChunkV2[]>();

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
      const fontSize = Math.max(6, Math.abs(Number(item.height) || 0), scaleBaseline, scaleAscent, 9);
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

      const chunk: PositionedChunkV2 = {
        str: item.str,
        canonX: tx * ux + ty * uy,
        canonY: tx * vx + ty * vy,
        width,
        fontSize,
        quadrant,
        bbox: computeNormalizedChunkBbox(
          tx,
          ty,
          ux,
          uy,
          vx,
          vy,
          width,
          fontSize,
          pageWidth,
          pageHeight,
          opts.viewportTransform,
        ),
      };
      const list = byQuadrant.get(quadrant);
      if (list) list.push(chunk);
      else byQuadrant.set(quadrant, [chunk]);
    } else {
      const chunk: PositionedChunkV2 = {
        str: item.str,
        canonX: 0,
        canonY: 0,
        width: 0,
        fontSize: 10,
        quadrant: 0,
        bbox: [0, 0, 0, 0],
      };
      const list = byQuadrant.get(0);
      if (list) list.push(chunk);
      else byQuadrant.set(0, [chunk]);
    }
  }

  if (byQuadrant.size === 0) {
    return { text: '', words: [] };
  }

  const orderedQuadrants = Array.from(byQuadrant.entries()).sort(([, listA], [, listB]) => {
    const charsA = listA.reduce((s, it) => s + it.str.trim().length, 0);
    const charsB = listB.reduce((s, it) => s + it.str.trim().length, 0);
    return charsB - charsA;
  });

  const allLines: string[] = [];
  const allWords: OcrWordTokenV2[] = [];
  for (const [, qChunks] of orderedQuadrants) {
    const deduped = deduplicateOverprints(qChunks);
    allLines.push(...reconstructQuadrantLines(deduped));
    for (const ch of deduped) {
      allWords.push({ text: ch.str.trim(), bbox: ch.bbox });
    }
  }
  return { text: allLines.join('\n'), words: allWords };
}

export function evaluatePdfScannedState(pageTexts: readonly string[]): {
  isLikelyScanned: boolean;
  lowTextPages: number[];
} {
  const lowTextPages: number[] = [];
  let totalChars = 0;
  for (let i = 0; i < pageTexts.length; i++) {
    const chars = pageTexts[i].replace(/\s+/g, '').length;
    totalChars += chars;
    if (chars < 40) {
      lowTextPages.push(i + 1);
    }
  }
  const pageCount = pageTexts.length;
  const isLikelyScanned =
    pageCount > 0 &&
    (totalChars < 40 ||
      lowTextPages.length === pageCount ||
      (pageCount >= 2 &&
        lowTextPages.length >= Math.ceil(pageCount * 0.6) &&
        totalChars / pageCount < 80));
  return { isLikelyScanned, lowTextPages };
}
