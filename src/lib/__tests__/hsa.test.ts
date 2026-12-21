import { describe, expect, it } from 'vitest';
import {
  collectComplianceWarnings,
  computeBackupAgeStatus,
  computeSubstantiationSummary,
} from '@/lib/hsa/substantiation';
import type { ClinicalEncounter, HsaDistribution } from '@/types/database';

describe('HSA Substantiation & Grade Engine', () => {
  it('assigns Grade A when EOB or itemized receipt + payment proof are present, and Grade B for single proof or historical backfill', () => {
    const summary = computeSubstantiationSummary({
      allowedAmount: 200,
      patientResponsibility: 150,
      hsaEligible: true,
      reimbursedElsewhere: 0,
      takenAsItemizedDeduction: false,
      lmnRequired: 'no',
      manualStatusOverride: null,
      netPaid: 150,
      paidWithHsaAmount: 0,
      hsaReimbursedAmount: 50,
      docTypes: ['eob', 'payment_proof'],
    });

    expect(summary.substantiation_grade).toBe('A');
    expect(summary.hsa_reimbursable_remaining).toBe(100);
    expect(summary.derived_encounter_status).toBe('paid_in_full');

    const eobOnly = computeSubstantiationSummary({
      allowedAmount: 200,
      patientResponsibility: 30,
      hsaEligible: true,
      reimbursedElsewhere: 0,
      takenAsItemizedDeduction: false,
      lmnRequired: 'no',
      manualStatusOverride: null,
      netPaid: 30,
      paidWithHsaAmount: 0,
      hsaReimbursedAmount: 0,
      docTypes: ['eob'],
    });
    expect(eobOnly.substantiation_grade).toBe('B');

    const backfillOnly = computeSubstantiationSummary({
      allowedAmount: null,
      patientResponsibility: 120,
      hsaEligible: true,
      reimbursedElsewhere: 0,
      takenAsItemizedDeduction: false,
      lmnRequired: 'no',
      manualStatusOverride: null,
      netPaid: 120,
      paidWithHsaAmount: 0,
      hsaReimbursedAmount: 0,
      docTypes: [],
      isHistoricalBackfill: true,
    });
    expect(backfillOnly.substantiation_grade).toBe('B');
  });

  it('forces Grade C when LMN is required but missing', () => {
    const summary = computeSubstantiationSummary({
      allowedAmount: 100,
      patientResponsibility: 100,
      hsaEligible: true,
      reimbursedElsewhere: 0,
      takenAsItemizedDeduction: false,
      lmnRequired: 'yes',
      manualStatusOverride: null,
      netPaid: 100,
      paidWithHsaAmount: 0,
      hsaReimbursedAmount: 0,
      docTypes: ['itemized_receipt', 'eob', 'payment_proof'],
    });

    expect(summary.substantiation_grade).toBe('C');
  });

  it('zeros hsa_reimbursable_remaining when taken_as_itemized_deduction or ineligible or direct HSA', () => {
    const itemized = computeSubstantiationSummary({
      allowedAmount: 100,
      patientResponsibility: 100,
      hsaEligible: true,
      reimbursedElsewhere: 0,
      takenAsItemizedDeduction: true,
      lmnRequired: 'no',
      manualStatusOverride: null,
      netPaid: 100,
      paidWithHsaAmount: 0,
      hsaReimbursedAmount: 0,
      docTypes: ['itemized_receipt', 'eob'],
    });
    expect(itemized.hsa_reimbursable_remaining).toBe(0);
    expect(itemized.substantiation_grade).toBe('B');

    const directHsa = computeSubstantiationSummary({
      allowedAmount: 100,
      patientResponsibility: 100,
      hsaEligible: true,
      reimbursedElsewhere: 10,
      takenAsItemizedDeduction: false,
      lmnRequired: 'no',
      manualStatusOverride: null,
      netPaid: 100,
      paidWithHsaAmount: 90,
      hsaReimbursedAmount: 0,
      docTypes: [],
    });
    expect(directHsa.hsa_reimbursable_remaining).toBe(0);
    expect(directHsa.substantiation_grade).toBe('C');
  });

  it('collects IRS Pub 969 compliance warnings for pre-establishment dates, premiums, missing LMN, and unreconciled distributions', () => {
    const enc: ClinicalEncounter = {
      id: 'enc-1',
      household_id: 'hh-1',
      plan_year: 2026,
      service_date: '2025-12-15',
      patient_name: 'Alex',
      relationship: 'self',
      provider: 'Clinic',
      provider_address: '',
      category: 'premium',
      is_preventive: false,
      cpt_codes: '',
      diagnosis_codes: '',
      service_description: 'Monthly premium',
      visit_summary: '',
      claim_id: null,
      billed_amount: null,
      allowed_amount: null,
      insurance_paid: null,
      deductible_applied: null,
      coinsurance_applied: null,
      copay_applied: null,
      patient_responsibility: 400,
      hsa_eligible: true,
      reimbursed_elsewhere: 0,
      other_reimbursement_source: null,
      taken_as_itemized_deduction: false,
      lmn_required: 'yes',
      manual_status_override: null,
      is_historical_backfill: false,
      include_in_plan_simulator: true,
      created_at: '2026-01-01T00:00:00Z',
      substantiation: {
        encounter_id: 'enc-1',
        household_id: 'hh-1',
        plan_year: 2026,
        service_date: '2025-12-15',
        patient_responsibility: 400,
        hsa_eligible: true,
        taken_as_itemized_deduction: false,
        net_paid: 400,
        paid_with_hsa_amount: 0,
        hsa_reimbursed_amount: 0,
        hsa_reimbursable_remaining: 400,
        has_itemized_receipt: false,
        has_eob: false,
        has_payment_proof: false,
        has_lmn: false,
        substantiation_grade: 'C',
        derived_encounter_status: 'awaiting_eob',
      },
    };

    const dist: HsaDistribution & { allocated_line_total: number } = {
      id: 'dist-1',
      household_id: 'hh-1',
      tax_year: 2026,
      distribution_date: '2026-03-01',
      total_amount: 500,
      custodian_name: 'Fidelity',
      confirmation_number: 'CONF-1',
      notes: '',
      created_at: '2026-03-01T00:00:00Z',
      allocated_line_total: 350,
    };

    const warnings = collectComplianceWarnings([enc], [dist], '2026-01-01');
    expect(warnings.map((w) => w.id)).toEqual([
      'pre-hsa-enc-1',
      'premium-hsa-enc-1',
      'missing-lmn-enc-1',
      'unreconciled-dist-dist-1',
    ]);
  });

  it('computes backup age status thresholds accurately', () => {
    const now = Date.parse('2026-06-01T00:00:00Z');
    expect(computeBackupAgeStatus(null, now).level).toBe('never');
    expect(computeBackupAgeStatus('2026-05-20T00:00:00Z', now).level).toBe('ok');
    expect(computeBackupAgeStatus('2026-04-20T00:00:00Z', now).level).toBe('warn');
    expect(computeBackupAgeStatus('2026-01-01T00:00:00Z', now).level).toBe('critical');
  });
});
