import { describe, expect, it } from 'vitest';
import {
  autoDetectClaimsColumnMapping,
  mapClaimsCsvRows,
  parseClaimsCsv,
} from '@/lib/import/claimsCsv';
import { parseCsv } from '@/lib/import/csv';
import {
  classifyUploadedFile,
  detectSpreadsheetMode,
  isLikelyPlanDocument,
} from '@/lib/import/fileDetector';
import {
  autoDetectLegacyColumnMapping,
  mapLegacyRows,
} from '@/lib/import/legacyExcel';

describe('RFC-4180 CSV Parser', () => {
  it('handles UTF-8 BOM, quoted commas, escaped quotes, and CRLF', () => {
    const csv =
      '\uFEFF"Date","Provider","Notes"\r\n' +
      '2026-02-01,"Swedish, First Hill","Quoted ""copay"" note"\r\n' +
      '2026-02-02,LabCorp,Simple\r\n';

    const { headers, rows } = parseCsv(csv);
    expect(headers).toEqual(['Date', 'Provider', 'Notes']);
    expect(rows).toHaveLength(2);
    expect(rows[0].Provider).toBe('Swedish, First Hill');
    expect(rows[0].Notes).toBe('Quoted "copay" note');
  });
});

describe('Carrier-Agnostic Insurance Claims CSV Importer', () => {
  it('parses Regence claims, detects preventive visits, and validates EOB math', () => {
    const csv = [
      'Claim Number,Service Date,Member Name,Provider Name,Claim Type,Service Description,Billed Amount,Allowed Amount,Plan Paid,Deductible,Coinsurance,Copay,Member Responsibility',
      'REG-1001,03/15/2026,Alex,Swedish Primary Care,Medical,Annual Preventive Physical,"$320.00","$240.00","$240.00","$0.00","$0.00","$0.00","$0.00"',
      'REG-1002,04/02/2026,Alex,Proliance PT,Physical Therapy,Knee Rehab,"$200.00","$150.00","$90.00","$25.00","$25.00","$0.00","$60.00"',
    ].join('\n');

    const parsed = parseClaimsCsv(csv);
    expect(parsed).toHaveLength(2);

    expect(parsed[0].encounter.service_date).toBe('2026-03-15');
    expect(parsed[0].encounter.is_preventive).toBe(true);
    expect(parsed[0].encounter.category).toBe('doctor_clinic');
    expect(parsed[0].validation.valid).toBe(true);

    expect(parsed[1].encounter.category).toBe('pt_rehab');
    expect(parsed[1].encounter.claim_id).toBe('REG-1002');
    expect(parsed[1].validation.valid).toBe(false);
    expect(parsed[1].validation.issues).toHaveLength(1);
  });

  it('parses Premera Blue Cross claims CSV exports seamlessly', () => {
    const premeraCsv = [
      'Claim ID,Date of Service,Patient,Provider,Type,Description,Total Charges,Approved Amount,Premera Paid,Deductible,Coinsurance,Copay,What You Owe',
      'PRM-9001,06/10/2026,Alex,Overlake Medical Center,Outpatient Hospital,MRI Knee,"$1,200.00","$850.00","$680.00","$170.00","$0.00","$0.00","$170.00"',
    ].join('\n');

    const parsed = parseClaimsCsv(premeraCsv);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].encounter.claim_id).toBe('PRM-9001');
    expect(parsed[0].encounter.service_date).toBe('2026-06-10');
    expect(parsed[0].encounter.provider).toBe('Overlake Medical Center');
    expect(parsed[0].encounter.category).toBe('lab_imaging');
    expect(parsed[0].encounter.billed_amount).toBe(1200);
    expect(parsed[0].encounter.allowed_amount).toBe(850);
    expect(parsed[0].encounter.insurance_paid).toBe(680);
    expect(parsed[0].encounter.patient_responsibility).toBe(170);
    expect(parsed[0].validation.valid).toBe(true);
  });

  it('supports custom column mapping overrides for arbitrary payer CSV layouts', () => {
    const csv = [
      'DOS_Col,Clinic_Col,Share_Col,Notes_Col',
      '2026-08-20,Aetna Clinic,"$35.00",Specialist consult',
    ].join('\n');

    const { headers, rows } = parseCsv(csv);
    const mapping = autoDetectClaimsColumnMapping(headers);
    mapping.service_date = 'DOS_Col';
    mapping.provider = 'Clinic_Col';
    mapping.patient_responsibility = 'Share_Col';
    mapping.service_description = 'Notes_Col';

    const mapped = mapClaimsCsvRows(rows, mapping);
    expect(mapped).toHaveLength(1);
    expect(mapped[0].encounter.provider).toBe('Aetna Clinic');
    expect(mapped[0].encounter.patient_responsibility).toBe(35);
    expect(mapped[0].encounter.category).toBe('specialist');
  });
});

