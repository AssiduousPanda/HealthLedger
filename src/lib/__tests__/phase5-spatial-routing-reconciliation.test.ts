import { describe, expect, it } from 'vitest';
import {
  extractClaimLineageRoot,
  isDeterministicEobComplete,
  mergeExtractedDrafts,
  parseEobOrBillText,
  parseHsaSaveItSummaryText,
  parseMultiClaimDocument,
  parsePaymentReceiptText,
  parsePremiumStatementText,
  parseProviderStatementText,
} from '@/lib/ai/eobParser';
import {
  sanitizeEobBreakdownForAutoCommit,
  validateEobArithmetic,
} from '@/lib/ai/eobValidation';
import { reconstructPageTextWithLayout } from '@/lib/ai/pdfExtract';
import {
  classifyDocumentIntent,
  detectSpreadsheetMode,
  isLikelyPlanDocument,
} from '@/lib/import/fileDetector';
import {
  autoDetectLegacyColumnMapping,
  deduplicateSaveItRowsAgainstLedger,
  mapLegacyRows,
} from '@/lib/import/legacyExcel';
import { parsePlanDocumentsText } from '@/lib/simulator/planDocParser';
import { findMatchingSavedPlan } from '@/lib/vault/phase3Records';
import {
  computeAutoCopaySpec,
  computeReceiptOverpaymentNote,
  evaluateEncounterForAutoCommit,
  findAutoCopayPaymentToUpgrade,
  findMatchingEncounter,
  findSubsetSumEncounterMatches,
  mergeEobIntoExistingEncounter,
} from '@/lib/vault/visitMatcher';
import type {
  ClinicalEncounter,
  InsurancePlanRow,
  PaymentAllocationRow,
  PaymentTransaction,
} from '@/types/database';

