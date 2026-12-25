import { describe, expect, it } from 'vitest';
import {
  INFERRED_RECEIPT_DESCRIPTION_PREFIX,
  evaluateEncounterForAutoCommit,
  evaluateMultiClaimForAutoCommit,
  evaluatePaymentReceiptForAutoCommit,
  findMatchingEncounter,
  mergeEobIntoExistingEncounter,
  normalizeProviderName,
  providerSimilarityScore,
} from '@/lib/vault/visitMatcher';
import type { ClinicalEncounter } from '@/types/database';

function makeEncounter(overrides: Partial<ClinicalEncounter> = {}): ClinicalEncounter {
  return {
    id: 'enc-1',
    household_id: 'hh-1',
    plan_year: 2026,
    service_date: '2026-10-21',
    patient_name: 'Alex Morgan',
    relationship: 'self',
    provider: 'Jordan Parker, PT',
    provider_address: '',
    category: 'pt_rehab',
    is_preventive: false,
    cpt_codes: '',
    diagnosis_codes: '',
    service_description: 'Physical Therapy',
    visit_summary: '',
    claim_id: null,
    billed_amount: 200,
    allowed_amount: 140,
    insurance_paid: 102.93,
    deductible_applied: 0,
    coinsurance_applied: 37.07,
    copay_applied: 0,
    patient_responsibility: 37.07,
    hsa_eligible: true,
    reimbursed_elsewhere: 0,
    other_reimbursement_source: null,
    taken_as_itemized_deduction: false,
    lmn_required: 'no',
    manual_status_override: null,
    is_historical_backfill: false,
    include_in_plan_simulator: true,
    created_at: '2026-12-01T00:00:00Z',
    substantiation: {
      encounter_id: 'enc-1',
      household_id: 'hh-1',
      plan_year: 2026,
      service_date: '2026-10-21',
      patient_responsibility: 37.07,
      hsa_eligible: true,
      taken_as_itemized_deduction: false,
      net_paid: 0,
      paid_with_hsa_amount: 0,
      hsa_reimbursed_amount: 0,
      hsa_reimbursable_remaining: 37.07,
      has_itemized_receipt: false,
      has_eob: true,
      has_payment_proof: false,
      has_lmn: false,
      substantiation_grade: 'B',
      derived_encounter_status: 'balance_due',
    },
    ...overrides,
  };
}

