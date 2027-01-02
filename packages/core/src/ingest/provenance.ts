/**
 * Visual provenance types & normalized [0..1] SourceSpan matching for HealthLedger Vault v2 (`M4`).
 * Never fabricates OCR or parser confidence scores.
 * Enforces SQLite's 16 KiB column cap by keeping compact field spans in SQLite
 * and storing full `OcrDocumentTokensV2` JSON as an encrypted Kind=3 blob.
 */

import { utf8ToBytes } from '../crypto/bytes';

export const HLV2_PARSER_VERSION = 'hlv2-ingest-2.0.0';
export const HLV2_PROVENANCE_MAX_BYTES = 15_360; // Safe margin below SQLite 16,384-byte guard

/** Normalized top-left page box: `[x0, y0, x1, y1]` where each coordinate is in `[0..1]`. */
export type NormalizedBbox = [number, number, number, number];

export interface SourceSpan {
  page: number;
  bbox: NormalizedBbox;
  text: string;
}

export interface OcrWordTokenV2 {
  text: string;
  bbox: NormalizedBbox;
}

export type OcrTokenSourceV2 = 'pdf_text' | 'windows_media_ocr' | 'tesseract_js';

export interface OcrPageTokensV2 {
  page: number;
  width: number;
  height: number;
  source: OcrTokenSourceV2;
  words: OcrWordTokenV2[];
}

export interface OcrDocumentTokensV2 {
  version: 2;
  parserVersion: string;
  ocrEngine: string;
  ocrEngineVersion: string;
  pages: OcrPageTokensV2[];
}

export interface ExpenseProvenanceV2 {
  version: 2;
  parserVersion: string;
  ocrEngine: string;
  ocrEngineVersion: string;
  fieldSpans: Record<string, SourceSpan>;
}

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function roundBbox(bbox: NormalizedBbox): NormalizedBbox {
  const x0 = Math.round(clamp01(bbox[0]) * 10_000) / 10_000;
  const y0 = Math.round(clamp01(bbox[1]) * 10_000) / 10_000;
  const x1 = Math.round(clamp01(Math.max(bbox[0], bbox[2])) * 10_000) / 10_000;
  const y1 = Math.round(clamp01(Math.max(bbox[1], bbox[3])) * 10_000) / 10_000;
  return [x0, y0, x1, y1];
}

export function unionBboxes(boxes: readonly NormalizedBbox[]): NormalizedBbox | null {
  if (boxes.length === 0) return null;
  let x0 = 1;
  let y0 = 1;
  let x1 = 0;
  let y1 = 0;
  for (const b of boxes) {
    if (b[0] < x0) x0 = b[0];
    if (b[1] < y0) y0 = b[1];
    if (b[2] > x1) x1 = b[2];
    if (b[3] > y1) y1 = b[3];
  }
  return roundBbox([x0, y0, x1, y1]);
}

/**
 * Rotates a normalized `[x0, y0, x1, y1]` top-left box clockwise by `0 | 90 | 180 | 270` degrees.
 */
export function rotateNormalizedBbox(bbox: NormalizedBbox, rotationDeg: number): NormalizedBbox {
  const norm = (((Math.round(rotationDeg / 90) * 90) % 360) + 360) % 360;
  const [x0, y0, x1, y1] = bbox;
  if (norm === 90) {
    return roundBbox([1 - y1, x0, 1 - y0, x1]);
  }
  if (norm === 180) {
    return roundBbox([1 - x1, 1 - y1, 1 - x0, 1 - y0]);
  }
  if (norm === 270) {
    return roundBbox([y0, 1 - x1, y1, 1 - x0]);
  }
  return roundBbox(bbox);
}

