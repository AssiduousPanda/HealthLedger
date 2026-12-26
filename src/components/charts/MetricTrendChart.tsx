'use client';

import React from 'react';
import type { LongitudinalMetric } from '@/types/database';

export function MetricTrendChart({
  title,
  metrics,
}: {
  title: string;
  metrics: ReadonlyArray<LongitudinalMetric>;
}) {
  const sorted = [...metrics].sort((a, b) =>
    a.recorded_date.localeCompare(b.recorded_date),
  );

  if (sorted.length === 0) {
    return (
      <div className="rounded-xl border border-[#E2E6EC] bg-white p-6 text-sm text-[#475569]">
        No data points recorded for {title}.
      </div>
    );
  }

  const unit = sorted[sorted.length - 1].unit;
  const latest = sorted[sorted.length - 1];
  const values = sorted.map((m) => m.metric_value);
  const refLow = latest.ref_low ?? null;
  const refHigh = latest.ref_high ?? null;

  let minDataVal = values[0];
  let maxDataVal = values[0];
  for (let i = 1; i < values.length; i++) {
    if (values[i] < minDataVal) minDataVal = values[i];
    if (values[i] > maxDataVal) maxDataVal = values[i];
  }
  const rawMin = refLow !== null ? Math.min(minDataVal, refLow) : minDataVal;
  const rawMax = refHigh !== null ? Math.max(maxDataVal, refHigh) : maxDataVal;
  const span = rawMax - rawMin || 1;
  const minVal = rawMin - span * 0.1;
  const maxVal = rawMax + span * 0.1;

  const width = 640;
  const height = 200;
  const padX = 36;
  const padY = 20;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  const toX = (idx: number) =>
    sorted.length === 1
      ? padX + plotW / 2
      : padX + (idx / (sorted.length - 1)) * plotW;
  const toY = (val: number) =>
    padY + plotH - ((val - minVal) / (maxVal - minVal)) * plotH;

  const points = sorted.map((m, idx) => `${toX(idx).toFixed(1)},${toY(m.metric_value).toFixed(1)}`);
  const polyline = points.join(' ');

  const refBandYTop = refHigh !== null ? toY(refHigh) : null;
  const refBandYBottom = refLow !== null ? toY(refLow) : null;

  return (
    <div className="rounded-xl border border-[#E2E6EC] bg-white p-5 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-[#0F172A]">{title}</h3>
          <p className="text-xs text-[#475569] tabular-nums">
            {sorted.length.toLocaleString()} readings · Min {minDataVal} {unit} · Max{' '}
            {maxDataVal} {unit}
            {refLow !== null || refHigh !== null
              ? ` · Ref ${refLow ?? '—'} to ${refHigh ?? '—'} ${unit}`
              : ''}
          </p>
        </div>
        <div className="text-right">
          <span className="text-xl font-bold tabular-nums text-[#0F5132]">
            {latest.metric_value} {unit}
          </span>
          <p className="text-xs text-[#475569] tabular-nums">{latest.recorded_date}</p>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-48 w-full overflow-visible"
        role="img"
        aria-label={`${title} trend chart`}
      >
        {/* Reference range band */}
        {refBandYTop !== null && refBandYBottom !== null && (
          <rect
            x={padX}
            y={Math.min(refBandYTop, refBandYBottom)}
            width={plotW}
            height={Math.abs(refBandYBottom - refBandYTop)}
            fill="#ECFDF5"
          />
        )}

        {/* Baseline grid */}
        <line
          x1={padX}
          y1={padY + plotH}
          x2={padX + plotW}
          y2={padY + plotH}
          stroke="#E2E6EC"
          strokeWidth="1"
        />
        <line
          x1={padX}
          y1={padY}
          x2={padX + plotW}
          y2={padY}
          stroke="#EEF1F4"
          strokeWidth="1"
        />

        {sorted.length > 1 && (
          <polyline
            fill="none"
            stroke="#0F5132"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={polyline}
          />
        )}

        {sorted.length <= 120 &&
          sorted.map((m, idx) => {
            const outOfRange =
              (refLow !== null && m.metric_value < refLow) ||
              (refHigh !== null && m.metric_value > refHigh);
            return (
              <circle
                key={m.id}
                cx={toX(idx)}
                cy={toY(m.metric_value)}
                r="4"
                fill={outOfRange ? '#B91C1C' : '#0F5132'}
                stroke="#FFFFFF"
                strokeWidth="1.5"
              >
                <title>{`${m.recorded_date}: ${m.metric_value} ${m.unit}`}</title>
              </circle>
            );
          })}
      </svg>
    </div>
  );
}
