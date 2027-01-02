/**
 * Rule L4 (`SPEC-v2.md` §7): Qualifying HSA premiums vs. standard ineligible premiums
 * and Direct Primary Care (`dpc_membership`).
 */

export type PremiumOrDpcExpenseKind =
  | 'premium_cobra'
  | 'premium_unemployment'
  | 'premium_ltc_qualified'
  | 'premium_medicare_65plus'
  | 'dpc_membership'
  | 'premium_standard_ineligible';

export interface PremiumOrDpcClassification {
  expenseKind: PremiumOrDpcExpenseKind;
  category: 'premium' | 'doctor_clinic';
  hsaEligibility: 'eligible' | 'ineligible';
  reason: string;
}

export const EXPENSE_KIND_LABELS: Record<string, string> = {
  medical_claim: 'Medical Claim',
  dental_vision_direct: 'Dental / Vision Direct',
  rx_direct: 'Pharmacy Direct',
  otc_item: 'OTC Item',
  mileage: 'Medical Mileage',
  dpc_membership: 'Direct Primary Care (HSA-Eligible)',
  premium_cobra: 'COBRA Premium (HSA-Eligible)',
  premium_unemployment: 'Unemployment Coverage Premium (HSA-Eligible)',
  premium_ltc_qualified: 'Qualified Long-Term Care Premium (HSA-Eligible)',
  premium_medicare_65plus: 'Medicare 65+ Premium (HSA-Eligible)',
  premium_standard_ineligible: 'Standard Health Premium (Ineligible)',
  other: 'Other',
};

export function classifyExpenseKindForPremiumOrDpc(
  rawText: string,
  fileName = '',
): PremiumOrDpcClassification {
  const combined = `${fileName}\n${rawText}`;

  // Direct Primary Care membership (eligible under v2 Rule L4)
  if (
    /\bdirect\s+primary\s+care\b|\bdpc\s+(?:membership|monthly|fee|clinic|plan|agreement)\b/i.test(
      combined,
    )
  ) {
    return {
      expenseKind: 'dpc_membership',
      category: 'doctor_clinic',
      hsaEligibility: 'eligible',
      reason: 'Direct Primary Care (DPC) periodic membership classified as HSA-eligible.',
    };
  }

  // COBRA continuation coverage
  if (/\bcobra\b|\bcontinuation\s+coverage\s+premium\b/i.test(combined)) {
    return {
      expenseKind: 'premium_cobra',
      category: 'premium',
      hsaEligibility: 'eligible',
      reason: 'COBRA continuation coverage premium is HSA-eligible (IRS Pub 969).',
    };
  }

  // Health coverage while receiving federal/state unemployment compensation
  if (
    /\bunemployment\s+(?:compensation|insurance|benefits?)\b/i.test(combined) &&
    /\b(?:premium|coverage|health\s+plan|cobra|marketplace)\b/i.test(combined)
  ) {
    return {
      expenseKind: 'premium_unemployment',
      category: 'premium',
      hsaEligibility: 'eligible',
      reason: 'Health insurance premium paid while receiving unemployment compensation is HSA-eligible.',
    };
  }

  // Qualified Long-Term Care insurance premium
  if (
    /\b(?:qualified\s+)?long[\s-]*term\s+care\b|\bltc\s+(?:insurance|premium)\b/i.test(combined) &&
    !/\bnon[\s-]*qualified\s+long[\s-]*term\s+care\b/i.test(combined)
  ) {
    return {
      expenseKind: 'premium_ltc_qualified',
      category: 'premium',
      hsaEligibility: 'eligible',
      reason: 'Qualified long-term care insurance premium is HSA-eligible up to annual IRS age limits.',
    };
  }

  // Medigap / Medicare Supplement is ALWAYS ineligible even at 65+
  if (/\bmedigap\b|\bmedicare\s+supplement(?:al)?\b/i.test(combined)) {
    return {
      expenseKind: 'premium_standard_ineligible',
      category: 'premium',
      hsaEligibility: 'ineligible',
      reason: 'Medigap / Medicare Supplement premiums are not HSA-eligible (IRS Pub 969).',
    };
  }

  // Medicare Part A / B / D or Medicare Advantage (65+)
  if (/\bmedicare\s+(?:part\s+[abd]|advantage)\b/i.test(combined)) {
    return {
      expenseKind: 'premium_medicare_65plus',
      category: 'premium',
      hsaEligibility: 'eligible',
      reason: 'Medicare Part A, B, D, or Advantage premium (age 65+) is HSA-eligible.',
    };
  }

  return {
    expenseKind: 'premium_standard_ineligible',
    category: 'premium',
    hsaEligibility: 'ineligible',
    reason: 'Standard health insurance premiums are not HSA-eligible.',
  };
}
