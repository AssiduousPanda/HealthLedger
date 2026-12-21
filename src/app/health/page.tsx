'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, HeartPulse, Plus, Sparkles, Trash2 } from 'lucide-react';
import { MetricTrendChart } from '@/components/charts/MetricTrendChart';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import { generateHealthInsightWithOllama } from '@/lib/ai/ollama';
import { loadLocalAiSettings } from '@/lib/ai/settings';
import { formatDate } from '@/lib/format';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  countPendingHealthKitInbox,
  createEncryptedMetric,
  deleteInsight,
  deleteMetric,
  importPendingHealthKitItems,
  listDecryptedInsights,
  listDecryptedMetrics,
  saveEncryptedInsight,
} from '@/lib/vault/phase3Records';
import { listDecryptedEncounters } from '@/lib/vault/records';
import type {
  ClinicalEncounter,
  LocalAiInsight,
  LongitudinalMetric,
} from '@/types/database';

export default function HealthInsightsPage() {
  const { household, user, dek, hmacKey } = useVault();
  const [metrics, setMetrics] = useState<LongitudinalMetric[]>([]);
  const [encounters, setEncounters] = useState<ClinicalEncounter[]>([]);
  const [insights, setInsights] = useState<LocalAiInsight[]>([]);
  const [pendingHkCount, setPendingHkCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [originUrl, setOriginUrl] = useState('https://your-vercel-domain.vercel.app');

  const [selectedMetricName, setSelectedMetricName] = useState<string>('');

  // Manual metric entry
  const [mDate, setMDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [mCategory, setMCategory] = useState('vitals');
  const [mName, setMName] = useState('Resting Heart Rate');
  const [mValue, setMValue] = useState('');
  const [mUnit, setMUnit] = useState('bpm');
  const [mRefLow, setMRefLow] = useState('');
  const [mRefHigh, setMRefHigh] = useState('');

  // Local AI Insights
  const [windowDays, setWindowDays] = useState(90);
  const [promptFocus, setPromptFocus] = useState(
    'Cardiometabolic trends, recovery, and lab correlations',
  );
  const [generating, setGenerating] = useState(false);

  const loadData = useCallback(async () => {
    if (!household || !dek || !hmacKey) return;
    setLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const [mList, eList, iList, hkPending] = await Promise.all([
        listDecryptedMetrics(supabase, household.id, dek),
        listDecryptedEncounters(supabase, { householdId: household.id, dek, hmacKey }),
        listDecryptedInsights(supabase, household.id, dek),
        countPendingHealthKitInbox(supabase, household.id),
      ]);
      setMetrics(mList);
      setEncounters(eList);
      setInsights(iList);
      setPendingHkCount(hkPending);
      setSelectedMetricName((prev) =>
        prev && mList.some((m) => m.metric_name === prev)
          ? prev
          : mList[0]?.metric_name ?? '',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load health metrics');
    } finally {
      setLoading(false);
    }
  }, [dek, hmacKey, household]);

  useEffect(() => {
    const id = setTimeout(() => {
      setOriginUrl(window.location.origin);
      void loadData();
    }, 0);
    return () => clearTimeout(id);
  }, [loadData]);

  const metricNames = useMemo(() => {
    const set = new Set(metrics.map((m) => m.metric_name));
    return Array.from(set).sort();
  }, [metrics]);

  const chartMetrics = useMemo(
    () => metrics.filter((m) => m.metric_name === selectedMetricName),
    [metrics, selectedMetricName],
  );

  async function handleImportHealthKit() {
    if (!household || !user || !dek) return;
    setError(null);
    setNotice(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const count = await importPendingHealthKitItems(supabase, household, user.id, dek);
      setNotice(`Decrypted and imported ${count} Apple HealthKit metrics into your vault.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'HealthKit import failed');
    }
  }

  async function handleAddMetric(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !user || !dek) return;
    setError(null);
    const val = Number(mValue);
    if (!Number.isFinite(val)) return;

    try {
      const supabase = getSupabaseBrowserClient();
      await createEncryptedMetric(supabase, household.id, user.id, dek, {
        recorded_date: mDate,
        source: 'manual',
        category: mCategory,
        metric_name: mName,
        metric_value: val,
        unit: mUnit,
        ref_low: mRefLow.trim() === '' ? null : Number(mRefLow),
        ref_high: mRefHigh.trim() === '' ? null : Number(mRefHigh),
      });
      setMValue('');
      setSelectedMetricName(mName.trim());
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save metric');
    }
  }

  async function handleGenerateInsight(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !user || !dek) return;
    setGenerating(true);
    setError(null);
    setNotice(null);
    try {
      const cutoff = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      const recentMetrics = metrics.filter((m) => m.recorded_date >= cutoff);
      const recentEncounters = encounters.filter((enc) => enc.service_date >= cutoff);

      const settings = loadLocalAiSettings();
      const { modelName, markdown } = await generateHealthInsightWithOllama(settings, {
        timeWindowDays: windowDays,
        promptFocus,
        metrics: recentMetrics,
        encounters: recentEncounters,
      });

      const supabase = getSupabaseBrowserClient();
      await saveEncryptedInsight(supabase, household.id, user.id, dek, {
        model_name: modelName,
        time_window_days: windowDays,
        prompt_focus: promptFocus,
        insight_markdown: markdown,
      });
      setNotice(`Generated and encrypted health insight report with ${modelName}.`);
      await loadData();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to generate local Ollama insight report.',
      );
    } finally {
      setGenerating(false);
    }
  }

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-[#0F172A]">
              Longitudinal health & local AI insights
            </h1>
            <p className="text-sm text-[#475569]">
              Encrypted vitals, labs, and Apple HealthKit metrics correlated locally via Ollama.
            </p>
          </div>
          {pendingHkCount > 0 && (
            <button
              type="button"
              onClick={() => void handleImportHealthKit()}
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26]"
            >
              <HeartPulse className="h-4 w-4" />
              Import {pendingHkCount} HealthKit batch{pendingHkCount > 1 ? 'es' : ''}
            </button>
          )}
        </div>

        {error && (
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-4 py-3 text-sm text-[#0F5132]">
            {notice}
          </div>
        )}

        {/* Trend Chart + Metric Selector */}
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Activity className="h-5 w-5 text-[#0F5132]" />
              <h2 className="text-lg font-semibold text-[#0F172A]">Encrypted metric trends</h2>
            </div>
            {metricNames.length > 0 && (
              <select
                value={selectedMetricName}
                onChange={(e) => setSelectedMetricName(e.target.value)}
                className="rounded-lg border border-[#E2E6EC] bg-white px-3 py-2 text-sm"
              >
                {metricNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            )}
          </div>

          {loading ? (
            <div className="rounded-xl border border-[#E2E6EC] bg-white p-6 text-sm text-[#475569]">
              Decrypting longitudinal metrics...
            </div>
          ) : (
            <MetricTrendChart
              title={selectedMetricName || 'Health Metrics'}
              metrics={chartMetrics}
            />
          )}
        </section>

        {/* Add Manual Metric + HealthKit Shortcut Endpoint */}
        <div className="grid gap-6 lg:grid-cols-2">
          <form
            onSubmit={handleAddMetric}
            className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm"
          >
            <h3 className="text-base font-semibold text-[#0F172A]">Log lab or vital reading</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="block font-medium">Date</label>
                <input
                  type="date"
                  required
                  value={mDate}
                  onChange={(e) => setMDate(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                />
              </div>
              <div>
                <label className="block font-medium">Category</label>
                <select
                  value={mCategory}
                  onChange={(e) => setMCategory(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                >
                  <option value="vitals">Vitals</option>
                  <option value="fitness">Fitness / Workout</option>
                  <option value="labs">Lab / Biomarker</option>
                </select>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="sm:col-span-2">
                <label className="block font-medium">Metric name</label>
                <input
                  type="text"
                  required
                  value={mName}
                  onChange={(e) => setMName(e.target.value)}
                  placeholder="VO2Max, HRV, LDL-C, HbA1c"
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                />
              </div>
              <div>
                <label className="block font-medium">Unit</label>
                <input
                  type="text"
                  required
                  value={mUnit}
                  onChange={(e) => setMUnit(e.target.value)}
                  placeholder="bpm, ms, mg/dL"
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="block font-medium">Value</label>
                <input
                  type="number"
                  step="any"
                  required
                  value={mValue}
                  onChange={(e) => setMValue(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                />
              </div>
              <div>
                <label className="block font-medium">Ref low (opt.)</label>
                <input
                  type="number"
                  step="any"
                  value={mRefLow}
                  onChange={(e) => setMRefLow(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                />
              </div>
              <div>
                <label className="block font-medium">Ref high (opt.)</label>
                <input
                  type="number"
                  step="any"
                  value={mRefHigh}
                  onChange={(e) => setMRefHigh(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                />
              </div>
            </div>

            <button
              type="submit"
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26]"
            >
              <Plus className="h-4 w-4" />
              Encrypt & save metric
            </button>
          </form>

          <div className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-3 text-sm">
            <h3 className="text-base font-semibold text-[#0F172A]">
              Apple HealthKit Shortcut sync
            </h3>
            <p className="text-[#475569]">
              Use your inbox Bearer token (<code className="rounded bg-[#EEF1F4] px-1">hl_inbox_...</code>{' '}
              from the Inbox page) to POST HealthKit samples (VO2Max, Resting HR, HRV, Workouts) to:
            </p>
            <code className="block rounded-lg bg-[#EEF1F4] px-3 py-2 font-mono text-xs text-[#0F172A]">
              POST {originUrl}/api/inbox/healthkit
            </code>
            <pre className="overflow-x-auto rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-3 font-mono text-xs text-[#0F172A]">
{`{
  "metrics": [
    {
      "recorded_date": "2026-12-16",
      "source": "apple_health_vitals",
      "category": "vitals",
      "metric_name": "HRV",
      "metric_value": 54,
      "unit": "ms"
    }
  ]
}`}
            </pre>
          </div>
        </div>

        {/* Local Ollama Health Insights */}
        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
          <div className="flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-[#0F5132]" />
            <h2 className="text-lg font-semibold text-[#0F172A]">
              Local Ollama longitudinal insights
            </h2>
          </div>

          <form onSubmit={handleGenerateInsight} className="grid gap-4 sm:grid-cols-4 text-sm items-end">
            <div>
              <label className="block font-medium">Time window</label>
              <select
                value={windowDays}
                onChange={(e) => setWindowDays(Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
              >
                <option value={30}>Last 30 days</option>
                <option value={90}>Last 90 days</option>
                <option value={180}>Last 180 days</option>
                <option value={365}>Last 365 days</option>
              </select>
            </div>
            <div className="sm:col-span-2">
              <label className="block font-medium">Prompt focus</label>
              <input
                type="text"
                required
                value={promptFocus}
                onChange={(e) => setPromptFocus(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
              />
            </div>
            <button
              type="submit"
              disabled={generating}
              className="hl-transition inline-flex items-center justify-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
            >
              <Sparkles className="h-4 w-4" />
              {generating ? 'Running Ollama...' : 'Generate local insight'}
            </button>
          </form>

          {insights.length > 0 && (
            <div className="space-y-3 border-t border-[#E2E6EC] pt-4">
              {insights.map((ins) => (
                <article
                  key={ins.id}
                  className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2 text-xs text-[#475569]">
                    <span className="tabular-nums">
                      {formatDate(ins.generated_at)} · {ins.model_name} · {ins.time_window_days}d ·{' '}
                      {ins.prompt_focus}
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        if (!household) return;
                        const supabase = getSupabaseBrowserClient();
                        await deleteInsight(supabase, household.id, ins.id);
                        await loadData();
                      }}
                      className="text-[#475569] hover:text-[#B91C1C]"
                      aria-label="Delete insight"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                  <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-[#0F172A]">
                    {ins.insight_markdown}
                  </pre>
                </article>
              ))}
            </div>
          )}
        </section>

        {/* Recent Metrics Table */}
        {metrics.length > 0 && (
          <section className="rounded-xl border border-[#E2E6EC] bg-white overflow-hidden">
            <div className="border-b border-[#E2E6EC] px-5 py-3 text-sm font-semibold text-[#0F172A]">
              Recorded metrics ({metrics.length})
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[#E2E6EC] bg-[#EEF1F4] text-xs font-medium text-[#475569]">
                  <tr>
                    <th className="px-4 py-2.5">Date</th>
                    <th className="px-4 py-2.5">Metric</th>
                    <th className="px-4 py-2.5">Category</th>
                    <th className="px-4 py-2.5">Source</th>
                    <th className="px-4 py-2.5 text-right">Value</th>
                    <th className="px-4 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E6EC]">
                  {metrics.slice(0, 25).map((m) => (
                    <tr key={m.id}>
                      <td className="px-4 py-2.5 tabular-nums">{m.recorded_date}</td>
                      <td className="px-4 py-2.5 font-medium">{m.metric_name}</td>
                      <td className="px-4 py-2.5 text-[#475569]">{m.category}</td>
                      <td className="px-4 py-2.5 text-[#475569]">{m.source}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums font-medium">
                        {m.metric_value} {m.unit}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={async () => {
                            if (!household) return;
                            const supabase = getSupabaseBrowserClient();
                            await deleteMetric(supabase, household.id, m.id);
                            await loadData();
                          }}
                          className="text-[#475569] hover:text-[#B91C1C]"
                          aria-label="Delete metric"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
    </AppShell>
  );
}
