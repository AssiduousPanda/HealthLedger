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

export async function listDecryptedMetrics(
  supabase: SupabaseClient,
  householdId: string,
  dek: CryptoKey,
): Promise<LongitudinalMetric[]> {
  const { data, error } = await supabase
    .from('longitudinal_metrics')
    .select('*')
    .eq('household_id', householdId)
    .order('recorded_date', { ascending: false });

  if (error) throw new Error(error.message);
  const rows = (data ?? []) as LongitudinalMetricRow[];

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

export async function createEncryptedMetric(
  supabase: SupabaseClient,
  householdId: string,
  userId: string,
  dek: CryptoKey,
  input: CreateMetricInput,
): Promise<string> {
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

  const { error } = await supabase.from('longitudinal_metrics').insert({
    id,
    household_id: householdId,
    user_id: userId,
    recorded_date: input.recorded_date,
    source: input.source,
    category: input.category.trim(),
    payload_encrypted,
    encounter_id: input.encounter_id ?? null,
  });

  if (error) throw new Error(error.message);
  return id;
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
    for (const m of metrics) {
      await createEncryptedMetric(supabase, household.id, userId, dek, {
        recorded_date: m.recorded_date,
        source: m.source,
        category: m.category,
        metric_name: m.metric_name,
        metric_value: m.metric_value,
        unit: m.unit,
        ref_low: m.ref_low ?? null,
        ref_high: m.ref_high ?? null,
      });
      importedTotal++;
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
