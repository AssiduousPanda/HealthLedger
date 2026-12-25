import type {
  ClinicalEncounter,
  EncounterCategory,
  InsurancePlanRow,
  PaymentAllocationRow,
  PaymentTransaction,
} from '@/types/database';

export type SpendBasis = 'service_date' | 'payment_date';

export interface SpendRecord {
  id: string;
  kind: 'encounter' | 'payment';
  date: string;
  year: number;
  month: number; // 1..12
  category: EncounterCategory;
  provider: string;
  patient: string;
  amount: number;
  billed: number;
  allowed: number;
  insurancePaid: number;
  networkDiscount: number;
  netPaid: number;
  paidWithHsa: boolean;
  encounterId: string | null;
  isAssumed?: boolean;
}

export interface SpendFilters {
  year: number | 'all';
  month: number | null; // 1..12
  category: EncounterCategory | 'all';
  provider: string | null;
  patient: string | 'all';
}

export interface SpendSummaryKpis {
  totalSpend: number;
  totalBilled: number;
  totalAllowed: number;
  totalNetworkDiscount: number;
  totalInsurancePaid: number;
  totalNetPaid: number;
  effectiveOopRate: number; // 0..100 (% of billed paid by patient)
  count: number;
  avgPerItem: number;
  hsaDirectTotal: number;
}

export interface ProviderConcentrationRow {
  provider: string;
  total: number;
  count: number;
  sharePct: number;
  cumulativeSharePct: number;
}

export interface PlanThresholdOverlay {
  planName: string;
  planYear: number;
  deductible: number;
  oopMax: number;
}

export const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export const CATEGORY_COLORS: Record<EncounterCategory, string> = {
  doctor_clinic: '#0F5132',
  specialist: '#2563EB',
  pt_rehab: '#0D9488',
  hospital: '#DC2626',
  lab_imaging: '#7C3AED',
  rx: '#D97706',
  dental_vision: '#0284C7',
  mental_health: '#DB2777',
  premium: '#64748B',
  other: '#94A3B8',
};

export const YEAR_LINE_COLORS = [
  '#0F5132',
  '#2563EB',
  '#D97706',
  '#7C3AED',
  '#DC2626',
  '#0D9488',
] as const;

function roundCents(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

function parseIsoDateParts(iso: string | null | undefined): { year: number; month: number } | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})/.exec(iso.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!Number.isFinite(year) || month < 1 || month > 12) return null;
  return { year, month };
}

function appendAssumedMonthlyPremiums(args: {
  records: SpendRecord[];
  plans: readonly InsurancePlanRow[];
  basis: SpendBasis;
  asOfDate?: string;
}): void {
  const { records, plans, basis, asOfDate } = args;
  if (plans.length === 0) return;

  const refIso = asOfDate ?? new Date().toISOString().slice(0, 10);
  const refParts = parseIsoDateParts(refIso);
  const currentYear = refParts?.year ?? new Date().getFullYear();
  const currentMonth = refParts?.month ?? new Date().getMonth() + 1;

  // Track months that already have a real recorded premium (auto-reconciled)
  const recordedPremiumMonths = new Set<string>();
  for (const r of records) {
    if (r.category === 'premium') {
      recordedPremiumMonths.add(`${r.year}-${String(r.month).padStart(2, '0')}`);
    }
  }

  // Pick one primary plan per plan_year (active plan wins if multiple exist)
  const byYear = new Map<number, InsurancePlanRow[]>();
  for (const p of plans) {
    const list = byYear.get(p.plan_year);
    if (list) list.push(p);
    else byYear.set(p.plan_year, [p]);
  }

  for (const [planYear, yearPlans] of byYear.entries()) {
    if (planYear > currentYear) continue;
    const chosen = yearPlans.find((p) => p.is_active_plan) ?? yearPlans[0];
    if (!chosen) continue;

    const netMonthly = roundCents(
      Math.max(0, chosen.monthly_premium - (chosen.estimated_monthly_aptc ?? 0)),
    );
    if (netMonthly <= 0) continue;

    const maxMonth = planYear === currentYear ? currentMonth : 12;
    const label = [chosen.carrier_name, chosen.plan_name]
      .map((s) => s.trim())
      .filter(Boolean)
      .join(' — ');

    for (let m = 1; m <= maxMonth; m++) {
      const mm = String(m).padStart(2, '0');
      const ymKey = `${planYear}-${mm}`;
      if (recordedPremiumMonths.has(ymKey)) continue;

      records.push({
        id: `assumed-premium-${planYear}-${mm}`,
        kind: basis === 'service_date' ? 'encounter' : 'payment',
        date: `${planYear}-${mm}-01`,
        year: planYear,
        month: m,
        category: 'premium',
        provider: label || 'Insurance Plan Premium',
        patient: 'Household',
        amount: netMonthly,
        billed: netMonthly,
        allowed: netMonthly,
        insurancePaid: 0,
        networkDiscount: 0,
        netPaid: netMonthly,
        paidWithHsa: false,
        encounterId: null,
        isAssumed: true,
      });
    }
  }
}

