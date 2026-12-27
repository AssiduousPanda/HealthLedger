import type { SupabaseClient } from '@supabase/supabase-js';
import {
  aadForColumn,
  decryptString,
  encryptString,
} from '@/lib/crypto/aes';
import { base64ToBytes } from '@/lib/crypto/encoding';
import { hybridDecryptFromInbox } from '@/lib/crypto/rsa';
import type {
  CopayRulesMap,
  HouseholdRow,
  InsurancePlanRow,
  LocalAiInsight,
  LocalAiInsightRow,
  LongitudinalMetric,
  LongitudinalMetricPayload,
  LongitudinalMetricRow,
  MetricSource,
  PendingInboxRow,
  PlanType,
} from '@/types/database';

// ============================================================
// Insurance Plans (Plan Rules Plaintext under Auth + RLS)
// ============================================================

export interface UpsertInsurancePlanInput {
  id?: string;
  plan_year: number;
  carrier_name: string;
  plan_name: string;
  plan_type: PlanType;
  is_active_plan: boolean;
  monthly_premium: number;
  estimated_monthly_aptc: number;
  employer_hsa_seed: number;
  annual_deductible_individual: number;
  annual_deductible_family: number | null;
  oop_max_individual: number;
  oop_max_family: number | null;
  coinsurance_rate: number;
  copay_rules_json: CopayRulesMap;
  sbc_storage_path?: string | null;
  sbc_encryption_iv?: string | null;
  benefit_booklet_storage_path?: string | null;
  benefit_booklet_encryption_iv?: string | null;
}

function normalizePlanMatchKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/\b(blueshield|blue\s*cross|blue\s*shield|policy|benefit\s*booklet|sbc)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function findMatchingSavedPlan(
  existingPlans: readonly InsurancePlanRow[],
  target: { plan_year: number; carrier_name: string; plan_name: string },
): InsurancePlanRow | null {
  const targetCarrier = normalizePlanMatchKey(target.carrier_name);
  const targetPlan = normalizePlanMatchKey(target.plan_name);

  for (const plan of existingPlans) {
    if (plan.plan_year !== target.plan_year) continue;
    const candCarrier = normalizePlanMatchKey(plan.carrier_name);
    if (!targetCarrier || !candCarrier) continue;
    const sameCarrier =
      candCarrier === targetCarrier ||
      candCarrier.includes(targetCarrier) ||
      targetCarrier.includes(candCarrier);
    if (!sameCarrier) continue;

    const candPlan = normalizePlanMatchKey(plan.plan_name);
    if (
      !targetPlan ||
      !candPlan ||
      candPlan === targetPlan ||
      candPlan.includes(targetPlan) ||
      targetPlan.includes(candPlan)
    ) {
      return plan;
    }
  }
  return null;
}

export async function listInsurancePlans(
  supabase: SupabaseClient,
  householdId: string,
): Promise<InsurancePlanRow[]> {
  const { data, error } = await supabase
    .from('insurance_plans')
    .select('*')
    .eq('household_id', householdId)
    .order('plan_year', { ascending: false })
    .order('created_at', { ascending: false });

  if (error) throw new Error(error.message);
  return ((data ?? []) as InsurancePlanRow[]).map((p) => ({
    ...p,
    monthly_premium: Number(p.monthly_premium),
    estimated_monthly_aptc: Number(p.estimated_monthly_aptc),
    employer_hsa_seed: Number(p.employer_hsa_seed),
    annual_deductible_individual: Number(p.annual_deductible_individual),
    annual_deductible_family:
      p.annual_deductible_family !== null ? Number(p.annual_deductible_family) : null,
    oop_max_individual: Number(p.oop_max_individual),
    oop_max_family: p.oop_max_family !== null ? Number(p.oop_max_family) : null,
    coinsurance_rate: Number(p.coinsurance_rate),
    copay_rules_json: p.copay_rules_json ?? {},
  }));
}

