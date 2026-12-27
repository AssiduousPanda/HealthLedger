import type { LongitudinalMetric } from '@/types/database';
import {
  evaluateMetricValue,
  resolveMetricRange,
  type ClinicalMetricRange,
  type HealthProfilePreferences,
  type MetricStatusEvaluation,
} from './metricRanges';

export type MetricTimeframe = '1M' | '3M' | '6M' | '1Y' | 'ALL';

export interface AnalyzedChartPoint {
  date: string;
  label: string;
  value: number;
  min: number;
  max: number;
  rollingMean: number;
  baselineBand: [number, number];
  sampleCount: number;
  isAggregated: boolean;
  isOutOfRange: boolean;
}

export interface MetricSeriesAnalysis {
  metricName: string;
  unit: string;
  timeframe: MetricTimeframe;
  granularity: 'daily' | 'weekly' | 'monthly';
  points: AnalyzedChartPoint[];
  totalReadingsAllTime: number;
  readingsInTimeframe: number;
  latestValue: number;
  latestDate: string;
  baselineMean30d: number | null;
  baselineSd30d: number | null;
  deltaVsBaseline: number | null;
  deltaPctVsBaseline: number | null;
  zScore: number | null;
  periodMin: number;
  periodMax: number;
  periodAvg: number;
  inRangePct: number | null;
  range: ClinicalMetricRange;
  status: MetricStatusEvaluation;
}

export interface MetricSnapshotCard {
  metricName: string;
  category: string;
  unit: string;
  latestValue: number;
  latestDisplay?: string;
  latestDate: string;
  readingCount: number;
  baselineMean30d: number | null;
  deltaVsBaseline: number | null;
  deltaPctVsBaseline: number | null;
  zScore: number | null;
  status: MetricStatusEvaluation;
  range: ClinicalMetricRange;
  sparkline: number[];
}

export interface VitalsCorrelatedSummary {
  cards: MetricSnapshotCard[];
  outlierCards: MetricSnapshotCard[];
  hasCorrelatedShift: boolean;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function subtractDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function getWeekStartIso(isoDate: string): string {
  const d = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  const day = d.getUTCDay();
  const diff = (day + 6) % 7; // Monday start
  d.setUTCDate(d.getUTCDate() - diff);
  return d.toISOString().slice(0, 10);
}

function formatShortDateLabel(isoDate: string, granularity: 'daily' | 'weekly' | 'monthly'): string {
  const d = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  if (granularity === 'monthly') {
    return d.toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });
  }
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

interface DailyEnriched {
  date: string;
  value: number;
  rollingMean: number;
  baselineLow: number;
  baselineHigh: number;
  refLow: number | null;
  refHigh: number | null;
}

function computeRollingDailySeries(
  sortedAsc: ReadonlyArray<LongitudinalMetric>,
): DailyEnriched[] {
  const n = sortedAsc.length;
  const out: DailyEnriched[] = new Array(n);

  // Two-pointer 30-day calendar window for O(n) rolling mean & SD
  let left = 0;
  let sum = 0;
  let sumSq = 0;

  for (let i = 0; i < n; i++) {
    const cur = sortedAsc[i];
    const curDate = cur.recorded_date.slice(0, 10);
    const cutoff = subtractDaysIso(curDate, 30);

    sum += cur.metric_value;
    sumSq += cur.metric_value * cur.metric_value;

    while (left < i && sortedAsc[left].recorded_date.slice(0, 10) < cutoff) {
      const oldVal = sortedAsc[left].metric_value;
      sum -= oldVal;
      sumSq -= oldVal * oldVal;
      left += 1;
    }

    const count = i - left + 1;
    const mean = sum / count;
    const variance = Math.max(0, sumSq / count - mean * mean);
    const sd = Math.sqrt(variance);

    out[i] = {
      date: curDate,
      value: cur.metric_value,
      rollingMean: round1(mean),
      baselineLow: round1(mean - sd),
      baselineHigh: round1(mean + sd),
      refLow: cur.ref_low ?? null,
      refHigh: cur.ref_high ?? null,
    };
  }

  return out;
}