/**
 * Normalizes either ClinicalEncounters (Service Date lens) or PaymentTransactions
 * (Payment Date / Cash-Flow lens) into a uniform list of SpendRecords.
 * When `includePremiums` is true and `plans` are provided, any elapsed plan month
 * without a recorded premium receipt is automatically filled with the plan's net
 * monthly premium (`monthly_premium - estimated_monthly_aptc`), and automatically
 * yields to any recorded premium receipt for that month.
 */
export function buildSpendRecords(args: {
  encounters: readonly ClinicalEncounter[];
  payments: readonly PaymentTransaction[];
  allocations: readonly PaymentAllocationRow[];
  plans?: readonly InsurancePlanRow[];
  basis: SpendBasis;
  includePremiums: boolean;
  asOfDate?: string;
}): SpendRecord[] {
  const { encounters, payments, allocations, plans = [], basis, includePremiums, asOfDate } = args;

  if (basis === 'service_date') {
    const out: SpendRecord[] = [];
    for (const enc of encounters) {
      if (!includePremiums && enc.category === 'premium') continue;
      const parts = parseIsoDateParts(enc.service_date);
      if (!parts) continue;
      const billed = roundCents(enc.billed_amount ?? 0);
      const allowed = roundCents(enc.allowed_amount ?? 0);
      const insurancePaid = roundCents(enc.insurance_paid ?? 0);
      const networkDiscount =
        billed > 0 && allowed > 0 ? roundCents(Math.max(0, billed - allowed)) : 0;
      const patientResp = roundCents(enc.patient_responsibility ?? 0);
      const netPaid = roundCents(enc.substantiation.net_paid ?? 0);
      out.push({
        id: enc.id,
        kind: 'encounter',
        date: enc.service_date.slice(0, 10),
        year: parts.year,
        month: parts.month,
        category: enc.category,
        provider: enc.provider.trim() || 'Unknown provider',
        patient: enc.patient_name.trim() || 'Household',
        amount: patientResp > 0 ? patientResp : netPaid,
        billed,
        allowed,
        insurancePaid,
        networkDiscount,
        netPaid,
        paidWithHsa: false,
        encounterId: enc.id,
      });
    }
    if (includePremiums && plans.length > 0) {
      appendAssumedMonthlyPremiums({ records: out, plans, basis, asOfDate });
    }
    return out.sort((a, b) => b.date.localeCompare(a.date));
  }

  // Payment Date (cash-flow / HSA tax-year) lens
  const encById = new Map<string, ClinicalEncounter>();
  for (const e of encounters) encById.set(e.id, e);

  const allocsByPayment = new Map<string, PaymentAllocationRow[]>();
  for (const a of allocations) {
    const list = allocsByPayment.get(a.payment_id);
    if (list) list.push(a);
    else allocsByPayment.set(a.payment_id, [a]);
  }

  const out: SpendRecord[] = [];
  for (const pay of payments) {
    if (pay.payment_status === 'refunded') continue;
    const parts = parseIsoDateParts(pay.payment_date);
    if (!parts) continue;

    const linkedAllocs = allocsByPayment.get(pay.id) ?? [];
    // Pick the largest-allocation encounter for category & patient attribution
    let primaryEnc: ClinicalEncounter | undefined;
    let bestAmt = -1;
    for (const a of linkedAllocs) {
      const candidate = encById.get(a.encounter_id);
      if (candidate && a.allocated_amount > bestAmt) {
        bestAmt = a.allocated_amount;
        primaryEnc = candidate;
      }
    }

    const category: EncounterCategory = primaryEnc?.category ?? 'other';
    if (!includePremiums && category === 'premium') continue;

    const totalPaid = roundCents(pay.total_paid);
    out.push({
      id: pay.id,
      kind: 'payment',
      date: pay.payment_date.slice(0, 10),
      year: parts.year,
      month: parts.month,
      category,
      provider: pay.payee.trim() || primaryEnc?.provider.trim() || 'Unknown payee',
      patient: primaryEnc?.patient_name.trim() || 'Household',
      amount: totalPaid,
      billed: 0,
      allowed: 0,
      insurancePaid: 0,
      networkDiscount: 0,
      netPaid: totalPaid,
      paidWithHsa: pay.paid_directly_with_hsa,
      encounterId: primaryEnc?.id ?? null,
    });
  }

  if (includePremiums && plans.length > 0) {
    appendAssumedMonthlyPremiums({ records: out, plans, basis, asOfDate });
  }

  return out.sort((a, b) => b.date.localeCompare(a.date));
}