export async function upsertInsurancePlan(
  supabase: SupabaseClient,
  householdId: string,
  input: UpsertInsurancePlanInput,
): Promise<string> {
  const id = input.id ?? crypto.randomUUID();
  const payload = {
    id,
    household_id: householdId,
    plan_year: input.plan_year,
    carrier_name: input.carrier_name.trim(),
    plan_name: input.plan_name.trim(),
    plan_type: input.plan_type,
    is_active_plan: input.is_active_plan,
    monthly_premium: input.monthly_premium,
    estimated_monthly_aptc: input.estimated_monthly_aptc,
    employer_hsa_seed: input.employer_hsa_seed,
    annual_deductible_individual: input.annual_deductible_individual,
    annual_deductible_family: input.annual_deductible_family,
    oop_max_individual: input.oop_max_individual,
    oop_max_family: input.oop_max_family,
    coinsurance_rate: input.coinsurance_rate,
    copay_rules_json: input.copay_rules_json,
    ...(input.sbc_storage_path !== undefined ? { sbc_storage_path: input.sbc_storage_path } : {}),
    ...(input.sbc_encryption_iv !== undefined
      ? { sbc_encryption_iv: input.sbc_encryption_iv }
      : {}),
    ...(input.benefit_booklet_storage_path !== undefined
      ? { benefit_booklet_storage_path: input.benefit_booklet_storage_path }
      : {}),
    ...(input.benefit_booklet_encryption_iv !== undefined
      ? { benefit_booklet_encryption_iv: input.benefit_booklet_encryption_iv }
      : {}),
  };

  const { error } = input.id
    ? await supabase
        .from('insurance_plans')
        .update(payload)
        .eq('id', id)
        .eq('household_id', householdId)
    : await supabase.from('insurance_plans').insert(payload);

  if (error) throw new Error(error.message);
  return id;
}

export async function deleteInsurancePlan(
  supabase: SupabaseClient,
  householdId: string,
  planId: string,
): Promise<void> {
  const { error } = await supabase
    .from('insurance_plans')
    .delete()
    .eq('id', planId)
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
}

// ============================================================
// Longitudinal Metrics (Client-Side Encrypted Payload)
// ============================================================

export interface CreateMetricInput extends LongitudinalMetricPayload {
  recorded_date: string;
  source: MetricSource;
  category: string;
  encounter_id?: string | null;
}

const METRICS_PAGE_SIZE = 1000;
const METRICS_PARALLEL_PAGES = 5;
const METRICS_BATCH_SIZE = 200;
const METRICS_BATCH_MAX_ATTEMPTS = 3;

// In-memory cache keyed by active DEK (automatically GC'd on lock/sign-out)
const metricsMemoryCache = new WeakMap<CryptoKey, Map<string, LongitudinalMetric[]>>();

export function invalidateMetricsCache(dek: CryptoKey | null | undefined, householdId?: string): void {
  if (!dek) return;
  const byHh = metricsMemoryCache.get(dek);
  if (!byHh) return;
  if (householdId) byHh.delete(householdId);
  else byHh.clear();
}

function isTransientBatchError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('fetch') ||
    lower.includes('network') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('520') ||
    lower.includes('522') ||
    lower.includes('524') ||
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('connection') ||
    lower.includes('econnreset')
  );
}

async function decryptMetricRows(
  rows: readonly LongitudinalMetricRow[],
  dek: CryptoKey,
): Promise<LongitudinalMetric[]> {
  return Promise.all(
    rows.map(async (row) => {
      const jsonStr = await decryptString(
        dek,
        row.payload_encrypted,
        aadForColumn('longitudinal_metrics', 'payload_encrypted', row.id),
      );
      const parsed = JSON.parse(jsonStr) as LongitudinalMetricPayload;
      return {
        id: row.id,
        household_id: row.household_id,
        user_id: row.user_id,
        recorded_date: row.recorded_date,
        source: row.source,
        category: row.category,
        encounter_id: row.encounter_id,
        created_at: row.created_at,
        metric_name: parsed.metric_name,
        metric_value: Number(parsed.metric_value),
        unit: parsed.unit,
        ref_low: parsed.ref_low ?? null,
        ref_high: parsed.ref_high ?? null,
      };
    }),
  );
}