describe('Legacy Excel / CSV Column Mapper', () => {
  it('auto-detects columns and creates historical backfill encounters and payments', () => {
    const headers = [
      'Service Date',
      'Provider',
      'Patient',
      'Description',
      'Category',
      'Patient Responsibility',
      'Amount Paid',
      'Payment Method',
      'Paid With HSA',
    ];
    const mapping = autoDetectLegacyColumnMapping(headers);
    expect(mapping.service_date).toBe('Service Date');
    expect(mapping.provider).toBe('Provider');
    expect(mapping.paid_with_hsa).toBe('Paid With HSA');

    const mapped = mapLegacyRows(
      [
        {
          'Service Date': '2025-09-12',
          Provider: 'Seattle Dental',
          Patient: 'Alex',
          Description: 'Crown',
          Category: 'Dental',
          'Patient Responsibility': '$450.00',
          'Amount Paid': '$450.00',
          'Payment Method': 'Chase Sapphire',
          'Paid With HSA': 'No',
        },
        {
          'Service Date': '2025-10-01',
          Provider: 'Seattle Dental',
          Patient: 'Alex',
          Description: 'Overpayment refund',
          Category: 'Dental',
          'Patient Responsibility': '$0.00',
          'Amount Paid': '($45.00)',
          'Payment Method': 'Chase Sapphire',
          'Paid With HSA': 'No',
        },
      ],
      mapping,
    );

    expect(mapped).toHaveLength(2);
    expect(mapped[0].encounter.category).toBe('dental_vision');
    expect(mapped[0].encounter.is_historical_backfill).toBe(true);
    expect(mapped[0].payment?.total_paid).toBe(450);
    expect(mapped[0].payment?.paid_directly_with_hsa).toBe(false);
    expect(mapped[1].payment?.total_paid).toBe(-45);
    expect(mapped[1].payment?.payment_status).toBe('refunded');
  });
});

describe('Smart File & Spreadsheet Type Auto-Detection', () => {
  it('classifies PDFs, images, CSVs, Excel workbooks, and unsupported binaries', () => {
    expect(classifyUploadedFile('EOB-2026.PDF', 'application/pdf')).toBe('document');
    expect(classifyUploadedFile('receipt.png', 'image/png')).toBe('document');
    expect(classifyUploadedFile('IMG_0421.HEIC', '')).toBe('document');
    expect(classifyUploadedFile('regence-claims.csv', 'text/csv')).toBe('spreadsheet_csv');
    expect(
      classifyUploadedFile(
        'hsa-ledger.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ),
    ).toBe('spreadsheet_xlsx');
    expect(classifyUploadedFile('installer.exe', 'application/octet-stream')).toBe('unsupported');
  });

  it('distinguishes insurance claims CSV headers from legacy expense/HSA spreadsheets', () => {
    expect(
      detectSpreadsheetMode([
        'Claim ID',
        'Date of Service',
        'Provider',
        'Amount Billed',
        'Allowed Amount',
        'Plan Paid',
        'Your Responsibility',
      ]),
    ).toBe('claims');

    expect(
      detectSpreadsheetMode([
        'Service Date',
        'Provider',
        'Patient',
        'Description',
        'Payment Date',
        'Amount Paid',
        'Paid With HSA',
      ]),
    ).toBe('legacy');
  });

  it('detects plan benefit & premium documents while leaving EOBs and receipts alone', () => {
    expect(isLikelyPlanDocument('2025-Regence-Cascade-Silver-Policy.pdf')).toBe(true);
    expect(isLikelyPlanDocument('Premera_Bronze_Benefits.pdf')).toBe(true);
    expect(isLikelyPlanDocument('rate-statement-2027.pdf')).toBe(true);

    expect(isLikelyPlanDocument('EOB-2026-03-Swedish.pdf')).toBe(false);
    expect(isLikelyPlanDocument('clinic-receipt.pdf')).toBe(false);

    expect(
      isLikelyPlanDocument(
        'document-123.pdf',
        'Summary of Benefits and Coverage\nWhat is the overall deductible? $2,500\nOut-of-pocket limit: $9,200',
      ),
    ).toBe(true);

    expect(
      isLikelyPlanDocument(
        'document-456.pdf',
        'Explanation of Benefits\nClaim #12345\nWhat is the overall deductible? $2,500',
      ),
    ).toBe(false);
  });
});
