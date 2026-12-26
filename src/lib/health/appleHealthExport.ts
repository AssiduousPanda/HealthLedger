import type { MetricSource } from '@/types/database';

export interface ParsedAppleHealthMetric {
  recorded_date: string; // YYYY-MM-DD
  source: Extract<MetricSource, 'apple_health_vitals' | 'apple_health_workout'>;
  category: 'vitals' | 'workouts';
  metric_name: string;
  metric_value: number;
  unit: string;
  sample_count: number;
}

export interface AppleHealthParseSummary {
  metrics: ParsedAppleHealthMetric[];
  countsByMetric: Record<string, number>;
  dateRange: { min: string; max: string } | null;
  totalRawSamplesMatched: number;
}

interface MetricRule {
  metricName: string;
  defaultUnit: string;
  aggregation: 'avg' | 'sum' | 'last';
  scaleFactor?: number; // e.g. SpO2 is 0.98 in Apple Health -> 98%
}

const HK_TYPE_RULES: Record<string, MetricRule> = {
  HKQuantityTypeIdentifierRestingHeartRate: {
    metricName: 'Resting Heart Rate',
    defaultUnit: 'bpm',
    aggregation: 'avg',
  },
  HKQuantityTypeIdentifierHeartRateVariabilitySDNN: {
    metricName: 'HRV',
    defaultUnit: 'ms',
    aggregation: 'avg',
  },
  HKQuantityTypeIdentifierVO2Max: {
    metricName: 'VO2 Max',
    defaultUnit: 'mL/kg·min',
    aggregation: 'avg',
  },
  HKQuantityTypeIdentifierBodyMass: {
    metricName: 'Weight',
    defaultUnit: 'lb',
    aggregation: 'last',
  },
  HKQuantityTypeIdentifierBloodPressureSystolic: {
    metricName: 'Blood Pressure (Systolic)',
    defaultUnit: 'mmHg',
    aggregation: 'avg',
  },
  HKQuantityTypeIdentifierBloodPressureDiastolic: {
    metricName: 'Blood Pressure (Diastolic)',
    defaultUnit: 'mmHg',
    aggregation: 'avg',
  },
  HKQuantityTypeIdentifierOxygenSaturation: {
    metricName: 'Blood Oxygen (SpO2)',
    defaultUnit: '%',
    aggregation: 'avg',
    scaleFactor: 100,
  },
  HKQuantityTypeIdentifierRespiratoryRate: {
    metricName: 'Respiratory Rate',
    defaultUnit: 'breaths/min',
    aggregation: 'avg',
  },
  HKQuantityTypeIdentifierStepCount: {
    metricName: 'Daily Steps',
    defaultUnit: 'steps',
    aggregation: 'sum',
  },
  HKQuantityTypeIdentifierActiveEnergyBurned: {
    metricName: 'Active Energy',
    defaultUnit: 'kcal',
    aggregation: 'sum',
  },
};

function extractXmlAttr(tag: string, attrName: string): string | null {
  const needle = `${attrName}="`;
  const start = tag.indexOf(needle);
  if (start === -1) return null;
  const valStart = start + needle.length;
  const end = tag.indexOf('"', valStart);
  if (end === -1) return null;
  return tag.slice(valStart, end);
}

function roundValue(val: number, decimals = 1): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

interface MetricBucket {
  date: string;
  source: 'apple_health_vitals' | 'apple_health_workout';
  category: 'vitals' | 'workouts';
  metricName: string;
  unit: string;
  aggregation: 'avg' | 'sum' | 'last';
  sum: number;
  last: number;
  count: number;
}

/**
 * Stateful, chunk-safe streaming parser for Apple Health `export.xml`.
 * Never holds the full multi-hundred-MB XML string in memory.
 */
export class AppleHealthXmlStreamParser {
  private readonly sinceDate: string | null;
  private readonly buckets = new Map<string, MetricBucket>();
  private totalRawSamplesMatched = 0;
  private carry = '';

  constructor(options?: { sinceDate?: string | null }) {
    this.sinceDate = options?.sinceDate?.slice(0, 10) ?? null;
  }