export async function listDecryptedMetrics(
  supabase: SupabaseClient,
  householdId: string,
  dek: CryptoKey,
  options?: {
    forceRefresh?: boolean;
    onChunk?: (metricsSoFar: LongitudinalMetric[], totalCount: number | null) => void;
  },
): Promise<LongitudinalMetric[]> {
  if (!options?.forceRefresh) {
    const cached = metricsMemoryCache.get(dek)?.get(householdId);
    if (cached) {
      options?.onChunk?.(cached, cached.length);
      return cached;
    }
  }

  const fetchPage = async (from: number, to: number, withCount: boolean) => {
    const { data, error, count } = await supabase
      .from('longitudinal_metrics')
      .select('*', withCount ? { count: 'exact' } : undefined)
      .eq('household_id', householdId)
      .order('recorded_date', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to);
    if (error) throw new Error(error.message);
    return {
      rows: (data ?? []) as LongitudinalMetricRow[],
      count: typeof count === 'number' ? count : null,
    };
  };

  const first = await fetchPage(0, METRICS_PAGE_SIZE - 1, true);
  if (first.rows.length === 0) {
    return [];
  }

  const results: LongitudinalMetric[] = await decryptMetricRows(first.rows, dek);
  const totalCount = first.count;
  options?.onChunk?.([...results], totalCount);

  if (first.rows.length >= METRICS_PAGE_SIZE) {
    if (totalCount !== null && totalCount > METRICS_PAGE_SIZE) {
      const offsets: number[] = [];
      for (let off = METRICS_PAGE_SIZE; off < totalCount; off += METRICS_PAGE_SIZE) {
        offsets.push(off);
      }

      for (let i = 0; i < offsets.length; i += METRICS_PARALLEL_PAGES) {
        const wave = offsets.slice(i, i + METRICS_PARALLEL_PAGES);
        const pages = await Promise.all(
          wave.map(async (off) => {
            const page = await fetchPage(off, off + METRICS_PAGE_SIZE - 1, false);
            return decryptMetricRows(page.rows, dek);
          }),
        );
        for (const dec of pages) {
          results.push(...dec);
        }
        options?.onChunk?.([...results], totalCount);
      }
    } else {
      let offset = first.rows.length;
      while (true) {
        const page = await fetchPage(offset, offset + METRICS_PAGE_SIZE - 1, false);
        if (page.rows.length === 0) break;
        const decryptedPage = await decryptMetricRows(page.rows, dek);
        results.push(...decryptedPage);
        options?.onChunk?.([...results], totalCount);
        if (page.rows.length < METRICS_PAGE_SIZE) break;
        offset += page.rows.length;
      }
    }
  }

  let byHh = metricsMemoryCache.get(dek);
  if (!byHh) {
    byHh = new Map();
    metricsMemoryCache.set(dek, byHh);
  }
  byHh.set(householdId, results);

  return results;
}

async function buildEncryptedMetricInsertRow(
  householdId: string,
  userId: string,
  dek: CryptoKey,
  input: CreateMetricInput,
) {
  const id = crypto.randomUUID();
  const payloadObj: LongitudinalMetricPayload = {
    metric_name: input.metric_name.trim(),
    metric_value: input.metric_value,
    unit: input.unit.trim(),
    ref_low: input.ref_low ?? null,
    ref_high: input.ref_high ?? null,
  };

  const payload_encrypted = await encryptString(
    dek,
    JSON.stringify(payloadObj),
    aadForColumn('longitudinal_metrics', 'payload_encrypted', id),
  );

  return {
    id,
    household_id: householdId,
    user_id: userId,
    recorded_date: input.recorded_date,
    source: input.source,
    category: input.category.trim(),
    payload_encrypted,
    encounter_id: input.encounter_id ?? null,
  };
}

export async function createEncryptedMetric(
  supabase: SupabaseClient,
  householdId: string,
  userId: string,
  dek: CryptoKey,
  input: CreateMetricInput,
): Promise<string> {
  const row = await buildEncryptedMetricInsertRow(householdId, userId, dek, input);

  const { error } = await supabase
    .from('longitudinal_metrics')
    .upsert(row, { onConflict: 'id', ignoreDuplicates: true });

  if (error) throw new Error(error.message);
  return row.id;
}

export async function createEncryptedMetricsBatch(
  supabase: SupabaseClient,
  householdId: string,
  userId: string,
  dek: CryptoKey,
  inputs: readonly CreateMetricInput[],
  options?: {
    batchSize?: number;
    onProgress?: (done: number, total: number) => void;
    retryDelayMs?: number;
  },
): Promise<number> {
  const total = inputs.length;
  if (total === 0) return 0;

  const batchSize = Math.max(1, options?.batchSize ?? METRICS_BATCH_SIZE);
  const baseRetryDelayMs = options?.retryDelayMs ?? 500;
  let done = 0;

  for (let i = 0; i < total; i += batchSize) {
    const slice = inputs.slice(i, i + batchSize);
    const rows = await Promise.all(
      slice.map((item) => buildEncryptedMetricInsertRow(householdId, userId, dek, item)),
    );

    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        const { error } = await supabase
          .from('longitudinal_metrics')
          .upsert(rows, { onConflict: 'id', ignoreDuplicates: true });

        if (!error) break;
        if (attempt >= METRICS_BATCH_MAX_ATTEMPTS || !isTransientBatchError(error.message)) {
          throw new Error(error.message);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt >= METRICS_BATCH_MAX_ATTEMPTS || !isTransientBatchError(msg)) {
          throw err instanceof Error ? err : new Error(msg);
        }
      }

      if (baseRetryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, baseRetryDelayMs * attempt));
      }
    }

    done += slice.length;
    options?.onProgress?.(done, total);
  }

  return done;
}

export async function deleteMetric(
  supabase: SupabaseClient,
  householdId: string,
  metricId: string,
): Promise<void> {
  const { error } = await supabase
    .from('longitudinal_metrics')
    .delete()
    .eq('id', metricId)
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
}

