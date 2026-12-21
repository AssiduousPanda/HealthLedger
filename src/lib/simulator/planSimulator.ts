import type { ClinicalEncounter, EncounterCategory, InsurancePlanRow } from '@/types/database';

export interface SimulationEncounterInput {
  id: string;
  service_date: string;
  provider: string;
  category: EncounterCategory;
  is_preventive: boolean;
  allowed_amount: number | null;
  billed_amount: number | null;
  patient_responsibility: number;
  include_in_plan_simulator: boolean;
}

export interface PlanSimulationOptions {
  useFamilyLimits?: boolean;
  marginalTaxRate?: number;
  plannedHsaContribution?: number;
}

export interface SimulatedEncounterLine {
  encounterId: string;
  serviceDate: string;
  provider: string;
  category: EncounterCategory;
  isPreventive: boolean;
  allowedCost: number;
  simulatedMemberCost: number;
  appliedRule: 'preventive_free' | 'copay' | 'deductible_coinsurance' | 'oop_max_capped';
}

export interface PlanSimulationResult {
  planId: string;
  planName: string;
  carrierName: string;
  planType: InsurancePlanRow['plan_type'];
  annualGrossPremiums: number;
  annualAptcCredit: number;
  annualNetPremiums: number;
  employerHsaSeed: number;
  simulatedClaimsCost: number;
  netAnnualCost: number;
  hsaTaxSavings: number;
  effectiveNetCostAfterHsaTax: number;
  deductibleUsed: number;
  deductibleTarget: number;
  oopUsed: number;
  oopMaxTarget: number;
  preventiveCount: number;
  preventiveValueSaved: number;
  lines: SimulatedEncounterLine[];
}

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}

export function simulatePlanAnnualCost(
  plan: InsurancePlanRow,
  encounters: ReadonlyArray<Pick<ClinicalEncounter, keyof SimulationEncounterInput>>,
  options: PlanSimulationOptions = {},
): PlanSimulationResult {
  const useFamily = Boolean(options.useFamilyLimits);
  const deductibleTarget = Math.max(
    0,
    useFamily && plan.annual_deductible_family !== null
      ? Number(plan.annual_deductible_family)
      : Number(plan.annual_deductible_individual),
  );
  const oopMaxTarget = Math.max(
    deductibleTarget,
    useFamily && plan.oop_max_family !== null
      ? Number(plan.oop_max_family)
      : Number(plan.oop_max_individual),
  );

  let deductibleRemaining = deductibleTarget;
  let oopRemaining = oopMaxTarget;
  let simulatedClaimsCost = 0;
  let preventiveCount = 0;
  let preventiveValueSaved = 0;

  const eligible = encounters
    .filter((e) => e.include_in_plan_simulator && e.category !== 'premium')
    .sort((a, b) => a.service_date.localeCompare(b.service_date));

  const lines: SimulatedEncounterLine[] = [];

  for (const enc of eligible) {
    const allowedCost = roundCents(
      Math.max(
        0,
        Number(enc.allowed_amount ?? enc.patient_responsibility ?? enc.billed_amount ?? 0),
      ),
    );

    if (enc.is_preventive) {
      preventiveCount++;
      preventiveValueSaved = roundCents(preventiveValueSaved + allowedCost);
      lines.push({
        encounterId: enc.id,
        serviceDate: enc.service_date,
        provider: enc.provider,
        category: enc.category,
        isPreventive: true,
        allowedCost,
        simulatedMemberCost: 0,
        appliedRule: 'preventive_free',
      });
      continue;
    }

    if (oopRemaining <= 0) {
      lines.push({
        encounterId: enc.id,
        serviceDate: enc.service_date,
        provider: enc.provider,
        category: enc.category,
        isPreventive: false,
        allowedCost,
        simulatedMemberCost: 0,
        appliedRule: 'oop_max_capped',
      });
      continue;
    }

    const categoryCopay = plan.copay_rules_json?.[enc.category];
    const usesCopay =
      plan.plan_type !== 'HDHP_HSA' &&
      typeof categoryCopay === 'number' &&
      Number.isFinite(categoryCopay) &&
      categoryCopay >= 0;

    let memberCost = 0;
    let appliedRule: SimulatedEncounterLine['appliedRule'] = 'deductible_coinsurance';

    if (usesCopay) {
      memberCost = roundCents(Math.min(allowedCost, categoryCopay, oopRemaining));
      appliedRule = 'copay';
    } else {
      const deductiblePortion = Math.min(allowedCost, deductibleRemaining, oopRemaining);
      const afterDeductible = Math.max(0, allowedCost - deductiblePortion);
      const coinsurancePortion = Math.min(
        roundCents(afterDeductible * Number(plan.coinsurance_rate)),
        Math.max(0, oopRemaining - deductiblePortion),
      );
      memberCost = roundCents(deductiblePortion + coinsurancePortion);
      deductibleRemaining = roundCents(Math.max(0, deductibleRemaining - deductiblePortion));
    }

    oopRemaining = roundCents(Math.max(0, oopRemaining - memberCost));
    simulatedClaimsCost = roundCents(simulatedClaimsCost + memberCost);

    lines.push({
      encounterId: enc.id,
      serviceDate: enc.service_date,
      provider: enc.provider,
      category: enc.category,
      isPreventive: false,
      allowedCost,
      simulatedMemberCost: memberCost,
      appliedRule,
    });
  }

  const annualGrossPremiums = roundCents(12 * Math.max(0, Number(plan.monthly_premium)));
  const annualAptcCredit = roundCents(12 * Math.max(0, Number(plan.estimated_monthly_aptc)));
  const annualNetPremiums = roundCents(
    12 * Math.max(0, Number(plan.monthly_premium) - Number(plan.estimated_monthly_aptc)),
  );
  const employerHsaSeed = roundCents(Math.max(0, Number(plan.employer_hsa_seed)));
  const netAnnualCost = roundCents(
    annualNetPremiums - employerHsaSeed + simulatedClaimsCost,
  );

  const marginalTaxRate = Math.max(0, Math.min(0.6, options.marginalTaxRate ?? 0));
  const plannedHsa = Math.max(0, options.plannedHsaContribution ?? 0);
  const hsaTaxSavings =
    plan.plan_type === 'HDHP_HSA' ? roundCents(plannedHsa * marginalTaxRate) : 0;

  return {
    planId: plan.id,
    planName: plan.plan_name,
    carrierName: plan.carrier_name,
    planType: plan.plan_type,
    annualGrossPremiums,
    annualAptcCredit,
    annualNetPremiums,
    employerHsaSeed,
    simulatedClaimsCost,
    netAnnualCost,
    hsaTaxSavings,
    effectiveNetCostAfterHsaTax: roundCents(netAnnualCost - hsaTaxSavings),
    deductibleUsed: roundCents(deductibleTarget - deductibleRemaining),
    deductibleTarget,
    oopUsed: roundCents(oopMaxTarget - oopRemaining),
    oopMaxTarget,
    preventiveCount,
    preventiveValueSaved,
    lines,
  };
}