export function computeMetricSeriesAnalysis(
  metricsForName: ReadonlyArray<LongitudinalMetric>,
  timeframe: MetricTimeframe,
  prefs: HealthProfilePreferences,
): MetricSeriesAnalysis | null {
  if (metricsForName.length === 0) return null;

  const sortedAsc = [...metricsForName].sort((a, b) =>
    a.recorded_date.localeCompare(b.recorded_date),
  );
  const latest = sortedAsc[sortedAsc.length - 1];
  const latestDate = latest.recorded_date.slice(0, 10);
  const unit = latest.unit;

  const enrichedAll = computeRollingDailySeries(sortedAsc);

  // Latest 30-day personal baseline (from the last 30 calendar days of data)
  const baselineCutoff = subtractDaysIso(latestDate, 30);
  const baselineSlice = enrichedAll.filter((d) => d.date >= baselineCutoff);
  let baselineMean30d: number | null = null;
  let baselineSd30d: number | null = null;

  if (baselineSlice.length >= 3) {
    const bSum = baselineSlice.reduce((acc, d) => acc + d.value, 0);
    const bMean = bSum / baselineSlice.length;
    const bVar =
      baselineSlice.reduce((acc, d) => acc + (d.value - bMean) ** 2, 0) /
      baselineSlice.length;
    baselineMean30d = round1(bMean);
    baselineSd30d = round1(Math.sqrt(Math.max(0, bVar)));
  }

  const timeframeDays: Record<Exclude<MetricTimeframe, 'ALL'>, number> = {
    '1M': 30,
    '3M': 90,
    '6M': 180,
    '1Y': 365,
  };

  const filtered =
    timeframe === 'ALL'
      ? enrichedAll
      : enrichedAll.filter(
          (d) => d.date >= subtractDaysIso(latestDate, timeframeDays[timeframe]),
        );

  const activeSlice = filtered.length > 0 ? filtered : enrichedAll.slice(-30);
  const range = resolveMetricRange(
    latest.metric_name,
    unit,
    prefs,
    latest.metric_value,
    latest.ref_low,
    latest.ref_high,
  );

  // Adaptive downsampling for visual clarity & performance
  let granularity: 'daily' | 'weekly' | 'monthly' = 'daily';
  if (activeSlice.length > 420) granularity = 'monthly';
  else if (activeSlice.length > 120) granularity = 'weekly';

  const isOut = (v: number) => {
    const evalRes = evaluateMetricValue(v, range, baselineMean30d, baselineSd30d);
    return evalRes.tone === 'alert' || evalRes.tone === 'watch';
  };

  let points: AnalyzedChartPoint[];
  if (granularity === 'daily') {
    points = activeSlice.map((d) => ({
      date: d.date,
      label: formatShortDateLabel(d.date, 'daily'),
      value: round1(d.value),
      min: round1(d.value),
      max: round1(d.value),
      rollingMean: d.rollingMean,
      baselineBand: [d.baselineLow, d.baselineHigh],
      sampleCount: 1,
      isAggregated: false,
      isOutOfRange: isOut(d.value),
    }));
  } else {
    const buckets = new Map<
      string,
      {
        key: string;
        sumVal: number;
        minVal: number;
        maxVal: number;
        sumMean: number;
        sumLow: number;
        sumHigh: number;
        count: number;
      }
    >();

    for (const d of activeSlice) {
      const key =
        granularity === 'monthly' ? `${d.date.slice(0, 7)}-01` : getWeekStartIso(d.date);
      const existing = buckets.get(key);
      if (existing) {
        existing.sumVal += d.value;
        if (d.value < existing.minVal) existing.minVal = d.value;
        if (d.value > existing.maxVal) existing.maxVal = d.value;
        existing.sumMean += d.rollingMean;
        existing.sumLow += d.baselineLow;
        existing.sumHigh += d.baselineHigh;
        existing.count += 1;
      } else {
        buckets.set(key, {
          key,
          sumVal: d.value,
          minVal: d.value,
          maxVal: d.value,
          sumMean: d.rollingMean,
          sumLow: d.baselineLow,
          sumHigh: d.baselineHigh,
          count: 1,
        });
      }
    }

    points = Array.from(buckets.values()).map((b) => {
      const avg = round1(b.sumVal / b.count);
      return {
        date: b.key,
        label: formatShortDateLabel(b.key, granularity),
        value: avg,
        min: round1(b.minVal),
        max: round1(b.maxVal),
        rollingMean: round1(b.sumMean / b.count),
        baselineBand: [round1(b.sumLow / b.count), round1(b.sumHigh / b.count)],
        sampleCount: b.count,
        isAggregated: true,
        isOutOfRange: isOut(avg),
      };
    });
  }

  let periodMin = activeSlice[0].value;
  let periodMax = activeSlice[0].value;
  let periodSum = 0;
  let inRangeCount = 0;
  const hasExplicitRange = range.healthyLow !== null || range.healthyHigh !== null;

  for (const d of activeSlice) {
    if (d.value < periodMin) periodMin = d.value;
    if (d.value > periodMax) periodMax = d.value;
    periodSum += d.value;
    if (hasExplicitRange) {
      const okLow = range.healthyLow === null || d.value >= range.healthyLow;
      const okHigh =
        range.polarity === 'higher_better' ||
        range.healthyHigh === null ||
        d.value <= range.healthyHigh;
      if (okLow && okHigh) inRangeCount += 1;
    }
  }

  const deltaVsBaseline =
    baselineMean30d !== null ? round1(latest.metric_value - baselineMean30d) : null;
  const deltaPctVsBaseline =
    baselineMean30d !== null && baselineMean30d !== 0
      ? round1(((latest.metric_value - baselineMean30d) / baselineMean30d) * 100)
      : null;
  const zScore =
    baselineMean30d !== null && baselineSd30d !== null && baselineSd30d > 0
      ? round1((latest.metric_value - baselineMean30d) / baselineSd30d)
      : null;

  const status = evaluateMetricValue(
    latest.metric_value,
    range,
    baselineMean30d,
    baselineSd30d,
  );

  return {
    metricName: latest.metric_name,
    unit,
    timeframe,
    granularity,
    points,
    totalReadingsAllTime: sortedAsc.length,
    readingsInTimeframe: activeSlice.length,
    latestValue: latest.metric_value,
    latestDate,
    baselineMean30d,
    baselineSd30d,
    deltaVsBaseline,
    deltaPctVsBaseline,
    zScore,
    periodMin: round1(periodMin),
    periodMax: round1(periodMax),
    periodAvg: round1(periodSum / activeSlice.length),
    inRangePct: hasExplicitRange
      ? Math.round((inRangeCount / activeSlice.length) * 100)
      : null,
    range,
    status,
  };
}