export async function countPendingHealthKitInbox(
  supabase: SupabaseClient,
  householdId: string,
): Promise<number> {
  const { count, error } = await supabase
    .from('pending_inbox')
    .select('id', { count: 'exact', head: true })
    .eq('household_id', householdId)
    .eq('source', 'healthkit')
    .eq('status', 'pending');

  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function importPendingHealthKitItems(
  supabase: SupabaseClient,
  household: Pick<HouseholdRow, 'id' | 'inbox_private_key_encrypted'>,
  userId: string,
  dek: CryptoKey,
): Promise<number> {
  const { data, error } = await supabase
    .from('pending_inbox')
    .select('*')
    .eq('household_id', household.id)
    .eq('source', 'healthkit')
    .eq('status', 'pending')
    .order('created_at', { ascending: true });

  if (error) throw new Error(error.message);
  const rows = (data ?? []) as PendingInboxRow[];
  if (rows.length === 0) return 0;

  const privateKeyPkcs8Base64 = await decryptString(
    dek,
    household.inbox_private_key_encrypted,
    aadForColumn('households', 'inbox_private_key_encrypted', household.id),
  );

  let importedTotal = 0;
  for (const row of rows) {
    if (!row.payload_encrypted) continue;
    const encryptedBytes = base64ToBytes(row.payload_encrypted);
    const { fileBytes } = await hybridDecryptFromInbox(
      privateKeyPkcs8Base64,
      row.id,
      row.wrapped_aes_key,
      encryptedBytes,
      row.metadata_encrypted,
    );

    const parsed = JSON.parse(new TextDecoder().decode(fileBytes)) as {
      metrics?: Array<{
        recorded_date: string;
        source: MetricSource;
        category: string;
        metric_name: string;
        metric_value: number;
        unit: string;
        ref_low?: number | null;
        ref_high?: number | null;
      }>;
    };

    const metrics = parsed.metrics ?? [];
    if (metrics.length > 0) {
      importedTotal += await createEncryptedMetricsBatch(
        supabase,
        household.id,
        userId,
        dek,
        metrics.map((m) => ({
          recorded_date: m.recorded_date,
          source: m.source,
          category: m.category,
          metric_name: m.metric_name,
          metric_value: m.metric_value,
          unit: m.unit,
          ref_low: m.ref_low ?? null,
          ref_high: m.ref_high ?? null,
        })),
      );
    }

    const { error: updErr } = await supabase
      .from('pending_inbox')
      .update({ status: 'processed' })
      .eq('id', row.id)
      .eq('household_id', household.id);
    if (updErr) throw new Error(updErr.message);
  }

  return importedTotal;
}

// ============================================================
// Local AI Insights (Client-Side Encrypted Markdown)
// ============================================================

export async function listDecryptedInsights(
  supabase: SupabaseClient,
  householdId: string,
  dek: CryptoKey,
): Promise<LocalAiInsight[]> {
  const { data, error } = await supabase
    .from('local_ai_insights')
    .select('*')
    .eq('household_id', householdId)
    .order('generated_at', { ascending: false });

  if (error) throw new Error(error.message);
  const rows = (data ?? []) as LocalAiInsightRow[];

  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      household_id: row.household_id,
      user_id: row.user_id,
      generated_at: row.generated_at,
      model_name: row.model_name,
      time_window_days: row.time_window_days,
      prompt_focus: row.prompt_focus,
      insight_markdown: await decryptString(
        dek,
        row.insight_markdown_encrypted,
        aadForColumn('local_ai_insights', 'insight_markdown_encrypted', row.id),
      ),
    })),
  );
}

export async function saveEncryptedInsight(
  supabase: SupabaseClient,
  householdId: string,
  userId: string,
  dek: CryptoKey,
  input: {
    model_name: string;
    time_window_days: number;
    prompt_focus: string;
    insight_markdown: string;
  },
): Promise<string> {
  const id = crypto.randomUUID();
  const insight_markdown_encrypted = await encryptString(
    dek,
    input.insight_markdown,
    aadForColumn('local_ai_insights', 'insight_markdown_encrypted', id),
  );

  const { error } = await supabase.from('local_ai_insights').insert({
    id,
    household_id: householdId,
    user_id: userId,
    model_name: input.model_name,
    time_window_days: input.time_window_days,
    prompt_focus: input.prompt_focus,
    insight_markdown_encrypted,
  });

  if (error) throw new Error(error.message);
  return id;
}

export async function deleteInsight(
  supabase: SupabaseClient,
  householdId: string,
  insightId: string,
): Promise<void> {
  const { error } = await supabase
    .from('local_ai_insights')
    .delete()
    .eq('id', insightId)
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
}
