'use client';

import React from 'react';
import type { MetricSnapshotCard } from '@/lib/health/metricAnalytics';

function MiniSparkline({ values, tone }: { values: readonly number[]; tone: string }) {
  if (values.length < 2) return null;
  let min = values[0];
  let max = values[0];
  for (let i = 1; i < values.length; i++) {
    if (values[i] < min) min = values[i];
    if (values[i] > max) max = values[i];
  }
  const span = max - min || 1;
  const w = 72;
  const h = 24;
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * w;
      const y = h - 2 - ((v - min) / span) * (h - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const stroke =
    tone === 'alert'
      ? '#ef4444'
      : tone === 'watch'
        ? '#f59e0b'
        : 'var(--accent-primary)';

  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polyline
        fill="none"
        stroke={stroke}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pts}
      />
    </svg>
  );
}

export function VitalsSnapshotGrid({
  cards,
  selectedMetricName,
  onSelectMetric,
}: {
  cards: ReadonlyArray<MetricSnapshotCard>;
  selectedMetricName: string;
  onSelectMetric: (metricName: string) => void;
}) {
  if (cards.length === 0) return null;

  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {cards.map((card) => {
        const isSelected = card.metricName === selectedMetricName;
        const dotColor =
          card.status.tone === 'optimal'
            ? '#10b981'
            : card.status.tone === 'watch'
              ? '#f59e0b'
              : card.status.tone === 'alert'
                ? '#ef4444'
                : '#64748b';

        return (
          <button
            key={card.metricName}
            type="button"
            onClick={() => onSelectMetric(card.metricName)}
            className="flex flex-col justify-between rounded-xl border p-4 text-left transition-colors duration-150"
            style={{
              backgroundColor: isSelected ? 'var(--accent-tint)' : 'var(--bg-surface)',
              borderColor: isSelected ? 'var(--accent-primary)' : 'var(--border-hairline)',
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div
                  className="truncate text-sm font-medium"
                  style={{ color: 'var(--text-ink)' }}
                >
                  {card.metricName}
                </div>
                <div
                  className="mt-0.5 flex items-center gap-1.5 text-xs"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span
                    className="inline-block h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: dotColor }}
                    aria-hidden="true"
                  />
                  {card.status.label}
                </div>
              </div>
              <MiniSparkline values={card.sparkline} tone={card.status.tone} />
            </div>

            <div className="mt-3 flex items-baseline justify-between gap-2">
              <div
                className="text-xl font-bold tabular-nums"
                style={{ color: 'var(--text-ink)' }}
              >
                {card.latestDisplay ?? card.latestValue}{' '}
                <span className="text-xs font-normal" style={{ color: 'var(--text-muted)' }}>
                  {card.unit}
                </span>
              </div>
              {card.deltaVsBaseline !== null && (
                <span
                  className="text-xs tabular-nums"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {card.deltaVsBaseline > 0 ? '+' : ''}
                  {card.deltaVsBaseline} vs 30d
                </span>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}
