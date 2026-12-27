import type { DocumentType, EncounterCategory, PlanType } from '@/types/database';
import { stripEobBoilerplate } from './eobParser';
import { validateLocalOllamaUrl, type LocalAiSettings } from './settings';

export interface OllamaModelDetail {
  name: string;
  sizeBytes: number;
  parameterSize?: string;
  quantization?: string;
}

export interface OllamaHealthResult {
  ok: boolean;
  models: string[];
  modelDetails?: OllamaModelDetail[];
  error?: string;
}

export interface ExtractedEncounterDraft {
  service_date: string;
  patient_name: string;
  provider: string;
  category: EncounterCategory;
  is_preventive: boolean;
  service_description: string;
  visit_summary: string;
  cpt_codes: string;
  diagnosis_codes: string;
  claim_id: string;
  billed_amount: number | null;
  allowed_amount: number | null;
  insurance_paid: number | null;
  deductible_applied: number | null;
  coinsurance_applied: number | null;
  copay_applied: number | null;
  patient_responsibility: number;
  doc_type: DocumentType;
}

const VALID_CATEGORIES = new Set<EncounterCategory>([
  'doctor_clinic',
  'specialist',
  'pt_rehab',
  'hospital',
  'lab_imaging',
  'rx',
  'dental_vision',
  'mental_health',
  'premium',
  'other',
]);

const VALID_DOC_TYPES = new Set<DocumentType>([
  'itemized_receipt',
  'eob',
  'payment_proof',
  'lmn',
  'avs_summary',
  'lab_report',
  'other',
]);

export const EXTRACTION_JSON_SCHEMA = {
  type: 'object',
  properties: {
    service_date: { type: 'string' },
    patient_name: { type: 'string' },
    provider: { type: 'string' },
    category: { type: 'string' },
    is_preventive: { type: 'boolean' },
    service_description: { type: 'string' },
    visit_summary: { type: 'string' },
    cpt_codes: { type: 'string' },
    diagnosis_codes: { type: 'string' },
    claim_id: { type: 'string' },
    billed_amount: { type: ['number', 'null'] },
    allowed_amount: { type: ['number', 'null'] },
    insurance_paid: { type: ['number', 'null'] },
    deductible_applied: { type: ['number', 'null'] },
    coinsurance_applied: { type: ['number', 'null'] },
    copay_applied: { type: ['number', 'null'] },
    patient_responsibility: { type: 'number' },
    doc_type: { type: 'string' },
  },
  required: ['service_date', 'provider', 'service_description', 'patient_responsibility', 'doc_type'],
} as const;

export async function checkOllamaHealth(baseUrl: string): Promise<OllamaHealthResult> {
  try {
    const safeOrigin = validateLocalOllamaUrl(baseUrl);
    const resp = await fetch(`${safeOrigin}/api/tags`, { method: 'GET' });
    if (!resp.ok) {
      return { ok: false, models: [], modelDetails: [], error: `Ollama returned HTTP ${resp.status}` };
    }
    const data = (await resp.json()) as {
      models?: Array<{
        name?: string;
        size?: number;
        details?: { parameter_size?: string; quantization_level?: string };
      }>;
    };
    const modelDetails: OllamaModelDetail[] = [];
    for (const m of data.models ?? []) {
      if (!m.name) continue;
      modelDetails.push({
        name: m.name,
        sizeBytes: typeof m.size === 'number' && Number.isFinite(m.size) ? m.size : 0,
        parameterSize: m.details?.parameter_size,
        quantization: m.details?.quantization_level,
      });
    }
    const models = modelDetails.map((m) => m.name);
    return { ok: true, models, modelDetails };
  } catch (err) {
    return {
      ok: false,
      models: [],
      modelDetails: [],
      error:
        err instanceof Error
          ? err.message
          : 'Could not reach local Ollama at http://localhost:11434',
    };
  }
}

