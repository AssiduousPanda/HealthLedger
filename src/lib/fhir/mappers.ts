import { inferCategoryFromText } from '@/lib/import/claimsCsv';
import type { CreateMetricInput } from '@/lib/vault/phase3Records';
import type { UpsertEncounterInput } from '@/lib/vault/records';

export interface FhirCoding {
  system?: string;
  code?: string;
  display?: string;
}

export interface FhirCodeableConcept {
  text?: string;
  coding?: FhirCoding[];
}

export interface FhirReference {
  reference?: string;
  display?: string;
}

export interface FhirMoney {
  value?: number;
  currency?: string;
}

export interface FhirExplanationOfBenefit {
  resourceType: 'ExplanationOfBenefit';
  id: string;
  patient?: FhirReference;
  provider?: FhirReference;
  insurer?: FhirReference;
  billablePeriod?: { start?: string; end?: string };
  created?: string;
  type?: FhirCodeableConcept;
  diagnosis?: Array<{ diagnosisCodeableConcept?: FhirCodeableConcept }>;
  item?: Array<{
    productOrService?: FhirCodeableConcept;
    servicedDate?: string;
    servicedPeriod?: { start?: string };
    adjudication?: Array<{
      category?: FhirCodeableConcept;
      amount?: FhirMoney;
    }>;
  }>;
  total?: Array<{
    category?: FhirCodeableConcept;
    amount?: FhirMoney;
  }>;
}

export interface FhirEncounterResource {
  resourceType: 'Encounter';
  id: string;
  status?: string;
  class?: FhirCoding;
  type?: FhirCodeableConcept[];
  subject?: FhirReference;
  participant?: Array<{ individual?: FhirReference }>;
  serviceProvider?: FhirReference;
  period?: { start?: string; end?: string };
  reasonCode?: FhirCodeableConcept[];
}

export interface FhirObservationResource {
  resourceType: 'Observation';
  id: string;
  code?: FhirCodeableConcept;
  category?: FhirCodeableConcept[];
  effectiveDateTime?: string;
  issued?: string;
  valueQuantity?: {
    value?: number;
    unit?: string;
    code?: string;
  };
  referenceRange?: Array<{
    low?: { value?: number };
    high?: { value?: number };
  }>;
}

export type SupportedFhirResource =
  | FhirExplanationOfBenefit
  | FhirEncounterResource
  | FhirObservationResource;

export function extractBundleEntries(bundle: unknown): Record<string, unknown>[] {
  if (!bundle || typeof bundle !== 'object') return [];
  const entries = (bundle as { entry?: Array<{ resource?: Record<string, unknown> }> }).entry;
  if (!Array.isArray(entries)) return [];
  return entries
    .map((e) => e.resource)
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'));
}

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}

function collectCodes(concepts: Array<FhirCodeableConcept | undefined>): string {
  const codes: string[] = [];
  for (const c of concepts) {
    for (const coding of c?.coding ?? []) {
      if (coding.code) codes.push(coding.code);
    }
  }
  return Array.from(new Set(codes)).join(', ');
}

function sumAdjudicationByKeywords(
  eob: FhirExplanationOfBenefit,
  keywords: ReadonlyArray<string>,
): number | null {
  let total = 0;
  let found = false;

  for (const t of eob.total ?? []) {
    const text = `${t.category?.text ?? ''} ${(t.category?.coding ?? []).map((c) => `${c.code ?? ''} ${c.display ?? ''}`).join(' ')}`.toLowerCase();
    if (keywords.some((kw) => text.includes(kw)) && typeof t.amount?.value === 'number') {
      total += t.amount.value;
      found = true;
    }
  }

  if (found) return roundCents(total);

  for (const item of eob.item ?? []) {
    for (const adj of item.adjudication ?? []) {
      const text = `${adj.category?.text ?? ''} ${(adj.category?.coding ?? []).map((c) => `${c.code ?? ''} ${c.display ?? ''}`).join(' ')}`.toLowerCase();
      if (keywords.some((kw) => text.includes(kw)) && typeof adj.amount?.value === 'number') {
        total += adj.amount.value;
        found = true;
      }
    }
  }

  return found ? roundCents(total) : null;
}