  pushChunk(chunk: string): void {
    const text = this.carry + chunk;
    this.carry = '';

    let pos = 0;
    const len = text.length;

    while (pos < len) {
      const nextRecord = text.indexOf('<Record ', pos);
      const nextWorkout = text.indexOf('<Workout ', pos);

      if (nextRecord === -1 && nextWorkout === -1) {
        // Keep trailing partial tag prefix (up to 16 chars) in case "<Record " splits across chunks
        const tailStart = Math.max(pos, len - 16);
        const lastLt = text.lastIndexOf('<', len - 1);
        if (lastLt >= tailStart) {
          this.carry = text.slice(lastLt);
        }
        return;
      }

      const isRecord =
        nextRecord !== -1 && (nextWorkout === -1 || nextRecord < nextWorkout);
      const tagStart = isRecord ? nextRecord : nextWorkout;
      const tagEnd = text.indexOf('>', tagStart);

      if (tagEnd === -1) {
        // Incomplete tag at end of chunk — carry it over to the next chunk
        this.carry = text.slice(tagStart);
        return;
      }

      pos = tagEnd + 1;
      const tag = text.slice(tagStart, tagEnd + 1);
      if (isRecord) {
        this.processRecordTag(tag);
      } else {
        this.processWorkoutTag(tag);
      }
    }
  }

  private processRecordTag(tag: string): void {
    const type = extractXmlAttr(tag, 'type');
    if (!type) return;
    const rule = HK_TYPE_RULES[type];
    if (!rule) return;

    const startDate = extractXmlAttr(tag, 'startDate');
    const isoDate = startDate ? startDate.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return;
    if (this.sinceDate && isoDate < this.sinceDate) return;

    const rawValStr = extractXmlAttr(tag, 'value');
    if (!rawValStr) return;
    let val = Number(rawValStr);
    if (!Number.isFinite(val)) return;

    // Normalize SpO2 (0.98 -> 98%) if stored as fraction
    if (rule.scaleFactor && val <= 1.5) {
      val = val * rule.scaleFactor;
    }

    const xmlUnit = extractXmlAttr(tag, 'unit');
    const unit =
      type === 'HKQuantityTypeIdentifierBodyMass' && xmlUnit ? xmlUnit : rule.defaultUnit;

    this.totalRawSamplesMatched += 1;
    const key = `${rule.metricName}|${isoDate}`;
    const existing = this.buckets.get(key);
    if (existing) {
      existing.sum += val;
      existing.last = val;
      existing.count += 1;
    } else {
      this.buckets.set(key, {
        date: isoDate,
        source: 'apple_health_vitals',
        category: 'vitals',
        metricName: rule.metricName,
        unit,
        aggregation: rule.aggregation,
        sum: val,
        last: val,
        count: 1,
      });
    }
  }

  private processWorkoutTag(tag: string): void {
    const startDate = extractXmlAttr(tag, 'startDate');
    const isoDate = startDate ? startDate.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return;
    if (this.sinceDate && isoDate < this.sinceDate) return;

    const durStr = extractXmlAttr(tag, 'duration');
    if (!durStr) return;
    const dur = Number(durStr);
    if (!Number.isFinite(dur) || dur <= 0) return;

    this.totalRawSamplesMatched += 1;
    const key = `Workout Minutes|${isoDate}`;
    const existing = this.buckets.get(key);
    if (existing) {
      existing.sum += dur;
      existing.last = dur;
      existing.count += 1;
    } else {
      this.buckets.set(key, {
        date: isoDate,
        source: 'apple_health_workout',
        category: 'workouts',
        metricName: 'Workout Minutes',
        unit: 'min',
        aggregation: 'sum',
        sum: dur,
        last: dur,
        count: 1,
      });
    }
  }

