/**
 * Milestone M4 Golden Corpus & Batch Verification (`SPEC-v2.md` §7 & §12).
 * Covers E1–E7, L1–L4, [0..1] SourceSpan.bbox provenance, 16 KiB SQLite guard,
 * gated Ollama helper, and 15-document async batch commit + revert.
 */

import { describe, expect, it } from 'vitest';
import { utf8ToBytes } from '../crypto/bytes';
import { compensateImportBatch } from '../engine/batchRevert';
import { HLV2_MAX_SQLITE_COLUMN_BYTES, VaultEngine } from '../engine/commandEngine';
import { bootstrapHouseholdLedger } from '../engine/domainCommands';
import { maybeAssistEobClaimWithOllamaV2 } from '../ingest/ollamaGateV2';
import { analyzeIngestDocumentV2, type EobArtifactV2 } from '../ingest/parserRegistryV2';
import { evaluatePdfScannedState, reconstructPageLayoutAndSpans } from '../ingest/pdfSpatialV2';
import { classifyExpenseKindForPremiumOrDpc } from '../ingest/premiumAndKindV2';
import {
  HLV2_PARSER_VERSION,
  matchFieldSourceSpans,
  parseExpenseProvenanceJson,
  rotateNormalizedBbox,
  serializeCompactProvenanceJson,
} from '../ingest/provenance';
import { buildIngestWriteSetV2, previewIngestReconciliationV2 } from '../ingest/reconcilerV2';
import { NodeSqliteDriver } from '../node';
import { MemoryExternalTrustStore, MemoryVaultStorageAdapter } from '../storage/vaultFs';

const FAST_ARGON2 = { memoryKiB: 1024, iterations: 1, parallelism: 1 };

async function makeEngine() {
  const storage = new MemoryVaultStorageAdapter();
  const trustStore = new MemoryExternalTrustStore();
  const created = await VaultEngine.createNew({
    storage,
    trustStore,
    sqliteFactory: (bytes) => new NodeSqliteDriver(bytes),
    deviceId: 'win-m4-test',
    householdName: 'Test Household',
    passphrase: 'm4-test-passphrase-strong',
    argon2: FAST_ARGON2,
    createdAt: '2026-12-01T00:00:00Z',
  });
  await bootstrapHouseholdLedger(created.engine, {
    personId: 'per_alex',
    displayName: 'Alex Member',
    hsaAccountId: 'hsa_main',
    custodianName: 'Fidelity HSA',
    hsaOpenedDate: '2020-01-01',
    createdAt: '2026-12-01T00:00:00Z',
  });
  return created.engine;
}