export async function deleteOllamaModel(baseUrl: string, modelName: string): Promise<void> {
  const safeOrigin = validateLocalOllamaUrl(baseUrl);
  const trimmed = modelName.trim();
  if (!trimmed) throw new Error('Model name is required');
  const resp = await fetch(`${safeOrigin}/api/delete`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: trimmed }),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Failed to delete model ${trimmed} (HTTP ${resp.status}${text ? `: ${text}` : ''})`);
  }
}

function toNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : null;
}

export function normalizeExtractedDraft(raw: Record<string, unknown>): ExtractedEncounterDraft {
  const today = new Date().toISOString().slice(0, 10);
  const rawDate = typeof raw.service_date === 'string' ? raw.service_date.slice(0, 10) : '';
  const service_date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : today;

  const rawCategory = String(raw.category ?? 'other') as EncounterCategory;
  const category = VALID_CATEGORIES.has(rawCategory) ? rawCategory : 'other';

  const rawDocType = String(raw.doc_type ?? 'eob') as DocumentType;
  const doc_type = VALID_DOC_TYPES.has(rawDocType) ? rawDocType : 'eob';

  return {
    service_date,
    patient_name: String(raw.patient_name ?? '').trim(),
    provider: String(raw.provider ?? '').trim(),
    category,
    is_preventive: Boolean(raw.is_preventive),
    service_description: String(raw.service_description ?? '').trim(),
    visit_summary: String(raw.visit_summary ?? '').trim(),
    cpt_codes: String(raw.cpt_codes ?? '').trim(),
    diagnosis_codes: String(raw.diagnosis_codes ?? '').trim(),
    claim_id: String(raw.claim_id ?? '').trim(),
    billed_amount: toNullableNumber(raw.billed_amount),
    allowed_amount: toNullableNumber(raw.allowed_amount),
    insurance_paid: toNullableNumber(raw.insurance_paid),
    deductible_applied: toNullableNumber(raw.deductible_applied),
    coinsurance_applied: toNullableNumber(raw.coinsurance_applied),
    copay_applied: toNullableNumber(raw.copay_applied),
    patient_responsibility: toNullableNumber(raw.patient_responsibility) ?? 0,
    doc_type,
  };
}

export async function extractDocumentWithOllama(
  settings: LocalAiSettings,
  input: { text?: string; imageBase64?: string },
): Promise<ExtractedEncounterDraft> {
  const safeOrigin = validateLocalOllamaUrl(settings.ollamaBaseUrl);
  const useVision = Boolean(input.imageBase64);
  const model = useVision ? settings.visionModel : settings.textModel;

  const systemPrompt = [
    'You extract structured medical billing / EOB / receipt fields into strict JSON.',
    'Rules:',
    '1. service_date MUST be the Date of Service (YYYY-MM-DD), NOT the statement/letter print date.',
    '2. Extract patient_name, provider, and claim_id cleanly.',
    '3. patient_responsibility is "Your Total Responsibility" / what the patient actually owes (0 if $0.00). Never confuse Provider/Network Discount with patient responsibility or insurance paid.',
    '4. Put a concise summary of services in service_description, and list every line item (date, service, billed, discount, allowed, plan payment) plus Claim Remarks in visit_summary.',
    '5. Use null for missing numeric breakdown fields. Never invent numbers or placeholder IDs.',
    '6. If this is a payment receipt ("Payment Complete", card/portal payment confirmation), set doc_type="payment_proof", patient_responsibility to the exact payment amount, claim_id="", and billed_amount/allowed_amount/insurance_paid to null.',
  ].join('\n');

  const cleanedText = input.text ? stripEobBoilerplate(input.text) : '';
  const userContent = useVision
    ? 'Extract the healthcare encounter, patient name, provider, Date of Service, EOB dollar amounts, itemized line items, CPT/diagnosis codes, and document type from this image.'
    : `Extract the healthcare encounter, patient name, provider, Date of Service, EOB dollar amounts, itemized line items, CPT/diagnosis codes, and document type from this document text:\n\n${cleanedText}`;

  const message: { role: 'user'; content: string; images?: string[] } = {
    role: 'user',
    content: userContent,
  };
  if (input.imageBase64) {
    message.images = [input.imageBase64];
  }

  const resp = await fetch(`${safeOrigin}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      format: EXTRACTION_JSON_SCHEMA,
      messages: [{ role: 'system', content: systemPrompt }, message],
    }),
  });

  if (!resp.ok) {
    throw new Error(`Ollama extraction failed (HTTP ${resp.status})`);
  }

  const data = (await resp.json()) as { message?: { content?: string } };
  const content = data.message?.content?.trim();
  if (!content) {
    throw new Error('Ollama returned an empty response');
  }

  const parsed = JSON.parse(content) as Record<string, unknown>;
  return normalizeExtractedDraft(parsed);
}

