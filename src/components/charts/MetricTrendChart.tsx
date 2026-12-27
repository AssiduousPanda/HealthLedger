'use client';

import React, { useMemo, useState } from 'react';
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { SlidersHorizontal } from 'lucide-react';
import {
  computeMetricSeriesAnalysis,
  type AnalyzedChartPoint,
  type MetricTimeframe,
} from '@/lib/health/metricAnalytics';
import {
  computeWeightBmiBands,
  type HealthProfilePreferences,
} from '@/lib/health/metricRanges';
import type { LongitudinalMetric } from '@/types/database';

const TIMEFRAMES: ReadonlyArray<{ id: MetricTimeframe; label: string }> = [
  { id: '1M', label: '1M' },
  { id: '3M', label: '3M' },
  { id: '6M', label: '6M' },
  { id: '1Y', label: '1Y' },
  { id: 'ALL', label: 'All' },
];

function StatusDot({ tone }: { tone: 'optimal' | 'watch' | 'alert' | 'neutral' }) {
  const color =
    tone === 'optimal'
      ? '#10b981'
      : tone === 'watch'
        ? '#f59e0b'
        : tone === 'alert'
          ? '#ef4444'
          : '#64748b';
  return (
    <span
      className="inline-block h-2 w-2 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
      aria-hidden="true"
    />
  );
}