export function filterSpendRecords(
  records: readonly SpendRecord[],
  filters: SpendFilters,
): SpendRecord[] {
  return records.filter((r) => {
    if (filters.year !== 'all' && r.year !== filters.year) return false;
    if (filters.month !== null && r.month !== filters.month) return false;
    if (filters.category !== 'all' && r.category !== filters.category) return false;
    if (filters.provider !== null && r.provider !== filters.provider) return false;
    if (filters.patient !== 'all' && r.patient !== filters.patient) return false;
    return true;
  });
}

export function computeSummaryKpis(records: readonly SpendRecord[]): SpendSummaryKpis {
  let totalSpend = 0;
  let totalBilled = 0;
  let totalAllowed = 0;
  let totalNetworkDiscount = 0;
  let totalInsurancePaid = 0;
  let totalNetPaid = 0;
  let hsaDirectTotal = 0;

  for (const r of records) {
    totalSpend += r.amount;
    totalBilled += r.billed;
    totalAllowed += r.allowed;
    totalNetworkDiscount += r.networkDiscount;
    totalInsurancePaid += r.insurancePaid;
    totalNetPaid += r.netPaid;
    if (r.paidWithHsa) hsaDirectTotal += r.amount;
  }

  totalSpend = roundCents(totalSpend);
  totalBilled = roundCents(totalBilled);
  totalAllowed = roundCents(totalAllowed);
  totalNetworkDiscount = roundCents(totalNetworkDiscount);
  totalInsurancePaid = roundCents(totalInsurancePaid);
  totalNetPaid = roundCents(totalNetPaid);
  hsaDirectTotal = roundCents(hsaDirectTotal);

  const count = records.length;
  const avgPerItem = count > 0 ? roundCents(totalSpend / count) : 0;
  const effectiveOopRate =
    totalBilled > 0 ? Math.round((totalSpend / totalBilled) * 1000) / 10 : 0;

  return {
    totalSpend,
    totalBilled,
    totalAllowed,
    totalNetworkDiscount,
    totalInsurancePaid,
    totalNetPaid,
    effectiveOopRate,
    count,
    avgPerItem,
    hsaDirectTotal,
  };
}

export function computeSpendByYearCategory(records: readonly SpendRecord[]): {
  years: number[];
  categories: EncounterCategory[];
  rows: Array<Record<string, number | string>>;
} {
  const yearSet = new Set<number>();
  const categoryTotals = new Map<EncounterCategory, number>();
  const matrix = new Map<number, Map<EncounterCategory, number>>();

  for (const r of records) {
    yearSet.add(r.year);
    categoryTotals.set(r.category, (categoryTotals.get(r.category) ?? 0) + r.amount);
    let byCat = matrix.get(r.year);
    if (!byCat) {
      byCat = new Map<EncounterCategory, number>();
      matrix.set(r.year, byCat);
    }
    byCat.set(r.category, (byCat.get(r.category) ?? 0) + r.amount);
  }

  const years = Array.from(yearSet).sort((a, b) => a - b);
  const categories = Array.from(categoryTotals.entries())
    .filter(([, total]) => total > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([cat]) => cat);

  const rows = years.map((yr) => {
    const byCat = matrix.get(yr)!;
    const row: Record<string, number | string> = {
      year: String(yr),
      yearNum: yr,
      total: 0,
    };
    let sum = 0;
    for (const cat of categories) {
      const val = roundCents(byCat.get(cat) ?? 0);
      row[cat] = val;
      sum += val;
    }
    row.total = roundCents(sum);
    return row;
  });

  return { years, categories, rows };
}

