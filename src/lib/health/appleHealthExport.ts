import JSZip from 'jszip';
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

/**
 * Line-oriented, memory-safe parser for Apple Health `export.xml`.
 * Aggregates raw samples into daily readings (`avg` for vitals, `sum` for steps/calories/workouts)
 * so years of Apple Health history import cleanly into HealthLedger's encrypted vault.
 */
export function parseAppleHealthXmlText(
  xmlText: string,
  options?: { sinceDate?: string | null },
): AppleHealthParseSummary {
  const sinceDate = options?.sinceDate?.slice(0, 10) ?? null;

  interface Bucket {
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

  const buckets = new Map<string, Bucket>();
  let totalRawSamplesMatched = 0;

  let pos = 0;
  const len = xmlText.length;

  while (pos < len) {
    const nextRecord = xmlText.indexOf('<Record ', pos);
    const nextWorkout = xmlText.indexOf('<Workout ', pos);

    if (nextRecord === -1 && nextWorkout === -1) break;

    const isRecord =
      nextRecord !== -1 && (nextWorkout === -1 || nextRecord < nextWorkout);
    const tagStart = isRecord ? nextRecord : nextWorkout;
    const tagEnd = xmlText.indexOf('>', tagStart);
    if (tagEnd === -1) break;
    pos = tagEnd + 1;

    const tag = xmlText.slice(tagStart, tagEnd + 1);

    if (isRecord) {
      const type = extractXmlAttr(tag, 'type');
      if (!type) continue;
      const rule = HK_TYPE_RULES[type];
      if (!rule) continue;

      const startDate = extractXmlAttr(tag, 'startDate');
      const isoDate = startDate ? startDate.slice(0, 10) : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) continue;
      if (sinceDate && isoDate < sinceDate) continue;

      const rawValStr = extractXmlAttr(tag, 'value');
      if (!rawValStr) continue;
      let val = Number(rawValStr);
      if (!Number.isFinite(val)) continue;

      // Normalize SpO2 (0.98 -> 98%) if stored as fraction
      if (rule.scaleFactor && val <= 1.5) {
        val = val * rule.scaleFactor;
      }

      const xmlUnit = extractXmlAttr(tag, 'unit');
      const unit =
        type === 'HKQuantityTypeIdentifierBodyMass' && xmlUnit
          ? xmlUnit
          : rule.defaultUnit;

      totalRawSamplesMatched += 1;
      const key = `${rule.metricName}|${isoDate}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.sum += val;
        existing.last = val;
        existing.count += 1;
      } else {
        buckets.set(key, {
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
    } else {
      // <Workout ... duration="32.5" durationUnit="min" startDate="2026-10-12 07:15:00 -0700" />
      const startDate = extractXmlAttr(tag, 'startDate');
      const isoDate = startDate ? startDate.slice(0, 10) : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) continue;
      if (sinceDate && isoDate < sinceDate) continue;

      const durStr = extractXmlAttr(tag, 'duration');
      if (!durStr) continue;
      const dur = Number(durStr);
      if (!Number.isFinite(dur) || dur <= 0) continue;

      totalRawSamplesMatched += 1;
      const key = `Workout Minutes|${isoDate}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.sum += dur;
        existing.last = dur;
        existing.count += 1;
      } else {
        buckets.set(key, {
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
  }

  const metrics: ParsedAppleHealthMetric[] = [];
  const countsByMetric: Record<string, number> = {};
  let minDate: string | null = null;
  let maxDate: string | null = null;

  for (const b of buckets.values()) {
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
    totalRawSamplesMatched,
  };
}

/**
 * Accepts either an Apple Health `export.zip` archive or raw `export.xml` file,
 * extracts `apple_health_export/export.xml` in browser memory, and returns
 * daily aggregated HealthKit metrics ready for encryption.
 */
export async function parseAppleHealthExportFile(
  file: File,
  options?: { sinceDate?: string | null },
): Promise<AppleHealthParseSummary> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.xml')) {
    const xmlText = await file.text();
    return parseAppleHealthXmlText(xmlText, options);
  }

  if (lower.endsWith('.zip')) {
    const buffer = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(buffer);
    const xmlEntry =
      zip.file('apple_health_export/export.xml') ??
      Object.values(zip.files).find(
        (f) => !f.dir && f.name.toLowerCase().endsWith('export.xml'),
      );
    if (!xmlEntry) {
      throw new Error(
        'Could not find export.xml inside this ZIP archive. Export directly from iPhone Health → Profile → Export All Health Data.',
      );
    }
    const xmlText = await xmlEntry.async('string');
    return parseAppleHealthXmlText(xmlText, options);
  }

  throw new Error('Please upload an Apple Health export.zip or export.xml file.');
}
