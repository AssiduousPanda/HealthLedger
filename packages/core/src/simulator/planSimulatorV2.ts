/**
 * Pure integer-cent & basis-point Medical Plan Simulator (`M3b`).
 * Supports both `cents_v2` copay rules and migrated `v1` dollar copay JSON maps.
 */

export type PlanTypeV2 = 'HDHP_HSA' | 'PPO' | 'EPO' | 'HMO';

export interface InsurancePlanV2 {
  id: string;
  plan_year: number;
  carrier_name: string;
  plan_name: string;
  plan_type: PlanTypeV2;
  is_active_plan: number;
  active_months_mask: number;
  monthly_premium_cents: number;
  estimated_monthly_aptc_cents: number;
  employer_hsa_seed_cents: number;
  annual_deductible_ind_cents: number;
  annual_deductible_fam_cents: number | null;
  oop_max_ind_cents: number;
  oop_max_fam_cents: number | null;
  coinsurance_bps: number;
  copay_rules_json: string;
}

export interface SimulatorExpenseInputV2 {
  id: string;
  plan_year: number;
  service_start_date: string;
  payee_or_provider: string;
  category: string;
  is_preventive: number;
  billed_cents: number | null;
  allowed_cents: number | null;
  resolved_allowed_cents?: number | null;
  effective_obligation_cents: number;
  include_in_plan_simulator: number;
}

export interface PlanSimulationOptionsV2 {
  useFamilyLimits?: boolean;
  marginalTaxBps?: number;
  plannedHsaContributionCents?: number;
}

export interface SimulatedLineV2 {
  expenseId: string;
  serviceDate: string;
  provider: string;
  category: string;
  isPreventive: boolean;
  allowedCostCents: number;
  simulatedMemberCostCents: number;
  appliedRule: 'preventive_free' | 'copay' | 'deductible_coinsurance' | 'oop_max_capped';
}

export interface PlanSimulationResultV2 {
  planId: string;
  planName: string;
  carrierName: string;
  planType: PlanTypeV2;
  activeMonths: number;
  annualGrossPremiumsCents: number;
  annualAptcCreditCents: number;
  annualNetPremiumsCents: number;
  employerHsaSeedCents: number;
  simulatedClaimsCostCents: number;
  netAnnualCostCents: number;
  hsaTaxSavingsCents: number;
  effectiveNetCostAfterHsaTaxCents: number;
  deductibleUsedCents: number;
  deductibleTargetCents: number;
  oopUsedCents: number;
  oopMaxTargetCents: number;
  preventiveCount: number;
  preventiveValueSavedCents: number;
  lines: SimulatedLineV2[];
}

export function countActiveMonths(mask: number): number {
  let m = mask & 0xfff;
  let count = 0;
  while (m > 0) {
    count += m & 1;
    m >>= 1;
  }
  return count > 0 ? count : 12;
}

export function parsePlanCopayRulesCents(copayRulesJson: string): Partial<Record<string, number>> {
  if (!copayRulesJson) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(copayRulesJson);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  const out: Partial<Record<string, number>> = {};

  if (obj.format === 'cents_v2' && obj.copays && typeof obj.copays === 'object') {
    for (const [key, val] of Object.entries(obj.copays as Record<string, unknown>)) {
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        out[key] = Math.round(val);
      }
    }
    return out;
  }

  // Migrated v1 format stores category copays as dollar numbers (ignoring nested metadata objects)
  for (const [key, val] of Object.entries(obj)) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      out[key] = Math.round(val * 100);
    }
  }
  return out;
}

export function serializePlanCopayRulesCents(
  copaysCents: Partial<Record<string, number>>,
): string {
  const cleaned: Record<string, number> = {};
  for (const [key, val] of Object.entries(copaysCents)) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      cleaned[key] = Math.round(val);
    }
  }
  return JSON.stringify({ format: 'cents_v2', copays: cleaned });
}