export function computeSpendByMonthCategory(records: readonly SpendRecord[]): {
  categories: EncounterCategory[];
  rows: Array<Record<string, number | string>>;
} {
  const categoryTotals = new Map<EncounterCategory, number>();
  const matrix = new Map<number, Map<EncounterCategory, number>>();
  for (let m = 1; m <= 12; m++) {
    matrix.set(m, new Map<EncounterCategory, number>());
  }

  for (const r of records) {
    categoryTotals.set(r.category, (categoryTotals.get(r.category) ?? 0) + r.amount);
    const byCat = matrix.get(r.month)!;
    byCat.set(r.category, (byCat.get(r.category) ?? 0) + r.amount);
  }

  const categories = Array.from(categoryTotals.entries())
    .filter(([, total]) => total > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([cat]) => cat);

  const rows = MONTH_LABELS.map((label, idx) => {
    const monthNum = idx + 1;
    const byCat = matrix.get(monthNum)!;
    const row: Record<string, number | string> = {
      monthLabel: label,
      monthNum,
      total: 0,
    };
    let sum = 0;
    for (const cat of categories) {
      const val = roundCents(byCat.get(cat) ?? 0);
      row[cat] = val;
      sum += val;
    }
    row.total = roundCents(sum);
    return row;
  });

  return { categories, rows };
}

/**
 * Computes Jan..Dec cumulative YTD spend lines for each year present in `records`.
 */
export function computeCumulativeYtdByYear(records: readonly SpendRecord[]): {
  years: number[];
  rows: Array<Record<string, number | string>>;
} {
  const byYearMonth = new Map<number, number[]>();
  for (const r of records) {
    let arr = byYearMonth.get(r.year);
    if (!arr) {
      arr = new Array<number>(12).fill(0);
      byYearMonth.set(r.year, arr);
    }
    arr[r.month - 1] += r.amount;
  }

  // Keep up to the 5 most recent years so the line chart stays readable
  const years = Array.from(byYearMonth.keys())
    .sort((a, b) => a - b)
    .slice(-5);

  const running = new Map<number, number>();
  for (const yr of years) running.set(yr, 0);

  const rows = MONTH_LABELS.map((label, idx) => {
    const row: Record<string, number | string> = {
      monthLabel: label,
      monthNum: idx + 1,
    };
    for (const yr of years) {
      const next = roundCents((running.get(yr) ?? 0) + (byYearMonth.get(yr)?.[idx] ?? 0));
      running.set(yr, next);
      row[String(yr)] = next;
    }
    return row;
  });

  return { years, rows };
}

export function computeTopProviders(
  records: readonly SpendRecord[],
  limit = 10,
): ProviderConcentrationRow[] {
  const map = new Map<string, { total: number; count: number }>();
  let grandTotal = 0;

  for (const r of records) {
    grandTotal += r.amount;
    const cur = map.get(r.provider);
    if (cur) {
      cur.total += r.amount;
      cur.count += 1;
    } else {
      map.set(r.provider, { total: r.amount, count: 1 });
    }
  }

  const sorted = Array.from(map.entries())
    .map(([provider, stats]) => ({
      provider,
      total: roundCents(stats.total),
      count: stats.count,
    }))
    .filter((p) => p.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, limit);

  let cum = 0;
  return sorted.map((item) => {
    const sharePct = grandTotal > 0 ? Math.round((item.total / grandTotal) * 1000) / 10 : 0;
    cum += sharePct;
    return {
      ...item,
      sharePct,
      cumulativeSharePct: Math.min(100, Math.round(cum * 10) / 10),
    };
  });
}

export function pickPlanThresholdsForYear(
  plans: readonly InsurancePlanRow[],
  selectedYear: number | 'all',
  availableYears: readonly number[],
): PlanThresholdOverlay | null {
  if (plans.length === 0) return null;
  const targetYear =
    selectedYear !== 'all'
      ? selectedYear
      : availableYears.length > 0
        ? Math.max(...availableYears)
        : null;

  const sameYear = targetYear !== null ? plans.filter((p) => p.plan_year === targetYear) : [];
  const chosen =
    sameYear.find((p) => p.is_active_plan) ??
    sameYear[0] ??
    plans.find((p) => p.is_active_plan) ??
    plans[0];

  if (!chosen) return null;
  return {
    planName: chosen.plan_name,
    planYear: chosen.plan_year,
    deductible: roundCents(chosen.annual_deductible_individual),
    oopMax: roundCents(chosen.oop_max_individual),
  };
}