  finish(): AppleHealthParseSummary {
    const metrics: ParsedAppleHealthMetric[] = [];
    const countsByMetric: Record<string, number> = {};
    let minDate: string | null = null;
    let maxDate: string | null = null;

    for (const b of this.buckets.values()) {
      const rawAgg =
        b.aggregation === 'sum'
          ? b.sum
          : b.aggregation === 'last'
            ? b.last
            : b.sum / b.count;
      const decimals = b.unit === 'steps' || b.unit === 'kcal' ? 0 : 1;
      metrics.push({
        recorded_date: b.date,
        source: b.source,
        category: b.category,
        metric_name: b.metricName,
        metric_value: roundValue(rawAgg, decimals),
        unit: b.unit,
        sample_count: b.count,
      });
      countsByMetric[b.metricName] = (countsByMetric[b.metricName] ?? 0) + 1;
      if (!minDate || b.date < minDate) minDate = b.date;
      if (!maxDate || b.date > maxDate) maxDate = b.date;
    }

    metrics.sort(
      (a, b) =>
        b.recorded_date.localeCompare(a.recorded_date) ||
        a.metric_name.localeCompare(b.metric_name),
    );

    return {
      metrics,
      countsByMetric,
      dateRange: minDate && maxDate ? { min: minDate, max: maxDate } : null,
      totalRawSamplesMatched: this.totalRawSamplesMatched,
    };
  }
}

export function parseAppleHealthXmlText(
  xmlText: string,
  options?: { sinceDate?: string | null },
): AppleHealthParseSummary {
  const parser = new AppleHealthXmlStreamParser(options);
  parser.pushChunk(xmlText);
  return parser.finish();
}

interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function readUInt64LE(view: DataView, offset: number): number {
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  return high * 4294967296 + low;
}

/**
 * Reads the ZIP / ZIP64 Central Directory from the tail of a Blob/File without loading
 * the full archive into memory — avoids JSZip's `uncompressed data size mismatch` bug
 * on large Apple Health `export.zip` archives.
 */
async function locateExportXmlInZip(blob: Blob): Promise<ZipEntryMeta> {
  const fileSize = blob.size;
  const tailSize = Math.min(fileSize, 65557);
  const tailStart = fileSize - tailSize;
  const tailBuf = await blob.slice(tailStart, fileSize).arrayBuffer();
  const tailView = new DataView(tailBuf);

  // Locate End of Central Directory (0x06054b50) scanning backwards
  let eocdPos = -1;
  for (let i = tailBuf.byteLength - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new Error('Invalid ZIP archive (End of Central Directory not found).');
  }

  let cdSize = tailView.getUint32(eocdPos + 12, true);
  let cdOffset = tailView.getUint32(eocdPos + 16, true);

  // Handle ZIP64 EOCD Locator (0x07064b50) immediately preceding EOCD
  if (
    (cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
    eocdPos >= 20 &&
    tailView.getUint32(eocdPos - 20, true) === 0x07064b50
  ) {
    const zip64EocdOffset = readUInt64LE(tailView, eocdPos - 12);
    const z64Buf = await blob.slice(zip64EocdOffset, zip64EocdOffset + 56).arrayBuffer();
    const z64View = new DataView(z64Buf);
    if (z64View.getUint32(0, true) !== 0x06064b50) {
      throw new Error('Invalid ZIP64 End of Central Directory header.');
    }
    cdSize = readUInt64LE(z64View, 40);
    cdOffset = readUInt64LE(z64View, 48);
  }

  const cdBuf = await blob.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cdView = new DataView(cdBuf);
  const decoder = new TextDecoder('utf-8');

  let pos = 0;
  let fallbackEntry: ZipEntryMeta | null = null;

  while (pos + 46 <= cdBuf.byteLength) {
    if (cdView.getUint32(pos, true) !== 0x02014b50) break;

    const compressionMethod = cdView.getUint16(pos + 10, true);
    let compressedSize = cdView.getUint32(pos + 20, true);
    let uncompressedSize = cdView.getUint32(pos + 24, true);
    const nameLen = cdView.getUint16(pos + 28, true);
    const extraLen = cdView.getUint16(pos + 30, true);
    const commentLen = cdView.getUint16(pos + 32, true);
    let localHeaderOffset = cdView.getUint32(pos + 42, true);

    const name = decoder.decode(new Uint8Array(cdBuf, pos + 46, nameLen));

    // Parse ZIP64 extra field (header ID 0x0001) if any size/offset is 0xFFFFFFFF
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let extraPos = pos + 46 + nameLen;
      const extraEnd = extraPos + extraLen;
      while (extraPos + 4 <= extraEnd) {
        const headerId = cdView.getUint16(extraPos, true);
        const fieldSize = cdView.getUint16(extraPos + 2, true);
        if (headerId === 0x0001) {
          let cursor = extraPos + 4;
          if (uncompressedSize === 0xffffffff && cursor + 8 <= extraEnd) {
            uncompressedSize = readUInt64LE(cdView, cursor);
            cursor += 8;
          }
          if (compressedSize === 0xffffffff && cursor + 8 <= extraEnd) {
            compressedSize = readUInt64LE(cdView, cursor);
            cursor += 8;
          }
          if (localHeaderOffset === 0xffffffff && cursor + 8 <= extraEnd) {
            localHeaderOffset = readUInt64LE(cdView, cursor);
          }
          break;
        }
        extraPos += 4 + fieldSize;
      }
    }

    pos += 46 + nameLen + extraLen + commentLen;

    const lower = name.toLowerCase();
    if (lower === 'apple_health_export/export.xml') {
      return {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      };
    }
    if (lower.endsWith('export.xml') && !lower.includes('export_cda.xml')) {
      fallbackEntry = {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      };
    }
  }

  if (fallbackEntry) return fallbackEntry;

  throw new Error(
    'Could not find export.xml inside this ZIP archive. Export directly from iPhone Health → Profile → Export All Health Data.',
  );
}