export function simulatePlanAnnualCostV2(
  plan: InsurancePlanV2,
  expenses: ReadonlyArray<SimulatorExpenseInputV2>,
  options: PlanSimulationOptionsV2 = {},
): PlanSimulationResultV2 {
  const useFamily = Boolean(options.useFamilyLimits);
  const deductibleTargetCents = Math.max(
    0,
    useFamily && plan.annual_deductible_fam_cents !== null
      ? Math.round(plan.annual_deductible_fam_cents)
      : Math.round(plan.annual_deductible_ind_cents),
  );
  const oopMaxTargetCents = Math.max(
    deductibleTargetCents,
    useFamily && plan.oop_max_fam_cents !== null
      ? Math.round(plan.oop_max_fam_cents)
      : Math.round(plan.oop_max_ind_cents),
  );

  const copays = parsePlanCopayRulesCents(plan.copay_rules_json);
  const coinsuranceBps = Math.max(0, Math.min(10000, Math.round(plan.coinsurance_bps)));

  let deductibleRemaining = deductibleTargetCents;
  let oopRemaining = oopMaxTargetCents;
  let simulatedClaimsCostCents = 0;
  let preventiveCount = 0;
  let preventiveValueSavedCents = 0;

  const eligible = expenses
    .filter((e) => e.include_in_plan_simulator === 1 && e.category !== 'premium')
    .sort((a, b) => a.service_start_date.localeCompare(b.service_start_date));

  const lines: SimulatedLineV2[] = [];

  for (const exp of eligible) {
    const allowedCostCents = Math.max(
      0,
      Math.round(
        exp.resolved_allowed_cents ??
          exp.allowed_cents ??
          exp.effective_obligation_cents ??
          exp.billed_cents ??
          0,
      ),
    );

    if (exp.is_preventive === 1) {
      preventiveCount += 1;
      preventiveValueSavedCents += allowedCostCents;
      lines.push({
        expenseId: exp.id,
        serviceDate: exp.service_start_date,
        provider: exp.payee_or_provider,
        category: exp.category,
        isPreventive: true,
        allowedCostCents,
        simulatedMemberCostCents: 0,
        appliedRule: 'preventive_free',
      });
      continue;
    }

    if (oopRemaining <= 0) {
      lines.push({
        expenseId: exp.id,
        serviceDate: exp.service_start_date,
        provider: exp.payee_or_provider,
        category: exp.category,
        isPreventive: false,
        allowedCostCents,
        simulatedMemberCostCents: 0,
        appliedRule: 'oop_max_capped',
      });
      continue;
    }

    const categoryCopay = copays[exp.category];
    const usesCopay =
      plan.plan_type !== 'HDHP_HSA' &&
      typeof categoryCopay === 'number' &&
      Number.isFinite(categoryCopay) &&
      categoryCopay >= 0;

    let memberCostCents = 0;
    let appliedRule: SimulatedLineV2['appliedRule'] = 'deductible_coinsurance';

    if (usesCopay) {
      memberCostCents = Math.min(allowedCostCents, categoryCopay, oopRemaining);
      appliedRule = 'copay';
    } else {
      const deductiblePortion = Math.min(allowedCostCents, deductibleRemaining, oopRemaining);
      const afterDeductible = Math.max(0, allowedCostCents - deductiblePortion);
      const coinsurancePortion = Math.min(
        Math.round((afterDeductible * coinsuranceBps) / 10000),
        Math.max(0, oopRemaining - deductiblePortion),
      );
      memberCostCents = deductiblePortion + coinsurancePortion;
      deductibleRemaining = Math.max(0, deductibleRemaining - deductiblePortion);
    }

    oopRemaining = Math.max(0, oopRemaining - memberCostCents);
    simulatedClaimsCostCents += memberCostCents;

    lines.push({
      expenseId: exp.id,
      serviceDate: exp.service_start_date,
      provider: exp.payee_or_provider,
      category: exp.category,
      isPreventive: false,
      allowedCostCents,
      simulatedMemberCostCents: memberCostCents,
      appliedRule,
    });
  }

  const activeMonths = countActiveMonths(plan.active_months_mask);
  const monthlyGross = Math.max(0, Math.round(plan.monthly_premium_cents));
  const monthlyAptc = Math.max(0, Math.round(plan.estimated_monthly_aptc_cents));
  const annualGrossPremiumsCents = activeMonths * monthlyGross;
  const annualAptcCreditCents = activeMonths * monthlyAptc;
  const annualNetPremiumsCents = activeMonths * Math.max(0, monthlyGross - monthlyAptc);
  const employerHsaSeedCents = Math.max(0, Math.round(plan.employer_hsa_seed_cents));
  const netAnnualCostCents =
    annualNetPremiumsCents - employerHsaSeedCents + simulatedClaimsCostCents;

  const marginalTaxBps = Math.max(0, Math.min(6000, Math.round(options.marginalTaxBps ?? 0)));
  const plannedHsaCents = Math.max(0, Math.round(options.plannedHsaContributionCents ?? 0));
  const hsaTaxSavingsCents =
    plan.plan_type === 'HDHP_HSA' ? Math.round((plannedHsaCents * marginalTaxBps) / 10000) : 0;

  return {
    planId: plan.id,
    planName: plan.plan_name,
    carrierName: plan.carrier_name,
    planType: plan.plan_type,
    activeMonths,
    annualGrossPremiumsCents,
    annualAptcCreditCents,
    annualNetPremiumsCents,
    employerHsaSeedCents,
    simulatedClaimsCostCents,
    netAnnualCostCents,
    hsaTaxSavingsCents,
    effectiveNetCostAfterHsaTaxCents: netAnnualCostCents - hsaTaxSavingsCents,
    deductibleUsedCents: deductibleTargetCents - deductibleRemaining,
    deductibleTargetCents,
    oopUsedCents: oopMaxTargetCents - oopRemaining,
    oopMaxTargetCents,
    preventiveCount,
    preventiveValueSavedCents,
    lines,
  };
}