export async function generateHealthInsightWithOllama(
  settings: LocalAiSettings,
  input: {
    timeWindowDays: number;
    promptFocus: string;
    structuredBrief?: string;
    metrics: ReadonlyArray<{
      recorded_date: string;
      category: string;
      metric_name: string;
      metric_value: number;
      unit: string;
      ref_low?: number | null;
      ref_high?: number | null;
    }>;
    encounters: ReadonlyArray<{
      service_date: string;
      category: string;
      service_description: string;
    }>;
  },
): Promise<{ modelName: string; markdown: string }> {
  const safeOrigin = validateLocalOllamaUrl(settings.ollamaBaseUrl);
  const modelName = settings.textModel;

  const systemPrompt =
    'You are a personal health data analyst running 100% locally. Interpret the pre-computed statistical baselines, healthy/BMI ranges, trend slopes, cross-metric correlations, and clinical encounters into clear, actionable markdown with 3 short sections: Key Findings, Cross-Metric Patterns, and Questions for Your Next Doctor Visit. Cite exact numbers from the brief. Do not diagnose.';

  let userPrompt: string;
  if (input.structuredBrief && input.structuredBrief.trim().length > 0) {
    userPrompt = [`Focus: ${input.promptFocus}`, '', input.structuredBrief].join('\n');
  } else {
    const metricLines = input.metrics
      .slice(0, 120)
      .map(
        (m) =>
          `- ${m.recorded_date} | ${m.category} | ${m.metric_name}: ${m.metric_value} ${m.unit}` +
          (m.ref_low != null || m.ref_high != null
            ? ` (ref ${m.ref_low ?? '?'}–${m.ref_high ?? '?'})`
            : ''),
      )
      .join('\n');

    const encounterLines = input.encounters
      .slice(0, 40)
      .map((e) => `- ${e.service_date} | ${e.category} | ${e.service_description}`)
      .join('\n');

    userPrompt = [
      `Focus: ${input.promptFocus}`,
      `Window: Last ${input.timeWindowDays} days`,
      '',
      'Longitudinal Metrics:',
      metricLines || '(None recorded in this window)',
      '',
      'Clinical Encounters:',
      encounterLines || '(None recorded in this window)',
    ].join('\n');
  }

  const resp = await fetch(`${safeOrigin}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: modelName,
      stream: false,
      options: {
        num_ctx: 8192,
        temperature: 0.2,
      },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });

  if (!resp.ok) {
    throw new Error(`Ollama insight generation failed (HTTP ${resp.status})`);
  }

  const data = (await resp.json()) as { message?: { content?: string } };
  const markdown = data.message?.content?.trim();
  if (!markdown) {
    throw new Error('Ollama returned an empty insight report');
  }

  return { modelName, markdown };
}

export interface ExtractedPlanAiResult {
  plan_year: number | null;
  carrier_name: string | null;
  plan_name: string | null;
  plan_type: PlanType | null;
  monthly_premium: number | null;
  estimated_monthly_aptc: number | null;
  employer_hsa_seed: number | null;
  annual_deductible_individual: number | null;
  annual_deductible_family: number | null;
  oop_max_individual: number | null;
  oop_max_family: number | null;
  coinsurance_rate: number | null;
  copay_doctor: number | null;
  copay_specialist: number | null;
  copay_rx: number | null;
}

const PLAN_JSON_SCHEMA = {
  type: 'object',
  properties: {
    plan_year: { type: ['number', 'null'] },
    carrier_name: { type: ['string', 'null'] },
    plan_name: { type: ['string', 'null'] },
    plan_type: { type: ['string', 'null'] },
    monthly_premium: { type: ['number', 'null'] },
    estimated_monthly_aptc: { type: ['number', 'null'] },
    employer_hsa_seed: { type: ['number', 'null'] },
    annual_deductible_individual: { type: ['number', 'null'] },
    annual_deductible_family: { type: ['number', 'null'] },
    oop_max_individual: { type: ['number', 'null'] },
    oop_max_family: { type: ['number', 'null'] },
    coinsurance_rate: { type: ['number', 'null'] },
    copay_doctor: { type: ['number', 'null'] },
    copay_specialist: { type: ['number', 'null'] },
    copay_rx: { type: ['number', 'null'] },
  },
} as const;

const VALID_PLAN_TYPES = new Set<PlanType>(['HDHP_HSA', 'PPO', 'EPO', 'HMO']);

export async function extractPlanWithOllama(
  settings: LocalAiSettings,
  input: { text: string },
): Promise<ExtractedPlanAiResult> {
  const safeOrigin = validateLocalOllamaUrl(settings.ollamaBaseUrl);
  const systemPrompt =
    'You extract health insurance plan Summary of Benefits and Coverage (SBC) and premium statement details into strict JSON. plan_type must be one of HDHP_HSA, PPO, EPO, HMO, or null. coinsurance_rate must be a decimal between 0 and 1 (e.g. 0.2 for 20%). Use null if missing; never invent numbers.';

  const resp = await fetch(`${safeOrigin}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: settings.textModel,
      stream: false,
      format: PLAN_JSON_SCHEMA,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `Extract insurance plan terms and premiums from this document text:\n\n${input.text.slice(0, 14000)}`,
        },
      ],
    }),
  });

  if (!resp.ok) {
    throw new Error(`Ollama plan extraction failed (HTTP ${resp.status})`);
  }

  const data = (await resp.json()) as { message?: { content?: string } };
  const content = data.message?.content?.trim();
  if (!content) {
    throw new Error('Ollama returned an empty response');
  }

  const raw = JSON.parse(content) as Record<string, unknown>;
  const rawPlanType = typeof raw.plan_type === 'string' ? raw.plan_type.trim().toUpperCase() : '';
  const plan_type = VALID_PLAN_TYPES.has(rawPlanType as PlanType) ? (rawPlanType as PlanType) : null;

  let coinsurance = toNullableNumber(raw.coinsurance_rate);
  if (coinsurance !== null && coinsurance > 1 && coinsurance <= 100) {
    coinsurance = Math.round(coinsurance) / 100;
  }

  return {
    plan_year: toNullableNumber(raw.plan_year),
    carrier_name: typeof raw.carrier_name === 'string' && raw.carrier_name.trim() ? raw.carrier_name.trim() : null,
    plan_name: typeof raw.plan_name === 'string' && raw.plan_name.trim() ? raw.plan_name.trim() : null,
    plan_type,
    monthly_premium: toNullableNumber(raw.monthly_premium),
    estimated_monthly_aptc: toNullableNumber(raw.estimated_monthly_aptc),
    employer_hsa_seed: toNullableNumber(raw.employer_hsa_seed),
    annual_deductible_individual: toNullableNumber(raw.annual_deductible_individual),
    annual_deductible_family: toNullableNumber(raw.annual_deductible_family),
    oop_max_individual: toNullableNumber(raw.oop_max_individual),
    oop_max_family: toNullableNumber(raw.oop_max_family),
    coinsurance_rate: coinsurance,
    copay_doctor: toNullableNumber(raw.copay_doctor),
    copay_specialist: toNullableNumber(raw.copay_specialist),
    copay_rx: toNullableNumber(raw.copay_rx),
  };
}
