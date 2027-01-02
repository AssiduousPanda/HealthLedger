/**
 * Pure clinical reference range & 30-day rolling baseline analytics for v2 `longitudinal_metrics` (`M3b`).
 */

export type MetricTimeframe = '1M' | '3M' | '6M' | '1Y' | 'ALL';
export type MetricTone = 'optimal' | 'watch' | 'alert' | 'neutral';

export interface LongitudinalMetricV2 {
  id: string;
  person_id: string;
  recorded_date: string;
  source: string;
  category: string;
  metric_name: string;
  metric_value: number | null;
  unit: string | null;
  ref_low: number | null;
  ref_high: number | null;
}

interface RangeRule {
  polarity: 'higher_better' | 'lower_better' | 'target_band';
  low: number | null;
  high: number | null;
}

const STANDARD_RANGES: Record<string, RangeRule> = {
  'Resting Heart Rate': { polarity: 'lower_better', low: 45, high: 75 },
  HRV: { polarity: 'higher_better', low: null, high: null },
  'VO2 Max': { polarity: 'higher_better', low: 38, high: 60 },
  'Blood Pressure (Systolic)': { polarity: 'lower_better', low: 90, high: 120 },
  'Blood Pressure (Diastolic)': { polarity: 'lower_better', low: 60, high: 80 },
  'Blood Oxygen (SpO2)': { polarity: 'higher_better', low: 95, high: 100 },
  'Respiratory Rate': { polarity: 'target_band', low: 12, high: 20 },
  'Daily Steps': { polarity: 'higher_better', low: 7500, high: 15000 },
  'Active Energy': { polarity: 'higher_better', low: 350, high: 900 },
  'Workout Minutes': { polarity: 'higher_better', low: 22, high: 90 },
};

export interface MetricSnapshotV2 {
  metricName: string;
  unit: string;
  latestValue: number;
  latestDisplay: string;
  latestDate: string;
  readingCount: number;
  tone: MetricTone;
  statusLabel: string;
  sparkline: number[];
  refLow: number | null;
  refHigh: number | null;
}

export function evaluateMetricToneV2(
  metricName: string,
  value: number,
  refLow: number | null,
  refHigh: number | null,
): { tone: MetricTone; label: string } {
  const std = STANDARD_RANGES[metricName];
  const low = refLow ?? std?.low ?? null;
  const high = refHigh ?? std?.high ?? null;
  const polarity = std?.polarity ?? 'target_band';

  if (low === null && high === null) {
    return { tone: 'neutral', label: 'Recorded' };
  }
  const below = low !== null && value < low;
  const above = high !== null && value > high;
  if (!below && !above) return { tone: 'optimal', label: 'In range' };
  if (polarity === 'higher_better' && above) return { tone: 'optimal', label: 'Above target' };
  if (polarity === 'lower_better' && below) return { tone: 'optimal', label: 'Optimal' };
  return { tone: 'watch', label: below ? 'Below range' : 'Above range' };
}

export function computeVitalsSnapshotV2(
  rows: ReadonlyArray<LongitudinalMetricV2>,
): MetricSnapshotV2[] {
  const byName = new Map<string, LongitudinalMetricV2[]>();
  for (const r of rows) {
    if (r.metric_value === null || !Number.isFinite(r.metric_value)) continue;
    const list = byName.get(r.metric_name);
    if (list) list.push(r);
    else byName.set(r.metric_name, [r]);
  }

  const cards: MetricSnapshotV2[] = [];
  for (const [metricName, list] of byName.entries()) {
    const sorted = [...list].sort((a, b) => a.recorded_date.localeCompare(b.recorded_date));
    const latest = sorted[sorted.length - 1];
    const latestVal = Number(latest.metric_value);
    const std = STANDARD_RANGES[metricName];
    const refLow = latest.ref_low ?? std?.low ?? null;
    const refHigh = latest.ref_high ?? std?.high ?? null;
    const evalRes = evaluateMetricToneV2(metricName, latestVal, refLow, refHigh);
    cards.push({
      metricName,
      unit: latest.unit ?? '',
      latestValue: latestVal,
      latestDisplay: String(Math.round(latestVal * 10) / 10),
      latestDate: latest.recorded_date,
      readingCount: sorted.length,
      tone: evalRes.tone,
      statusLabel: evalRes.label,
      sparkline: sorted.slice(-20).map((m) => Number(m.metric_value)),
      refLow,
      refHigh,
    });
  }

  const sysIdx = cards.findIndex((c) => c.metricName === 'Blood Pressure (Systolic)');
  const diaIdx = cards.findIndex((c) => c.metricName === 'Blood Pressure (Diastolic)');
  if (sysIdx !== -1 && diaIdx !== -1) {
    const sys = cards[sysIdx];
    const dia = cards[diaIdx];
    const worse: MetricTone =
      sys.tone === 'alert' || dia.tone === 'alert'
        ? 'alert'
        : sys.tone === 'watch' || dia.tone === 'watch'
          ? 'watch'
          : sys.tone;
    const combined: MetricSnapshotV2 = {
      metricName: 'Blood Pressure',
      unit: 'mmHg',
      latestValue: sys.latestValue,
      latestDisplay: `${sys.latestDisplay} / ${dia.latestDisplay}`,
      latestDate: sys.latestDate >= dia.latestDate ? sys.latestDate : dia.latestDate,
      readingCount: Math.max(sys.readingCount, dia.readingCount),
      tone: worse,
      statusLabel: worse === 'optimal' ? 'In range' : 'Above target',
      sparkline: sys.sparkline,
      refLow: sys.refLow,
      refHigh: sys.refHigh,
    };
    const filtered = cards.filter(
      (c) =>
        c.metricName !== 'Blood Pressure (Systolic)' &&
        c.metricName !== 'Blood Pressure (Diastolic)',
    );
    return [combined, ...filtered];
  }

  return cards.sort((a, b) => a.metricName.localeCompare(b.metricName));
}

export function filterSeriesByTimeframe(
  rows: ReadonlyArray<LongitudinalMetricV2>,
  metricName: string,
  timeframe: MetricTimeframe,
): Array<{ date: string; value: number; rollingMean: number }> {
  const sorted = rows
    .filter((r) => r.metric_name === metricName && r.metric_value !== null)
    .sort((a, b) => a.recorded_date.localeCompare(b.recorded_date));
  if (sorted.length === 0) return [];

  const daysMap: Record<Exclude<MetricTimeframe, 'ALL'>, number> = {
    '1M': 30,
    '3M': 90,
    '6M': 180,
    '1Y': 365,
  };
  const latestMs = Date.parse(sorted[sorted.length - 1].recorded_date);
  const cutoffMs =
    timeframe === 'ALL' ? -Infinity : latestMs - daysMap[timeframe] * 86_400_000;

  const sliced = sorted.filter((r) => Date.parse(r.recorded_date) >= cutoffMs);
  const active = sliced.length > 0 ? sliced : sorted;
  return active.map((r, i) => {
    const start = Math.max(0, i - 6);
    const window = active.slice(start, i + 1);
    const avg =
      window.reduce((acc, w) => acc + Number(w.metric_value ?? 0), 0) / window.length;
    return {
      date: r.recorded_date,
      value: Number(r.metric_value),
      rollingMean: Math.round(avg * 10) / 10,
    };
  });
}