export interface HistoricalYearSummaryV2 {
  year: number;
  expenseCount: number;
  totalAllowedCents: number;
  totalObligationCents: number;
}

export interface HistoricalBaselinesV2 {
  years: HistoricalYearSummaryV2[];
  lastYear: HistoricalYearSummaryV2 | null;
  worstYear: HistoricalYearSummaryV2 | null;
  bestYear: HistoricalYearSummaryV2 | null;
}

export function computeHistoricalYearBaselinesV2(
  expenses: ReadonlyArray<
    Pick<
      SimulatorExpenseInputV2,
      | 'plan_year'
      | 'category'
      | 'allowed_cents'
      | 'resolved_allowed_cents'
      | 'billed_cents'
      | 'effective_obligation_cents'
      | 'include_in_plan_simulator'
    >
  >,
): HistoricalBaselinesV2 {
  const byYear = new Map<number, HistoricalYearSummaryV2>();

  for (const exp of expenses) {
    if (exp.include_in_plan_simulator !== 1 || exp.category === 'premium') continue;
    const allowedCents = Math.max(
      0,
      Math.round(
        exp.resolved_allowed_cents ??
          exp.allowed_cents ??
          exp.effective_obligation_cents ??
          exp.billed_cents ??
          0,
      ),
    );
    const obligationCents = Math.max(0, Math.round(exp.effective_obligation_cents ?? 0));
    const existing = byYear.get(exp.plan_year);
    if (existing) {
      existing.expenseCount += 1;
      existing.totalAllowedCents += allowedCents;
      existing.totalObligationCents += obligationCents;
    } else {
      byYear.set(exp.plan_year, {
        year: exp.plan_year,
        expenseCount: 1,
        totalAllowedCents: allowedCents,
        totalObligationCents: obligationCents,
      });
    }
  }

  const years = Array.from(byYear.values()).sort((a, b) => b.year - a.year);
  if (years.length === 0) {
    return { years: [], lastYear: null, worstYear: null, bestYear: null };
  }

  const lastYear = years[0];
  let worstYear = years[0];
  let bestYear = years[0];

  for (const y of years) {
    if (y.totalAllowedCents > worstYear.totalAllowedCents) worstYear = y;
    if (y.totalAllowedCents < bestYear.totalAllowedCents) bestYear = y;
  }

  return { years, lastYear, worstYear, bestYear };
}
