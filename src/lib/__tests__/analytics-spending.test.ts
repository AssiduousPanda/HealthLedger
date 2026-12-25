import { describe, expect, it } from 'vitest';
import {
  buildSpendRecords,
  computeCumulativeYtdByYear,
  computeSpendByMonthCategory,
  computeSpendByYearCategory,
  computeSummaryKpis,
  computeTopProviders,
  filterSpendRecords,
  pickPlanThresholdsForYear,
} from '@/lib/analytics/spending';
import type {
  ClinicalEncounter,
  InsurancePlanRow,
  PaymentAllocationRow,
  PaymentTransaction,
} from '@/types/database';

function makeEncounter(overrides: Partial<ClinicalEncounter> = {}): ClinicalEncounter {
  return {
    id: overrides.id ?? 'enc-1',
    household_id: 'hh-1',
    plan_year: overrides.plan_year ?? 2026,
    service_date: overrides.service_date ?? '2026-03-15',
    patient_name: overrides.patient_name ?? 'Alex Rivera',
    relationship: 'self',
    provider: overrides.provider ?? 'Summit PT',
    provider_address: '',
    category: overrides.category ?? 'pt_rehab',
    is_preventive: false,
    cpt_codes: '',
    diagnosis_codes: '',
    service_description: 'Physical Therapy',
    visit_summary: '',
    claim_id: '',
    billed_amount: overrides.billed_amount ?? 250,
    allowed_amount: overrides.allowed_amount ?? 120,
    insurance_paid: overrides.insurance_paid ?? 20,
    deductible_applied: 100,
    coinsurance_applied: 0,
    copay_applied: 0,
    patient_responsibility: overrides.patient_responsibility ?? 100,
    hsa_eligible: true,
    reimbursed_elsewhere: 0,
    other_reimbursement_source: '',
    taken_as_itemized_deduction: false,
    lmn_required: 'no',
    manual_status_override: null,
    is_historical_backfill: false,
    include_in_plan_simulator: true,
    fhir_encounter_id: null,
    created_at: '2026-03-16T00:00:00Z',
    substantiation: {
      encounter_id: overrides.id ?? 'enc-1',
      household_id: 'hh-1',
      plan_year: overrides.plan_year ?? 2026,
      service_date: overrides.service_date ?? '2026-03-15',
      patient_responsibility: overrides.patient_responsibility ?? 100,
      hsa_eligible: true,
      taken_as_itemized_deduction: false,
      net_paid: overrides.substantiation?.net_paid ?? 100,
      paid_with_hsa_amount: 0,
      hsa_reimbursed_amount: 0,
      hsa_reimbursable_remaining: 100,
      derived_encounter_status: 'paid_in_full',
      substantiation_grade: 'A',
      has_eob: true,
      has_itemized_receipt: false,
      has_payment_proof: true,
      has_lmn: false,
    },
  };
}

function makePayment(overrides: Partial<PaymentTransaction> = {}): PaymentTransaction {
  return {
    id: overrides.id ?? 'pay-1',
    household_id: 'hh-1',
    payment_date: overrides.payment_date ?? '2026-04-02',
    payee: overrides.payee ?? 'Summit PT',
    total_paid: overrides.total_paid ?? 100,
    payment_method: 'Visa ending in 1234',
    paid_directly_with_hsa: overrides.paid_directly_with_hsa ?? false,
    receipt_serial: null,
    payment_status: overrides.payment_status ?? 'paid',
    refund_of_payment_id: null,
    import_source: 'manual',
    legacy_row_reference: null,
    notes: '',
    created_at: '2026-04-02T00:00:00Z',
  };
}