function makeSyntheticEncounter(overrides: Partial<ClinicalEncounter> = {}): ClinicalEncounter {
  const resp = overrides.patient_responsibility ?? 100;
  return {
    id: 'enc-1',
    household_id: 'hh-1',
    plan_year: 2026,
    service_date: '2026-10-21',
    patient_name: 'Alex Member',
    relationship: 'self',
    provider: 'Northwest Medical Center',
    provider_address: '',
    category: 'doctor_clinic',
    is_preventive: false,
    cpt_codes: '',
    diagnosis_codes: '',
    service_description: 'Office Visit',
    visit_summary: '',
    claim_id: '2026301T0045000',
    billed_amount: 220,
    allowed_amount: resp,
    insurance_paid: 0,
    deductible_applied: resp,
    coinsurance_applied: 0,
    copay_applied: 0,
    patient_responsibility: resp,
    hsa_eligible: true,
    reimbursed_elsewhere: 0,
    other_reimbursement_source: null,
    taken_as_itemized_deduction: false,
    lmn_required: 'no',
    manual_status_override: null,
    is_historical_backfill: false,
    include_in_plan_simulator: true,
    created_at: '2026-11-01T00:00:00Z',
    substantiation: {
      encounter_id: overrides.id ?? 'enc-1',
      household_id: 'hh-1',
      plan_year: 2026,
      service_date: overrides.service_date ?? '2026-10-21',
      patient_responsibility: resp,
      hsa_eligible: true,
      taken_as_itemized_deduction: false,
      net_paid: 0,
      paid_with_hsa_amount: 0,
      hsa_reimbursed_amount: 0,
      hsa_reimbursable_remaining: 0,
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

describe('Phase 5 — Stage 1: Spatial PDF Un-Rotation & Overprint Deduplication', () => {
  it('un-rotates 90° CCW sideways table items into upright horizontal rows without interleaving upright footer barcodes', () => {
    const items = [
      // Upright footer barcode at y=2 (minor orientation)
      { str: 'ewdoc', transform: [6, 0, 0, 6, 5, 2], width: 17, height: 6 },
      { str: '999001', transform: [6, 0, 0, 6, 100, 2], width: 25, height: 6 },
      // 90° CCW rotated table header & row: transform = [0, 9, -9, 0, tx, ty]
      // Line 1 at tx=180 (top), advancing along +ty
      { str: 'Date of Service', transform: [0, 9, -9, 0, 180, 36], width: 62, height: 9 },
      { str: 'Type of Service', transform: [0, 9, -9, 0, 180, 115], width: 64, height: 9 },
      { str: 'Billed', transform: [0, 9, -9, 0, 180, 210], width: 24, height: 9 },
      // Line 2 at tx=195 (below Line 1), advancing along +ty
      { str: '08/20/2026', transform: [0, 9, -9, 0, 195, 36], width: 45, height: 9 },
      { str: 'Physical Medicine', transform: [0, 9, -9, 0, 195, 115], width: 72, height: 9 },
      { str: '$120.00', transform: [0, 9, -9, 0, 195, 210], width: 32, height: 9 },
    ];

    const text = reconstructPageTextWithLayout(items, 0);
    const lines = text.split('\n');
    expect(lines[0]).toContain('Date of Service');
    expect(lines[0]).toContain('Type of Service');
    expect(lines[1]).toContain('08/20/2026');
    expect(lines[1]).toContain('Physical Medicine');
    expect(lines[1]).toContain('$120.00');
  });

  it('deduplicates 4x synthetic-bold sub-pixel overprints and avoids fusing terminal periods into adjacent labels', () => {
    const items = [
      { str: 'Provider: SMITH, JORDAN M.', transform: [9, 0, 0, 9, 19.84, 679.93], width: 123.03, height: 9 },
      { str: 'Provider: SMITH, JORDAN M.', transform: [9, 0, 0, 9, 19.93, 679.93], width: 123.03, height: 9 },
      { str: 'Provider: SMITH, JORDAN M.', transform: [9, 0, 0, 9, 20.02, 679.93], width: 123.03, height: 9 },
      { str: 'Provider: SMITH, JORDAN M.', transform: [9, 0, 0, 9, 20.11, 679.93], width: 123.03, height: 9 },
      // Starts immediately at 19.84 + 123.03 = 142.87 (gap = 0)
      { str: 'Provider NPI:', transform: [9, 0, 0, 9, 142.87, 679.93], width: 57.93, height: 9 },
      { str: 'Provider NPI:', transform: [9, 0, 0, 9, 142.96, 679.93], width: 57.93, height: 9 },
      { str: '1598945578', transform: [9, 0, 0, 9, 202.86, 679.93], width: 50.04, height: 9 },
      { str: 'Reprocessed Claim ID', transform: [9, 0, 0, 9, 19.84, 667.93], width: 90.02, height: 9 },
      { str: 'Reprocessed Claim ID', transform: [9, 0, 0, 9, 20.11, 667.93], width: 90.02, height: 9 },
      { str: ':', transform: [9, 0, 0, 9, 109.86, 667.93], width: 2.5, height: 9 },
      { str: ':', transform: [9, 0, 0, 9, 110.13, 667.93], width: 2.5, height: 9 },
      { str: 'E10020030001', transform: [9, 0, 0, 9, 114.41, 667.93], width: 61.05, height: 9 },
    ];

    const text = reconstructPageTextWithLayout(items, 0);
    expect(text).toContain('Provider: SMITH, JORDAN M. Provider NPI: 1598945578');
    expect(text).toContain('Reprocessed Claim ID: E10020030001');
    expect(text).not.toContain('Reprocessed Claim ID Reprocessed Claim ID');
  });
});

describe('Phase 5 — Stage 2: 5-Way Document Router, Plan Glossary Immunity & Save-It Excel', () => {
  it('never vetoes SBCs or Benefit Booklets that define "Explanation of Benefits" in their glossary, while still rejecting actual EOBs', () => {
    const sbcWithGlossary = [
      'Summary of Benefits and Coverage: What this Plan Covers & What You Pay For Covered Services',
      'Coverage Period: 01/01/2025 – 12/31/2025',
      'Regence BlueShield: Regence Cascade Silver   Coverage for: Individual and Family | Plan Type: EPO',
      'What is the overall deductible? $2,500 individual / $5,000 family per calendar year.',
      'What is the out-of-pocket limit for this plan? $9,200 individual / $18,400 family.',
      '--- PAGE 8 ---',
      'Glossary: Explanation of Benefits (EOB) — A summary sent by your health plan after a claim is processed.',
    ].join('\n');

    expect(isLikelyPlanDocument('2025-Cascade-Silver-SBC.pdf', sbcWithGlossary)).toBe(true);
    expect(classifyDocumentIntent('2025-Cascade-Silver-SBC.pdf', sbcWithGlossary)).toBe(
      'plan_document',
    );

    const realEobWithBookletNote = [
      'Premera Blue Cross of Washington',
      'This is Not a Bill',
      'Explanation of Benefits (EOB)',
      'Claim Summary for ALEX MEMBER',
      'Claim #: 2026100T0000100',
      '--- PAGE 3 ---',
      'See your Benefit Booklet for Individual and Families for appeal rights.',
    ].join('\n');

    expect(isLikelyPlanDocument('2026100T0000100.pdf', realEobWithBookletNote)).toBe(false);
    expect(classifyDocumentIntent('2026100T0000100.pdf', realEobWithBookletNote)).toBe(
      'eob_claims',
    );
  });

  it('extracts individual vs. family deductibles, row-bounded specialist/Rx copays without preventive bleed, and merges SBC + Booklet plans', () => {
    const bookletText = [
      'Premera Blue Cross',
      'Cascade Bronze',
      '$6,000 deductible (individual),',
      '$12,000 deductible (family)',
      'Benefit Booklet for Individual and Families',
      '49831WA1940007 (01-2026)',
      'Overview',
      'This plan is an Exclusive Provider Organization (EPO).',
      'Primary Care Provider copay   visits $1 copay, then $40 copay, deductible waived',
      '$100 copay, deductible',
      'Specialist copay   *Not covered',
      'waived',
      'Coinsurance',
      'In-Network Providers   Out-of-Network Providers',
      '40%   *Not covered',
      'Individual out-of-pocket maximum   $10,150   Not applicable',
      'Family out-of-pocket maximum   $20,300   Not applicable',
      'Example: In-Network Office Visit — suppose your coinsurance is 20% of $100.',
    ].join('\n');

    const bronze = parsePlanDocumentsText(bookletText, ['Premera Bronze Benefits.pdf']);
    expect(bronze.plan_year).toBe(2026);
    expect(bronze.carrier_name).toBe('Premera Blue Cross');
    expect(bronze.plan_name).toBe('Cascade Bronze');
    expect(bronze.plan_type).toBe('EPO');
    expect(bronze.annual_deductible_individual).toBe(6000);
    expect(bronze.annual_deductible_family).toBe(12000);
    expect(bronze.oop_max_individual).toBe(10150);
    expect(bronze.oop_max_family).toBe(20300);
    expect(bronze.coinsurance_rate).toBe(0.4);
    expect(bronze.copayDoctor).toBe('40');
    expect(bronze.copaySpecialist).toBe('100');

    const sbcRowsText = [
      'Summary of Benefits and Coverage   Coverage Period: 01/01/2025 – 12/31/2025',
      'Regence BlueShield: Regence Cascade Silver   Coverage for: Individual and Family | Plan Type: EPO',
      'What is the overall deductible? $2,500 individual / $5,000 family',
      'What is the out-of-pocket limit for this plan? $9,200 individual / $18,400 family',
      '$65 copay / visit, deductible',
      'Specialist visit   Not covered',
      'does not apply',
      'Preventive care/screening/immunization   No charge, deductible does not apply',
      '$25 copay / retail prescription, deductible',
      'If you need drugs to   does not apply;',
      'treat your illness',
      'Generic drugs   Not covered',
      '$75 copay / home delivery',
    ].join('\n');

    const silver = parsePlanDocumentsText(sbcRowsText, ['2025-Regence-Cascade-Silver-SBC.pdf']);
    expect(silver.plan_name).toBe('Cascade Silver');
    expect(silver.copaySpecialist).toBe('65');
    expect(silver.copayRx).toBe('25');

    const savedPlans: InsurancePlanRow[] = [
      {
        id: 'plan-2025-silver',
        household_id: 'hh-1',
        plan_year: 2025,
        carrier_name: 'Regence BlueShield',
        plan_name: 'Cascade Silver',
        plan_type: 'EPO',
        is_active_plan: true,
        monthly_premium: 750,
        estimated_monthly_aptc: 0,
        employer_hsa_seed: 0,
        annual_deductible_individual: 2500,
        annual_deductible_family: 5000,
        oop_max_individual: 9200,
        oop_max_family: 18400,
        coinsurance_rate: 0.3,
        copay_rules_json: {},
        sbc_storage_path: 'hh-1/sbc.enc',
        sbc_encryption_iv: 'iv1',
        benefit_booklet_storage_path: null,
        benefit_booklet_encryption_iv: null,
        created_at: '2025-01-01T00:00:00Z',
      },
    ];
    expect(
      findMatchingSavedPlan(savedPlans, {
        plan_year: 2025,
        carrier_name: 'Regence BlueShield',
        plan_name: 'Regence Cascade Silver Policy',
      })?.id,
    ).toBe('plan-2025-silver');
  });

  it('detects hsa_save_it spreadsheets even with Claim ID header, pairs OOP payments, and deduplicates component rows against bundled receipts', () => {
    const headers = ['Claim ID', 'Date of Service', 'Vendor/Provider', 'Amount Available'];
    expect(detectSpreadsheetMode(headers, 'HSA - Save It.xlsx')).toBe('hsa_save_it');

    const mapping = autoDetectLegacyColumnMapping(headers);
    const mapped = mapLegacyRows(
      [
        {
          'Claim ID': '100200300',
          'Date of Service': '2022-12-07',
          'Vendor/Provider': 'Metro Clinic Bellevue',
          'Amount Available': '125.00',
        },
        {
          'Claim ID': '',
          'Date of Service': '2023-01-09',
          'Vendor/Provider': 'Metro Clinic - XRAY',
          'Amount Available': '25.00',
        },
        {
          'Claim ID': '',
          'Date of Service': '2023-01-09',
          'Vendor/Provider': 'Metro Clinic - Podiatry',
          'Amount Available': '175.00',
        },
      ],
      mapping,
      { isSaveItMode: true },
    );

    expect(mapped).toHaveLength(3);
    expect(mapped[0].encounter.is_historical_backfill).toBe(true);
    expect(mapped[0].payment?.total_paid).toBe(125);
    expect(mapped[0].payment?.paid_directly_with_hsa).toBe(false);
    expect(mapped[0].payment?.receipt_serial).toBe('SAVEIT:100200300');

    const existingReceipts: Array<
      Pick<
        PaymentTransaction,
        'id' | 'payment_date' | 'payee' | 'total_paid' | 'import_source' | 'receipt_serial'
      >
    > = [
      {
        id: 'pay-2023-bundle',
        payment_date: '2023-03-08',
        payee: 'Metro Clinic',
        total_paid: 200.0, // 25.00 + 175.00
        import_source: 'inbox_ai',
        receipt_serial: 'REF-192',
      },
    ];

    const reconciled = deduplicateSaveItRowsAgainstLedger(mapped, [], existingReceipts);
    expect(reconciled[0].isDuplicateOfExisting).toBe(false);
    expect(reconciled[1].isDuplicateOfExisting).toBe(true);
    expect(reconciled[2].isDuplicateOfExisting).toBe(true);
  });
});

describe('Phase 5 — Stage 3: Header-Bound EOBs, Receipts, Multi-Patient Statements & Premiums', () => {
  it('parses Regence 7-column TOTAL FOR ALL CLAIMS without 2x breakdown error and handles Premera $0 LDD duplicate claims', () => {
    const regence7Col = [
      'Explanation of benefits',
      'This is not a bill',
      'Amount billed $194.00',
      'Your discounted rate $109.52',
      'Amount we paid $44.52',
      'Amount you may owe $65.00',
      'Care details',
      'Member: ALEX MEMBER',
      'Provider: BECK, JORDAN D. Provider NPI: 1000000001',
      'Claim ID: E10020040000',
      'Date of care   Care description   Amount billed   Amount not covered   Your discounted rate   Amount we paid   Applied to your deductible   Your copay/coinsurance   What you may owe',
      '2/6/25   Office Visit   $194.00   $84.48   $109.52   $44.52   $0.00   $65.00   $65.00',
      'TOTAL FOR ALL CLAIMS   $194.00   $84.48   $109.52   $44.52   $0.00   $65.00   $65.00',
    ].join('\n');

    const parsedReg = parseEobOrBillText(regence7Col);
    expect(parsedReg.provider).toBe('Beck, Jordan D.');
    expect(parsedReg.patient_responsibility).toBe(65);
    expect(parsedReg.copay_applied).toBe(65);
    expect(parsedReg.coinsurance_applied).toBe(0);
    expect(
      validateEobArithmetic({
        billed_amount: parsedReg.billed_amount ?? null,
        allowed_amount: parsedReg.allowed_amount ?? null,
        insurance_paid: parsedReg.insurance_paid ?? null,
        deductible_applied: parsedReg.deductible_applied ?? null,
        coinsurance_applied: parsedReg.coinsurance_applied ?? null,
        copay_applied: parsedReg.copay_applied ?? null,
        patient_responsibility: parsedReg.patient_responsibility ?? 0,
      }).valid,
    ).toBe(true);

    const premeraDuplicateLdd = [
      'Explanation of Benefits (EOB)',
      'This is Not a Bill',
      'Claim Summary for ALEX MEMBER',
      'Claim #: 2026100T0000200',
      'For Service Provided by CASEY LIN on 08/19/2026',
      'Amount Billed   $402.00',
      'Premera Network Discount   $0.00',
      'Amount Paid by your Health Plan   $0.00',
      'Your Total Responsibility   $0.00',
      '08/19/2026   Diagnostic X-Ray   $402.00   $0.00   $0.00   $0.00   $0.00   $0.00   $0.00   $0.00   LDD',
      'Total   $402.00   $0.00   $0.00   $0.00   $0.00   $0.00   $0.00   $0.00',
      'Claim Remarks:',
      'LDD   MEMBER: NO ACTION REQUIRED. PROVIDER: THIS CLAIM IS A DUPLICATE OF A PREVIOUSLY SUBMITTED CLAIM.',
    ].join('\n');

    const parsedDup = parseEobOrBillText(premeraDuplicateLdd);
    expect(parsedDup.allowed_amount).toBe(0);
    expect(parsedDup.patient_responsibility).toBe(0);
    expect(parsedDup.is_duplicate_or_denied).toBe(true);
    expect(isDeterministicEobComplete(parsedDup)).toBe(true);
  });

  it('reconciles Annual Summary control totals, fixes Rx $0 discounted rate & vaccine admin fees, and supersedes 00 -> 01 claim suffixes', () => {
    const annualSummary = [
      'Financial totals (3 claims)',
      'Amount billed   $376.06',
      'Your discounted rate   $287.28',
      'Amount we paid   $260.60',
      'Amount you may owe   $40.00',
      'Applies to my deductible   $0.00',
      'Claim (1 of 3)',
      'Pharmacy name   Express Scripts',
      'Prescription number   9001001',
      'Medication name   ATORVASTATIN 10 MG TAB',
      'Date of fill   11/27/2025',
      'Amount billed   $140.54',
      'Your discounted rate   $0.00',
      'Amount we paid   $160.54',
      'Amount you may owe   $0.00',
      'Claim (2 of 3)',
      'Provider name   Rivera, Taylor M.',
      'Claim number   E10020030000',
      'Date of service   03/17/2025',
      'Amount billed   $228.00',
      'Your discounted rate   $132.80',
      'Amount we paid   $92.80',
      'Amount you may owe   $40.00',
      'Claim (3 of 3)',
      'Provider name   Rivera, Taylor M.',
      'Claim number   E10020030001',
      'Date of service   03/17/2025',
      'Amount billed   $228.00',
      'Your discounted rate   $154.48',
      'Amount we paid   $114.48',
      'Amount you may owe   $40.00',
    ].join('\n');

    const multi = parseMultiClaimDocument(annualSummary);
    expect(multi.isMultiClaim).toBe(true);
    expect(multi.claims).toHaveLength(3);
    // Rx vaccine/fill allowed & billed normalized so Allowed == Paid + Resp
    expect(multi.claims[0].draft.allowed_amount).toBe(160.54);
    expect(multi.claims[0].draft.billed_amount).toBe(160.54);
    // E10020030000 superseded by E10020030001 via root suffix increment
    expect(multi.claims[1].isSuperseded).toBe(true);
    expect(multi.claims[1].supersededByClaimId).toBe('E10020030001');
    expect(multi.claims[2].isSuperseded).toBe(false);
    expect(multi.controlTotals?.patientResponsibility).toBe(40);
    expect(multi.controlTotals?.activeResponsibilitySum).toBe(40);
    expect(multi.controlTotals?.reconcilesWithActiveClaims).toBe(true);
  });

  it('parses printed payment dates ahead of filename dates, blocks Trace number bleed on Payment Summary, isolates multi-patient dental shares, and flags December binder premiums', () => {
    const paymentComplete = [
      'Payment Complete',
      'Organization: Sound Foot and Ankle Clinic',
      'Payment Amount: $122.66',
      'Payment Date: 4/16/2025',
      'Payment Method: **** **** **** 4242',
      'Transaction Number: 000000012170',
    ].join('\n');
    const rec1 = parsePaymentReceiptText(paymentComplete, '2025-01-22 - Sound Foot and Ankle.pdf');
    expect(rec1.isPaymentReceipt).toBe(true);
    expect(rec1.paymentDate).toBe('2025-04-16');
    expect(rec1.filenameServiceDateHint).toBe('2025-01-22');
    expect(rec1.totalAmount).toBe(122.66);

    const paymentSummary = [
      'Payment Summary',
      'Payment for   Payment Date   Payment Method',
      "Nov 20, 2026 at 4:24 PM Alex Member's",
      "Alex Member's visit with   PST   ending in 4242",
      'Casey Rehab, PT on',
      'Oct 21, 2026',
      'Amount paid: $91.67',
      'This payment appeared on your credit card statement as Northwest Rehab - Central Billing Office.',
      'Payment made to',
      'Trace number: 100001',
      'Northwest Rehab - Central Billing Office',
    ].join('\n');
    const rec2 = parsePaymentReceiptText(paymentSummary);
    expect(rec2.paymentDate).toBe('2026-11-20');
    expect(rec2.payee).toBe('Northwest Rehab - Central Billing Office');
    expect(rec2.allocations).toHaveLength(1);
    expect(rec2.allocations[0].serviceDate).toBe('2026-10-21');
    expect(rec2.allocations[0].amount).toBe(91.67);

    const multiPatientDental = [
      'Dr. Taylor Dental',
      'December 15, 2025',
      'Account Aging',
      'Alex Member   30 Days: $0.00',
      'Balance Due Now: $0.00',
      '12/15/2025 Alex Member   Acct Pmt - Visa Last 4 Simplifeye Payment: ABCD1234EFGH for ($542.00)',
      'Sam   Taylor Dental DDS   00120 - Periodic Oral Evaluation   $57.00',
      'Sam   Jamie Hygienist   04910 - Periodontal Maintenance   $160.00',
      'Sam   Jamie Hygienist   01206 - Fluoride Varnish   $54.00',
      'Alex   Jamie Hygienist   04910 - Periodontal Maintenance   $160.00',
      'Alex   Jamie Hygienist   01206 - Fluoride Varnish   $54.00',
      'Alex   Taylor Dental DDS   00120 - Periodic Oral Evaluation   $57.00',
      'Charge(s): $542.00',
      'Payment(s): $542.00',
      'Balance Due: $0.00',
    ].join('\n');
    const stmt = parseProviderStatementText(multiPatientDental);
    expect(stmt.isProviderStatement).toBe(true);
    expect(stmt.isMultiPatient).toBe(true);
    expect(stmt.trackedPatientResponsibility).toBe(271);
    expect(stmt.completedPaymentAmount).toBe(271);

    const decPremium = [
      'Premera Blue Cross Payment Receipt',
      'You sent a payment of $963.38 to Premera Blue Cross.',
      'Date: December 16, 2025',
      'Amount: $963.38',
      'Card Number: ************4242',
      'Card Type: VISA',
      'Authorization Code: 00001A',
    ].join('\n');
    expect(classifyDocumentIntent('2025-12-16 - Premera Premium.pdf', decPremium)).toBe(
      'premium_statement',
    );
    const prem = parsePremiumStatementText(decPremium, '2025-12-16 - Premera Premium.pdf');
    expect(prem.isPremiumStatement).toBe(true);
    expect(prem.amount).toBe(963.38);
    expect(prem.ambiguousCoverageYear).toBe(true);
    expect(prem.candidatePlanYears).toEqual([2025, 2026]);

    const saveItPdf = parseHsaSaveItSummaryText(
      'Custodian Financial\nHSA Save-It!\nHSA SAVE-IT! AMOUNT\n$1,250.00\nAVAILABLE TO WITHDRAW\n$1,250.00\n100200300\nThere are no withdrawals from HSA Save-It!',
    );
    expect(saveItPdf.isHsaSaveItSummary).toBe(true);
    expect(saveItPdf.saveItAmount).toBe(1250);
    expect(saveItPdf.hasZeroWithdrawals).toBe(true);
  });
});

describe('Phase 5 — Stage 4 & 5: Constraint Solver, Lineage, Subset-Sum, Counter-Copay & Gated AI', () => {
  it('sanitizes partial LLM sub-breakdowns when core EOB accounting is balanced so auto-commit never fails on optional fields', () => {
    const det = parseEobOrBillText(
      [
        'Explanation of Benefits (EOB)',
        'Claim #: 2026100T0000100',
        'For Service Provided by CASEY THERAPIST on 08/20/2026',
        'Amount Billed $240.00',
        'Premera Network Discount $85.00',
        'Amount Paid by your Health Plan $0.00',
        'Your Total Responsibility $155.00',
      ].join('\n'),
    );
    const noisyAi = {
      service_date: '2026-08-25',
      patient_name: 'Alex',
      provider: 'Wrong LLM Provider',
      category: 'pt_rehab' as const,
      is_preventive: false,
      service_description: 'Physical therapy evaluation',
      visit_summary: '',
      cpt_codes: '',
      diagnosis_codes: '',
      claim_id: '',
      billed_amount: 999,
      allowed_amount: 999,
      insurance_paid: 0,
      deductible_applied: null,
      coinsurance_applied: null,
      copay_applied: 0, // Classic 3B LLM hallucination that previously broke hasBreakdown!
      patient_responsibility: 999,
      doc_type: 'eob' as const,
    };

    const merged = mergeExtractedDrafts(det, noisyAi);
    expect(merged.service_date).toBe('2026-08-20');
    expect(merged.patient_responsibility).toBe(155);
    expect(merged.copay_applied).toBeNull();

    const sanitized = sanitizeEobBreakdownForAutoCommit({
      billed_amount: 240,
      allowed_amount: 155,
      insurance_paid: 0,
      deductible_applied: null,
      coinsurance_applied: null,
      copay_applied: 0,
      patient_responsibility: 155,
    });
    expect(sanitized.copay_applied).toBeNull();

    const autoEval = evaluateEncounterForAutoCommit({
      plan_year: 2026,
      service_date: merged.service_date,
      patient_name: 'Alex',
      relationship: 'self',
      provider: merged.provider,
      category: merged.category,
      is_preventive: false,
      service_description: merged.service_description,
      billed_amount: merged.billed_amount,
      allowed_amount: merged.allowed_amount,
      insurance_paid: merged.insurance_paid,
      deductible_applied: null,
      coinsurance_applied: null,
      copay_applied: 0,
      patient_responsibility: merged.patient_responsibility,
      hsa_eligible: true,
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
    });
    expect(autoEval.clean).toBe(true);
  });

  it('matches root claim lineage (00 -> 01), runs bounded subset-sum ($257.50 = $145.00 + $100 + $12.50), upgrades AUTO-COPAY in-place, and notes check-in overpayments', () => {
    expect(extractClaimLineageRoot('E10020030000')).toEqual({
      root: 'E100200300',
      revision: 0,
    });

    const origEnc = makeSyntheticEncounter({
      id: 'enc-orig',
      claim_id: 'E10020030000',
      allowed_amount: 132.8,
      insurance_paid: 92.8,
      patient_responsibility: 40,
    });
    const lineageMatch = findMatchingEncounter([origEnc], {
      claimId: 'E10020030001',
      serviceDate: '2025-03-17',
    });
    expect(lineageMatch?.reason).toBe('claim_lineage');
    expect(lineageMatch?.incomingSupersedesExisting).toBe(true);

    const upgraded = mergeEobIntoExistingEncounter(origEnc, {
      plan_year: 2025,
      service_date: '2025-03-17',
      patient_name: 'Alex Member',
      relationship: 'self',
      provider: 'Rivera, Taylor M',
      category: 'doctor_clinic',
      is_preventive: false,
      service_description: 'Medical',
      claim_id: 'E10020030001',
      billed_amount: 228,
      allowed_amount: 154.48,
      insurance_paid: 114.48,
      patient_responsibility: 40,
      hsa_eligible: true,
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
    });
    expect(upgraded.claim_id).toBe('E10020030001');
    expect(upgraded.allowed_amount).toBe(154.48);

    // Older 00 revision arriving AFTER 01 must NOT overwrite 01
    const enc01 = makeSyntheticEncounter({
      ...origEnc,
      claim_id: 'E10020030001',
      allowed_amount: 154.48,
      insurance_paid: 114.48,
    });
    const staleMerge = mergeEobIntoExistingEncounter(enc01, {
      ...upgraded,
      claim_id: 'E10020030000',
      allowed_amount: 132.8,
      insurance_paid: 92.8,
    });
    expect(staleMerge.claim_id).toBe('E10020030001');
    expect(staleMerge.allowed_amount).toBe(154.48);

    // Subset-sum bundled receipt ($257.50 = $145.00 + $100.00 + $12.50), including an AUTO-COPAY visit
    const e1 = makeSyntheticEncounter({
      id: 'e-145',
      service_date: '2026-10-21',
      provider: 'Northwest Medical Center',
      patient_responsibility: 145.0,
    });
    const e2 = makeSyntheticEncounter({
      id: 'e-100',
      service_date: '2026-10-08',
      provider: 'specialist Attending',
      copay_applied: 100,
      patient_responsibility: 100,
      substantiation: {
        ...makeSyntheticEncounter().substantiation,
        encounter_id: 'e-100',
        net_paid: 100, // provisionally banked via AUTO-COPAY
      },
    });
    const e3 = makeSyntheticEncounter({
      id: 'e-1250',
      service_date: '2026-10-21',
      provider: 'Primary Clinician',
      patient_responsibility: 12.5,
    });
    const eDistractor = makeSyntheticEncounter({
      id: 'e-other',
      service_date: '2026-09-29',
      provider: 'Rehab Clinician',
      patient_responsibility: 205.24,
    });

    const autoSpec = computeAutoCopaySpec({
      category: 'specialist',
      copay_applied: 100,
      patient_responsibility: 100,
      claim_id: '2026100T0000500',
      service_date: '2026-10-08',
      provider: 'Specialist Attending',
    });
    expect(autoSpec?.receiptSerial).toBe('AUTO-COPAY:2026100T0000500');
    expect(autoSpec?.amount).toBe(100);

    const payments: PaymentTransaction[] = [
      {
        id: 'pay-auto-100',
        household_id: 'hh-1',
        payment_date: '2026-10-08',
        payee: 'Specialist Attending',
        total_paid: 100,
        payment_method: 'Front-desk check-in copay (auto-banked)',
        paid_directly_with_hsa: false,
        receipt_serial: 'AUTO-COPAY:2026100T0000500',
        payment_status: 'paid',
        refund_of_payment_id: null,
        import_source: 'inbox_ai',
        legacy_row_reference: null,
        notes: '',
        created_at: '2026-10-08T00:00:00Z',
      },
    ];
    const allocations: PaymentAllocationRow[] = [
      {
        id: 'alloc-auto-100',
        household_id: 'hh-1',
        payment_id: 'pay-auto-100',
        encounter_id: 'e-100',
        allocation_type: 'payment',
        allocated_amount: 100,
        created_at: '2026-10-08T00:00:00Z',
      },
    ];
    expect(findAutoCopayPaymentToUpgrade('e-100', payments, allocations)?.payment.id).toBe(
      'pay-auto-100',
    );

    const subset = findSubsetSumEncounterMatches([e1, e2, e3, eDistractor], {
      paymentDate: '2026-11-28',
      payee: 'Northwest Medical Center',
      totalPaid: 257.5,
      autoCopayEncounterIds: new Set(['e-100']),
    });
    expect(subset?.encounters.map((e) => e.id)).toEqual(['e-145', 'e-100', 'e-1250']);
    expect(subset?.allocatedAmounts).toEqual([145, 100, 12.5]);

    // Check-in copay overpayment ($30 paid vs $1 final EOB responsibility)
    const pcpVisit = makeSyntheticEncounter({
      service_date: '2025-03-27',
      provider: 'Primary Care MD',
      allowed_amount: 185,
      claim_id: 'E69100000100',
      patient_responsibility: 1,
    });
    const overNote = computeReceiptOverpaymentNote(30, pcpVisit);
    expect(overNote).toContain('+$29.00');
  });
});
