import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { POST as inboxUploadPost } from '@/app/api/inbox/upload/route';
import {
  mergeExtractedDrafts,
  normalizeDateToIso,
  parseEobOrBillText,
  parseMultiClaimDocument,
  parsePaymentReceiptText,
  stripEobBoilerplate,
} from '@/lib/ai/eobParser';
import { validateEobArithmetic } from '@/lib/ai/eobValidation';
import { normalizeExtractedDraft } from '@/lib/ai/ollama';
import {
  AI_PRESETS,
  OLLAMA_RUNTIME_SIZE_GB,
  RECOMMENDED_TEXT_MODELS,
  RECOMMENDED_VISION_MODELS,
  estimateLocalAiDiskUsage,
  findMatchingPresetId,
  isModelInstalled,
  saveLocalAiSettings,
  validateLocalOllamaUrl,
} from '@/lib/ai/settings';
import { utf8ToBytes } from '@/lib/crypto/encoding';
import {
  generateInboxApiToken,
  generateInboxKeypair,
  hashInboxApiToken,
  hybridDecryptFromInbox,
  hybridEncryptForInbox,
} from '@/lib/crypto/rsa';
import { checkRateLimit, resetRateLimitsForTesting } from '@/lib/inbox/rateLimit';

afterEach(() => {
  resetRateLimitsForTesting();
});

describe('Hybrid RSA-OAEP Inbox Encryption & Token Generation', () => {
  it('encrypts and decrypts inbox captures and rejects tampered inboxId AAD', async () => {
    const keypair = await generateInboxKeypair();
    const inboxId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const rawBytes = utf8ToBytes('EOB-BINARY-DATA-SAMPLE');

    const encrypted = await hybridEncryptForInbox(keypair.publicKeyJwk, inboxId, rawBytes, {
      originalFilename: 'swedish-bill.jpg',
      note: 'Front desk copay',
      byteLength: rawBytes.byteLength,
    });

    const decrypted = await hybridDecryptFromInbox(
      keypair.privateKeyPkcs8Base64,
      inboxId,
      encrypted.wrappedAesKeyBase64,
      encrypted.encryptedFileBytes,
      encrypted.metadataEncrypted,
    );

    expect(Buffer.from(decrypted.fileBytes)).toEqual(Buffer.from(rawBytes));
    expect(decrypted.metadata.originalFilename).toBe('swedish-bill.jpg');
    expect(decrypted.metadata.note).toBe('Front desk copay');

    await expect(
      hybridDecryptFromInbox(
        keypair.privateKeyPkcs8Base64,
        'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        encrypted.wrappedAesKeyBase64,
        encrypted.encryptedFileBytes,
        encrypted.metadataEncrypted,
      ),
    ).rejects.toThrow();
  });

  it('generates hl_inbox_ API tokens with matching SHA-256 hash', async () => {
    const { token, tokenHash } = await generateInboxApiToken();
    expect(token.startsWith('hl_inbox_')).toBe(true);
    expect(token.length).toBeGreaterThan(40);
    expect(await hashInboxApiToken(token)).toBe(tokenHash);
  });
});