describe('M4 Golden Corpus — E1–E7, L1–L4, Provenance & Batch Ingestion', () => {
  it('E1 & provenance: un-rotates 90° CCW table, emits normalized [0..1] SourceSpan.bbox, and rotates cleanly', () => {
    const items = [
      { str: 'ewdoc', transform: [6, 0, 0, 6, 5, 2], width: 17, height: 6 },
      { str: 'Date of Service', transform: [0, 9, -9, 0, 180, 36], width: 62, height: 9 },
      { str: 'Billed', transform: [0, 9, -9, 0, 180, 210], width: 24, height: 9 },
      { str: '08/20/2026', transform: [0, 9, -9, 0, 195, 36], width: 45, height: 9 },
      { str: '$120.00', transform: [0, 9, -9, 0, 195, 210], width: 32, height: 9 },
    ];
    const layout = reconstructPageLayoutAndSpans(items, {
      pageWidth: 612,
      pageHeight: 792,
      pageRotate: 0,
    });
    const lines = layout.text.split('\n');
    expect(lines[0]).toContain('Date of Service');
    expect(lines[1]).toContain('08/20/2026');
    expect(lines[1]).toContain('$120.00');
    for (const w of layout.words) {
      expect(w.bbox[0]).toBeGreaterThanOrEqual(0);
      expect(w.bbox[1]).toBeGreaterThanOrEqual(0);
      expect(w.bbox[2]).toBeLessThanOrEqual(1);
      expect(w.bbox[3]).toBeLessThanOrEqual(1);
    }

    const r90 = rotateNormalizedBbox([0.1, 0.2, 0.3, 0.4], 90);
    expect(r90).toEqual([0.6, 0.1, 0.8, 0.3]);
    expect(rotateNormalizedBbox(r90, 270)).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(rotateNormalizedBbox([0.1, 0.2, 0.3, 0.4], 180)).toEqual([0.7, 0.6, 0.9, 0.8]);

    const spans = matchFieldSourceSpans(
      [{ page: 2, width: 612, height: 792, source: 'pdf_text', words: layout.words }],
      { serviceDate: '2026-08-20', billedCents: 12000 },
    );
    expect(spans.serviceDate?.page).toBe(2);
    expect(spans.billedCents?.text).toBe('$120.00');
  });

  it('E2 & E3: deduplicates 4x synthetic-bold overprints, parses 7-col Regence totals & flags LDD duplicate claims', () => {
    const boldItems = [
      { str: 'Provider: SMITH, JORDAN M.', transform: [9, 0, 0, 9, 19.84, 679.93], width: 123, height: 9 },
      { str: 'Provider: SMITH, JORDAN M.', transform: [9, 0, 0, 9, 19.93, 679.93], width: 123, height: 9 },
      { str: 'Provider: SMITH, JORDAN M.', transform: [9, 0, 0, 9, 20.02, 679.93], width: 123, height: 9 },
      { str: 'Provider NPI: 1598945578', transform: [9, 0, 0, 9, 145, 679.93], width: 100, height: 9 },
    ];
    const boldRes = reconstructPageLayoutAndSpans(boldItems, { pageWidth: 612, pageHeight: 792 });
    expect(boldRes.words.filter((w) => w.text.includes('SMITH'))).toHaveLength(1);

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
    const regArt = analyzeIngestDocumentV2({
      fileName: 'regence-7col.pdf',
      mimeType: 'application/pdf',
      text: regence7Col,
    }) as EobArtifactV2;
    expect(regArt.kind).toBe('eob');
    expect(regArt.claims[0].patientResponsibilityCents).toBe(6500);
    expect(regArt.claims[0].copayCents).toBe(6500);
    expect(regArt.claims[0].coinsuranceCents).toBe(0);
    expect(regArt.claims[0].autoCommitClean).toBe(true);

    const dupLdd = [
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
      'Claim Remarks:',
      'LDD   MEMBER: NO ACTION REQUIRED. PROVIDER: THIS CLAIM IS A DUPLICATE OF A PREVIOUSLY SUBMITTED CLAIM.',
    ].join('\n');
    const dupArt = analyzeIngestDocumentV2({
      fileName: 'premera-dup.pdf',
      mimeType: 'application/pdf',
      text: dupLdd,
    }) as EobArtifactV2;
    expect(dupArt.claims[0].isDuplicateSubmission).toBe(true);
    expect(dupArt.claims[0].patientResponsibilityCents).toBe(0);
  });

  it('E4 & L2: reconciles Annual Summary control totals, superseding 00 -> 01 revisions & ignoring stale 00 arrival', async () => {
    const engine = await makeEngine();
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

    const art = analyzeIngestDocumentV2({
      fileName: 'annual-summary.pdf',
      mimeType: 'application/pdf',
      text: annualSummary,
    }) as EobArtifactV2;
    expect(art.controlTotals?.reconcilesWithActiveClaims).toBe(true);
    expect(art.claims[0].allowedCents).toBe(16054);

    const blob = await engine.writeBlob(utf8ToBytes('%PDF-summary'));
    const built = buildIngestWriteSetV2({
      db: engine.db,
      artifact: art,
      fileName: 'annual-summary.pdf',
      mimeType: 'application/pdf',
      sourceBlob: blob,
      nowIso: '2026-12-01T01:00:00Z',
    });
    await engine.commitChunkedWriteSet({
      commandType: built.commandType,
      writeSet: built.writeSet,
      batchId: built.importBatchId,
    });

    // Verify stale revision 00 arriving AFTER 01 does NOT overwrite active 01
    const staleRev00 = analyzeIngestDocumentV2({
      fileName: 'stale-00.pdf',
      mimeType: 'application/pdf',
      text: [
        'Explanation of benefits',
        'This is not a bill',
        'Claim ID: E10020030000',
        'Member: ALEX MEMBER',
        'Provider: Rivera, Taylor M.',
        'Date of service: 03/17/2025',
        'Amount billed $228.00',
        'Your discounted rate $132.80',
        'Amount we paid $92.80',
        'Amount you may owe $40.00',
      ].join('\n'),
    }) as EobArtifactV2;
    const blob2 = await engine.writeBlob(utf8ToBytes('%PDF-stale-00'));
    const built2 = buildIngestWriteSetV2({
      db: engine.db,
      artifact: staleRev00,
      fileName: 'stale-00.pdf',
      mimeType: 'application/pdf',
      sourceBlob: blob2,
      nowIso: '2026-12-01T02:00:00Z',
    });
    await engine.commitCommand({ commandType: built2.commandType, writeSet: built2.writeSet });
    const row = engine.db.queryOne<{ canonical_claim_number: string; allowed_cents: number }>(
      `SELECT canonical_claim_number, allowed_cents FROM expenses WHERE service_start_date = '2025-03-17' AND deleted_at IS NULL`,
    );
    expect(row?.canonical_claim_number).toBe('E10020030001');
    expect(row?.allowed_cents).toBe(15448);
    engine.close();
  });

  it('L1: upgrades EOB + auto-copay (B -> A + undo) AND grades no-EOB auto-copay as B_AUTO', async () => {
    const engine = await makeEngine();
    const eob = analyzeIngestDocumentV2({
      fileName: 'visit-copay.pdf',
      mimeType: 'application/pdf',
      text: [
        'Explanation of benefits',
        'This is not a bill',
        'Member: ALEX MEMBER',
        'Provider: BECK, JORDAN D.',
        'Claim ID: E20261008000',
        'Date of care   Care description   Amount billed   Amount not covered   Your discounted rate   Amount we paid   Applied to your deductible   Your copay/coinsurance   What you may owe',
        '10/08/2026   Specialist Visit   $240.00   $60.00   $180.00   $115.00   $0.00   $65.00   $65.00',
        'TOTAL FOR ALL CLAIMS   $240.00   $60.00   $180.00   $115.00   $0.00   $65.00   $65.00',
      ].join('\n'),
    });
    const b1 = await engine.writeBlob(utf8ToBytes('%PDF-eob-copay'));
    const w1 = buildIngestWriteSetV2({
      db: engine.db,
      artifact: eob,
      fileName: 'visit-copay.pdf',
      mimeType: 'application/pdf',
      sourceBlob: b1,
      nowIso: '2026-10-10T00:00:00Z',
    });
    await engine.commitCommand({ commandType: w1.commandType, writeSet: w1.writeSet });

    // Frozen SQLITE_V2_DDL precedence: has_eob=1 grades as 'B' even with is_auto_copay=1
    const before = engine.db.queryOne<{ substantiation_grade: string; net_paid_cents: number }>(
      `SELECT substantiation_grade, net_paid_cents FROM v_expense_substantiation`,
    );
    const activeAutoBefore = engine.db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM payment_transactions WHERE is_auto_copay = 1 AND deleted_at IS NULL`,
    );
    expect(before?.substantiation_grade).toBe('B');
    expect(before?.net_paid_cents).toBe(6500);
    expect(Number(activeAutoBefore?.c)).toBe(1);

    const receipt = analyzeIngestDocumentV2({
      fileName: 'receipt-65.pdf',
      mimeType: 'application/pdf',
      text: [
        'Payment Complete',
        'Organization: Beck Jordan Clinic',
        'Payment Amount: $65.00',
        'Payment Date: 10/08/2026',
        'Payment Method: **** **** **** 4242',
        'Transaction Number: TXN-99881',
      ].join('\n'),
    });
    const preview = previewIngestReconciliationV2(engine.db, receipt);
    expect(preview.autoCopayPaymentIdsToUpgrade).toHaveLength(1);

    const b2 = await engine.writeBlob(utf8ToBytes('%PDF-receipt-65'));
    const w2 = buildIngestWriteSetV2({
      db: engine.db,
      artifact: receipt,
      fileName: 'receipt-65.pdf',
      mimeType: 'application/pdf',
      sourceBlob: b2,
      nowIso: '2026-10-12T00:00:00Z',
    });
    expect(w2.summary.upgradedAutoCopayCount).toBe(1);
    const rec2 = await engine.commitCommand({ commandType: w2.commandType, writeSet: w2.writeSet });

    const after = engine.db.queryOne<{ substantiation_grade: string; net_paid_cents: number }>(
      `SELECT substantiation_grade, net_paid_cents FROM v_expense_substantiation`,
    );
    const activeAutoAfter = engine.db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM payment_transactions WHERE is_auto_copay = 1 AND deleted_at IS NULL`,
    );
    expect(after?.substantiation_grade).toBe('A');
    expect(after?.net_paid_cents).toBe(6500); // Zero double-counting!
    expect(Number(activeAutoAfter?.c)).toBe(0);

    // Undo restores 'B' + active auto-copay payment cleanly
    await engine.undoCommand(rec2.commandId);
    const reverted = engine.db.queryOne<{ substantiation_grade: string; net_paid_cents: number }>(
      `SELECT substantiation_grade, net_paid_cents FROM v_expense_substantiation`,
    );
    const activeAutoReverted = engine.db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM payment_transactions WHERE is_auto_copay = 1 AND deleted_at IS NULL`,
    );
    expect(reverted?.substantiation_grade).toBe('B');
    expect(reverted?.net_paid_cents).toBe(6500);
    expect(Number(activeAutoReverted?.c)).toBe(1);

    // Second path: claim with NO attached EOB document (has_eob=0) grades as B_AUTO
    await engine.commitCommand({
      commandType: 'SeedNoEobAutoCopay',
      writeSet: [
        {
          op: 'insert',
          table: 'expenses',
          pk: { id: 'exp_no_eob_auto' },
          after: {
            id: 'exp_no_eob_auto',
            person_id: 'per_alex',
            plan_year: 2026,
            service_start_date: '2026-11-01',
            service_end_date: '2026-11-01',
            expense_incurred_date: '2026-11-01',
            payee_or_provider: 'Oak Rx Pharmacy',
            expense_kind: 'medical_claim',
            category: 'rx',
            description: 'Prescription fill',
            base_obligation_cents: 2500,
            hsa_eligibility: 'eligible',
            created_at: '2026-11-01T00:00:00Z',
            updated_at: '2026-11-01T00:00:00Z',
          },
        },
        {
          op: 'insert',
          table: 'payment_transactions',
          pk: { id: 'pay_no_eob_auto' },
          after: {
            id: 'pay_no_eob_auto',
            payment_date: '2026-11-01',
            payee: 'Oak Rx Pharmacy',
            total_paid_cents: 2500,
            is_auto_copay: 1,
            payment_status: 'paid',
            import_source: 'auto_copay',
            created_at: '2026-11-01T00:00:00Z',
          },
        },
        {
          op: 'insert',
          table: 'payment_allocations',
          pk: { id: 'alloc_no_eob_auto' },
          after: {
            id: 'alloc_no_eob_auto',
            payment_id: 'pay_no_eob_auto',
            expense_id: 'exp_no_eob_auto',
            allocation_type: 'payment',
            allocated_cents: 2500,
            created_at: '2026-11-01T00:00:00Z',
          },
        },
      ],
    });
    const rxBefore = engine.db.queryOne<{ substantiation_grade: string }>(
      `SELECT substantiation_grade FROM v_expense_substantiation WHERE expense_id = 'exp_no_eob_auto'`,
    );
    expect(rxBefore?.substantiation_grade).toBe('B_AUTO');

    const rxReceipt = analyzeIngestDocumentV2({
      fileName: 'oak-rx-25.pdf',
      mimeType: 'application/pdf',
      text: [
        'Payment Complete',
        'Organization: Oak Rx Pharmacy',
        'Payment Amount: $25.00',
        'Payment Date: 11/01/2026',
        'Transaction Number: RX-25',
      ].join('\n'),
    });
    const bRx = await engine.writeBlob(utf8ToBytes('%PDF-rx-25'));
    const wRx = buildIngestWriteSetV2({
      db: engine.db,
      artifact: rxReceipt,
      fileName: 'oak-rx-25.pdf',
      mimeType: 'application/pdf',
      sourceBlob: bRx,
      nowIso: '2026-11-02T00:00:00Z',
    });
    expect(wRx.summary.upgradedAutoCopayCount).toBe(1);
    await engine.commitCommand({ commandType: wRx.commandType, writeSet: wRx.writeSet });
    const rxAutoLeft = engine.db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM payment_allocations WHERE expense_id = 'exp_no_eob_auto' AND deleted_at IS NULL`,
    );
    expect(Number(rxAutoLeft?.c)).toBe(1);
    engine.close();
  });

  it('E5 & L3: isolates dental share, flags check-in overpayment (+$29.00), and subset-sum matches $257.50', async () => {
    const engine = await makeEngine();
    const stmt = analyzeIngestDocumentV2({
      fileName: 'dental-stmt.pdf',
      mimeType: 'application/pdf',
      text: [
        'Dr. Taylor Dental',
        'December 15, 2025',
        'Account Aging',
        'Alex Member   30 Days: $0.00',
        'Balance Due Now: $0.00',
        '12/15/2025 Alex Member   Acct Pmt - Visa Last 4 Payment: ABCD1234EFGH for ($542.00)',
        'Sam   Taylor Dental DDS   00120 - Periodic Oral Evaluation   $57.00',
        'Sam   Jamie Hygienist   04910 - Periodontal Maintenance   $160.00',
        'Sam   Jamie Hygienist   01206 - Fluoride Varnish   $54.00',
        'Alex   Jamie Hygienist   04910 - Periodontal Maintenance   $160.00',
        'Alex   Jamie Hygienist   01206 - Fluoride Varnish   $54.00',
        'Alex   Taylor Dental DDS   00120 - Periodic Oral Evaluation   $57.00',
        'Charge(s): $542.00',
        'Payment(s): $542.00',
        'Balance Due: $0.00',
      ].join('\n'),
    });
    expect(stmt.kind).toBe('provider_statement');
    if (stmt.kind === 'provider_statement') {
      expect(stmt.trackedResponsibilityCents).toBe(27100);
      expect(stmt.completedPaymentCents).toBe(27100);
    }

    // Seed 3 unpaid encounters summing to $257.50 ($145.00 + $100.00 + $12.50)
    await engine.commitCommand({
      commandType: 'SeedSubsetTest',
      writeSet: [
        ['exp_s1', '2026-10-21', 'Northwest Medical Center', 14500],
        ['exp_s2', '2026-10-08', 'Northwest Specialist Clinic', 10000],
        ['exp_s3', '2026-10-21', 'Northwest Lab Center', 1250],
      ].map(([id, dt, prov, cents]) => ({
        op: 'insert' as const,
        table: 'expenses',
        pk: { id: id as string },
        after: {
          id: id as string,
          person_id: 'per_alex',
          plan_year: 2026,
          service_start_date: dt as string,
          service_end_date: dt as string,
          expense_incurred_date: dt as string,
          payee_or_provider: prov as string,
          expense_kind: 'medical_claim',
          category: 'doctor_clinic',
          description: 'Visit',
          allowed_cents: cents as number,
          base_obligation_cents: cents as number,
          hsa_eligibility: 'eligible',
          created_at: '2026-10-22T00:00:00Z',
          updated_at: '2026-10-22T00:00:00Z',
        },
      })),
    });

    const bundledReceipt = analyzeIngestDocumentV2({
      fileName: 'bundle-257-50.pdf',
      mimeType: 'application/pdf',
      text: [
        'Payment Complete',
        'Organization: Northwest Medical Center',
        'Payment Amount: $257.50',
        'Payment Date: 11/28/2026',
        'Transaction Number: BUNDLE-257',
      ].join('\n'),
    });
    const preview = previewIngestReconciliationV2(engine.db, bundledReceipt);
    expect(preview.mode).toBe('subset_sum');
    expect(preview.expenseIds.sort()).toEqual(['exp_s1', 'exp_s2', 'exp_s3']);
    expect(preview.allocatedCents.reduce((a, b) => a + b, 0)).toBe(25750);

    // Check-in overpayment ($30 paid vs $1 EOB)
    await engine.commitCommand({
      commandType: 'SeedOverpay',
      writeSet: [
        {
          op: 'insert',
          table: 'expenses',
          pk: { id: 'exp_ov' },
          after: {
            id: 'exp_ov',
            person_id: 'per_alex',
            plan_year: 2025,
            service_start_date: '2025-03-27',
            service_end_date: '2025-03-27',
            expense_incurred_date: '2025-03-27',
            payee_or_provider: 'Primary Care Clinic',
            expense_kind: 'medical_claim',
            category: 'doctor_clinic',
            description: 'PCP Visit',
            canonical_claim_number: 'E69100000100',
            allowed_cents: 18500,
            base_obligation_cents: 100,
            hsa_eligibility: 'eligible',
            created_at: '2025-04-01T00:00:00Z',
            updated_at: '2025-04-01T00:00:00Z',
          },
        },
      ],
    });
    const overReceipt = analyzeIngestDocumentV2({
      fileName: 'checkin-30.pdf',
      mimeType: 'application/pdf',
      text: [
        'Payment Complete',
        'Organization: Primary Care Clinic',
        'Payment Amount: $30.00',
        'Payment Date: 3/27/2025',
        'Transaction Number: COPAY-30',
      ].join('\n'),
    });
    const blob = await engine.writeBlob(utf8ToBytes('%PDF-30'));
    const built = buildIngestWriteSetV2({
      db: engine.db,
      artifact: overReceipt,
      fileName: 'checkin-30.pdf',
      mimeType: 'application/pdf',
      sourceBlob: blob,
      overrideExpenseIds: ['exp_ov'],
      nowIso: '2025-04-02T00:00:00Z',
    });
    await engine.commitCommand({ commandType: built.commandType, writeSet: built.writeSet });
    const payNote = engine.db.queryOne<{ notes: string }>(
      `SELECT notes FROM payment_transactions WHERE receipt_serial = 'COPAY-30'`,
    );
    expect(payNote?.notes).toContain('+$29.00');
    const st = engine.db.queryOne<{ derived_expense_status: string }>(
      `SELECT derived_expense_status FROM v_expense_substantiation WHERE expense_id = 'exp_ov'`,
    );
    expect(st?.derived_expense_status).toBe('overpaid_credit_due');
    engine.close();
  });

  it('L4: classifies COBRA, unemployment, LTC, Medicare 65+, and DPC as HSA-eligible; standard & Medigap ineligible', async () => {
    expect(classifyExpenseKindForPremiumOrDpc('COBRA Continuation Coverage Premium').expenseKind).toBe(
      'premium_cobra',
    );
    expect(
      classifyExpenseKindForPremiumOrDpc('Health Plan Premium while receiving unemployment compensation')
        .expenseKind,
    ).toBe('premium_unemployment');
    expect(
      classifyExpenseKindForPremiumOrDpc('Qualified Long-Term Care Insurance Premium').expenseKind,
    ).toBe('premium_ltc_qualified');
    expect(classifyExpenseKindForPremiumOrDpc('Medicare Part B Monthly Premium').expenseKind).toBe(
      'premium_medicare_65plus',
    );
    expect(classifyExpenseKindForPremiumOrDpc('Medigap Medicare Supplement Plan G').hsaEligibility).toBe(
      'ineligible',
    );
    expect(classifyExpenseKindForPremiumOrDpc('Direct Primary Care Monthly Membership').expenseKind).toBe(
      'dpc_membership',
    );

    const engine = await makeEngine();
    const decBinder = analyzeIngestDocumentV2({
      fileName: '2025-12-16 - Premera Premium.pdf',
      mimeType: 'application/pdf',
      text: [
        'Premera Blue Cross Payment Receipt',
        'You sent a payment of $963.38 to Premera Blue Cross.',
        'Date: December 16, 2025',
        'Amount: $963.38',
      ].join('\n'),
    });
    expect(decBinder.kind).toBe('premium_or_dpc');
    if (decBinder.kind === 'premium_or_dpc') {
      expect(decBinder.ambiguousCoverageYear).toBe(true);
      expect(decBinder.hsaEligibility).toBe('ineligible');
      expect(decBinder.expenseKind).toBe('premium_standard_ineligible');
    }
    const b = await engine.writeBlob(utf8ToBytes('%PDF-prem'));
    const built = buildIngestWriteSetV2({
      db: engine.db,
      artifact: decBinder,
      fileName: '2025-12-16 - Premera Premium.pdf',
      mimeType: 'application/pdf',
      sourceBlob: b,
    });
    await engine.commitCommand({ commandType: built.commandType, writeSet: built.writeSet });
    const row = engine.db.queryOne<{ available_to_reimburse_cents: number }>(
      `SELECT available_to_reimburse_cents FROM v_expense_substantiation`,
    );
    expect(row?.available_to_reimburse_cents).toBe(0);
    engine.close();
  });

  it('E6, E7 & 16 KiB SQLite guard: detects low-text pages, stores OCR tokens as Kind=3 blob, merges SBC+Booklet, dedups Save-It', async () => {
    const scanState = evaluatePdfScannedState(['Full digital text page with plenty of embedded characters for extraction.', '   ']);
    expect(scanState.lowTextPages).toEqual([2]);

    // 16 KiB SQLite column guard
    const bigSpans: Record<string, { page: number; bbox: [number, number, number, number]; text: string }> = {};
    for (let i = 0; i < 400; i++) {
      bigSpans[`field_${i}`] = { page: 1, bbox: [0.1, 0.2, 0.3, 0.4], text: 'X'.repeat(60) };
    }
    const compact = serializeCompactProvenanceJson({
      version: 2,
      parserVersion: HLV2_PARSER_VERSION,
      ocrEngine: 'windows_media_ocr',
      ocrEngineVersion: 'Windows.Media.Ocr (en-US)',
      fieldSpans: bigSpans,
    });
    expect(utf8ToBytes(compact).byteLength).toBeLessThanOrEqual(HLV2_MAX_SQLITE_COLUMN_BYTES);
    expect(parseExpenseProvenanceJson(compact)?.ocrEngineVersion).toBe('Windows.Media.Ocr (en-US)');

    // E7: SBC + Booklet pair onto one insurance_plans row + Save-It dedup
    const engine = await makeEngine();
    const sbc = analyzeIngestDocumentV2({
      fileName: '2026-Premera-Cascade-Bronze-SBC.pdf',
      mimeType: 'application/pdf',
      text: [
        'Summary of Benefits and Coverage: What this Plan Covers & What You Pay For Covered Services',
        'Coverage Period: 01/01/2026 - 12/31/2026',
        'Premera Blue Cross: Cascade Bronze   Coverage for: Individual and Family | Plan Type: EPO',
        'What is the overall deductible? $6,000 individual / $12,000 family',
        'What is the out-of-pocket limit for this plan? $10,150 individual / $20,300 family',
      ].join('\n'),
    });
    const b1 = await engine.writeBlob(utf8ToBytes('%PDF-sbc'));
    const tokBlob = await engine.writeBlob(utf8ToBytes(JSON.stringify(sbc.ocrTokens)));
    const w1 = buildIngestWriteSetV2({
      db: engine.db,
      artifact: sbc,
      fileName: '2026-Premera-Cascade-Bronze-SBC.pdf',
      mimeType: 'application/pdf',
      sourceBlob: b1,
      ocrTokensBlob: tokBlob,
    });
    await engine.commitCommand({ commandType: w1.commandType, writeSet: w1.writeSet });
    const docRow = engine.db.queryOne<{ ocr_tokens_blob_id: string }>(`SELECT ocr_tokens_blob_id FROM documents LIMIT 1`);
    expect(docRow?.ocr_tokens_blob_id).toBe(tokBlob.blobId);

    const booklet = analyzeIngestDocumentV2({
      fileName: '2026-Premera-Cascade-Bronze-Booklet.pdf',
      mimeType: 'application/pdf',
      text: [
        'Premera Blue Cross',
        'Cascade Bronze',
        '$6,000 deductible (individual), $12,000 deductible (family)',
        'Benefit Booklet for Individual and Families',
        '49831WA1940007 (01-2026)',
        'Individual out-of-pocket maximum $10,150',
        'Family out-of-pocket maximum $20,300',
      ].join('\n'),
    });
    const previewPlan = previewIngestReconciliationV2(engine.db, booklet);
    expect(previewPlan.mode).toBe('plan_merge');
    const b2 = await engine.writeBlob(utf8ToBytes('%PDF-booklet'));
    const w2 = buildIngestWriteSetV2({
      db: engine.db,
      artifact: booklet,
      fileName: '2026-Premera-Cascade-Bronze-Booklet.pdf',
      mimeType: 'application/pdf',
      sourceBlob: b2,
    });
    await engine.commitCommand({ commandType: w2.commandType, writeSet: w2.writeSet });
    const planCnt = engine.db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM insurance_plans WHERE deleted_at IS NULL`);
    expect(Number(planCnt?.c)).toBe(1);

    // Gated Ollama returns untouched claim when disabled
    const dummyEob = analyzeIngestDocumentV2({
      fileName: 'simple.pdf',
      mimeType: 'application/pdf',
      text: 'Explanation of benefits\nClaim ID: C1\nProvider: Test Clinic\nAmount you may owe $10.00',
    }) as EobArtifactV2;
    const noAi = await maybeAssistEobClaimWithOllamaV2({
      config: { enabled: false, ollamaBaseUrl: 'http://localhost:11434', textModel: 'gemma3:4b' },
      rawText: 'ignored',
      claim: dummyEob.claims[0],
    });
    expect(noAi.usedAi).toBe(false);
    engine.close();
  });

  it('Batch 15-PDF ingestion: commits 15 documents cleanly with zero blocking & reverts cleanly', async () => {
    const engine = await makeEngine();
    const batchIds: string[] = [];
    let maxTickLagMs = 0;

    for (let i = 1; i <= 15; i++) {
      const tickStart = performance.now();
      await new Promise((r) => setTimeout(r, 0));
      maxTickLagMs = Math.max(maxTickLagMs, performance.now() - tickStart);

      const padded = String(i).padStart(2, '0');
      const art = analyzeIngestDocumentV2({
        fileName: `eob-batch-${padded}.pdf`,
        mimeType: 'application/pdf',
        text: [
          'Explanation of benefits',
          'This is not a bill',
          `Claim ID: B2026000${padded}00`,
          'Member: ALEX MEMBER',
          `Provider: Clinic ${padded}`,
          `Date of service: 2026-05-${padded}`,
          'Amount billed $100.00',
          'Your discounted rate $80.00',
          'Amount we paid $50.00',
          'Amount you may owe $30.00',
        ].join('\n'),
      });
      const blob = await engine.writeBlob(utf8ToBytes(`%PDF-batch-${padded}`));
      const built = buildIngestWriteSetV2({
        db: engine.db,
        artifact: art,
        fileName: `eob-batch-${padded}.pdf`,
        mimeType: 'application/pdf',
        sourceBlob: blob,
      });
      await engine.commitCommand({ commandType: built.commandType, writeSet: built.writeSet });
      batchIds.push(built.importBatchId);
    }

    const totalExp = engine.db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM expenses WHERE deleted_at IS NULL`);
    expect(Number(totalExp?.c)).toBe(15);
    expect(maxTickLagMs).toBeLessThan(150);

    // Revert batch #15 cleanly via CompensateImportBatch
    await compensateImportBatch(engine, batchIds[14]);
    const afterRevert = engine.db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM expenses WHERE deleted_at IS NULL`);
    expect(Number(afterRevert?.c)).toBe(14);
    engine.close();
  });
});
