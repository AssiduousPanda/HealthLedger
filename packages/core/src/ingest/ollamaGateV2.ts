/**
 * Strictly opt-in local Ollama assistant gate for M4 ingestion (`SPEC-v2.md` §7).
 * Deterministic parsing always runs first and succeeds 100% standalone when Ollama is off.
 * Only localhost loopback origins are permitted.
 */

import { mergeExtractedDrafts, stripEobBoilerplate } from '../../../../src/lib/ai/eobParser';
import { sanitizeEobBreakdownForAutoCommit, validateEobArithmetic } from '../../../../src/lib/ai/eobValidation';
import { validateLocalOllamaUrl } from '../../../../src/lib/ai/settings';
import type { EobClaimDraftV2 } from './parserRegistryV2';

export interface LocalAiConfigV2 {
  enabled: boolean;
  ollamaBaseUrl: string;
  textModel: string;
}

export const DEFAULT_LOCAL_AI_CONFIG_V2: LocalAiConfigV2 = {
  enabled: false,
  ollamaBaseUrl: 'http://localhost:11434',
  textModel: 'gemma3:4b',
};

const COMPACT_SCHEMA = {
  type: 'object',
  properties: {
    service_date: { type: 'string' },
    patient_name: { type: 'string' },
    provider: { type: 'string' },
    category: { type: 'string' },
    service_description: { type: 'string' },
    billed_amount: { type: ['number', 'null'] },
    allowed_amount: { type: ['number', 'null'] },
    insurance_paid: { type: ['number', 'null'] },
    deductible_applied: { type: ['number', 'null'] },
    coinsurance_applied: { type: ['number', 'null'] },
    copay_applied: { type: ['number', 'null'] },
    patient_responsibility: { type: 'number' },
  },
  required: ['service_date', 'provider', 'patient_responsibility'],
} as const;

export interface OllamaHealthCheckV2 {
  ok: boolean;
  models: string[];
  error?: string;
}

export async function probeLocalOllamaV2(baseUrl: string): Promise<OllamaHealthCheckV2> {
  try {
    const safeOrigin = validateLocalOllamaUrl(baseUrl);
    const resp = await fetch(`${safeOrigin}/api/tags`, { method: 'GET' });
    if (!resp.ok) {
      return { ok: false, models: [], error: `Ollama returned HTTP ${resp.status}` };
    }
    const json = (await resp.json()) as { models?: Array<{ name?: string }> };
    const models = (json.models ?? [])
      .map((m) => m.name ?? '')
      .filter((n) => n.length > 0);
    return { ok: true, models };
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: err instanceof Error ? err.message : 'Unable to reach local Ollama.',
    };
  }
}

