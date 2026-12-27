'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  FileUp,
  HeartPulse,
  KeyRound,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { MetricTrendChart } from '@/components/charts/MetricTrendChart';
import { VitalsSnapshotGrid } from '@/components/charts/VitalsSnapshotGrid';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import { generateHealthInsightWithOllama } from '@/lib/ai/ollama';
import { loadLocalAiSettings } from '@/lib/ai/settings';
import { generateInboxApiToken } from '@/lib/crypto/rsa';
import {
  parseAppleHealthExportFile,
  type AppleHealthParseSummary,
} from '@/lib/health/appleHealthExport';
import { buildStructuredHealthBrief } from '@/lib/health/insightFeatures';
import { computeVitalsSnapshot } from '@/lib/health/metricAnalytics';
import {
  loadHealthProfilePreferences,
  saveHealthProfilePreferences,
  type HealthProfilePreferences,
} from '@/lib/health/metricRanges';
import { formatDate } from '@/lib/format';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  countPendingHealthKitInbox,
  createEncryptedMetric,
  createEncryptedMetricsBatch,
  deleteInsight,
  deleteMetric,
  importPendingHealthKitItems,
  invalidateMetricsCache,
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

function renderInlineBold(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold" style={{ color: 'var(--text-ink)' }}>
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function FormattedInsightMarkdown({ markdown }: { markdown: string }) {
  const lines = markdown.split(/\r?\n/);
  return (
    <div className="space-y-1.5 text-sm leading-relaxed" style={{ color: 'var(--text-ink)' }}>
      {lines.map((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) return <div key={idx} className="h-1" />;
        if (line.startsWith('### ')) {
          return (
            <h4 key={idx} className="pt-2 text-sm font-semibold" style={{ color: 'var(--text-ink)' }}>
              {renderInlineBold(line.slice(4))}
            </h4>
          );
        }
        if (line.startsWith('## ') || line.startsWith('# ')) {
          return (
            <h3 key={idx} className="pt-2 text-base font-semibold" style={{ color: 'var(--text-ink)' }}>
              {renderInlineBold(line.replace(/^#+\s*/, ''))}
            </h3>
          );
        }
        if (line.startsWith('- ') || line.startsWith('* ')) {
          return (
            <div key={idx} className="flex gap-2 pl-2">
              <span style={{ color: 'var(--accent-primary)' }}>•</span>
              <span>{renderInlineBold(line.slice(2))}</span>
            </div>
          );
        }
        return <p key={idx}>{renderInlineBold(line)}</p>;
      })}
    </div>
  );
}

export default function HealthInsightsPage() {
  const { household, user, profile, dek, hmacKey, refreshAccountState } = useVault();
  const [metrics, setMetrics] = useState<LongitudinalMetric[]>([]);
  const [encounters, setEncounters] = useState<ClinicalEncounter[]>([]);
  const [insights, setInsights] = useState<LocalAiInsight[]>([]);
  const [pendingHkCount, setPendingHkCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [historyProgress, setHistoryProgress] = useState<{ loaded: number; total: number | null } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [originUrl, setOriginUrl] = useState('https://healthledger-vault.vercel.app');
  const [tokenBusy, setTokenBusy] = useState(false);
  const [newApiToken, setNewApiToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<'url' | 'token' | null>(null);

  // Apple Health export.zip / export.xml backfill state
  const [hkLookbackYears, setHkLookbackYears] = useState<'1' | '2' | '5' | 'all'>('2');
  const [hkParsing, setHkParsing] = useState(false);
  const [hkPreview, setHkPreview] = useState<AppleHealthParseSummary | null>(null);
  const [hkImporting, setHkImporting] = useState(false);
  const [hkImportProgress, setHkImportProgress] = useState<{ done: number; total: number } | null>(
    null,
  );

  const [selectedMetricName, setSelectedMetricName] = useState<string>('');
  const [healthPrefs, setHealthPrefs] = useState<HealthProfilePreferences>(() =>
    loadHealthProfilePreferences(),
  );

  function handleSaveHealthPrefs(next: HealthProfilePreferences) {
    setHealthPrefs(saveHealthProfilePreferences(next));
  }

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

  const resolveSelectedMetricName = useCallback(
    (prev: string, list: ReadonlyArray<LongitudinalMetric>): string => {
      if (prev) {
        if (
          prev === 'Blood Pressure' &&
          list.some(
            (m) =>
              m.metric_name === 'Blood Pressure (Systolic)' ||
              m.metric_name === 'Blood Pressure (Diastolic)',
          )
        ) {
          return prev;
        }
        if (list.some((m) => m.metric_name === prev)) {
          return prev;
        }
      }
      if (list.some((m) => m.metric_name === 'Weight')) return 'Weight';
      const first = list[0]?.metric_name ?? '';
      if (
        first === 'Blood Pressure (Systolic)' ||
        first === 'Blood Pressure (Diastolic)'
      ) {
        return 'Blood Pressure';
      }
      return first;
    },
    [],
  );

  const loadData = useCallback(async (forceRefresh = false) => {
    if (!household || !dek || !hmacKey) return;
    setLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const metricsPromise = listDecryptedMetrics(supabase, household.id, dek, {
        forceRefresh,
        onChunk: (partial, totalCount) => {
          setMetrics(partial);
          setLoading(false);
          setSelectedMetricName((prev) => resolveSelectedMetricName(prev, partial));
          if (totalCount !== null && partial.length < totalCount) {
            setHistoryProgress({ loaded: partial.length, total: totalCount });
          } else {
            setHistoryProgress(null);
          }
        },
      });

      const [mList, iList, hkPending] = await Promise.all([
        metricsPromise,
        listDecryptedInsights(supabase, household.id, dek),
        countPendingHealthKitInbox(supabase, household.id),
      ]);
      setMetrics(mList);
      setInsights(iList);
      setPendingHkCount(hkPending);
      setHistoryProgress(null);
      setSelectedMetricName((prev) => resolveSelectedMetricName(prev, mList));

      // Load encounters in the background (only needed for AI insights)
      void listDecryptedEncounters(supabase, { householdId: household.id, dek, hmacKey })
        .then((eList) => setEncounters(eList))
        .catch(() => {});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load health metrics');
    } finally {
      setLoading(false);
      setHistoryProgress(null);
    }
  }, [dek, hmacKey, household, resolveSelectedMetricName]);

  useEffect(() => {
    const id = setTimeout(() => {
      const host = window.location.hostname;
      const isLocal = host === 'localhost' || host === '127.0.0.1';
      const canonicalPublic =
        process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, '') ||
        'https://healthledger-vault.vercel.app';
      setOriginUrl(isLocal ? canonicalPublic : window.location.origin);
      void loadData();
    }, 0);
    return () => clearTimeout(id);
  }, [loadData]);

  async function handleGenerateHealthKitToken() {
    if (!user) return;
    setTokenBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { token, tokenHash } = await generateInboxApiToken();
      const supabase = getSupabaseBrowserClient();
      const { error: updErr } = await supabase
        .from('user_security_profile')
        .update({
          inbox_api_token_hash: tokenHash,
          updated_at: new Date().toISOString(),
        })
        .eq('user_id', user.id);
      if (updErr) throw new Error(updErr.message);
      setNewApiToken(token);
      await refreshAccountState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate HealthKit API token');
    } finally {
      setTokenBusy(false);
    }
  }

  function handleCopyText(text: string, which: 'url' | 'token') {
    void navigator.clipboard.writeText(text);
    setCopiedKey(which);
    setTimeout(() => setCopiedKey((prev) => (prev === which ? null : prev)), 2000);
  }

  const existingMetricKeys = useMemo(() => {
    const set = new Set<string>();
    for (const m of metrics) {
      set.add(`${m.metric_name}|${m.recorded_date.slice(0, 10)}`);
    }
    return set;
  }, [metrics]);

  const hkNewMetricsToImport = useMemo(() => {
    if (!hkPreview) return [];
    return hkPreview.metrics.filter(
      (m) => !existingMetricKeys.has(`${m.metric_name}|${m.recorded_date}`),
    );
  }, [existingMetricKeys, hkPreview]);

  async function handleSelectAppleHealthFile(file: File | null) {
    if (!file) return;
    setHkParsing(true);
    setHkPreview(null);
    setError(null);
    setNotice(null);
    try {
      let sinceDate: string | null = null;
      if (hkLookbackYears !== 'all') {
        const d = new Date();
        d.setFullYear(d.getFullYear() - Number(hkLookbackYears));
        sinceDate = d.toISOString().slice(0, 10);
      }
      const parsed = await parseAppleHealthExportFile(file, { sinceDate });
      if (parsed.metrics.length === 0) {
        setError(
          'No supported HealthKit vitals or workouts were found in that file for the selected timeframe.',
        );
      } else {
        setHkPreview(parsed);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse Apple Health export');
    } finally {
      setHkParsing(false);
    }
  }

  async function handleCommitAppleHealthImport() {
    if (!household || !user || !dek || hkNewMetricsToImport.length === 0) return;
    setHkImporting(true);
    setError(null);
    setNotice(null);
    const total = hkNewMetricsToImport.length;
    let savedSoFar = 0;
    setHkImportProgress({ done: 0, total });
    try {
      const supabase = getSupabaseBrowserClient();
      await createEncryptedMetricsBatch(
        supabase,
        household.id,
        user.id,
        dek,
        hkNewMetricsToImport.map((m) => ({
          recorded_date: m.recorded_date,
          source: m.source,
          category: m.category,
          metric_name: m.metric_name,
          metric_value: m.metric_value,
          unit: m.unit,
          ref_low: null,
          ref_high: null,
        })),
        {
          batchSize: 200,
          onProgress: (done, batchTotal) => {
            savedSoFar = done;
            setHkImportProgress({ done, total: batchTotal });
          },
        },
      );
      setHkPreview(null);
      invalidateMetricsCache(dek, household.id);
      setNotice(
        `Encrypted and imported ${total.toLocaleString()} daily Apple Health metrics into your vault.`,
      );
      await loadData(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to import Apple Health metrics';
      if (savedSoFar > 0) {
        await loadData();
        setError(
          `${msg} (${savedSoFar.toLocaleString()} of ${total.toLocaleString()} metrics were saved — click import again to resume the remaining metrics.)`,
        );
      } else {
        setError(msg);
      }
    } finally {
      setHkImporting(false);
      setHkImportProgress(null);
    }
  }

  const vitalsSummary = useMemo(
    () => computeVitalsSnapshot(metrics, healthPrefs),
    [healthPrefs, metrics],
  );

  const hasCombinedBp = useMemo(() => {
    let hasSys = false;
    let hasDia = false;
    for (const m of metrics) {
      if (m.metric_name === 'Blood Pressure (Systolic)') hasSys = true;
      else if (m.metric_name === 'Blood Pressure (Diastolic)') hasDia = true;
      if (hasSys && hasDia) return true;
    }
    return false;
  }, [metrics]);

  const chartMetrics = useMemo(() => {
    if (selectedMetricName === 'Blood Pressure' && hasCombinedBp) {
      return metrics.filter((m) => m.metric_name === 'Blood Pressure (Systolic)');
    }
    return metrics.filter((m) => m.metric_name === selectedMetricName);
  }, [hasCombinedBp, metrics, selectedMetricName]);

  const secondaryChartMetrics = useMemo(() => {
    if (selectedMetricName === 'Blood Pressure' && hasCombinedBp) {
      return metrics.filter((m) => m.metric_name === 'Blood Pressure (Diastolic)');
    }
    return undefined;
  }, [hasCombinedBp, metrics, selectedMetricName]);

  async function handleImportHealthKit() {
    if (!household || !user || !dek) return;
    setError(null);
    setNotice(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const count = await importPendingHealthKitItems(supabase, household, user.id, dek);
      invalidateMetricsCache(dek, household.id);
      setNotice(`Decrypted and imported ${count} Apple HealthKit metrics into your vault.`);
      await loadData(true);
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
      invalidateMetricsCache(dek, household.id);
      setSelectedMetricName(mName.trim());
      await loadData(true);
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

      const brief = buildStructuredHealthBrief(
        recentMetrics,
        recentEncounters,
        healthPrefs,
        windowDays,
      );

      const settings = loadLocalAiSettings();
      const { modelName, markdown } = await generateHealthInsightWithOllama(settings, {
        timeWindowDays: windowDays,
        promptFocus,
        structuredBrief: brief.briefMarkdown,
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

        {/* Vitals Snapshot Grid + Correlated Shift Status */}
        {!loading && vitalsSummary.cards.length > 0 && (
          <section className="space-y-3">
            {vitalsSummary.hasCorrelatedShift && (
              <div
                className="rounded-xl border px-4 py-3 text-sm"
                style={{
                  backgroundColor: 'var(--status-amber-bg)',
                  borderColor: 'var(--status-amber-border)',
                  color: 'var(--status-amber)',
                }}
              >
                <strong>Multi-metric shift detected:</strong>{' '}
                {vitalsSummary.outlierCards.map((c) => c.metricName).join(', ')} are
                currently outside their 30-day personal baseline or healthy range.
              </div>
            )}
            <VitalsSnapshotGrid
              cards={vitalsSummary.cards}
              selectedMetricName={selectedMetricName}
              onSelectMetric={setSelectedMetricName}
            />
          </section>
        )}

        {/* Trend Chart */}
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Activity className="h-5 w-5 text-[#0F5132]" />
              <h2 className="text-lg font-semibold text-[#0F172A]">Encrypted metric trends</h2>
              {historyProgress && (
                <span className="text-xs tabular-nums text-[#475569]">
                  Loading history ({historyProgress.loaded.toLocaleString()}
                  {historyProgress.total ? ` / ${historyProgress.total.toLocaleString()}` : ''})...
                </span>
              )}
            </div>
          </div>

          {loading ? (
            <div className="rounded-xl border border-[#E2E6EC] bg-white p-6 text-sm text-[#475569]">
              Decrypting longitudinal metrics...
            </div>
          ) : (
            <MetricTrendChart
              title={selectedMetricName || 'Health Metrics'}
              metrics={chartMetrics}
              secondaryMetrics={secondaryChartMetrics}
              prefs={healthPrefs}
              onSavePrefs={handleSaveHealthPrefs}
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

          <div className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm">
            {/* Apple Health export.zip / export.xml Backfill Importer */}
            <div className="space-y-2.5 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[#0F172A]">
                    Apple Health History Import (export.zip / export.xml)
                  </h3>
                  <p className="text-xs text-[#475569]">
                    On iPhone: <strong>Health → Profile → Export All Health Data</strong>, then
                    drop <code className="rounded bg-white px-1">export.zip</code> here. Parsed
                    100% locally &amp; aggregated by day.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={hkLookbackYears}
                  disabled={hkParsing || hkImporting}
                  onChange={(e) =>
                    setHkLookbackYears(e.target.value as '1' | '2' | '5' | 'all')
                  }
                  aria-label="Apple Health import timeframe"
                  className="rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#0F172A]"
                >
                  <option value="1">Last 1 year</option>
                  <option value="2">Last 2 years</option>
                  <option value="5">Last 5 years</option>
                  <option value="all">All history</option>
                </select>

                <label className="hl-transition inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-[#0F5132] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0B3D26]">
                  <FileUp className="h-3.5 w-3.5" />
                  {hkParsing ? 'Scanning export...' : 'Choose export.zip / export.xml'}
                  <input
                    type="file"
                    accept=".zip,.xml"
                    disabled={hkParsing || hkImporting}
                    onChange={(e) => {
                      void handleSelectAppleHealthFile(e.target.files?.[0] ?? null);
                      e.target.value = '';
                    }}
                    className="hidden"
                  />
                </label>
              </div>

              {hkPreview && (
                <div className="space-y-2.5 rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] p-3 text-xs">
                  <p className="font-semibold text-[#0F5132]">
                    Found {hkPreview.metrics.length} daily metrics (
                    {hkPreview.totalRawSamplesMatched.toLocaleString()} raw samples
                    {hkPreview.dateRange
                      ? ` · ${hkPreview.dateRange.min} to ${hkPreview.dateRange.max}`
                      : ''}
                    )
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(hkPreview.countsByMetric).map(([name, cnt]) => (
                      <span
                        key={name}
                        className="rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-[#0F172A]"
                      >
                        {name}: {cnt}d
                      </span>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={hkImporting || hkNewMetricsToImport.length === 0}
                      onClick={() => void handleCommitAppleHealthImport()}
                      className="rounded-lg bg-[#0F5132] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                    >
                      {hkImporting && hkImportProgress
                        ? `Encrypting ${hkImportProgress.done} / ${hkImportProgress.total}...`
                        : hkNewMetricsToImport.length === 0
                          ? 'All metrics already imported'
                          : `Encrypt & import ${hkNewMetricsToImport.length} new daily metrics`}
                    </button>
                    <button
                      type="button"
                      disabled={hkImporting}
                      onClick={() => setHkPreview(null)}
                      className="rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#475569] hover:text-[#0F172A]"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E2E6EC] pt-3">
              <div>
                <h3 className="text-base font-semibold text-[#0F172A]">
                  Apple HealthKit Shortcut sync
                </h3>
                <p className="text-xs text-[#475569]">
                  {profile?.inbox_api_token_hash
                    ? 'An inbox Bearer token is active on your account.'
                    : 'Generate a Bearer token to connect your iPhone Shortcut.'}
                </p>
              </div>
              <button
                type="button"
                disabled={tokenBusy}
                onClick={() => void handleGenerateHealthKitToken()}
                className="hl-transition inline-flex items-center gap-1.5 rounded-lg bg-[#0F5132] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
              >
                <KeyRound className="h-3.5 w-3.5" />
                {tokenBusy
                  ? 'Generating...'
                  : profile?.inbox_api_token_hash
                    ? 'Rotate Bearer token'
                    : 'Generate Bearer token'}
              </button>
            </div>

            {newApiToken && (
              <div className="space-y-1.5 rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[#0F5132]">
                    Copy your Bearer token now (shown once):
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopyText(newApiToken, 'token')}
                    className="inline-flex items-center gap-1 rounded border border-[#BBF7D0] bg-white px-2 py-0.5 text-[11px] font-medium text-[#0F5132] hover:bg-[#F7F8F9]"
                  >
                    {copiedKey === 'token' ? (
                      <>
                        <Check className="h-3 w-3" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        Copy token
                      </>
                    )}
                  </button>
                </div>
                <code className="block break-all rounded bg-white px-2.5 py-1.5 font-mono text-[11px] text-[#0F172A] select-all">
                  {newApiToken}
                </code>
              </div>
            )}

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs text-[#475569]">
                <span>Endpoint (reachable from iPhone Shortcuts):</span>
                <button
                  type="button"
                  onClick={() => handleCopyText(`${originUrl}/api/inbox/healthkit`, 'url')}
                  className="inline-flex items-center gap-1 rounded border border-[#E2E6EC] bg-white px-2 py-0.5 text-[11px] font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
                >
                  {copiedKey === 'url' ? (
                    <>
                      <Check className="h-3 w-3 text-[#0F5132]" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      Copy URL
                    </>
                  )}
                </button>
              </div>
              <code className="block break-all rounded-lg bg-[#EEF1F4] px-3 py-2 font-mono text-xs text-[#0F172A]">
                POST {originUrl}/api/inbox/healthkit
              </code>
            </div>

            <details className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] px-3 py-2 text-xs text-[#475569]">
              <summary className="cursor-pointer font-medium text-[#0F172A]">
                iOS Shortcuts setup steps (5 steps)
              </summary>
              <ol className="mt-2 list-decimal space-y-1 pl-4">
                <li>
                  Open the Apple <strong>Shortcuts</strong> app on iPhone and create a new
                  Shortcut (or a daily Personal Automation at e.g. 8:00 AM).
                </li>
                <li>
                  Add <strong>Find Health Samples</strong> (e.g. <em>Heart Rate Variability</em>,{' '}
                  <em>Resting Heart Rate</em>, or <em>Cardio Fitness / VO2Max</em>) for the last 7
                  days.
                </li>
                <li>
                  Add <strong>Get Contents of URL</strong> set to the endpoint above with Method{' '}
                  <strong>POST</strong>.
                </li>
                <li>
                  Under <strong>Headers</strong>, add{' '}
                  <code className="rounded bg-white px-1">Authorization</code> ={' '}
                  <code className="rounded bg-white px-1">Bearer hl_inbox_...</code> and{' '}
                  <code className="rounded bg-white px-1">Content-Type</code> ={' '}
                  <code className="rounded bg-white px-1">application/json</code>.
                </li>
                <li>
                  Set <strong>Request Body</strong> to <strong>File / JSON</strong> matching the
                  payload below. Incoming metrics are RSA-encrypted in transit and appear above for
                  one-click decrypt &amp; import.
                </li>
              </ol>
            </details>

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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sparkles className="h-5 w-5 text-[#0F5132]" />
              <h2 className="text-lg font-semibold text-[#0F172A]">
                Local Ollama longitudinal insights
              </h2>
            </div>
            <span className="text-xs text-[#475569]">
              Pre-computes 30d baselines, healthy/BMI ranges, and cross-metric correlations locally
            </span>
          </div>

          <details className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-3.5 text-xs">
            <summary className="cursor-pointer font-medium text-[#0F172A]">
              Personal health context (stored locally, included in AI prompts)
            </summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label className="block font-medium text-[#0F172A]">Birth year (opt.)</label>
                <input
                  type="number"
                  min={1900}
                  max={2026}
                  placeholder="e.g. 1988"
                  value={healthPrefs.birthYear ?? ''}
                  onChange={(e) => {
                    const val = e.target.value.trim() === '' ? null : Number(e.target.value);
                    handleSaveHealthPrefs({
                      ...healthPrefs,
                      birthYear: val !== null && Number.isFinite(val) ? val : null,
                    });
                  }}
                  className="mt-1 w-full rounded-md border border-[#E2E6EC] bg-white px-2.5 py-1.5 tabular-nums"
                />
              </div>
              <div>
                <label className="block font-medium text-[#0F172A]">Biological sex (opt.)</label>
                <select
                  value={healthPrefs.biologicalSex ?? ''}
                  onChange={(e) =>
                    handleSaveHealthPrefs({
                      ...healthPrefs,
                      biologicalSex:
                        e.target.value === 'female' ||
                        e.target.value === 'male' ||
                        e.target.value === 'other'
                          ? e.target.value
                          : null,
                    })
                  }
                  className="mt-1 w-full rounded-md border border-[#E2E6EC] bg-white px-2.5 py-1.5"
                >
                  <option value="">Prefer not to say</option>
                  <option value="female">Female</option>
                  <option value="male">Male</option>
                  <option value="other">Other</option>
                </select>
              </div>
              <div>
                <label className="block font-medium text-[#0F172A]">Health goals (opt.)</label>
                <input
                  type="text"
                  placeholder="e.g. Lower resting HR, 150-155 lb"
                  value={healthPrefs.healthGoals ?? ''}
                  onChange={(e) =>
                    handleSaveHealthPrefs({ ...healthPrefs, healthGoals: e.target.value })
                  }
                  className="mt-1 w-full rounded-md border border-[#E2E6EC] bg-white px-2.5 py-1.5"
                />
              </div>
              <div>
                <label className="block font-medium text-[#0F172A]">
                  Medications / conditions (opt.)
                </label>
                <input
                  type="text"
                  placeholder="e.g. None, or levothyroxine"
                  value={healthPrefs.medicationsNotes ?? ''}
                  onChange={(e) =>
                    handleSaveHealthPrefs({ ...healthPrefs, medicationsNotes: e.target.value })
                  }
                  className="mt-1 w-full rounded-md border border-[#E2E6EC] bg-white px-2.5 py-1.5"
                />
              </div>
            </div>
          </details>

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
                  <FormattedInsightMarkdown markdown={ins.insight_markdown} />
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
                            invalidateMetricsCache(dek, household.id);
                            await loadData(true);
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