const MONTH_SHORT = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function buildDateNeedles(isoDate: string): string[] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return [isoDate.trim().toLowerCase()];
  const yyyy = m[1];
  const yy = yyyy.slice(2);
  const mm = m[2];
  const dd = m[3];
  const mNum = Number(mm);
  const dNum = Number(dd);
  const mon = MONTH_SHORT[mNum - 1] ?? '';
  return [
    `${mm}/${dd}/${yyyy}`,
    `${mNum}/${dNum}/${yyyy}`,
    `${mm}/${dd}/${yy}`,
    `${mNum}/${dNum}/${yy}`,
    `${yyyy}-${mm}-${dd}`,
    `${mon} ${dNum}, ${yyyy}`,
    `${mon} ${dd}, ${yyyy}`,
  ];
}

function buildMoneyNeedles(raw: string): string[] {
  const cleaned = raw.replace(/[$,\s]/g, '');
  const val = Number(cleaned);
  if (!Number.isFinite(val)) return [];
  const fixed = Math.abs(val).toFixed(2);
  const [whole, dec] = fixed.split('.');
  const withComma = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return Array.from(
    new Set([`$${withComma}.${dec}`, `${withComma}.${dec}`, `$${fixed}`, fixed]),
  );
}

function normalizeToken(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9./$-]/g, '').trim();
}

function findMoneyOrExactSpan(pages: readonly OcrPageTokensV2[], needles: string[]): SourceSpan | null {
  const lowerNeedles = needles.map((n) => n.toLowerCase()).filter(Boolean);
  if (lowerNeedles.length === 0) return null;

  for (const page of pages) {
    // 1. Direct single-token hit
    for (const w of page.words) {
      const wt = w.text.toLowerCase().replace(/[,;:\s]+$/g, '');
      const wtCompact = wt.replace(/\s+/g, '');
      for (const needle of lowerNeedles) {
        if (wt === needle || wtCompact === needle || wt.includes(needle)) {
          return {
            page: page.page,
            bbox: roundBbox(w.bbox),
            text: w.text.slice(0, 80),
          };
        }
      }
    }
    // 2. Two- or three-token sliding window (e.g. "Oct 21, 2026" or "$ 142.00")
    for (let i = 0; i < page.words.length; i++) {
      for (let len = 2; len <= 3 && i + len <= page.words.length; len++) {
        const slice = page.words.slice(i, i + len);
        const joined = slice.map((w) => w.text.trim()).join(' ').toLowerCase();
        const compact = slice.map((w) => w.text.trim()).join('').toLowerCase();
        for (const needle of lowerNeedles) {
          if (joined.includes(needle) || compact.includes(needle)) {
            const box = unionBboxes(slice.map((w) => w.bbox));
            if (box) {
              return {
                page: page.page,
                bbox: box,
                text: slice.map((w) => w.text.trim()).join(' ').slice(0, 80),
              };
            }
          }
        }
      }
    }
  }
  return null;
}

function findPhraseSpan(pages: readonly OcrPageTokensV2[], rawPhrase: string): SourceSpan | null {
  const tokens = rawPhrase
    .split(/[\s,]+/)
    .map((t) => normalizeToken(t))
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return null;

  let best: { page: number; bbox: NormalizedBbox; score: number; text: string } | null = null;
  for (const page of pages) {
    // Check direct substring match inside a single PDF layout chunk first
    const phraseLower = rawPhrase.trim().toLowerCase();
    for (const w of page.words) {
      if (w.text.toLowerCase().includes(phraseLower)) {
        return {
          page: page.page,
          bbox: roundBbox(w.bbox),
          text: w.text.slice(0, 80),
        };
      }
    }
    // Otherwise cluster consecutive tokens on approximately the same row
    for (let i = 0; i < page.words.length; i++) {
      const startWord = page.words[i];
      const startNorm = normalizeToken(startWord.text);
      if (!startNorm || !tokens.some((t) => startNorm.includes(t) || t.includes(startNorm))) {
        continue;
      }
      const matched: OcrWordTokenV2[] = [startWord];
      const hitSet = new Set<string>();
      for (const t of tokens) {
        if (startNorm.includes(t)) hitSet.add(t);
      }
      for (let j = i + 1; j < Math.min(page.words.length, i + tokens.length + 3); j++) {
        const cand = page.words[j];
        if (Math.abs(cand.bbox[1] - startWord.bbox[1]) > 0.03) break;
        const candNorm = normalizeToken(cand.text);
        if (candNorm && tokens.some((t) => candNorm.includes(t))) {
          matched.push(cand);
          for (const t of tokens) {
            if (candNorm.includes(t)) hitSet.add(t);
          }
        }
      }
      const score = hitSet.size / tokens.length;
      if (score >= 0.5 && (!best || score > best.score)) {
        const box = unionBboxes(matched.map((w) => w.bbox));
        if (box) {
          best = {
            page: page.page,
            bbox: box,
            score,
            text: matched.map((w) => w.text.trim()).join(' ').slice(0, 80),
          };
        }
      }
    }
  }
  return best ? { page: best.page, bbox: best.bbox, text: best.text } : null;
}