describe('Visit Auto-Matcher (service_date + normalized_provider)', () => {
  it('normalizes credentials and billing suffixes so EOB and receipt provider names match', () => {
    expect(normalizeProviderName('JORDAN PARKER')).toBe('jordan parker');
    expect(normalizeProviderName('Jordan Parker, PT')).toBe('jordan parker');
    expect(normalizeProviderName('ELLIS, MORGAN R.')).toBe('ellis morgan');

    expect(providerSimilarityScore('JORDAN PARKER', 'Jordan Parker, PT')).toBe(1);
    expect(providerSimilarityScore('ELLIS, MORGAN R.', 'Morgan Ellis MD')).toBe(1);
    expect(
      providerSimilarityScore('ELLIS, MORGAN R.', 'Cascade General Medical Center'),
    ).toBe(0);
  });

  it('matches by claim_id first, then (service_date, provider), then amount, then sole billing-office date', () => {
    const encHill = makeEncounter({
      id: 'enc-hill',
      service_date: '2025-04-01',
      provider: 'Ellis, Morgan R.',
      claim_id: 'E10020030100',
      patient_responsibility: 96.99,
    });
    const encVm = makeEncounter({
      id: 'enc-vm',
      service_date: '2025-04-01',
      provider: 'Cascade General Medical Center',
      claim_id: 'E10020030200',
      patient_responsibility: 360.17,
    });
    const encInferred = makeEncounter({
      id: 'enc-inf',
      service_date: '2026-10-29',
      provider: 'Summit Rehab - Central Billing Office',
      service_description: `${INFERRED_RECEIPT_DESCRIPTION_PREFIX} (awaiting EOB)`,
      patient_responsibility: 118.97,
    });

    // 1. Exact claim_id
    const byClaim = findMatchingEncounter([encHill, encVm], {
      serviceDate: '2025-04-01',
      provider: 'Different Provider String',
      claimId: 'e10020030100',
    });
    expect(byClaim?.encounter.id).toBe('enc-hill');
    expect(byClaim?.reason).toBe('claim_id');

    // 2. Date + Provider (disambiguates 2 providers on same date)
    const byDateProv = findMatchingEncounter([encHill, encVm], {
      serviceDate: '2025-04-01',
      provider: 'Morgan Ellis',
    });
    expect(byDateProv?.encounter.id).toBe('enc-hill');
    expect(byDateProv?.reason).toBe('date_and_provider');

    // 3. Date + Amount fallback when provider name is totally generic
    const byAmt = findMatchingEncounter([encHill, encVm], {
      serviceDate: '2025-04-01',
      provider: 'Patient Portal Charge',
      amount: 360.17,
    });
    expect(byAmt?.encounter.id).toBe('enc-vm');
    expect(byAmt?.reason).toBe('date_and_amount');

    // 4. Sole date visit with inferred billing-office placeholder
    const bySole = findMatchingEncounter([encInferred], {
      serviceDate: '2026-10-29',
      provider: 'JORDAN PARKER',
      amount: 118.97,
    });
    expect(bySole?.encounter.id).toBe('enc-inf');
    // Amount matches first (exact $118.97) or sole_date_visit if amount differs
    expect(['date_and_amount', 'sole_date_visit']).toContain(bySole?.reason);

    const bySoleDifferentAmt = findMatchingEncounter([encInferred], {
      serviceDate: '2026-10-29',
      provider: 'JORDAN PARKER',
      amount: 95,
    });
    expect(bySoleDifferentAmt?.encounter.id).toBe('enc-inf');
    expect(bySoleDifferentAmt?.reason).toBe('sole_date_visit');

    // 5. No match on unseen date returns null
    expect(
      findMatchingEncounter([encHill, encVm], {
        serviceDate: '2026-12-01',
        provider: 'Jordan Parker',
      }),
    ).toBeNull();
  });

  it('never merges two EOBs with distinct non-lineage claim_ids on the same service date', () => {
    const existingClaim = makeEncounter({
      id: 'enc-pt-claim',
      service_date: '2026-10-21',
      provider: 'CommonSpirit Health Billing',
      claim_id: '2026296T0085100',
      patient_responsibility: 91.67,
    });

    // Different claim ID on the same date must NOT match via sole_date_visit,
    // date_and_amount, or date_and_provider.
    expect(
      findMatchingEncounter([existingClaim], {
        serviceDate: '2026-10-21',
        provider: 'CommonSpirit Health Billing',
        amount: 91.67,
        claimId: '2026303T0047900',
      }),
    ).toBeNull();

    // Even a different claim ID with a different provider and amount must stay separate
    expect(
      findMatchingEncounter([existingClaim], {
        serviceDate: '2026-10-21',
        provider: 'Jason Norsen',
        amount: 7.95,
        claimId: '2026303T0047900',
      }),
    ).toBeNull();

    // An inferred placeholder encounter WITH NO claim_id still matches the incoming EOB
    const inferredNoClaim = makeEncounter({
      id: 'enc-inferred-no-claim',
      service_date: '2026-10-21',
      provider: 'CommonSpirit Health',
      service_description: `${INFERRED_RECEIPT_DESCRIPTION_PREFIX} (awaiting EOB)`,
      claim_id: '',
      patient_responsibility: 7.95,
    });
    const matchedInferred = findMatchingEncounter([existingClaim, inferredNoClaim], {
      serviceDate: '2026-10-21',
      provider: 'Jason Norsen',
      amount: 7.95,
      claimId: '2026303T0047900',
    });
    expect(matchedInferred?.encounter.id).toBe('enc-inferred-no-claim');
  });

  it('merges an arriving EOB into an inferred receipt visit without creating a duplicate', () => {
    const inferred = makeEncounter({
      id: 'enc-receipt-only',
      service_date: '2026-10-21',
      provider: 'Jordan Parker, PT',
      category: 'other',
      service_description: `${INFERRED_RECEIPT_DESCRIPTION_PREFIX} (awaiting EOB)`,
      claim_id: null,
      billed_amount: null,
      allowed_amount: null,
      insurance_paid: null,
      patient_responsibility: 37.07,
    });

    const merged = mergeEobIntoExistingEncounter(inferred, {
      plan_year: 2026,
      service_date: '2026-10-21',
      patient_name: 'Alex Morgan',
      relationship: 'self',
      provider: 'JORDAN PARKER',
      category: 'pt_rehab',
      is_preventive: false,
      cpt_codes: '97110',
      diagnosis_codes: 'M54.5',
      service_description: 'Physical Therapy',
      visit_summary: 'Line items:\n- 2026-10-21 | Physical Therapy',
      claim_id: '2026100T0002200',
      billed_amount: 200,
      allowed_amount: 140,
      insurance_paid: 102.93,
      deductible_applied: 0,
      coinsurance_applied: 37.07,
      copay_applied: 0,
      patient_responsibility: 37.07,
      hsa_eligible: true,
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
    });

    expect(merged.id).toBe('enc-receipt-only');
    expect(merged.category).toBe('pt_rehab');
    expect(merged.service_description).toBe('Physical Therapy');
    expect(merged.claim_id).toBe('2026100T0002200');
    expect(merged.billed_amount).toBe(200);
    expect(merged.insurance_paid).toBe(102.93);
    expect(merged.patient_responsibility).toBe(37.07);
  });
});