function CustomMetricTooltip({
  active,
  payload,
  unit,
  healthyLow,
  healthyHigh,
  isBloodPressure,
}: {
  active?: boolean;
  payload?: ReadonlyArray<{
    payload?: AnalyzedChartPoint & { secondaryValue?: number | null };
  }>;
  unit: string;
  healthyLow: number | null;
  healthyHigh: number | null;
  isBloodPressure?: boolean;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const pt = payload[0]?.payload;
  if (!pt) return null;

  return (
    <div
      className="rounded-lg border px-3.5 py-2.5 text-xs shadow-lg"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-hairline)',
        color: 'var(--text-ink)',
      }}
    >
      <div className="font-semibold tabular-nums">
        {pt.date}
        {pt.isAggregated ? ` (${pt.sampleCount}d avg)` : ''}
      </div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-base font-bold tabular-nums" style={{ color: 'var(--accent-primary)' }}>
          {isBloodPressure && pt.secondaryValue !== null && pt.secondaryValue !== undefined
            ? `${pt.value} / ${pt.secondaryValue} ${unit}`
            : `${pt.value} ${unit}`}
        </span>
        {!isBloodPressure && pt.isAggregated && (
          <span className="tabular-nums" style={{ color: 'var(--text-muted)' }}>
            ({pt.min}–{pt.max})
          </span>
        )}
      </div>
      <div className="mt-1 space-y-0.5 tabular-nums" style={{ color: 'var(--text-muted)' }}>
        {isBloodPressure ? (
          <>
            <div>
              Systolic 30d avg: <span className="font-medium">{pt.rollingMean} {unit}</span>
            </div>
            <div>
              Normal target: <span className="font-medium">&lt;120 / &lt;80 {unit}</span>
            </div>
          </>
        ) : (
          <>
            <div>
              30d avg: <span className="font-medium">{pt.rollingMean} {unit}</span>
            </div>
            <div>
              Typical band:{' '}
              <span className="font-medium">
                {pt.baselineBand[0]}–{pt.baselineBand[1]} {unit}
              </span>
            </div>
            {(healthyLow !== null || healthyHigh !== null) && (
              <div>
                Healthy range:{' '}
                <span className="font-medium">
                  {healthyLow ?? '—'}–{healthyHigh ?? '—'} {unit}
                </span>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function MetricTrendChart({
  title,
  metrics,
  secondaryMetrics,
  prefs,
  onSavePrefs,
}: {
  title: string;
  metrics: ReadonlyArray<LongitudinalMetric>;
  secondaryMetrics?: ReadonlyArray<LongitudinalMetric>;
  prefs: HealthProfilePreferences;
  onSavePrefs: (next: HealthProfilePreferences) => void;
}) {
  const [timeframe, setTimeframe] = useState<MetricTimeframe>('3M');
  const [showBaseline, setShowBaseline] = useState(true);
  const [showHealthyBand, setShowHealthyBand] = useState(true);
  const [rangeEditorOpen, setRangeEditorOpen] = useState(false);

  const analysis = useMemo(
    () => computeMetricSeriesAnalysis(metrics, timeframe, prefs),
    [metrics, prefs, timeframe],
  );

  const secondaryAnalysis = useMemo(
    () =>
      secondaryMetrics && secondaryMetrics.length > 0
        ? computeMetricSeriesAnalysis(secondaryMetrics, timeframe, prefs)
        : null,
    [prefs, secondaryMetrics, timeframe],
  );

  const isBloodPressure = title === 'Blood Pressure' && secondaryAnalysis !== null;

  const mergedPoints = useMemo(() => {
    if (!analysis) return [];
    if (!secondaryAnalysis) return analysis.points;
    const secByDate = new Map<string, number>();
    for (const sp of secondaryAnalysis.points) {
      secByDate.set(sp.date, sp.value);
    }
    return analysis.points.map((pt) => ({
      ...pt,
      secondaryValue: secByDate.get(pt.date) ?? null,
    }));
  }, [analysis, secondaryAnalysis]);

  // Local draft state for height / custom range editor
  const [feetDraft, setFeetDraft] = useState(() =>
    prefs.heightInches ? String(Math.floor(prefs.heightInches / 12)) : '5',
  );
  const [inchesDraft, setInchesDraft] = useState(() =>
    prefs.heightInches ? String(prefs.heightInches % 12) : '10',
  );
  const [customLowDraft, setCustomLowDraft] = useState(() => {
    const c = prefs.customRanges[title];
    return c?.low !== null && c?.low !== undefined ? String(c.low) : '';
  });
  const [customHighDraft, setCustomHighDraft] = useState(() => {
    const c = prefs.customRanges[title];
    return c?.high !== null && c?.high !== undefined ? String(c.high) : '';
  });

  if (!analysis) {
    return (
      <div
        className="rounded-xl border p-6 text-sm"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-hairline)',
          color: 'var(--text-muted)',
        }}
      >
        No data points recorded for {title}. Import an Apple Health export or log a reading below to begin tracking.
      </div>
    );
  }

  const isWeight = analysis.metricName === 'Weight';
  const bmiInfo =
    isWeight && prefs.heightInches
      ? computeWeightBmiBands(analysis.latestValue, analysis.unit, prefs.heightInches)
      : null;

  const { range } = analysis;
  const points = mergedPoints;
  const hasHealthyBand = range.healthyLow !== null || range.healthyHigh !== null;

  // Compute tight, readable Y-axis domain incorporating data + baseline + healthy band
  let yMin = points[0].value;
  let yMax = points[0].value;
  for (const p of points) {
    if (p.value < yMin) yMin = p.value;
    if (p.value > yMax) yMax = p.value;
    const secVal = (p as { secondaryValue?: number | null }).secondaryValue;
    if (typeof secVal === 'number') {
      if (secVal < yMin) yMin = secVal;
      if (secVal > yMax) yMax = secVal;
    }
    if (!isBloodPressure && showBaseline) {
      if (p.baselineBand[0] < yMin) yMin = p.baselineBand[0];
      if (p.baselineBand[1] > yMax) yMax = p.baselineBand[1];
    }
  }
  if (showHealthyBand && hasHealthyBand) {
    if (range.healthyLow !== null && range.healthyLow >= yMin * 0.65) {
      yMin = Math.min(yMin, range.healthyLow);
    }
    if (range.healthyHigh !== null && range.healthyHigh <= yMax * 1.35) {
      yMax = Math.max(yMax, range.healthyHigh);
    }
  }
  const ySpan = yMax - yMin || 1;
  const domainMin = Math.floor((yMin - ySpan * 0.12) * 10) / 10;
  const domainMax = Math.ceil((yMax + ySpan * 0.12) * 10) / 10;

  function handleApplyRangeSettings(e: React.FormEvent) {
    e.preventDefault();
    const nextPrefs: HealthProfilePreferences = {
      heightInches: prefs.heightInches,
      customRanges: { ...prefs.customRanges },
    };

    if (isWeight) {
      const ft = Number(feetDraft);
      const inch = Number(inchesDraft);
      if (Number.isFinite(ft) && Number.isFinite(inch) && ft >= 3 && ft <= 7) {
        nextPrefs.heightInches = Math.round(ft * 12 + inch);
      }
    }

    const lowNum = customLowDraft.trim() === '' ? null : Number(customLowDraft);
    const highNum = customHighDraft.trim() === '' ? null : Number(customHighDraft);
    if (lowNum !== null || highNum !== null) {
      nextPrefs.customRanges[analysis!.metricName] = {
        low: lowNum !== null && Number.isFinite(lowNum) ? lowNum : null,
        high: highNum !== null && Number.isFinite(highNum) ? highNum : null,
      };
    } else {
      delete nextPrefs.customRanges[analysis!.metricName];
    }

    onSavePrefs(nextPrefs);
    setRangeEditorOpen(false);
  }

  return (
    <div
      className="rounded-xl border p-6 space-y-5"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      {/* Top Header: Metric Value, Status, and Timeframe Controls */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="text-lg font-semibold" style={{ color: 'var(--text-ink)' }}>
              {isBloodPressure ? 'Blood Pressure' : analysis.metricName}
            </h3>
            <span
              className="inline-flex items-center gap-1.5 text-xs font-medium"
              style={{ color: 'var(--text-muted)' }}
            >
              <StatusDot tone={analysis.status.tone} />
              {analysis.status.label}
              {bmiInfo ? ` · BMI ${bmiInfo.bmi} (${bmiInfo.bmiCategory})` : ''}
            </span>
          </div>

          <div className="flex flex-wrap items-baseline gap-3">
            <span
              className="text-3xl font-bold tracking-tight tabular-nums"
              style={{ color: 'var(--text-ink)' }}
            >
              {isBloodPressure && secondaryAnalysis
                ? `${analysis.latestValue} / ${secondaryAnalysis.latestValue}`
                : analysis.latestValue}{' '}
              <span className="text-base font-medium" style={{ color: 'var(--text-muted)' }}>
                {analysis.unit}
              </span>
            </span>

            {analysis.deltaVsBaseline !== null && (
              <span className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {analysis.deltaVsBaseline > 0 ? '+' : ''}
                {analysis.deltaVsBaseline} {analysis.unit} (
                {analysis.deltaPctVsBaseline !== null && analysis.deltaPctVsBaseline > 0 ? '+' : ''}
                {analysis.deltaPctVsBaseline}%) vs 30d avg
              </span>
            )}
          </div>

          <p className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
            Latest {analysis.latestDate} · {analysis.readingsInTimeframe.toLocaleString()} readings in view (
            {analysis.granularity}) · {range.sourceLabel}
          </p>
        </div>

        {/* Connected Segmented Timeframe + Layer Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex rounded-lg border p-0.5 text-xs font-medium"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              borderColor: 'var(--border-hairline)',
            }}
            role="group"
            aria-label="Chart timeframe"
          >
            {TIMEFRAMES.map((tf) => {
              const active = timeframe === tf.id;
              return (
                <button
                  key={tf.id}
                  type="button"
                  onClick={() => setTimeframe(tf.id)}
                  className="rounded-md px-2.5 py-1 transition-colors duration-150"
                  style={
                    active
                      ? {
                          backgroundColor: 'var(--bg-surface)',
                          color: 'var(--text-ink)',
                        }
                      : { color: 'var(--text-muted)' }
                  }
                >
                  {tf.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => setRangeEditorOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors duration-150"
            style={{
              borderColor: 'var(--border-hairline)',
              backgroundColor: rangeEditorOpen ? 'var(--bg-subtle)' : 'var(--bg-surface)',
              color: 'var(--text-ink)',
            }}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            {isWeight && !prefs.heightInches ? 'Set height / healthy range' : 'Target range'}
          </button>
        </div>
      </div>

      {/* Inline Height / Healthy Range Editor */}
      {rangeEditorOpen && (
        <form
          onSubmit={handleApplyRangeSettings}
          className="flex flex-wrap items-end gap-4 rounded-lg border p-4 text-xs"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            borderColor: 'var(--border-hairline)',
            color: 'var(--text-ink)',
          }}
        >
          {isWeight && (
            <div className="flex items-end gap-2">
              <div>
                <label className="block font-medium">Height (ft)</label>
                <input
                  type="number"
                  min={3}
                  max={7}
                  value={feetDraft}
                  onChange={(e) => setFeetDraft(e.target.value)}
                  className="mt-1 w-16 rounded-md border px-2.5 py-1.5 tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                  }}
                />
              </div>
              <div>
                <label className="block font-medium">in</label>
                <input
                  type="number"
                  min={0}
                  max={11}
                  value={inchesDraft}
                  onChange={(e) => setInchesDraft(e.target.value)}
                  className="mt-1 w-16 rounded-md border px-2.5 py-1.5 tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-hairline)',
                  }}
                />
              </div>
            </div>
          )}

          <div>
            <label className="block font-medium">
              Custom min ({analysis.unit}, opt.)
            </label>
            <input
              type="number"
              step="any"
              placeholder={range.healthyLow !== null ? String(range.healthyLow) : 'Auto'}
              value={customLowDraft}
              onChange={(e) => setCustomLowDraft(e.target.value)}
              className="mt-1 w-28 rounded-md border px-2.5 py-1.5 tabular-nums"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-hairline)',
              }}
            />
          </div>

          <div>
            <label className="block font-medium">
              Custom max ({analysis.unit}, opt.)
            </label>
            <input
              type="number"
              step="any"
              placeholder={range.healthyHigh !== null ? String(range.healthyHigh) : 'Auto'}
              value={customHighDraft}
              onChange={(e) => setCustomHighDraft(e.target.value)}
              className="mt-1 w-28 rounded-md border px-2.5 py-1.5 tabular-nums"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border-hairline)',
              }}
            />
          </div>

          <button
            type="submit"
            className="rounded-md px-3 py-1.5 font-medium transition-colors duration-150"
            style={{
              backgroundColor: 'var(--accent-primary)',
              color: 'var(--accent-ink)',
            }}
          >
            Apply range
          </button>
        </form>
      )}

      {/* Recharts Interactive ComposedChart */}
      <div className="h-72 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={points} margin={{ top: 10, right: 16, bottom: 4, left: 0 }}>
            <CartesianGrid
              stroke="var(--border-hairline)"
              strokeDasharray="3 3"
              vertical={false}
            />
            <XAxis
              dataKey="label"
              tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
              tickLine={false}
              axisLine={{ stroke: 'var(--border-hairline)' }}
              minTickGap={28}
            />
            <YAxis
              domain={[domainMin, domainMax]}
              tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
              tickLine={false}
              axisLine={false}
              width={48}
            />
            <Tooltip
              content={
                <CustomMetricTooltip
                  unit={analysis.unit}
                  healthyLow={range.healthyLow}
                  healthyHigh={range.healthyHigh}
                  isBloodPressure={isBloodPressure}
                />
              }
            />

            {/* Healthy / Clinical Range Band */}
            {showHealthyBand && hasHealthyBand && (
              <ReferenceArea
                y1={range.healthyLow ?? domainMin}
                y2={range.healthyHigh ?? domainMax}
                fill="#10b981"
                fillOpacity={0.11}
                ifOverflow="extendDomain"
              />
            )}

            {/* Diastolic normal upper bound (80 mmHg) when viewing combined Blood Pressure */}
            {showHealthyBand && isBloodPressure && (
              <ReferenceLine
                y={80}
                stroke="#0ea5e9"
                strokeDasharray="4 4"
                strokeOpacity={0.65}
              />
            )}

            {/* Caution / Overweight Upper Threshold */}
            {showHealthyBand &&
              range.cautionHigh !== undefined &&
              range.cautionHigh !== null && (
                <ReferenceLine
                  y={range.cautionHigh}
                  stroke="#f59e0b"
                  strokeDasharray="4 4"
                  strokeOpacity={0.7}
                />
              )}

            {/* 30-Day Rolling Personal Baseline Band */}
            {!isBloodPressure && showBaseline && (
              <Area
                type="monotone"
                dataKey="baselineBand"
                stroke="none"
                fill="var(--accent-primary)"
                fillOpacity={0.09}
                isAnimationActive={false}
              />
            )}

            {/* 30-Day Rolling Mean */}
            {!isBloodPressure && showBaseline && (
              <Line
                type="monotone"
                dataKey="rollingMean"
                stroke="var(--text-muted)"
                strokeWidth={1.5}
                strokeDasharray="4 4"
                dot={false}
                isAnimationActive={false}
              />
            )}

            {/* Secondary Series (Diastolic Blood Pressure) */}
            {isBloodPressure && (
              <Line
                type="monotone"
                dataKey="secondaryValue"
                stroke="#0ea5e9"
                strokeWidth={2}
                connectNulls
                isAnimationActive={false}
                dot={
                  points.length <= 75
                    ? {
                        r: 3,
                        fill: '#0ea5e9',
                        stroke: 'var(--bg-surface)',
                        strokeWidth: 1.25,
                      }
                    : false
                }
                activeDot={{
                  r: 4.5,
                  fill: '#0ea5e9',
                  stroke: 'var(--bg-surface)',
                  strokeWidth: 2,
                }}
              />
            )}

            {/* Primary Metric Series */}
            <Line
              type="monotone"
              dataKey="value"
              stroke="var(--accent-primary)"
              strokeWidth={2.25}
              isAnimationActive={false}
              dot={
                points.length <= 75
                  ? (dotProps) => {
                      const pt = dotProps.payload as AnalyzedChartPoint | undefined;
                      const cx = dotProps.cx;
                      const cy = dotProps.cy;
                      if (typeof cx !== 'number' || typeof cy !== 'number') return <g />;
                      const fill = pt?.isOutOfRange ? '#f59e0b' : 'var(--accent-primary)';
                      return (
                        <circle
                          key={`${pt?.date ?? cx}-${cy}`}
                          cx={cx}
                          cy={cy}
                          r={3.25}
                          fill={fill}
                          stroke="var(--bg-surface)"
                          strokeWidth={1.25}
                        />
                      );
                    }
                  : false
              }
              activeDot={{
                r: 5,
                fill: 'var(--accent-primary)',
                stroke: 'var(--bg-surface)',
                strokeWidth: 2,
              }}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      {/* Bottom Summary Strip + Layer Visibility Toggles */}
      <div
        className="flex flex-wrap items-center justify-between gap-4 border-t pt-4 text-xs"
        style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
      >
        <div className="flex flex-wrap items-center gap-x-6 gap-y-1 tabular-nums">
          <span>
            Period min <strong style={{ color: 'var(--text-ink)' }}>{analysis.periodMin}</strong> {analysis.unit}
          </span>
          <span>
            Period avg <strong style={{ color: 'var(--text-ink)' }}>{analysis.periodAvg}</strong> {analysis.unit}
          </span>
          <span>
            Period max <strong style={{ color: 'var(--text-ink)' }}>{analysis.periodMax}</strong> {analysis.unit}
          </span>
          {analysis.inRangePct !== null && (
            <span>
              In healthy range <strong style={{ color: 'var(--text-ink)' }}>{analysis.inRangePct}%</strong>
            </span>
          )}
        </div>

        <div className="flex items-center gap-4">
          <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
            <input
              type="checkbox"
              checked={showBaseline}
              onChange={(e) => setShowBaseline(e.target.checked)}
              className="rounded accent-emerald-700"
            />
            30d baseline band
          </label>
          {hasHealthyBand && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
              <input
                type="checkbox"
                checked={showHealthyBand}
                onChange={(e) => setShowHealthyBand(e.target.checked)}
                className="rounded accent-emerald-700"
              />
              Healthy range ({range.healthyLow ?? '—'}–{range.healthyHigh ?? '—'})
            </label>
          )}
        </div>
      </div>

      <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
        {range.guidance}
      </p>
    </div>
  );
}