export function computeVitalsSnapshot(
  allMetrics: ReadonlyArray<LongitudinalMetric>,
  prefs: HealthProfilePreferences,
): VitalsCorrelatedSummary {
  const byName = new Map<string, LongitudinalMetric[]>();
  for (const m of allMetrics) {
    const list = byName.get(m.metric_name);
    if (list) list.push(m);
    else byName.set(m.metric_name, [m]);
  }

  const cards: MetricSnapshotCard[] = [];
  for (const [metricName, list] of byName.entries()) {
    // Only analyze the most recent 65 readings for the 1M snapshot + 30d baseline
    // so 5,000+ day histories render snapshot cards in <1ms.
    const recentSlice = list.length > 65 ? list.slice(0, 65) : list;
    const analysis = computeMetricSeriesAnalysis(recentSlice, '1M', prefs);
    if (!analysis) continue;
    const latestRow = recentSlice.reduce((a, b) =>
      a.recorded_date >= b.recorded_date ? a : b,
    );
    cards.push({
      metricName,
      category: latestRow.category,
      unit: analysis.unit,
      latestValue: analysis.latestValue,
      latestDate: analysis.latestDate,
      readingCount: list.length,
      baselineMean30d: analysis.baselineMean30d,
      deltaVsBaseline: analysis.deltaVsBaseline,
      deltaPctVsBaseline: analysis.deltaPctVsBaseline,
      zScore: analysis.zScore,
      status: analysis.status,
      range: analysis.range,
      sparkline: analysis.points.slice(-20).map((p) => p.value),
    });
  }

  const preferredOrder = [
    'Weight',
    'Blood Pressure',
    'Resting Heart Rate',
    'HRV',
    'VO2 Max',
    'Blood Oxygen (SpO2)',
    'Daily Steps',
    'Active Energy',
    'Workout Minutes',
    'Respiratory Rate',
  ];

  // Combine Blood Pressure (Systolic) + Blood Pressure (Diastolic) into a single Blood Pressure card
  const sysIdx = cards.findIndex((c) => c.metricName === 'Blood Pressure (Systolic)');
  const diaIdx = cards.findIndex((c) => c.metricName === 'Blood Pressure (Diastolic)');
  if (sysIdx !== -1 && diaIdx !== -1) {
    const sys = cards[sysIdx];
    const dia = cards[diaIdx];
    const worseTone =
      sys.status.tone === 'alert' || dia.status.tone === 'alert'
        ? 'alert'
        : sys.status.tone === 'watch' || dia.status.tone === 'watch'
          ? 'watch'
          : sys.status.tone;
    const combinedLabel =
      worseTone === 'optimal'
        ? 'Normal (<120/80)'
        : worseTone === 'alert'
          ? 'Elevated / High'
          : 'Above 120/80';
    const combinedCard: MetricSnapshotCard = {
      metricName: 'Blood Pressure',
      category: sys.category,
      unit: 'mmHg',
      latestValue: sys.latestValue,
      latestDisplay: `${sys.latestValue} / ${dia.latestValue}`,
      latestDate: sys.latestDate >= dia.latestDate ? sys.latestDate : dia.latestDate,
      readingCount: Math.max(sys.readingCount, dia.readingCount),
      baselineMean30d: sys.baselineMean30d,
      deltaVsBaseline: sys.deltaVsBaseline,
      deltaPctVsBaseline: sys.deltaPctVsBaseline,
      zScore: sys.zScore,
      status: { tone: worseTone, label: combinedLabel },
      range: sys.range,
      sparkline: sys.sparkline,
    };
    // Remove individual systolic/diastolic cards and insert combined card
    const filtered = cards.filter(
      (c) =>
        c.metricName !== 'Blood Pressure (Systolic)' &&
        c.metricName !== 'Blood Pressure (Diastolic)',
    );
    cards.length = 0;
    cards.push(combinedCard, ...filtered);
  }

  cards.sort((a, b) => {
    const ia = preferredOrder.indexOf(a.metricName);
    const ib = preferredOrder.indexOf(b.metricName);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return b.readingCount - a.readingCount || a.metricName.localeCompare(b.metricName);
  });

  const outlierCards = cards.filter(
    (c) =>
      c.status.tone === 'alert' ||
      (c.zScore !== null && Math.abs(c.zScore) >= 1.5),
  );

  return {
    cards,
    outlierCards,
    hasCorrelatedShift: outlierCards.length >= 2,
  };
}