/**
 * Matches extracted field values (strings, dates, claim IDs, or integer-cent numbers when keyed with `*Cents`)
 * against page word tokens to produce normalized `[0..1]` `SourceSpan` overlays.
 */
export function matchFieldSourceSpans(
  pages: readonly OcrPageTokensV2[],
  fields: Record<string, string | number | null | undefined>,
): Record<string, SourceSpan> {
  const out: Record<string, SourceSpan> = {};
  if (pages.length === 0) return out;

  for (const [key, val] of Object.entries(fields)) {
    if (val === null || val === undefined || val === '') continue;
    let span: SourceSpan | null = null;
    if (typeof val === 'number') {
      if (key.endsWith('Cents')) {
        span = findMoneyOrExactSpan(pages, buildMoneyNeedles((val / 100).toFixed(2)));
      } else {
        span = findMoneyOrExactSpan(pages, buildMoneyNeedles(String(val)));
      }
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
      span = findMoneyOrExactSpan(pages, buildDateNeedles(val.trim()));
    } else if (/^\$?[\d,]+\.\d{2}$/.test(val.trim())) {
      span = findMoneyOrExactSpan(pages, buildMoneyNeedles(val.trim()));
    } else if (/^[A-Za-z0-9_-]{6,32}$/.test(val.trim())) {
      span = findMoneyOrExactSpan(pages, [val.trim()]);
    } else {
      span = findPhraseSpan(pages, val);
    }
    if (span) {
      out[key] = span;
    }
  }
  return out;
}

export function serializeCompactProvenanceJson(
  prov: ExpenseProvenanceV2,
  maxBytes = HLV2_PROVENANCE_MAX_BYTES,
): string {
  const trimmedSpans: Record<string, SourceSpan> = {};
  for (const [k, v] of Object.entries(prov.fieldSpans)) {
    trimmedSpans[k] = {
      page: v.page,
      bbox: roundBbox(v.bbox),
      text: v.text.slice(0, 64),
    };
  }
  const candidate: ExpenseProvenanceV2 = {
    version: 2,
    parserVersion: prov.parserVersion,
    ocrEngine: prov.ocrEngine,
    ocrEngineVersion: prov.ocrEngineVersion,
    fieldSpans: trimmedSpans,
  };
  let serialized = JSON.stringify(candidate);
  if (utf8ToBytes(serialized).byteLength <= maxBytes) {
    return serialized;
  }
  // Drop lowest-priority field spans until strictly within SQLite column limit
  const keys = Object.keys(trimmedSpans);
  while (keys.length > 0 && utf8ToBytes(serialized).byteLength > maxBytes) {
    const dropKey = keys.pop()!;
    delete trimmedSpans[dropKey];
    serialized = JSON.stringify(candidate);
  }
  return serialized;
}

export function parseExpenseProvenanceJson(raw: string | null | undefined): ExpenseProvenanceV2 | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ExpenseProvenanceV2>;
    if (parsed.version !== 2 || !parsed.fieldSpans || typeof parsed.fieldSpans !== 'object') {
      return null;
    }
    return parsed as ExpenseProvenanceV2;
  } catch {
    return null;
  }
}
