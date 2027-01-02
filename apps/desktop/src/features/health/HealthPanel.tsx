/**
 * Longitudinal Health & Vitals viewer + optional local Ollama insight seam (`M3b`).
 */

import { useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  computeVitalsSnapshotV2,
  filterSeriesByTimeframe,
  type LongitudinalMetricV2,
  type MetricTimeframe,
} from '../../lib/healthAnalyticsV2';
import { todayIsoDate } from '../../lib/money';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';

const TIMEFRAMES: MetricTimeframe[] = ['1M', '3M', '6M', '1Y', 'ALL'];

export function HealthPanel() {
  const session = useVaultSession();
  const [personId, setPersonId] = useState('');
  const [selectedMetric, setSelectedMetric] = useState('');
  const [timeframe, setTimeframe] = useState<MetricTimeframe>('3M');
  const [metricName, setMetricName] = useState('');
  const [metricValue, setMetricValue] = useState('');
  const [unit, setUnit] = useState('');
  const [category, setCategory] = useState('vital');
  const [recordedDate, setRecordedDate] = useState(todayIsoDate());
  const [refLow, setRefLow] = useState('');
  const [refHigh, setRefHigh] = useState('');
  const [ollamaModel, setOllamaModel] = useState('llama3.2:3b');
  const [generating, setGenerating] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const personsQuery = useVaultQuery<{ id: string; display_name: string }>(
    'SELECT id, display_name FROM persons WHERE deleted_at IS NULL ORDER BY display_name ASC',
  );
  const activePersonId = personId || personsQuery.rows[0]?.id || '';

  const metricsQuery = useVaultQuery<LongitudinalMetricV2 & Record<string, string | number | null>>(
    activePersonId
      ? `SELECT id, person_id, recorded_date, source, category, metric_name, metric_value, unit, ref_low, ref_high
         FROM longitudinal_metrics
         WHERE person_id = ? AND deleted_at IS NULL
         ORDER BY recorded_date DESC`
      : 'SELECT 1 WHERE 0',
    activePersonId ? [activePersonId] : [],
  );

  const insightsQuery = useVaultQuery<{
    id: string;
    generated_at: string;
    model_name: string;
    insight_markdown: string;
  }>(
    'SELECT id, generated_at, model_name, insight_markdown FROM local_ai_insights WHERE deleted_at IS NULL ORDER BY generated_at DESC LIMIT 10',
  );

  const snapshots = useMemo(
    () => computeVitalsSnapshotV2(metricsQuery.rows),
    [metricsQuery.rows],
  );
  const metricNames = useMemo(
    () => Array.from(new Set(metricsQuery.rows.map((r) => r.metric_name))).sort(),
    [metricsQuery.rows],
  );
  const activeMetricName = selectedMetric || metricNames[0] || '';
  const series = useMemo(
    () =>
      activeMetricName
        ? filterSeriesByTimeframe(metricsQuery.rows, activeMetricName, timeframe)
        : [],
    [metricsQuery.rows, activeMetricName, timeframe],
  );

  async function handleAddMetric(e: React.FormEvent) {
    e.preventDefault();
    const val = Number(metricValue);
    if (!activePersonId || !metricName.trim() || !Number.isFinite(val)) {
      setNotice({ kind: 'err', text: 'Enter metric name and numeric value.' });
      return;
    }
    setNotice(null);
    try {
      const id = `met_${crypto.randomUUID()}`;
      await session.commit('CreateMetric', [
        {
          op: 'insert',
          table: 'longitudinal_metrics',
          pk: { id },
          after: {
            id,
            person_id: activePersonId,
            recorded_date: recordedDate,
            source: 'manual',
            category,
            metric_name: metricName.trim(),
            metric_value: val,
            unit: unit.trim() || null,
            ref_low: refLow.trim() ? Number(refLow) : null,
            ref_high: refHigh.trim() ? Number(refHigh) : null,
            created_at: new Date().toISOString(),
          },
        },
      ]);
      setMetricValue('');
      setSelectedMetric(metricName.trim());
      setNotice({ kind: 'ok', text: `Recorded ${metricName.trim()}.` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handleGenerateInsight() {
    if (snapshots.length === 0) {
      setNotice({ kind: 'err', text: 'Add at least one vital or lab reading before running local AI.' });
      return;
    }
    setGenerating(true);
    setNotice(null);
    try {
      const summary = snapshots
        .slice(0, 12)
        .map((s) => `${s.metricName}: ${s.latestDisplay} ${s.unit} (${s.statusLabel}, ${s.latestDate})`)
        .join('\n');
      const res = await fetch('http://localhost:11434/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: ollamaModel.trim() || 'llama3.2:3b',
          stream: false,
          prompt: `Provide a concise, non-diagnostic wellness trend summary based solely on these personal readings:\n${summary}`,
        }),
      });
      if (!res.ok) throw new Error(`Local AI server returned HTTP ${res.status}`);
      const json = (await res.json()) as { response?: string };
      const text = (json.response ?? '').trim();
      if (!text) throw new Error('Ollama returned an empty response');
      const id = `ai_${crypto.randomUUID()}`;
      await session.commit('SaveLocalAiInsight', [
        {
          op: 'insert',
          table: 'local_ai_insights',
          pk: { id },
          after: {
            id,
            generated_at: new Date().toISOString(),
            model_name: ollamaModel.trim() || 'llama3.2:3b',
            time_window_days: 90,
            prompt_focus: 'vitals_summary',
            insight_markdown: text.slice(0, 8000),
          },
        },
      ]);
      setNotice({ kind: 'ok', text: 'Saved local AI summary to vault.' });
    } catch (err) {
      setNotice({
        kind: 'err',
        text: `Local AI unavailable (ensure Ollama is running on localhost:11434): ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setGenerating(false);
    }
  }

  const chartPoints = useMemo(() => {
    if (series.length < 2) return null;
    const w = 640;
    const h = 160;
    const pad = 16;
    const vals = series.map((s) => s.value);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = Math.max(0.001, max - min);
    const toX = (i: number) => pad + (i / (series.length - 1)) * (w - pad * 2);
    const toY = (v: number) => h - pad - ((v - min) / span) * (h - pad * 2);
    const line = series.map((s, i) => `${toX(i).toFixed(1)},${toY(s.value).toFixed(1)}`).join(' ');
    const avgLine = series.map((s, i) => `${toX(i).toFixed(1)},${toY(s.rollingMean).toFixed(1)}`).join(' ');
    return { w, h, line, avgLine, min, max };
  }, [series]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">Longitudinal health</h1>
        <select
          value={activePersonId}
          onChange={(e) => setPersonId(e.target.value)}
          className="px-2.5 py-1.5 text-sm"
        >
          {personsQuery.rows.map((p) => (
            <option key={p.id} value={p.id}>
              {p.display_name}
            </option>
          ))}
        </select>
      </div>

      {notice ? (
        <div
          className="rounded-lg px-4 py-2.5 text-sm"
          style={{
            backgroundColor: notice.kind === 'ok' ? 'var(--accent-tint)' : 'var(--status-crimson-bg)',
            border: `1px solid ${notice.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson-border)'}`,
            color: notice.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson)',
          }}
        >
          {notice.text}
        </div>
      ) : null}

      {snapshots.length > 0 ? (
        <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {snapshots.map((card) => (
            <button
              key={card.metricName}
              type="button"
              onClick={() =>
                setSelectedMetric(
                  card.metricName === 'Blood Pressure' ? 'Blood Pressure (Systolic)' : card.metricName,
                )
              }
              className="hl-transition rounded-xl p-4 text-left"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
                {card.metricName}
              </div>
              <div className="mt-1 text-xl font-bold tabular-nums">
                {card.latestDisplay} <span className="text-sm font-normal">{card.unit}</span>
              </div>
              <div
                className="mt-1 text-xs font-medium"
                style={{
                  color:
                    card.tone === 'optimal'
                      ? 'var(--accent-primary)'
                      : card.tone === 'watch'
                        ? 'var(--status-amber)'
                        : 'var(--text-muted)',
                }}
              >
                {card.statusLabel}, {card.latestDate}
              </div>
            </button>
          ))}
        </section>
      ) : null}

      <section
        className="space-y-4 rounded-xl p-5"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-semibold">Trend view</h2>
            {metricNames.length > 0 ? (
              <select
                value={activeMetricName}
                onChange={(e) => setSelectedMetric(e.target.value)}
                className="px-2.5 py-1"
              >
                {metricNames.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
          <div
            role="tablist"
            aria-label="Chart timeframe"
            className="inline-flex rounded-md p-0.5"
            style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
          >
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                role="tab"
                aria-selected={timeframe === tf}
                onClick={() => setTimeframe(tf)}
                className="hl-transition rounded px-2.5 py-0.5 font-medium"
                style={{
                  backgroundColor: timeframe === tf ? 'var(--bg-surface)' : 'transparent',
                  color: timeframe === tf ? 'var(--text-ink)' : 'var(--text-muted)',
                }}
              >
                {tf}
              </button>
            ))}
          </div>
        </div>

        {chartPoints ? (
          <div>
            <svg viewBox={`0 0 ${chartPoints.w} ${chartPoints.h}`} className="h-44 w-full">
              <polyline
                fill="none"
                stroke="var(--text-muted)"
                strokeWidth="1.5"
                strokeDasharray="4 4"
                points={chartPoints.avgLine}
              />
              <polyline
                fill="none"
                stroke="var(--accent-primary)"
                strokeWidth="2.5"
                points={chartPoints.line}
              />
            </svg>
            <div className="flex justify-between text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
              <span>Min {chartPoints.min}</span>
              <span>Max {chartPoints.max}</span>
            </div>
          </div>
        ) : (
          <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
            Record at least two readings for a metric to plot its trend line.
          </p>
        )}
      </section>

      <form
        onSubmit={(e) => void handleAddMetric(e)}
        className="grid grid-cols-2 gap-3 rounded-xl p-5 text-sm md:grid-cols-4"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <h2 className="col-span-full text-sm font-semibold">Record vital or lab reading</h2>
        <input type="text" placeholder="Metric name (e.g. Resting Heart Rate)" value={metricName} onChange={(e) => setMetricName(e.target.value)} required className="col-span-2 px-2.5 py-1.5" />
        <input type="number" step="any" placeholder="Value" value={metricValue} onChange={(e) => setMetricValue(e.target.value)} required className="px-2.5 py-1.5 tabular-nums" />
        <input type="text" placeholder="Unit (e.g. bpm)" value={unit} onChange={(e) => setUnit(e.target.value)} className="px-2.5 py-1.5" />
        <select value={category} onChange={(e) => setCategory(e.target.value)} className="px-2.5 py-1.5">
          <option value="vital">Vital</option>
          <option value="lab">Lab result</option>
          <option value="activity">Activity</option>
        </select>
        <input type="date" value={recordedDate} onChange={(e) => setRecordedDate(e.target.value)} className="px-2.5 py-1.5" />
        <input type="number" step="any" placeholder="Ref low (opt)" value={refLow} onChange={(e) => setRefLow(e.target.value)} className="px-2.5 py-1.5 tabular-nums" />
        <input type="number" step="any" placeholder="Ref high (opt)" value={refHigh} onChange={(e) => setRefHigh(e.target.value)} className="px-2.5 py-1.5 tabular-nums" />
        <button
          type="submit"
          className="hl-transition col-span-full inline-flex items-center justify-center gap-1 rounded-md px-3 py-1.5 font-medium md:col-span-1"
          style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
        >
          <Plus size={14} />
          Save reading
        </button>
      </form>

      <section
        className="space-y-3 rounded-xl p-5 text-sm"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Local AI insights (optional Ollama)</h2>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={ollamaModel}
              onChange={(e) => setOllamaModel(e.target.value)}
              aria-label="Ollama model name"
              className="w-36 px-2.5 py-1"
            />
            <button
              type="button"
              disabled={generating}
              onClick={() => void handleGenerateInsight()}
              className="hl-transition rounded-md px-3 py-1 font-medium disabled:opacity-50"
              style={{ border: '1px solid var(--border-hairline)' }}
            >
              {generating ? 'Running...' : 'Generate summary'}
            </button>
          </div>
        </div>
        {insightsQuery.rows.length === 0 ? (
          <p style={{ color: 'var(--text-muted)' }}>No local AI insights saved yet.</p>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
            {insightsQuery.rows.map((ins) => (
              <div key={ins.id} className="space-y-1 py-3">
                <div className="flex items-center justify-between text-xs" style={{ color: 'var(--text-muted)' }}>
                  <span>
                    {ins.model_name}, {ins.generated_at.slice(0, 10)}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void session.commit('DeleteInsight', [
                        {
                          op: 'update',
                          table: 'local_ai_insights',
                          pk: { id: ins.id },
                          after: { deleted_at: new Date().toISOString() },
                        },
                      ])
                    }
                    aria-label="Delete insight"
                    style={{ color: 'var(--status-crimson)' }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
                <p className="whitespace-pre-wrap">{ins.insight_markdown}</p>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
