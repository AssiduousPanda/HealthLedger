import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { parseProviderLedgerText } from '@/lib/ai/eobParser';
import { classifyDocumentIntent } from '@/lib/import/fileDetector';
import {
  buildStandardizedFilename,
  updateEncryptedDocumentType,
} from '@/lib/vault/records';

const LAKE_WA_OCR_LEDGER = `CASE INFORMATION
Stott, Nathaniel
SERVICE PROVIDER
LEDGER
Lake Washington Physical Therapy
209 Kirkland Ave
Kirkland, WA 98033-6503
(425) 629-3502
R Hip pain
Lake Washington PT - Alki
Erin Heald, PT, DPT
Date Description Adjustment Patient
Balance Patient Paid Ins Pending
Adj. Reason
Name:
Case:
Clinic:
Caregiver:
Diagnosis: M25.551
Primary: Premera Blue Cross
Billed
Insurance
Paid
8/10/26 3:15 pm 330.00 Service 0.00 206.59 123.41 0.00 0.00
8/17/26 Premera Blue Cross 123.41
8/21/26 Stott, Nathaniel 206.59
8/20/26 9:45 am 240.00 Service 0.00 142.22 97.78 0.00 0.00
8/21/26 Stott, Nathaniel 142.22
8/27/26 Premera Blue Cross 97.78
8/24/26 9:45 am 240.00 Service 0.00 142.22 97.78 0.00 0.00
8/21/26 Stott, Nathaniel 64.37
9/3/26 Premera Blue Cross 97.78
9/8/26 Stott, Nathaniel 77.85
8/31/26 9:45 am 240.00 Service 0.00 142.22 97.78 0.00 0.00
9/8/26 Premera Blue Cross 97.78
9/8/26 Stott, Nathaniel 142.22
9/11/26 1:00 pm 240.00 Service 0.00 139.19 100.81 0.00 0.00
9/21/26 Premera Blue Cross 100.81
9/27/26 Stott, Nathaniel 139.19
Totals 1290.00 0.00 772.44 517.56 0.00 0.00`;

const LAKE_WA_CLEAN_LEDGER = `CASE INFORMATION
Name: Stott, Nathaniel
Case: R Hip pain
Diagnosis: M25.551
Clinic: Lake Washington PT - Alki
Caregiver: Erin Heald, PT, DPT
Primary: Premera Blue Cross

SERVICE PROVIDER
Lake Washington Physical Therapy
209 Kirkland Ave
Kirkland, WA 98033-6503

LEDGER
Date Description Billed Insurance Paid Patient Paid Adjustment Ins Pending Patient Balance
8/10/26 3:15 pm Service 330.00 0.00 206.59 123.41 0.00 0.00
8/17/26 Premera Blue Cross 123.41
8/21/26 Stott, Nathaniel 206.59
8/20/26 9:45 am Service 240.00 0.00 142.22 97.78 0.00 0.00
8/21/26 Stott, Nathaniel 142.22
8/27/26 Premera Blue Cross 97.78
8/24/26 9:45 am Service 240.00 0.00 142.22 97.78 0.00 0.00
8/21/26 Stott, Nathaniel 64.37
9/3/26 Premera Blue Cross 97.78
9/8/26 Stott, Nathaniel 77.85
8/31/26 9:45 am Service 240.00 0.00 142.22 97.78 0.00 0.00
9/8/26 Premera Blue Cross 97.78
9/8/26 Stott, Nathaniel 142.22
9/11/26 1:00 pm Service 240.00 0.00 139.19 100.81 0.00 0.00
9/21/26 Premera Blue Cross 100.81
9/27/26 Stott, Nathaniel 139.19
Totals 1290.00 0.00 772.44 517.56 0.00 0.00`;