describe('analytics/spending', () => {
  const encounters: ClinicalEncounter[] = [
    makeEncounter({
      id: 'e1',
      plan_year: 2025,
      service_date: '2025-02-10',
      provider: 'Summit PT',
      category: 'pt_rehab',
      billed_amount: 300,
      allowed_amount: 150,
      insurance_paid: 50,
      patient_responsibility: 100,
    }),
    makeEncounter({
      id: 'e2',
      plan_year: 2026,
      service_date: '2026-01-12',
      provider: 'Summit PT',
      category: 'pt_rehab',
      billed_amount: 250,
      allowed_amount: 120,
      insurance_paid: 20,
      patient_responsibility: 100,
    }),
    makeEncounter({
      id: 'e3',
      plan_year: 2026,
      service_date: '2026-03-04',
      provider: 'Cascade Lab',
      category: 'lab_imaging',
      billed_amount: 400,
      allowed_amount: 100,
      insurance_paid: 0,
      patient_responsibility: 100,
    }),
    makeEncounter({
      id: 'e4',
      plan_year: 2026,
      service_date: '2026-01-01',
      provider: 'Premera Premium',
      category: 'premium',
      billed_amount: 600,
      allowed_amount: 600,
      insurance_paid: 0,
      patient_responsibility: 600,
    }),
  ];

  const payments: PaymentTransaction[] = [
    makePayment({ id: 'p1', payment_date: '2026-02-05', payee: 'Summit PT', total_paid: 100 }),
    makePayment({
      id: 'p2',
      payment_date: '2026-03-20',
      payee: 'Cascade Lab',
      total_paid: 100,
      paid_directly_with_hsa: true,
    }),
    makePayment({
      id: 'p3',
      payment_date: '2026-03-21',
      payee: 'Refunded Office',
      total_paid: 50,
      payment_status: 'refunded',
    }),
  ];

  const allocations: PaymentAllocationRow[] = [
    {
      id: 'a1',
      household_id: 'hh-1',
      payment_id: 'p1',
      encounter_id: 'e2',
      allocation_type: 'payment',
      allocated_amount: 100,
      created_at: '2026-02-05T00:00:00Z',
    },
    {
      id: 'a2',
      household_id: 'hh-1',
      payment_id: 'p2',
      encounter_id: 'e3',
      allocation_type: 'payment',
      allocated_amount: 100,
      created_at: '2026-03-20T00:00:00Z',
    },
  ];

  it('excludes premiums by default and computes KPIs, yearly, monthly, cumulative YTD, and top providers', () => {
    const records = buildSpendRecords({
      encounters,
      payments,
      allocations,
      basis: 'service_date',
      includePremiums: false,
    });
    expect(records).toHaveLength(3);

    const kpis = computeSummaryKpis(records);
    expect(kpis.totalSpend).toBe(300);
    expect(kpis.totalBilled).toBe(950);
    expect(kpis.totalAllowed).toBe(370);
    expect(kpis.totalNetworkDiscount).toBe(580);
    expect(kpis.totalInsurancePaid).toBe(70);
    expect(kpis.count).toBe(3);

    const byYear = computeSpendByYearCategory(records);
    expect(byYear.years).toEqual([2025, 2026]);
    expect(byYear.rows[0].total).toBe(100);
    expect(byYear.rows[1].total).toBe(200);

    const only2026 = filterSpendRecords(records, {
      year: 2026,
      month: null,
      category: 'all',
      provider: null,
      patient: 'all',
    });
    const byMonth = computeSpendByMonthCategory(only2026);
    expect(byMonth.rows).toHaveLength(12);
    expect(byMonth.rows[0].pt_rehab).toBe(100); // Jan
    expect(byMonth.rows[2].lab_imaging).toBe(100); // Mar

    const ytd = computeCumulativeYtdByYear(records);
    expect(ytd.years).toEqual([2025, 2026]);
    // 2026: Jan=100, Feb=100, Mar=200, Dec=200
    expect(ytd.rows[0]['2026']).toBe(100);
    expect(ytd.rows[1]['2026']).toBe(100);
    expect(ytd.rows[2]['2026']).toBe(200);
    expect(ytd.rows[11]['2026']).toBe(200);

    const providers = computeTopProviders(records);
    expect(providers[0].provider).toBe('Summit PT');
    expect(providers[0].total).toBe(200);
    expect(providers[0].sharePct).toBeCloseTo(66.7, 1);
    expect(providers[1].cumulativeSharePct).toBe(100);
  });

  it('supports payment_date cash-flow lens with category attribution and skips refunded payments', () => {
    const records = buildSpendRecords({
      encounters,
      payments,
      allocations,
      basis: 'payment_date',
      includePremiums: false,
    });
    expect(records).toHaveLength(2);
    expect(records.find((r) => r.id === 'p1')?.category).toBe('pt_rehab');
    expect(records.find((r) => r.id === 'p2')?.category).toBe('lab_imaging');
    const kpis = computeSummaryKpis(records);
    expect(kpis.totalSpend).toBe(200);
    expect(kpis.hsaDirectTotal).toBe(100);
  });

  it('picks matching active insurance plan thresholds for selected year', () => {
    const plans: InsurancePlanRow[] = [
      {
        id: 'plan-2025',
        household_id: 'hh-1',
        plan_year: 2025,
        plan_name: 'Old HDHP',
        carrier_name: 'Premera',
        plan_type: 'HDHP_HSA',
        is_active_plan: false,
        monthly_premium: 500,
        estimated_monthly_aptc: 0,
        employer_hsa_seed: 0,
        annual_deductible_individual: 3200,
        annual_deductible_family: null,
        oop_max_individual: 6500,
        oop_max_family: null,
        coinsurance_rate: 0.2,
        copay_rules_json: {},
        sbc_storage_path: null,
        sbc_encryption_iv: null,
        benefit_booklet_storage_path: null,
        benefit_booklet_encryption_iv: null,
        created_at: '2025-01-01T00:00:00Z',
      },
      {
        id: 'plan-2026',
        household_id: 'hh-1',
        plan_year: 2026,
        plan_name: 'Bronze HDHP 2026',
        carrier_name: 'Premera',
        plan_type: 'HDHP_HSA',
        is_active_plan: true,
        monthly_premium: 540,
        estimated_monthly_aptc: 0,
        employer_hsa_seed: 0,
        annual_deductible_individual: 3500,
        annual_deductible_family: null,
        oop_max_individual: 7000,
        oop_max_family: null,
        coinsurance_rate: 0.2,
        copay_rules_json: {},
        sbc_storage_path: null,
        sbc_encryption_iv: null,
        benefit_booklet_storage_path: null,
        benefit_booklet_encryption_iv: null,
        created_at: '2026-01-01T00:00:00Z',
      },
    ];

    const picked = pickPlanThresholdsForYear(plans, 2026, [2025, 2026]);
    expect(picked?.planName).toBe('Bronze HDHP 2026');
    expect(picked?.deductible).toBe(3500);
    expect(picked?.oopMax).toBe(7000);
  });

  it('auto-fills assumed monthly premiums from saved plans and reconciles against recorded receipts', () => {
    const plan2026: InsurancePlanRow = {
      id: 'plan-2026',
      household_id: 'hh-1',
      plan_year: 2026,
      plan_name: 'Bronze HDHP 2026',
      carrier_name: 'Premera',
      plan_type: 'HDHP_HSA',
      is_active_plan: true,
      monthly_premium: 600,
      estimated_monthly_aptc: 50,
      employer_hsa_seed: 0,
      annual_deductible_individual: 3500,
      annual_deductible_family: null,
      oop_max_individual: 7000,
      oop_max_family: null,
      coinsurance_rate: 0.2,
      copay_rules_json: {},
      sbc_storage_path: null,
      sbc_encryption_iv: null,
      benefit_booklet_storage_path: null,
      benefit_booklet_encryption_iv: null,
      created_at: '2026-01-01T00:00:00Z',
    };

    // Fixture `encounters` already has a recorded 2026-01-01 premium ($600).
    // As of 2026-03-25, elapsed months are Jan, Feb, Mar -> Jan is reconciled (real), Feb & Mar are assumed ($550 net).
    const records = buildSpendRecords({
      encounters,
      payments,
      allocations,
      plans: [plan2026],
      basis: 'service_date',
      includePremiums: true,
      asOfDate: '2026-03-25',
    });

    const premiums2026 = records.filter((r) => r.category === 'premium' && r.year === 2026);
    expect(premiums2026).toHaveLength(3);

    const jan = premiums2026.find((r) => r.month === 1);
    const feb = premiums2026.find((r) => r.month === 2);
    const mar = premiums2026.find((r) => r.month === 3);

    expect(jan?.isAssumed).toBeUndefined();
    expect(jan?.amount).toBe(600);
    expect(feb?.isAssumed).toBe(true);
    expect(feb?.amount).toBe(550);
    expect(mar?.isAssumed).toBe(true);
    expect(mar?.amount).toBe(550);
  });
});