export interface HistoricalYearSummary {
  year: number;
  encounterCount: number;
  totalAllowed: number;
  totalPatientResponsibility: number;
}

export interface HistoricalBaselines {
  years: HistoricalYearSummary[];
  lastYear: HistoricalYearSummary | null;
  worstYear: HistoricalYearSummary | null;
  bestYear: HistoricalYearSummary | null;
}

export function computeHistoricalYearBaselines(
  encounters: ReadonlyArray<
    Pick<
      ClinicalEncounter,
      | 'plan_year'
      | 'category'
      | 'allowed_amount'
      | 'billed_amount'
      | 'patient_responsibility'
      | 'include_in_plan_simulator'
    >
  >,
): HistoricalBaselines {
  const byYear = new Map<number, HistoricalYearSummary>();

  for (const enc of encounters) {
    if (!enc.include_in_plan_simulator || enc.category === 'premium') continue;
    const allowed = roundCents(
      Math.max(
        0,
        Number(enc.allowed_amount ?? enc.patient_responsibility ?? enc.billed_amount ?? 0),
      ),
    );
    const resp = roundCents(Math.max(0, Number(enc.patient_responsibility ?? 0)));
    const existing = byYear.get(enc.plan_year);
    if (existing) {
      existing.encounterCount += 1;
      existing.totalAllowed = roundCents(existing.totalAllowed + allowed);
      existing.totalPatientResponsibility = roundCents(
        existing.totalPatientResponsibility + resp,
      );
    } else {
      byYear.set(enc.plan_year, {
        year: enc.plan_year,
        encounterCount: 1,
        totalAllowed: allowed,
        totalPatientResponsibility: resp,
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
    if (y.totalAllowed > worstYear.totalAllowed) {
      worstYear = y;
    }
    if (y.totalAllowed < bestYear.totalAllowed) {
      bestYear = y;
    }
  }

  return { years, lastYear, worstYear, bestYear };
}
