import type { ClinicalEncounter, LongitudinalMetric } from '@/types/database';
import {
  computeWeightBmiBands,
  evaluateMetricValue,
  resolveMetricRange,
  type HealthProfilePreferences,
} from './metricRanges';

export interface MetricFeatureSummary {
  metricName: string;
  unit: string;
  readingCount: number;
  latestDate: string;
  latestValue: number;
  windowMean: number;
  windowSd: number;
  windowMin: number;
  windowMax: number;
  recent30dMean: number | null;
  slopePer30Days: number | null;
  inRangePct: number | null;
  statusLabel: string;
  healthyRangeText: string | null;
}

export interface MetricCorrelation {
  metricA: string;
  metricB: string;
  pearsonR: number;
  overlapDays: number;
}

export interface StructuredHealthBrief {
  personalContextText: string;
  metricSummaries: MetricFeatureSummary[];
  correlations: MetricCorrelation[];
  briefMarkdown: string;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function daysBetweenIso(startIso: string, endIso: string): number {
  const a = Date.parse(`${startIso.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${endIso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return (b - a) / 86_400_000;
}

function computeLinearSlopePer30Days(
  sortedAsc: ReadonlyArray<{ date: string; value: number }>,
): number | null {
  if (sortedAsc.length < 4) return null;
  const t0 = sortedAsc[0].date;
  const spanDays = daysBetweenIso(t0, sortedAsc[sortedAsc.length - 1].date);
  if (spanDays < 7) return null;

  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  const n = sortedAsc.length;

  for (const pt of sortedAsc) {
    const x = daysBetweenIso(t0, pt.date);
    const y = pt.value;
    sumX += x;
    sumY += y;
    sumXX += x * x;
    sumXY += x * y;
  }

  const denom = n * sumXX - sumX * sumX;
  if (Math.abs(denom) < 1e-9) return null;
  const slopePerDay = (n * sumXY - sumX * sumY) / denom;
  return round2(slopePerDay * 30);
}

function computePearsonR(xs: readonly number[], ys: readonly number[]): number | null {
  const n = xs.length;
  if (n < 14 || n !== ys.length) return null;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  if (denom < 1e-9) return null;
  return round2(num / denom);
}

export function formatPersonalContextText(
  prefs: HealthProfilePreferences,
  latestWeight?: { value: number; unit: string },
): string {
  const parts: string[] = [];
  if (prefs.birthYear) {
    const age = new Date().getFullYear() - prefs.birthYear;
    if (age > 0 && age < 120) parts.push(`Age: ~${age} years (born ${prefs.birthYear})`);
  }
  if (prefs.biologicalSex) {
    parts.push(`Sex: ${prefs.biologicalSex}`);
  }
  if (prefs.heightInches) {
    const ft = Math.floor(prefs.heightInches / 12);
    const inch = prefs.heightInches % 12;
    parts.push(`Height: ${ft}'${inch}" (${prefs.heightInches} in)`);
    if (latestWeight) {
      const bmi = computeWeightBmiBands(latestWeight.value, latestWeight.unit, prefs.heightInches);
      parts.push(
        `Current BMI: ${bmi.bmi} (${bmi.bmiCategory}; healthy weight band ${bmi.healthyLow}–${bmi.healthyHigh} ${latestWeight.unit})`,
      );
    }
  }
  if (prefs.healthGoals?.trim()) {
    parts.push(`Health goals: ${prefs.healthGoals.trim()}`);
  }
  if (prefs.medicationsNotes?.trim()) {
    parts.push(`Medications / conditions: ${prefs.medicationsNotes.trim()}`);
  }
  return parts.join('\n');
}

export function buildStructuredHealthBrief(
  metrics: ReadonlyArray<LongitudinalMetric>,
  encounters: ReadonlyArray<ClinicalEncounter>,
  prefs: HealthProfilePreferences,
  timeWindowDays: number,
): StructuredHealthBrief {
  const byName = new Map<string, LongitudinalMetric[]>();
  for (const m of metrics) {
    const list = byName.get(m.metric_name);
    if (list) list.push(m);
    else byName.set(m.metric_name, [m]);
  }

  let latestWeight: { value: number; unit: string } | undefined;
  const metricSummaries: MetricFeatureSummary[] = [];

  for (const [metricName, list] of byName.entries()) {
    const sortedAsc = [...list].sort((a, b) =>
      a.recorded_date.localeCompare(b.recorded_date),
    );
    const latest = sortedAsc[sortedAsc.length - 1];
    if (metricName === 'Weight') {
      latestWeight = { value: latest.metric_value, unit: latest.unit };
    }

    const n = sortedAsc.length;
    let sum = 0;
    let min = sortedAsc[0].metric_value;
    let max = sortedAsc[0].metric_value;
    for (const m of sortedAsc) {
      sum += m.metric_value;
      if (m.metric_value < min) min = m.metric_value;
      if (m.metric_value > max) max = m.metric_value;
    }
    const mean = sum / n;
    const variance =
      sortedAsc.reduce((acc, m) => acc + (m.metric_value - mean) ** 2, 0) / n;
    const sd = Math.sqrt(Math.max(0, variance));

    // Recent 30 days anchored to latest reading
    const latestMs = Date.parse(`${latest.recorded_date.slice(0, 10)}T00:00:00Z`);
    const cutoff30 = Number.isNaN(latestMs)
      ? ''
      : new Date(latestMs - 30 * 86_400_000).toISOString().slice(0, 10);
    const recent30 = cutoff30
      ? sortedAsc.filter((m) => m.recorded_date.slice(0, 10) >= cutoff30)
      : [];
    const recent30dMean =
      recent30.length > 0
        ? round1(recent30.reduce((acc, m) => acc + m.metric_value, 0) / recent30.length)
        : null;

    const range = resolveMetricRange(
      metricName,
      latest.unit,
      prefs,
      latest.metric_value,
      latest.ref_low,
      latest.ref_high,
    );
    const hasExplicitRange = range.healthyLow !== null || range.healthyHigh !== null;
    let inRangePct: number | null = null;
    if (hasExplicitRange) {
      let inCnt = 0;
      for (const m of sortedAsc) {
        const okLow = range.healthyLow === null || m.metric_value >= range.healthyLow;
        const okHigh =
          range.polarity === 'higher_better' ||
          range.healthyHigh === null ||
          m.metric_value <= range.healthyHigh;
        if (okLow && okHigh) inCnt += 1;
      }
      inRangePct = Math.round((inCnt / n) * 100);
    }

    const status = evaluateMetricValue(
      latest.metric_value,
      range,
      recent30dMean,
      round1(sd),
    );

    const slopePer30Days = computeLinearSlopePer30Days(
      sortedAsc.map((m) => ({ date: m.recorded_date.slice(0, 10), value: m.metric_value })),
    );

    metricSummaries.push({
      metricName,
      unit: latest.unit,
      readingCount: n,
      latestDate: latest.recorded_date.slice(0, 10),
      latestValue: latest.metric_value,
      windowMean: round1(mean),
      windowSd: round1(sd),
      windowMin: round1(min),
      windowMax: round1(max),
      recent30dMean,
      slopePer30Days,
      inRangePct,
      statusLabel: status.label,
      healthyRangeText: hasExplicitRange
        ? `${range.healthyLow ?? '—'}–${range.healthyHigh ?? '—'} ${latest.unit}`
        : null,
    });
  }

  metricSummaries.sort((a, b) => b.readingCount - a.readingCount);

  // Cross-metric daily Pearson correlations
  const dailyMaps = new Map<string, Map<string, number>>();
  for (const [metricName, list] of byName.entries()) {
    if (list.length < 14) continue;
    const map = new Map<string, number>();
    for (const m of list) {
      map.set(m.recorded_date.slice(0, 10), m.metric_value);
    }
    dailyMaps.set(metricName, map);
  }

  const correlations: MetricCorrelation[] = [];
  const names = Array.from(dailyMaps.keys());
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const aName = names[i];
      const bName = names[j];
      const mapA = dailyMaps.get(aName)!;
      const mapB = dailyMaps.get(bName)!;
      const xs: number[] = [];
      const ys: number[] = [];
      for (const [date, valA] of mapA.entries()) {
        const valB = mapB.get(date);
        if (valB !== undefined) {
          xs.push(valA);
          ys.push(valB);
        }
      }
      const r = computePearsonR(xs, ys);
      if (r !== null && Math.abs(r) >= 0.2) {
        correlations.push({
          metricA: aName,
          metricB: bName,
          pearsonR: r,
          overlapDays: xs.length,
        });
      }
    }
  }
  correlations.sort((a, b) => Math.abs(b.pearsonR) - Math.abs(a.pearsonR));

  const personalContextText = formatPersonalContextText(prefs, latestWeight);

  const lines: string[] = [`Analysis Window: Last ${timeWindowDays} days`];
  if (personalContextText) {
    lines.push('', 'Personal Health Context:', personalContextText);
  }

  lines.push('', 'Computed Metric Statistics:');
  if (metricSummaries.length === 0) {
    lines.push('(No metrics recorded in this window)');
  } else {
    for (const s of metricSummaries) {
      const parts = [
        `- **${s.metricName}** (${s.readingCount} readings): latest ${s.latestValue} ${s.unit} on ${s.latestDate} [${s.statusLabel}]`,
        `window avg ${s.windowMean} ± ${s.windowSd} (min ${s.windowMin}, max ${s.windowMax})`,
      ];
      if (s.recent30dMean !== null) parts.push(`30d avg ${s.recent30dMean}`);
      if (s.slopePer30Days !== null) {
        parts.push(`trend ${s.slopePer30Days > 0 ? '+' : ''}${s.slopePer30Days} ${s.unit}/30d`);
      }
      if (s.healthyRangeText) {
        parts.push(
          `healthy range ${s.healthyRangeText}${s.inRangePct !== null ? ` (${s.inRangePct}% in range)` : ''}`,
        );
      }
      lines.push(parts.join(' | '));
    }
  }

  if (correlations.length > 0) {
    lines.push('', 'Cross-Metric Correlations (Pearson r):');
    for (const c of correlations.slice(0, 8)) {
      const dir = c.pearsonR > 0 ? 'positive' : 'inverse';
      lines.push(
        `- ${c.metricA} ↔ ${c.metricB}: r = ${c.pearsonR} (${dir}, n=${c.overlapDays} shared days)`,
      );
    }
  }

  if (encounters.length > 0) {
    lines.push('', 'Clinical Encounters in Window:');
    for (const e of encounters.slice(0, 30)) {
      lines.push(`- ${e.service_date} | ${e.category} | ${e.service_description}`);
    }
  }

  return {
    personalContextText,
    metricSummaries,
    correlations,
    briefMarkdown: lines.join('\n'),
  };
}