async function parseXmlByteStream(
  byteStream: ReadableStream<Uint8Array>,
  options?: { sinceDate?: string | null },
): Promise<AppleHealthParseSummary> {
  const parser = new AppleHealthXmlStreamParser(options);
  const decoder = new TextDecoder('utf-8');
  const reader = byteStream.getReader();

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        parser.pushChunk(decoder.decode(value, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail) parser.pushChunk(tail);
  } finally {
    reader.releaseLock();
  }

  return parser.finish();
}

/**
 * Streams and parses either an Apple Health `export.zip` (including multi-GB ZIP64
 * archives) or a raw `export.xml` file in constant memory using browser-native
 * `DecompressionStream('deflate-raw')`.
 */
export async function parseAppleHealthExportFile(
  file: File,
  options?: { sinceDate?: string | null },
): Promise<AppleHealthParseSummary> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.xml')) {
    return parseXmlByteStream(file.stream(), options);
  }

  if (lower.endsWith('.zip')) {
    const entry = await locateExportXmlInZip(file);

    // Read local file header (30 bytes) to find exact start of compressed data
    const lhBuf = await file
      .slice(entry.localHeaderOffset, entry.localHeaderOffset + 30)
      .arrayBuffer();
    const lhView = new DataView(lhBuf);
    if (lhView.getUint32(0, true) !== 0x04034b50) {
      throw new Error('Corrupted ZIP local file header for export.xml.');
    }
    const lhNameLen = lhView.getUint16(26, true);
    const lhExtraLen = lhView.getUint16(28, true);
    const dataStart = entry.localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataSlice = file.slice(dataStart, dataStart + entry.compressedSize);

    if (entry.compressionMethod === 0) {
      return parseXmlByteStream(dataSlice.stream(), options);
    }
    if (entry.compressionMethod === 8) {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error(
          'Your browser does not support streaming ZIP decompression. Unzip export.zip first and upload export.xml directly.',
        );
      }
      const decompressed = dataSlice
        .stream()
        .pipeThrough(new DecompressionStream('deflate-raw'));
      return parseXmlByteStream(decompressed, options);
    }

    throw new Error(
      `Unsupported ZIP compression method (${entry.compressionMethod}). Unzip export.zip and upload export.xml directly.`,
    );
  }

  throw new Error('Please upload an Apple Health export.zip or export.xml file.');
}