describe('Bulk Scan Auto-Commit Validation', () => {
  it('auto-commits clean EOB drafts and flags arithmetic or missing-provider errors', () => {
    const cleanRes = evaluateEncounterForAutoCommit({
      plan_year: 2026,
      service_date: '2026-10-14',
      patient_name: 'Alex Morgan',
      relationship: 'self',
      provider: 'Jordan Parker',
      category: 'pt_rehab',
      is_preventive: false,
      service_description: 'Occupational Therapy',
      billed_amount: 256,
      allowed_amount: 0,
      insurance_paid: 0,
      deductible_applied: 0,
      coinsurance_applied: 0,
      copay_applied: 0,
      patient_responsibility: 0,
      hsa_eligible: true,
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
    });
    expect(cleanRes.clean).toBe(true);
    expect(cleanRes.issues).toEqual([]);

    const badRes = evaluateEncounterForAutoCommit({
      plan_year: 2026,
      service_date: '2026-10-14',
      patient_name: 'Alex Morgan',
      relationship: 'self',
      provider: 'Unknown provider',
      category: 'other',
      is_preventive: false,
      service_description: 'Office Visit',
      billed_amount: 200,
      allowed_amount: 100,
      insurance_paid: 80,
      deductible_applied: 0,
      coinsurance_applied: 0,
      copay_applied: 0,
      patient_responsibility: 250,
      hsa_eligible: true,
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
    });
    expect(badRes.clean).toBe(false);
    expect(badRes.issues.length).toBeGreaterThanOrEqual(2);
  });

  it('validates multi-claim batches and payment receipts before auto-commit', () => {
    const multiBad = evaluateMultiClaimForAutoCommit([
      {
        claimId: 'C-1',
        included: false,
        draft: {
          service_date: '2025-04-01',
          patient_name: 'Alex Morgan',
          provider: 'Ellis, Morgan R.',
          category: 'doctor_clinic',
          is_preventive: false,
          service_description: 'Office Visit',
          patient_responsibility: 96.99,
        },
      },
    ]);
    expect(multiBad.clean).toBe(false);

    const receiptClean = evaluatePaymentReceiptForAutoCommit({
      paymentDate: '2026-11-20',
      payee: 'Summit Rehab - Central Billing Office',
      totalPaid: 156.04,
      allocations: [
        {
          serviceDate: '2026-10-21',
          provider: 'Jordan Parker, PT',
          description: 'Visit Oct 21',
          amount: 37.07,
        },
        {
          serviceDate: '2026-10-29',
          provider: 'Jordan Parker, PT',
          description: 'Visit Oct 29',
          amount: 118.97,
        },
      ],
    });
    expect(receiptClean.clean).toBe(true);

    const receiptMismatch = evaluatePaymentReceiptForAutoCommit({
      paymentDate: '2026-11-20',
      payee: 'Summit Rehab',
      totalPaid: 156.04,
      allocations: [
        {
          serviceDate: '2026-10-21',
          provider: 'Jordan Parker, PT',
          description: 'Visit Oct 21',
          amount: 50.0,
        },
      ],
    });
    expect(receiptMismatch.clean).toBe(false);
    expect(receiptMismatch.issues[0]).toContain('does not match receipt total');
  });
});