export function mapFhirEobToEncounter(
  eob: FhirExplanationOfBenefit,
  portalId: string,
): UpsertEncounterInput {
  const rawDate =
    eob.item?.[0]?.servicedDate ??
    eob.item?.[0]?.servicedPeriod?.start ??
    eob.billablePeriod?.start ??
    eob.created ??
    new Date().toISOString();
  const serviceDate = rawDate.slice(0, 10);

  const provider =
    eob.provider?.display?.trim() ||
    eob.insurer?.display?.trim() ||
    'Payer EOB Provider';
  const patient = eob.patient?.display?.trim() || 'Self';

  const typeLabel =
    eob.type?.text ?? eob.type?.coding?.[0]?.display ?? eob.type?.coding?.[0]?.code ?? '';
  const serviceDesc =
    eob.item?.[0]?.productOrService?.text ??
    eob.item?.[0]?.productOrService?.coding?.[0]?.display ??
    (typeLabel || `${provider} claim`);

  const cptCodes = collectCodes((eob.item ?? []).map((i) => i.productOrService));
  const diagCodes = collectCodes(
    (eob.diagnosis ?? []).map((d) => d.diagnosisCodeableConcept),
  );

  const billed = sumAdjudicationByKeywords(eob, ['submitted', 'billed', 'charged']);
  const allowed = sumAdjudicationByKeywords(eob, ['eligible', 'allowed', 'approved']);
  const insurancePaid = sumAdjudicationByKeywords(eob, ['benefit', 'plan-paid', 'insurer']);
  const deductible = sumAdjudicationByKeywords(eob, ['deductible']);
  const coinsurance = sumAdjudicationByKeywords(eob, ['coinsurance']);
  const copay = sumAdjudicationByKeywords(eob, ['copay', 'co-pay']);
  const memberResp =
    sumAdjudicationByKeywords(eob, ['patientpay', 'memberliability', 'patient-responsibility', 'member']) ??
    roundCents(Math.max(0, (allowed ?? 0) - (insurancePaid ?? 0)));

  const category = inferCategoryFromText(`${typeLabel} ${serviceDesc}`);
  const isPreventive = /preventive|wellness|screening|immunization/i.test(
    `${typeLabel} ${serviceDesc}`,
  );

  return {
    plan_year: Number(serviceDate.slice(0, 4)),
    service_date: serviceDate,
    patient_name: patient,
    relationship: 'self',
    provider,
    category,
    is_preventive: isPreventive,
    cpt_codes: cptCodes,
    diagnosis_codes: diagCodes,
    service_description: serviceDesc,
    claim_id: eob.id,
    payer_eob_fhir_id: eob.id,
    payer_portal_id: portalId,
    billed_amount: billed,
    allowed_amount: allowed,
    insurance_paid: insurancePaid,
    deductible_applied: deductible,
    coinsurance_applied: coinsurance,
    copay_applied: copay,
    patient_responsibility: Math.max(0, memberResp),
    hsa_eligible: category !== 'premium',
    taken_as_itemized_deduction: false,
    lmn_required: 'no',
    include_in_plan_simulator: true,
  };
}

export function mapFhirEncounterToDraft(
  encounter: FhirEncounterResource,
  portalId: string,
): UpsertEncounterInput {
  const rawDate = encounter.period?.start ?? new Date().toISOString();
  const serviceDate = rawDate.slice(0, 10);

  const provider =
    encounter.serviceProvider?.display?.trim() ||
    encounter.participant?.[0]?.individual?.display?.trim() ||
    'Clinical Provider';
  const patient = encounter.subject?.display?.trim() || 'Self';

  const typeLabel =
    encounter.type?.[0]?.text ??
    encounter.type?.[0]?.coding?.[0]?.display ??
    encounter.class?.display ??
    encounter.class?.code ??
    'Clinical Visit';
  const reason =
    encounter.reasonCode?.[0]?.text ??
    encounter.reasonCode?.[0]?.coding?.[0]?.display ??
    '';

  const description = reason ? `${typeLabel}: ${reason}` : typeLabel;
  const category = inferCategoryFromText(description);
  const isPreventive = /preventive|wellness|annual/i.test(description);

  return {
    plan_year: Number(serviceDate.slice(0, 4)),
    service_date: serviceDate,
    patient_name: patient,
    relationship: 'self',
    provider,
    category,
    is_preventive: isPreventive,
    service_description: description,
    fhir_encounter_id: encounter.id,
    clinical_portal_id: portalId,
    patient_responsibility: 0,
    hsa_eligible: category !== 'premium',
    taken_as_itemized_deduction: false,
    lmn_required: 'no',
    include_in_plan_simulator: true,
  };
}

export function mapFhirObservationToMetric(
  obs: FhirObservationResource,
): CreateMetricInput | null {
  const val = obs.valueQuantity?.value;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return null;
  }
  const rawDate = obs.effectiveDateTime ?? obs.issued ?? new Date().toISOString();
  const recordedDate = rawDate.slice(0, 10);
  const metricName =
    obs.code?.text?.trim() ||
    obs.code?.coding?.[0]?.display?.trim() ||
    obs.code?.coding?.[0]?.code ||
    'Lab Result';
  const unit = obs.valueQuantity?.unit?.trim() || obs.valueQuantity?.code?.trim() || 'units';

  const refRange = obs.referenceRange?.[0];
  return {
    recorded_date: recordedDate,
    source: 'epic_fhir_lab',
    category: 'labs',
    metric_name: metricName,
    metric_value: val,
    unit,
    ref_low: typeof refRange?.low?.value === 'number' ? refRange.low.value : null,
    ref_high: typeof refRange?.high?.value === 'number' ? refRange.high.value : null,
  };
}