describe('provider ledger routing & parsing', () => {
  it('routes OCR and clean provider ledgers to provider_ledger without affecting EOBs/receipts/statements', () => {
    expect(classifyDocumentIntent('lake-wa-pt-ledger.pdf', LAKE_WA_OCR_LEDGER)).toBe(
      'provider_ledger',
    );
    expect(classifyDocumentIntent('document.pdf', LAKE_WA_CLEAN_LEDGER)).toBe('provider_ledger');

    // Non-regression checks
    expect(
      classifyDocumentIntent(
        'eob.pdf',
        'Explanation of Benefits\nThis is not a bill\nClaim #2026258T0035500\nAmount we paid: $0.00',
      ),
    ).toBe('eob_claims');
    expect(
      classifyDocumentIntent(
        '2026-09-27 - Lake Washington PT.pdf',
        'Payment Receipt\nThank you for your payment of $139.19 to Lake Washington Physical Therapy LLC for healthcare services\nDate Paid 09/27/2026 Visa 9603 $139.19',
      ),
    ).toBe('payment_receipt');
    expect(
      classifyDocumentIntent(
        'hospital-statement.pdf',
        'Statement of Hospital Services\nMinimum Amount Due: $305.68\nAccount Aging',
      ),
    ).toBe('provider_statement');
  });

  it('parses OCR-reordered Lake Washington PT ledger including split payments and excludes insurer adjustments', () => {
    const parsed = parseProviderLedgerText(LAKE_WA_OCR_LEDGER, 'lwpt-ledger.pdf');
    expect(parsed.isProviderLedger).toBe(true);
    expect(parsed.provider).toBe('Lake Washington Physical Therapy');
    expect(parsed.patientName).toBe('Nathaniel Stott');
    expect(parsed.diagnosisCodes).toBe('M25.551');
    expect(parsed.primaryPayer).toBe('Premera Blue Cross');
    expect(parsed.category).toBe('pt_rehab');
    expect(parsed.visits).toHaveLength(5);

    expect(parsed.visits[0]).toMatchObject({
      serviceDate: '2026-08-10',
      description: 'Service',
      billed: 330,
      insurancePaid: 0,
      patientPaid: 206.59,
      adjustment: 123.41,
      patientBalance: 0,
    });
    expect(parsed.visits[0].payments).toEqual([
      { paymentDate: '2026-08-21', payerName: 'Stott, Nathaniel', amount: 206.59 },
    ]);

    // Split payment on 2026-08-24: $64.37 on 8/21/26 + $77.85 on 9/8/26 (excluding Premera $97.78 adjustment)
    expect(parsed.visits[2]).toMatchObject({
      serviceDate: '2026-08-24',
      billed: 240,
      patientPaid: 142.22,
      adjustment: 97.78,
      patientBalance: 0,
    });
    expect(parsed.visits[2].payments).toEqual([
      { paymentDate: '2026-08-21', payerName: 'Stott, Nathaniel', amount: 64.37 },
      { paymentDate: '2026-09-08', payerName: 'Stott, Nathaniel', amount: 77.85 },
    ]);

    expect(parsed.visits[4]).toMatchObject({
      serviceDate: '2026-09-11',
      billed: 240,
      patientPaid: 139.19,
      adjustment: 100.81,
      patientBalance: 0,
    });
    expect(parsed.visits[4].payments).toEqual([
      { paymentDate: '2026-09-27', payerName: 'Stott, Nathaniel', amount: 139.19 },
    ]);

    expect(parsed.controlTotals).toEqual({
      billed: 1290,
      insurancePaid: 0,
      patientPaid: 772.44,
      adjustment: 517.56,
      patientBalance: 0,
      reconcilesWithVisits: true,
    });
  });

  it('parses clean column-ordered Lake Washington PT ledger and verifies control totals', () => {
    const parsed = parseProviderLedgerText(LAKE_WA_CLEAN_LEDGER, 'lwpt-ledger.pdf');
    expect(parsed.isProviderLedger).toBe(true);
    expect(parsed.provider).toBe('Lake Washington Physical Therapy');
    expect(parsed.patientName).toBe('Nathaniel Stott');
    expect(parsed.caseName).toBe('R Hip pain');
    expect(parsed.clinic).toBe('Lake Washington PT - Alki');
    expect(parsed.caregiver).toBe('Erin Heald, PT, DPT');
    expect(parsed.diagnosisCodes).toBe('M25.551');
    expect(parsed.primaryPayer).toBe('Premera Blue Cross');
    expect(parsed.visits).toHaveLength(5);
    expect(parsed.controlTotals?.reconcilesWithVisits).toBe(true);
    expect(parsed.controlTotals?.billed).toBe(1290);
    expect(parsed.controlTotals?.patientPaid).toBe(772.44);
    expect(parsed.controlTotals?.adjustment).toBe(517.56);
  });

  it('returns isProviderLedger: false for non-ledger documents', () => {
    const parsed = parseProviderLedgerText('Explanation of Benefits\nClaim #12345\nTotal $100.00');
    expect(parsed.isProviderLedger).toBe(false);
    expect(parsed.visits).toEqual([]);
  });
});

describe('updateEncryptedDocumentType', () => {
  it('updates doc_type and rebuilds standardized_filename preserving date prefix and extension', async () => {
    const docId = '11111111-2222-3333-4444-555555555555';
    const householdId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const expectedFilename = buildStandardizedFilename(
      'payment_proof',
      '2026-09-27',
      '2026-09-27 - Lake Washington PT.pdf',
      docId,
    );

    const eqHousehold = vi.fn().mockResolvedValue({ error: null });
    const eqId = vi.fn().mockReturnValue({ eq: eqHousehold });
    const update = vi.fn().mockReturnValue({ eq: eqId });
    const from = vi.fn().mockReturnValue({ update });
    const mockSupabase = { from } as unknown as SupabaseClient;

    const result = await updateEncryptedDocumentType(
      mockSupabase,
      householdId,
      {
        id: docId,
        original_filename: '2026-09-27 - Lake Washington PT.pdf',
        standardized_filename: `2026-09-27_eob_${docId.slice(0, 8)}.pdf`,
      },
      'payment_proof',
    );

    expect(result).toEqual({
      doc_type: 'payment_proof',
      standardized_filename: expectedFilename,
    });
    expect(expectedFilename).toBe(`2026-09-27_payment_proof_${docId.slice(0, 8)}.pdf`);
    expect(from).toHaveBeenCalledWith('encrypted_documents');
    expect(update).toHaveBeenCalledWith({
      doc_type: 'payment_proof',
      standardized_filename: expectedFilename,
    });
    expect(eqId).toHaveBeenCalledWith('id', docId);
    expect(eqHousehold).toHaveBeenCalledWith('household_id', householdId);
  });
});