export async function maybeAssistEobClaimWithOllamaV2(params: {
  config: LocalAiConfigV2;
  rawText: string;
  claim: EobClaimDraftV2;
  fetchImpl?: typeof fetch;
}): Promise<{ claim: EobClaimDraftV2; usedAi: boolean; modelUsed?: string }> {
  if (!params.config.enabled || params.claim.deterministicComplete) {
    return { claim: params.claim, usedAi: false };
  }
  const safeOrigin = validateLocalOllamaUrl(params.config.ollamaBaseUrl);
  const fetcher = params.fetchImpl ?? fetch;
  const trimmedText = stripEobBoilerplate(params.rawText).slice(0, 6000);

  const resp = await fetcher(`${safeOrigin}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: params.config.textModel,
      stream: false,
      format: COMPACT_SCHEMA,
      prompt: `Extract medical EOB billing fields as JSON. Leave unknown breakdown numbers null.\n\n${trimmedText}`,
    }),
  });
  if (!resp.ok) {
    return { claim: params.claim, usedAi: false };
  }
  const data = (await resp.json()) as { response?: string };
  if (!data.response) {
    return { claim: params.claim, usedAi: false };
  }
  const raw = JSON.parse(data.response) as Record<string, unknown>;
  const numOrNull = (v: unknown) => {
    const n = Number(v);
    return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n;
  };
  const aiDraft = {
    service_date: typeof raw.service_date === 'string' ? raw.service_date : params.claim.serviceDate,
    patient_name: typeof raw.patient_name === 'string' ? raw.patient_name : params.claim.patientName,
    provider: typeof raw.provider === 'string' ? raw.provider : params.claim.provider,
    category: params.claim.category,
    is_preventive: params.claim.isPreventive,
    service_description:
      typeof raw.service_description === 'string'
        ? raw.service_description
        : params.claim.serviceDescription,
    visit_summary: params.claim.visitSummary,
    cpt_codes: '',
    diagnosis_codes: '',
    claim_id: params.claim.claimId,
    billed_amount: numOrNull(raw.billed_amount),
    allowed_amount: numOrNull(raw.allowed_amount),
    insurance_paid: numOrNull(raw.insurance_paid),
    deductible_applied: numOrNull(raw.deductible_applied),
    coinsurance_applied: numOrNull(raw.coinsurance_applied),
    copay_applied: numOrNull(raw.copay_applied),
    patient_responsibility: numOrNull(raw.patient_responsibility) ?? params.claim.patientResponsibilityCents / 100,
    doc_type: 'eob' as const,
  };

  const merged = mergeExtractedDrafts(
    {
      service_date: params.claim.serviceDate,
      patient_name: params.claim.patientName,
      provider: params.claim.provider,
      category: params.claim.category,
      is_preventive: params.claim.isPreventive,
      service_description: params.claim.serviceDescription,
      visit_summary: params.claim.visitSummary,
      claim_id: params.claim.claimId,
      billed_amount: params.claim.billedCents !== null ? params.claim.billedCents / 100 : null,
      allowed_amount: params.claim.allowedCents !== null ? params.claim.allowedCents / 100 : null,
      insurance_paid: params.claim.insurancePaidCents !== null ? params.claim.insurancePaidCents / 100 : null,
      deductible_applied: params.claim.deductibleCents !== null ? params.claim.deductibleCents / 100 : null,
      coinsurance_applied: params.claim.coinsuranceCents !== null ? params.claim.coinsuranceCents / 100 : null,
      copay_applied: params.claim.copayCents !== null ? params.claim.copayCents / 100 : null,
      patient_responsibility: params.claim.patientResponsibilityCents / 100,
      lineItems: [],
      remarks: params.claim.remarks,
      confidentFields: [],
    },
    aiDraft,
  );
  const sanitized = sanitizeEobBreakdownForAutoCommit({
    billed_amount: merged.billed_amount,
    allowed_amount: merged.allowed_amount,
    insurance_paid: merged.insurance_paid,
    deductible_applied: merged.deductible_applied,
    coinsurance_applied: merged.coinsurance_applied,
    copay_applied: merged.copay_applied,
    patient_responsibility: merged.patient_responsibility,
  });
  const val = validateEobArithmetic(sanitized);

  return {
    usedAi: true,
    modelUsed: params.config.textModel,
    claim: {
      ...params.claim,
      serviceDate: merged.service_date || params.claim.serviceDate,
      patientName: merged.patient_name || params.claim.patientName,
      provider: merged.provider || params.claim.provider,
      serviceDescription: merged.service_description || params.claim.serviceDescription,
      billedCents: sanitized.billed_amount !== null ? Math.round(sanitized.billed_amount * 100) : null,
      allowedCents: sanitized.allowed_amount !== null ? Math.round(sanitized.allowed_amount * 100) : null,
      insurancePaidCents:
        sanitized.insurance_paid !== null ? Math.round(sanitized.insurance_paid * 100) : null,
      deductibleCents:
        sanitized.deductible_applied !== null ? Math.round(sanitized.deductible_applied * 100) : null,
      coinsuranceCents:
        sanitized.coinsurance_applied !== null ? Math.round(sanitized.coinsurance_applied * 100) : null,
      copayCents: sanitized.copay_applied !== null ? Math.round(sanitized.copay_applied * 100) : null,
      patientResponsibilityCents: Math.max(0, Math.round(sanitized.patient_responsibility * 100)),
      autoCommitClean: val.valid,
      validationIssues: val.issues.map((i) => i.message),
      provenance: {
        ...params.claim.provenance,
        ocrEngineVersion: `${params.claim.provenance.ocrEngineVersion} + ollama:${params.config.textModel}`,
      },
    },
  };
}