describe('Sliding-Window Rate Limiter & /api/inbox/upload Guards', () => {
  it('allows up to maxRequests and returns Retry-After once exceeded', () => {
    const now = 1_700_000_000_000;
    expect(checkRateLimit('k1', 2, 60_000, now).allowed).toBe(true);
    expect(checkRateLimit('k1', 2, 60_000, now + 1000).allowed).toBe(true);
    const blocked = checkRateLimit('k1', 2, 60_000, now + 2000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // Resets after window passes
    expect(checkRateLimit('k1', 2, 60_000, now + 61_000).allowed).toBe(true);
  });

  it('enforces 401 missing token, 413 4MB size cap, 415 MIME check, and 429 rate limit', async () => {
    const res401 = await inboxUploadPost(
      new Request('https://vault.example.com/api/inbox/upload', {
        method: 'POST',
        headers: { 'x-forwarded-for': '10.0.0.1' },
      }),
    );
    expect(res401.status).toBe(401);

    const token = 'hl_inbox_test_token_value_1234567890';
    const oversized = new Uint8Array(4 * 1024 * 1024 + 10);
    const res413 = await inboxUploadPost(
      new Request('https://vault.example.com/api/inbox/upload', {
        method: 'POST',
        headers: {
          'x-forwarded-for': '10.0.0.2',
          authorization: `Bearer ${token}`,
          'content-type': 'image/jpeg',
        },
        body: oversized,
      }),
    );
    expect(res413.status).toBe(413);

    const res415 = await inboxUploadPost(
      new Request('https://vault.example.com/api/inbox/upload', {
        method: 'POST',
        headers: {
          'x-forwarded-for': '10.0.0.3',
          authorization: `Bearer ${token}`,
          'content-type': 'application/javascript',
        },
        body: utf8ToBytes('alert(1)'),
      }),
    );
    expect(res415.status).toBe(415);

    // Exhaust 20-request per-token rate limit
    for (let i = 0; i < 18; i++) {
      await inboxUploadPost(
        new Request('https://vault.example.com/api/inbox/upload', {
          method: 'POST',
          headers: {
            'x-forwarded-for': '10.0.0.4',
            authorization: `Bearer ${token}`,
            'content-type': 'application/javascript',
          },
          body: utf8ToBytes('x'),
        }),
      );
    }
    const res429 = await inboxUploadPost(
      new Request('https://vault.example.com/api/inbox/upload', {
        method: 'POST',
        headers: {
          'x-forwarded-for': '10.0.0.4',
          authorization: `Bearer ${token}`,
          'content-type': 'image/jpeg',
        },
        body: utf8ToBytes('ok'),
      }),
    );
    expect(res429.status).toBe(429);
    expect(res429.headers.get('Retry-After')).toBeTruthy();
  });
});

describe('Local AI Settings & EOB Arithmetic Validation', () => {
  it('enforces localhost-only Ollama URLs', () => {
    expect(validateLocalOllamaUrl('http://localhost:11434/')).toBe('http://localhost:11434');
    expect(validateLocalOllamaUrl('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434');
    expect(() =>
      saveLocalAiSettings({
        ollamaBaseUrl: 'https://evil-cloud-llm.example.com',
        textModel: 'gemma3:4b',
        visionModel: 'qwen2.5vl:3b',
        scannedMode: 'vision',
      }),
    ).toThrow(/localhost/i);
  });

  it('validates EOB arithmetic relationships and catches discrepancies', () => {
    const valid = validateEobArithmetic({
      billed_amount: 350,
      allowed_amount: 210,
      insurance_paid: 150,
      deductible_applied: 40,
      coinsurance_applied: 20,
      copay_applied: 0,
      patient_responsibility: 60,
    });
    expect(valid.valid).toBe(true);

    const bad = validateEobArithmetic({
      billed_amount: 100,
      allowed_amount: 150,
      insurance_paid: 80,
      deductible_applied: 10,
      coinsurance_applied: 10,
      copay_applied: 0,
      patient_responsibility: 50,
    });
    expect(bad.valid).toBe(false);
    expect(bad.issues).toHaveLength(3);
  });

  it('normalizes Ollama structured JSON responses safely', () => {
    const draft = normalizeExtractedDraft({
      service_date: '2026-05-14T10:00:00Z',
      provider: '  Swedish First Hill  ',
      category: 'hospital',
      is_preventive: false,
      service_description: 'Outpatient lab',
      patient_responsibility: '42.5',
      doc_type: 'eob',
    });
    expect(draft.service_date).toBe('2026-05-14');
    expect(draft.provider).toBe('Swedish First Hill');
    expect(draft.patient_responsibility).toBe(42.5);
  });

  it('provides curated presets, model catalogs, and installed-model matching', () => {
    expect(AI_PRESETS.length).toBe(3);
    expect(RECOMMENDED_TEXT_MODELS.some((m) => m.id === 'gemma3:4b')).toBe(true);
    expect(RECOMMENDED_VISION_MODELS.some((m) => m.id === 'qwen2.5vl:3b')).toBe(true);

    expect(
      findMatchingPresetId({
        ollamaBaseUrl: 'http://localhost:11434',
        textModel: 'gemma3:4b',
        visionModel: 'qwen2.5vl:3b',
        scannedMode: 'vision',
      }),
    ).toBe('lightweight');

    expect(
      findMatchingPresetId({
        ollamaBaseUrl: 'http://localhost:11434',
        textModel: 'custom:model',
        visionModel: 'qwen2.5vl:3b',
        scannedMode: 'vision',
      }),
    ).toBeNull();

    expect(isModelInstalled(['gemma3:4b', 'llama3.2:latest'], 'gemma3:4b')).toBe(true);
    expect(isModelInstalled(['gemma3:4b', 'llama3.2:latest'], 'llama3.2')).toBe(true);
    expect(isModelInstalled(['gemma3:4b'], 'qwen2.5vl:3b')).toBe(false);
  });

  it('estimates download disk space accurately based on prior install and mode', () => {
    const baseSettings = {
      ollamaBaseUrl: 'http://localhost:11434',
      textModel: 'gemma3:4b',
      visionModel: 'qwen2.5vl:3b',
      scannedMode: 'vision' as const,
    };

    const fresh = estimateLocalAiDiskUsage({
      settings: baseSettings,
      ollamaInstalled: false,
      installedModels: [],
    });
    expect(fresh.runtimeGb).toBe(OLLAMA_RUNTIME_SIZE_GB);
    expect(fresh.textModelGb).toBe(3.3);
    expect(fresh.visionModelGb).toBe(3.2);
    expect(fresh.totalGb).toBe(7.3);
    expect(fresh.modelsToPull).toEqual(['gemma3:4b', 'qwen2.5vl:3b']);

    const ocrOnly = estimateLocalAiDiskUsage({
      settings: { ...baseSettings, scannedMode: 'ocr_then_text' },
      ollamaInstalled: true,
      installedModels: ['gemma3:4b'],
    });
    expect(ocrOnly.runtimeGb).toBe(0);
    expect(ocrOnly.textModelGb).toBe(0);
    expect(ocrOnly.visionModelGb).toBe(0);
    expect(ocrOnly.totalGb).toBe(0);
    expect(ocrOnly.modelsToPull).toEqual([]);

    const req = createRequire(import.meta.url);
    const ollamaManager = req('../../../desktop/ollamaManager.cjs') as {
      isValidModelName: (name: string) => boolean;
    };
    expect(ollamaManager.isValidModelName('gemma3:4b')).toBe(true);
    expect(ollamaManager.isValidModelName('qwen2.5vl:3b')).toBe(true);
    expect(ollamaManager.isValidModelName('bad; rm -rf /')).toBe(false);
  });

  it('deterministically extracts Premera EOB date of service, patient, $0 responsibility, line items, and remarks', () => {
    const premeraOcr = `
      Premera Blue Cross of Washington
      Customer Service:
      Patient:
      Member Identification:
      1(800)607-0546
      ALEX MORGAN
      900012345
      Your Total Responsibility $0.00
      November 3, 2026
      This is Not a Bill
      Explanation of Benefits (EOB)
      Claim Summary for ALEX MORGAN
      Claim #: 2026100T0001100
      For Service Provided by JORDAN PARKER on 10/14/2026
      Amount Billed
      Premera Network Discount
      Amount Paid by your Health Plan
      Amount from Another Source
      Your Total Responsibility
      Amount you Saved
      $256.00
      $256.00
      $0.00
      $0.00
      $0.00
      $256.00
      Date of Service Type of Service Billed Amount Provider Discount Allowed Amount Not Covered Ded Co-Ins Copay Plan Payment Ref
      10/14/2026 Occupational
      Therapy
      $100.00 $100.00 $0.00 $0.00 $0.00 $0.00 $0.00 $0.00 6REH
      10/14/2026 Physical Medicine $80.00 $80.00 $0.00 $0.00 $0.00 $0.00 $0.00 $0.00 6REH
      10/14/2026 Massage Therapy $76.00 $76.00 $0.00 $0.00 $0.00 $0.00 $0.00 $0.00 6REH
      Total $256.00 $256.00 $0.00 $0.00 $0.00 $0.00 $0.00 $0.00
      Claim Remarks:
      6REH REHAB SERVICES OVER 6 VISITS REQUIRE AUTHORIZATION.
      How to Read your Explanation of Benefits Statement:
      1. Date of Service - The date(s) service was provided.
    `;

    const stripped = stripEobBoilerplate(premeraOcr);
    expect(stripped).not.toContain('How to Read your Explanation');

    const det = parseEobOrBillText(premeraOcr);
    expect(det.doc_type).toBe('eob');
    expect(det.service_date).toBe('2026-10-14');
    expect(det.patient_name).toBe('Alex Morgan');
    expect(det.provider).toBe('Jordan Parker');
    expect(det.claim_id).toBe('2026100T0001100');
    expect(det.billed_amount).toBe(256);
    expect(det.allowed_amount).toBe(0);
    expect(det.insurance_paid).toBe(0);
    expect(det.patient_responsibility).toBe(0);
    expect(det.category).toBe('pt_rehab');
    expect(det.lineItems).toHaveLength(3);
    expect(det.lineItems[0].description).toBe('Occupational Therapy');
    expect(det.service_description).toBe(
      'Occupational Therapy, Physical Medicine, Massage Therapy',
    );
    expect(det.visit_summary).toContain('Occupational Therapy');
    expect(det.visit_summary).toContain('6REH REHAB SERVICES OVER 6 VISITS REQUIRE AUTHORIZATION.');

    // Deterministic Premera facts override hallucinated LLM response
    const merged = mergeExtractedDrafts(det, {
      service_date: '2026-11-03',
      patient_name: '',
      provider: 'JO RDAN PARKER',
      category: 'other',
      is_preventive: false,
      service_description: 'Massage',
      visit_summary: '',
      cpt_codes: '97140',
      diagnosis_codes: 'M54.5',
      claim_id: '',
      billed_amount: null,
      allowed_amount: null,
      insurance_paid: null,
      deductible_applied: null,
      coinsurance_applied: null,
      copay_applied: null,
      patient_responsibility: 256,
      doc_type: 'eob',
    });

    expect(merged.service_date).toBe('2026-10-14');
    expect(merged.patient_name).toBe('Alex Morgan');
    expect(merged.provider).toBe('Jordan Parker');
    expect(merged.billed_amount).toBe(256);
    expect(merged.allowed_amount).toBe(0);
    expect(merged.patient_responsibility).toBe(0);
    expect(merged.cpt_codes).toBe('97140');
    expect(merged.diagnosis_codes).toBe('M54.5');
    expect(merged.category).toBe('pt_rehab');
  });

  it('normalizes short US and named dates plus comma-separated Premera remark codes', () => {
    expect(normalizeDateToIso('4/1/25')).toBe('2025-04-01');
    expect(normalizeDateToIso('Nov 20, 2026 at 4:24 PM PST')).toBe('2026-11-20');

    const dedEob = `
      Explanation of Benefits (EOB)
      Claim Summary for ALEX MORGAN
      Claim #: 2026100T0002200
      For Service Provided by CASEY LIN on 08/19/2026
      08/19/2026 Office Visit $250.00 $60.00 $190.00 $0.00 $190.00 $0.00 $0.00 $0.00 015,010,006
      Total $250.00 $60.00 $190.00 $0.00 $190.00 $0.00 $0.00 $0.00
    `;
    const parsed = parseEobOrBillText(dedEob);
    expect(parsed.lineItems[0].remarkCode).toBe('015,010,006');
    expect(parsed.deductible_applied).toBe(190);
  });

  it('splits Regence Multi-Claim EOBs into separate encounter drafts', () => {
    const regenceMultiEob = `
      Explanation of Benefits
      Patient: ALEX MORGAN
      Amount billed $1,190.00
      Your discounted rate $650.34
      Amount we paid $193.18
      Amount you may owe $457.16

      Care details
      Claim ID: E10020030100
      Provider ELLIS, MORGAN R.
      4/1/25 Office Visit $658.00 $367.83 $290.17 $193.18 $0.00 $96.99 $96.99
      Subtotal $658.00 $367.83 $290.17 $193.18 $0.00 $96.99 $96.99

      Claim ID: E10020030200
      Provider CASCADE GENERAL MEDICAL CENTER
      4/1/25 Lab Panel $532.00 $171.83 $360.17 $0.00 $0.00 $360.17 $360.17
      Subtotal $532.00 $171.83 $360.17 $0.00 $0.00 $360.17 $360.17
    `;

    const res = parseMultiClaimDocument(regenceMultiEob);
    expect(res.isMultiClaim).toBe(true);
    expect(res.format).toBe('regence_multi_eob');
    expect(res.claims).toHaveLength(2);
    expect(res.claims[0].claimId).toBe('E10020030100');
    expect(res.claims[0].draft.service_date).toBe('2025-04-01');
    expect(res.claims[0].draft.provider).toBe('Ellis, Morgan R.');
    expect(res.claims[0].draft.insurance_paid).toBe(193.18);
    expect(res.claims[0].draft.patient_responsibility).toBe(96.99);
    expect(res.claims[1].claimId).toBe('E10020030200');
    expect(res.claims[1].draft.category).toBe('lab_imaging');
    expect(res.claims[1].draft.patient_responsibility).toBe(360.17);
  });

  it('parses Regence Annual Summary Medical & Rx claims and flags superseded originals', () => {
    const annualSummary = `
      Member: ALEX MORGAN
      Claim (1 of 3)
      Pharmacy name WALGREENS PHARMACY
      Prescriber name JANE DOE
      Prescription number 7788991
      Medication name ATORVASTATIN 20MG
      Date of fill 02/14/2025
      Quantity 30
      Day supply 30
      Charge by provider $45.00
      Insurance allowed $18.20
      Insurance paid $8.20
      Copay $10.00
      Amount you may owe $10.00

      Claim (2 of 3)
      Provider name JORDAN PARKER PT
      Claim number E10020030300
      Adjusted claim number E10020030301
      Date of service 05/06/2025
      Your provider submitted (Line 1 of 1)
      Procedure code 97110
      Diagnosis code M54.5
      Diagnosis description Low back pain
      Charge by provider $200.00
      Insurance allowed $140.00
      Insurance paid $100.00
      Deductible $40.00
      Amount you may owe $40.00

      Claim (3 of 3)
      Provider name JORDAN PARKER PT
      Claim number E10020030301
      Original claim number E10020030300
      Date of service 05/06/2025
      Your provider submitted (Line 1 of 1)
      Procedure code 97110
      Diagnosis code M54.5
      Diagnosis description Low back pain
      Charge by provider $200.00
      Insurance allowed $140.00
      Insurance paid $120.00
      Deductible $20.00
      Amount you may owe $20.00
    `;

    const res = parseMultiClaimDocument(annualSummary);
    expect(res.isMultiClaim).toBe(true);
    expect(res.format).toBe('regence_annual_summary');
    expect(res.claims).toHaveLength(3);

    expect(res.claims[0].claimKind).toBe('rx');
    expect(res.claims[0].draft.category).toBe('rx');
    expect(res.claims[0].draft.service_date).toBe('2025-02-14');
    expect(res.claims[0].draft.patient_responsibility).toBe(10);

    expect(res.claims[1].isSuperseded).toBe(true);
    expect(res.claims[1].supersededByClaimId).toBe('E10020030301');
    expect(res.claims[1].draft.cpt_codes).toBe('97110');
    expect(res.claims[1].draft.diagnosis_codes).toBe('M54.5');

    expect(res.claims[2].isSuperseded).toBe(false);
    expect(res.claims[2].draft.patient_responsibility).toBe(20);
  });

  it('parses Therapeutic Associates Payment Summary receipts for the Payments ledger', () => {
    const receiptText = `
      Payment Summary
      Payment Date Nov 20, 2026 at 4:24 PM PST
      Payment Method Alex Morgan's VISA ending in 4242
      visit with Jordan Parker, PT on Oct 21, 2026
      Amount paid: $37.07
      visit with Jordan Parker, PT on Oct 29, 2026
      Amount paid: $118.97
      Total $156.04
      Payment made to Summit Rehab - Central Billing Office
      Trace number: 100001
      Record Number: 200002
      Transaction number: 9000001001
    `;

    const rec = parsePaymentReceiptText(receiptText);
    expect(rec.isPaymentReceipt).toBe(true);
    expect(rec.paymentDate).toBe('2026-11-20');
    expect(rec.payee).toBe('Summit Rehab - Central Billing Office');
    expect(rec.cardLast4).toBe('4242');
    expect(rec.totalAmount).toBe(156.04);
    expect(rec.traceNumber).toBe('100001');
    expect(rec.transactionNumber).toBe('9000001001');
    expect(rec.allocations).toHaveLength(2);
    expect(rec.allocations[0].serviceDate).toBe('2026-10-21');
    expect(rec.allocations[0].amount).toBe(37.07);
  });

  it('derives Allowed = Billed - Network Discount on Premera EOBs so Ollama cannot substitute a line-item amount', () => {
    const premera2500 = `
      Explanation of Benefits (EOB)
      Claim Summary for ALEX MORGAN
      Claim #: 2026100T0003300
      For Service Provided by JORDAN PARKER on 10/29/2026
      Amount Billed $176.00
      Premera Network Discount $111.63
      Amount Paid by your Health Plan $0.00
      Your Total Responsibility $64.37
    `;

    const det = parseEobOrBillText(premera2500);
    expect(det.billed_amount).toBe(176);
    expect(det.network_discount).toBe(111.63);
    expect(det.allowed_amount).toBe(64.37);
    expect(det.insurance_paid).toBe(0);
    expect(det.patient_responsibility).toBe(64.37);

    const merged = mergeExtractedDrafts(det, {
      service_date: '2026-10-29',
      patient_name: 'Alex Morgan',
      provider: 'Jordan Parker',
      category: 'pt_rehab',
      is_preventive: false,
      service_description: 'Occupational Therapy Massage',
      visit_summary: '',
      cpt_codes: '',
      diagnosis_codes: '',
      claim_id: '2026100T0003300',
      billed_amount: 176,
      allowed_amount: 100,
      insurance_paid: 0,
      deductible_applied: 37.07,
      coinsurance_applied: 0,
      copay_applied: 0,
      patient_responsibility: 64.37,
      doc_type: 'eob',
    });
    expect(merged.allowed_amount).toBe(64.37);
  });
});
