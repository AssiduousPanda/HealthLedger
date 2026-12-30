import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  exportVaultFilesToZip,
  loadV1FromBackupZip,
  loadV1FromLiveSupabase,
  migrateV1ToV2Genesis,
  openDesktopSecrets,
  openHlv2MailSlot,
  parseDollarsToCentsStrict,
  parseRateToBpsStrict,
  recordPayment,
  restoreVaultOffline,
  sha256Hex,
  utf8ToBytes,
  VaultEngine,
  type V1ClinicalEncounterRow,
  type V1ConnectedPortalRow,
  type V1EncryptedDocumentRow,
  type V1HouseholdRow,
  type V1HsaDistributionLineRow,
  type V1HsaDistributionRow,
  type V1InsurancePlanRow,
  type V1LocalAiInsightRow,
  type V1LongitudinalMetricRow,
  type V1PaymentAllocationRow,
  type V1PaymentTransactionRow,
  type V1PendingInboxRow,
  type V1SupabaseReadClient,
  type V1UserSecurityProfileRow,
} from '../index';
import {
  NodeFsExternalTrustStore,
  NodeFsVaultStorageAdapter,
  NodeSqliteDriver,
} from '../node';
import {
  aadForBlob,
  aadForColumn,
  aadForDekWrap,
  encryptBytes,
  encryptString,
  generateRandomDekBytes,
  importAesGcmKey,
  wrapDek,
} from '../../../../src/lib/crypto/aes';
import { computeFileHmac, deriveHmacKey } from '../../../../src/lib/crypto/hmac';
import {
  derivePassphraseKek,
  deriveRecoveryKek,
  generateRecoveryKey,
} from '../../../../src/lib/crypto/kdf';
import { generateInboxKeypair, hybridEncryptForInbox } from '../../../../src/lib/crypto/rsa';

const T = '2026-06-01T00:00:00.000Z';
const FAST_ARGON2 = { memoryKiB: 8192, iterations: 1, parallelism: 1 };

function findPython(): string | null {
  const cands = [
    process.env.PYTHON_BIN,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312', 'python.exe')
      : null,
    'python',
    'python3',
  ].filter(Boolean) as string[];
  for (const bin of cands) {
    try {
      const out = execFileSync(bin, ['-c', 'import cryptography, argon2; print("ok")'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (out.trim() === 'ok') return bin;
    } catch {
      // skip
    }
  }
  return null;
}

function makeMockSupabaseClient(
  tables: Record<string, Array<Record<string, unknown>>>,
  blobs: Map<string, Uint8Array>,
): V1SupabaseReadClient {
  return {
    from(table: string) {
      const rows = [...(tables[table] ?? [])];
      const filters: Array<[string, string]> = [];
      const orders: Array<[string, boolean]> = [];
      const apply = () => {
        let out = rows.filter((r) => filters.every(([k, v]) => String(r[k]) === v));
        if (orders.length > 0) {
          out = [...out].sort((a, b) => {
            for (const [col, asc] of orders) {
              const av = String(a[col] ?? '');
              const bv = String(b[col] ?? '');
              if (av !== bv) return asc ? av.localeCompare(bv) : bv.localeCompare(av);
            }
            return 0;
          });
        }
        return out;
      };
      const builder = {
        select() {
          return builder;
        },
        eq(col: string, val: string) {
          filters.push([col, val]);
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orders.push([col, opts?.ascending ?? true]);
          return builder;
        },
        range(from: number, to: number) {
          return Promise.resolve({ data: apply().slice(from, to + 1), error: null });
        },
        single() {
          const out = apply();
          if (out.length === 0) return Promise.resolve({ data: null, error: { message: `Not found in ${table}` } });
          return Promise.resolve({ data: out[0], error: null });
        },
      };
      return builder;
    },
    storage: {
      from() {
        return {
          createSignedUrl(storagePath: string) {
            if (!blobs.has(storagePath)) {
              return Promise.resolve({ data: null, error: { message: `Missing blob ${storagePath}` } });
            }
            return Promise.resolve({ data: { signedUrl: `mock://${storagePath}` }, error: null });
          },
        };
      },
    },
  };
}

async function buildSyntheticV1Fixture(opts: { metricCount: number }) {
  const hhId = '11111111-1111-4111-8111-111111111111';
  const userId = '22222222-2222-4222-8222-222222222222';
  const v1Passphrase = 'v1-legacy-passphrase';
  const v1RecoveryKey = generateRecoveryKey();
  const saltBytes = new Uint8Array(16).fill(7);
  const kdfSalt = bytesToBase64(saltBytes);

  const rawDek = generateRandomDekBytes();
  const dek = await importAesGcmKey(rawDek, false);
  const hmacKey = await deriveHmacKey(rawDek);
  const passKek = await derivePassphraseKek(v1Passphrase, kdfSalt, {
    algorithm: 'argon2id',
    ...FAST_ARGON2,
  });
  const recKek = await deriveRecoveryKek(v1RecoveryKey);

  const wrapped_dek_passphrase = await wrapDek(passKek, rawDek, aadForDekWrap('passphrase', userId));
  const wrapped_dek_recovery = await wrapDek(recKek, rawDek, aadForDekWrap('recovery', userId));

  const inboxKp = await generateInboxKeypair();
  const inboxPrivEnc = await encryptString(
    dek,
    inboxKp.privateKeyPkcs8Base64,
    aadForColumn('households', 'inbox_private_key_encrypted', hhId),
  );

  const household: V1HouseholdRow = {
    id: hhId,
    name: 'Synthetic Family',
    inbox_public_key_jwk: inboxKp.publicKeyJwk,
    inbox_private_key_encrypted: inboxPrivEnc,
    hsa_establishment_date: '2025-01-01',
    last_backup_at: T,
    created_at: T,
  };

  const user_security_profile: V1UserSecurityProfileRow = {
    user_id: userId,
    default_household_id: hhId,
    kdf_algorithm: 'argon2id',
    kdf_salt: kdfSalt,
    kdf_memory_kib: FAST_ARGON2.memoryKiB,
    kdf_iterations: FAST_ARGON2.iterations,
    kdf_parallelism: FAST_ARGON2.parallelism,
    wrapped_dek_passphrase,
    wrapped_dek_recovery,
    inbox_api_token_hash: null,
    created_at: T,
    updated_at: T,
  };

  const encCol = (tbl: string, col: string, id: string, val: string) =>
    encryptString(dek, val, aadForColumn(tbl, col, id));

  const makeEnc = async (overrides: Partial<V1ClinicalEncounterRow> & {
    id: string;
    patientName: string;
    provider: string;
    desc: string;
    cpt?: string;
  }): Promise<V1ClinicalEncounterRow> => ({
    id: overrides.id,
    household_id: hhId,
    plan_year: overrides.plan_year ?? 2026,
    service_date: overrides.service_date ?? '2026-03-10',
    patient_name_encrypted: await encCol('clinical_encounters', 'patient_name_encrypted', overrides.id, overrides.patientName),
    relationship: overrides.relationship ?? 'self',
    provider_encrypted: await encCol('clinical_encounters', 'provider_encrypted', overrides.id, overrides.provider),
    provider_address_encrypted: null,
    category: overrides.category ?? 'doctor_clinic',
    is_preventive: overrides.is_preventive ?? false,
    cpt_codes_encrypted: overrides.cpt ? await encCol('clinical_encounters', 'cpt_codes_encrypted', overrides.id, overrides.cpt) : null,
    diagnosis_codes_encrypted: null,
    service_description_encrypted: await encCol('clinical_encounters', 'service_description_encrypted', overrides.id, overrides.desc),
    visit_summary_encrypted: null,
    claim_id: overrides.claim_id ?? null,
    fhir_encounter_id: null,
    payer_eob_fhir_id: null,
    clinical_portal_id: null,
    payer_portal_id: null,
    billed_amount: overrides.billed_amount ?? '250.00',
    allowed_amount: overrides.allowed_amount === undefined ? '180.00' : overrides.allowed_amount,
    insurance_paid: overrides.insurance_paid ?? '80.00',
    deductible_applied: overrides.deductible_applied ?? '100.00',
    coinsurance_applied: overrides.coinsurance_applied ?? null,
    copay_applied: overrides.copay_applied ?? null,
    patient_responsibility: overrides.patient_responsibility ?? '100.00',
    hsa_eligible: overrides.hsa_eligible ?? true,
    reimbursed_elsewhere: overrides.reimbursed_elsewhere ?? '0.00',
    other_reimbursement_source: null,
    taken_as_itemized_deduction: overrides.taken_as_itemized_deduction ?? false,
    lmn_required: overrides.lmn_required ?? 'no',
    manual_status_override: null,
    is_historical_backfill: overrides.is_historical_backfill ?? false,
    include_in_plan_simulator: true,
    dedup_hash: null,
    created_at: T,
  });

  // 8 rich encounters exercising every v1 -> v2 rule upgrade path
  const clinical_encounters: V1ClinicalEncounterRow[] = [
    // e1: EOB + payment_proof -> v1 Grade A, v2 Grade B (PROOF_AMOUNT_NULL_CAPS_AT_B)
    await makeEnc({ id: 'e1', patientName: 'Alex Doe', provider: 'Valley Clinic', desc: 'Office visit', claim_id: 'CLM-100', cpt: '99213' }),
    // e2: Spouse with casing variant (merges? No, distinct person from self), pre-HSA date (2024)
    await makeEnc({ id: 'e2', relationship: 'spouse', patientName: 'Sam Doe', provider: 'Early Clinic', desc: 'Pre-HSA visit', service_date: '2024-05-01', plan_year: 2024, patient_responsibility: '75.50', billed_amount: '75.50', allowed_amount: '75.50', insurance_paid: '0.00', deductible_applied: '75.50' }),
    // e3: Dependent, AUTO-COPAY payment -> B_AUTO
    await makeEnc({ id: 'e3', relationship: 'dependent', patientName: 'Kid Doe', provider: 'Peds Care', desc: 'Copay visit', patient_responsibility: '40.00', billed_amount: '150.00', allowed_amount: '120.00', insurance_paid: '80.00', deductible_applied: '0.00', copay_applied: '40.00' }),
    // e4: Overpaid encounter ($120 paid vs $100 resp) -> overpaid_credit_due
    await makeEnc({ id: 'e4', patientName: 'alex doe', provider: 'Lab Corp', desc: 'Blood panel', patient_responsibility: '100.00' }),
    // e5: Premium (ineligible, no EOB) -> awaiting_eob in v1, balance_due in v2
    await makeEnc({ id: 'e5', patientName: 'Alex Doe', provider: 'Carrier', desc: 'Monthly Premium', category: 'premium', hsa_eligible: false, allowed_amount: null, billed_amount: '400.00', insurance_paid: '0.00', deductible_applied: '0.00', patient_responsibility: '400.00' }),
    // e6: Standalone refunded positive payment -> voided in v2
    await makeEnc({ id: 'e6', patientName: 'Alex Doe', provider: 'Urgent Care', desc: 'Refunded charge', patient_responsibility: '60.00', billed_amount: '60.00', allowed_amount: '60.00', insurance_paid: '0.00', deductible_applied: '60.00' }),
    // e7: Pending payment -> excluded from net_paid in v2
    await makeEnc({ id: 'e7', patientName: 'Alex Doe', provider: 'Imaging Center', desc: 'MRI pending', patient_responsibility: '200.00', billed_amount: '200.00', allowed_amount: '200.00', insurance_paid: '0.00', deductible_applied: '200.00' }),
    // e8: Ineligible expense paid with direct HSA card -> nonqualified_hsa_card_spend_cents > 0
    await makeEnc({ id: 'e8', patientName: 'Alex Doe', provider: 'Cosmetic Spa', desc: 'Cosmetic item', hsa_eligible: false, lmn_required: 'yes', patient_responsibility: '55.25', billed_amount: '55.25', allowed_amount: '55.25', insurance_paid: '0.00', deductible_applied: '55.25' }),
  ];

  const makePay = async (overrides: Partial<V1PaymentTransactionRow> & { id: string; payee: string; total_paid: string }): Promise<V1PaymentTransactionRow> => ({
    id: overrides.id,
    household_id: hhId,
    payment_date: overrides.payment_date ?? '2026-03-12',
    payee_encrypted: await encCol('payment_transactions', 'payee_encrypted', overrides.id, overrides.payee),
    total_paid: overrides.total_paid,
    payment_method: overrides.payment_method ?? 'Visa',
    paid_directly_with_hsa: overrides.paid_directly_with_hsa ?? false,
    receipt_serial: overrides.receipt_serial ?? null,
    payment_status: overrides.payment_status ?? 'paid',
    refund_of_payment_id: overrides.refund_of_payment_id ?? null,
    import_source: 'manual',
    legacy_row_reference: null,
    notes_encrypted: null,
    dedup_hash: null,
    created_at: T,
  });

  const payment_transactions: V1PaymentTransactionRow[] = [
    await makePay({ id: 'p1', payee: 'Valley Clinic', total_paid: '100.00' }),
    await makePay({ id: 'p2', payee: 'Early Clinic', total_paid: '75.50', payment_date: '2024-05-02' }),
    await makePay({ id: 'p3', payee: 'Peds Care', total_paid: '40.00', receipt_serial: 'AUTO-COPAY:CLM-PEDS' }),
    await makePay({ id: 'p4', payee: 'Lab Corp', total_paid: '120.00' }),
    // Refunded parent + negative child refund (canonical refund pair!)
    await makePay({ id: 'p4_ref_parent', payee: 'Lab Corp', total_paid: '30.00', payment_status: 'refunded' }),
    await makePay({ id: 'p4_ref_child', payee: 'Lab Corp', total_paid: '-30.00', payment_status: 'refunded', refund_of_payment_id: 'p4_ref_parent' }),
    // Standalone positive payment marked 'refunded' -> voided
    await makePay({ id: 'p6', payee: 'Urgent Care', total_paid: '60.00', payment_status: 'refunded' }),
    await makePay({ id: 'p7', payee: 'Imaging Center', total_paid: '200.00', payment_status: 'pending' }),
    await makePay({ id: 'p8', payee: 'Cosmetic Spa', total_paid: '55.25', paid_directly_with_hsa: true }),
  ];

  const payment_allocations: V1PaymentAllocationRow[] = [
    { id: 'a1', household_id: hhId, payment_id: 'p1', encounter_id: 'e1', allocation_type: 'payment', allocated_amount: '100.00', created_at: T },
    { id: 'a2', household_id: hhId, payment_id: 'p2', encounter_id: 'e2', allocation_type: 'payment', allocated_amount: '75.50', created_at: T },
    { id: 'a3', household_id: hhId, payment_id: 'p3', encounter_id: 'e3', allocation_type: 'payment', allocated_amount: '40.00', created_at: T },
    { id: 'a4', household_id: hhId, payment_id: 'p4', encounter_id: 'e4', allocation_type: 'payment', allocated_amount: '120.00', created_at: T },
    { id: 'a4p', household_id: hhId, payment_id: 'p4_ref_parent', encounter_id: 'e4', allocation_type: 'payment', allocated_amount: '30.00', created_at: T },
    { id: 'a4c', household_id: hhId, payment_id: 'p4_ref_child', encounter_id: 'e4', allocation_type: 'refund', allocated_amount: '-30.00', created_at: T },
    { id: 'a6', household_id: hhId, payment_id: 'p6', encounter_id: 'e6', allocation_type: 'payment', allocated_amount: '60.00', created_at: T },
    { id: 'a7', household_id: hhId, payment_id: 'p7', encounter_id: 'e7', allocation_type: 'payment', allocated_amount: '200.00', created_at: T },
    { id: 'a8', household_id: hhId, payment_id: 'p8', encounter_id: 'e8', allocation_type: 'payment', allocated_amount: '55.25', created_at: T },
  ];

  // Two custodians + one unlinked $500 draw
  const hsa_distributions: V1HsaDistributionRow[] = [
    { id: 'd1', household_id: hhId, tax_year: 2026, distribution_date: '2026-04-01', total_amount: '40.00', custodian_name: 'Fidelity', confirmation_number: 'CONF-1', notes_encrypted: null, created_at: T },
    { id: 'd2', household_id: hhId, tax_year: 2026, distribution_date: '2026-05-01', total_amount: '500.00', custodian_name: 'HealthEquity', confirmation_number: 'CONF-2', notes_encrypted: null, created_at: T },
  ];
  const hsa_distribution_lines: V1HsaDistributionLineRow[] = [
    { id: 'dl1', household_id: hhId, distribution_id: 'd1', allocation_id: 'a1', amount: '40.00', created_at: T },
  ];

  const blobs = new Map<string, Uint8Array>();
  const docEobId = '33333333-3333-4333-8333-333333333301';
  const docPrfId = '33333333-3333-4333-8333-333333333302';
  const docSbcId = '33333333-3333-4333-8333-333333333303';

  const eobPlain = utf8ToBytes('%PDF-1.7 synthetic EOB proof');
  const prfPlain = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const sbcPlain = utf8ToBytes('%PDF-1.7 synthetic SBC booklet');

  const addDoc = async (
    id: string,
    plain: Uint8Array,
    docType: V1EncryptedDocumentRow['doc_type'],
    filename: string,
    encounter_id: string | null,
    payment_id: string | null,
  ): Promise<V1EncryptedDocumentRow> => {
    const file_hmac = await computeFileHmac(hmacKey, plain);
    const { encryptedBytes, ivBase64 } = await encryptBytes(dek, plain, aadForBlob(id));
    const storage_path = `${hhId}/${id}.enc`;
    blobs.set(storage_path, encryptedBytes);
    return {
      id,
      household_id: hhId,
      payment_id,
      encounter_id,
      doc_type: docType,
      standardized_filename: filename,
      original_filename_encrypted: await encCol('encrypted_documents', 'original_filename_encrypted', id, filename),
      file_hmac,
      storage_path,
      encryption_iv: ivBase64,
      created_at: T,
    };
  };

  const encrypted_documents: V1EncryptedDocumentRow[] = [
    await addDoc(docEobId, eobPlain, 'eob', '2026-03-10_eob.pdf', 'e1', null),
    await addDoc(docPrfId, prfPlain, 'payment_proof', '2026-03-12_receipt.png', null, 'p1'),
    await addDoc(docSbcId, sbcPlain, 'other', '2026_sbc.pdf', null, null),
  ];

  const insurance_plans: V1InsurancePlanRow[] = [
    {
      id: 'plan-2026',
      household_id: hhId,
      plan_year: 2026,
      carrier_name: 'Premera',
      plan_name: 'HDHP Silver',
      plan_type: 'HDHP_HSA',
      is_active_plan: true,
      monthly_premium: '450.25',
      estimated_monthly_aptc: '125.00',
      employer_hsa_seed: '500.00',
      annual_deductible_individual: '3300.00',
      annual_deductible_family: '6600.00',
      oop_max_individual: '7500.00',
      oop_max_family: '15000.00',
      coinsurance_rate: '0.2000',
      copay_rules_json: {
        doctor_clinic: 30,
        benefit_details: { sbc_document_id: docSbcId },
      },
      sbc_storage_path: `${hhId}/${docSbcId}.enc`,
      sbc_encryption_iv: encrypted_documents[2].encryption_iv,
      benefit_booklet_storage_path: null,
      benefit_booklet_encryption_iv: null,
      created_at: T,
    },
  ];

  const connected_portals: V1ConnectedPortalRow[] = [
    {
      id: 'portal-1',
      household_id: hhId,
      user_id: userId,
      portal_type: 'ehr_clinical',
      organization_name: 'MyChart Clinic',
      fhir_base_url: 'https://fhir.example.org/R4',
      client_id: 'client-123',
      access_token_encrypted: await encCol('connected_portals', 'access_token_encrypted', 'portal-1', 'secret-token'),
      refresh_token_encrypted: null,
      token_expires_at: null,
      last_sync_at: T,
      created_at: T,
    },
  ];

  const longitudinal_metrics: V1LongitudinalMetricRow[] = [];
  for (let i = 0; i < opts.metricCount; i++) {
    const id = `m_${String(i).padStart(5, '0')}`;
    longitudinal_metrics.push({
      id,
      household_id: hhId,
      user_id: userId,
      recorded_date: '2026-03-01',
      source: 'apple_health_vitals',
      category: 'vitals',
      payload_encrypted: await encCol(
        'longitudinal_metrics',
        'payload_encrypted',
        id,
        JSON.stringify({ metric_name: 'Heart Rate', metric_value: 60 + (i % 20), unit: 'bpm' }),
      ),
      encounter_id: null,
      created_at: T,
    });
  }

  const local_ai_insights: V1LocalAiInsightRow[] = [
    {
      id: 'ins-1',
      household_id: hhId,
      user_id: userId,
      generated_at: T,
      model_name: 'llama3.2:3b',
      time_window_days: 90,
      prompt_focus: 'Labs overview',
      insight_markdown_encrypted: await encCol('local_ai_insights', 'insight_markdown_encrypted', 'ins-1', 'All labs normal.'),
    },
  ];

  const inboxId = '44444444-4444-4444-8444-444444444444';
  const inboxPlain = utf8ToBytes('iPhone camera receipt payload');
  const encInbox = await hybridEncryptForInbox(inboxKp.publicKeyJwk, inboxId, inboxPlain, {
    originalFilename: 'cam_receipt.jpg',
    byteLength: inboxPlain.byteLength,
  });
  const inboxPath = `${hhId}/inbox/${inboxId}.enc`;
  blobs.set(inboxPath, encInbox.encryptedFileBytes);
  const pending_inbox: V1PendingInboxRow[] = [
    {
      id: inboxId,
      household_id: hhId,
      uploaded_by: userId,
      source: 'ios_shortcut',
      mime_type: 'image/jpeg',
      storage_path: inboxPath,
      payload_encrypted: null,
      wrapped_aes_key: encInbox.wrappedAesKeyBase64,
      encryption_iv: encInbox.ivBase64,
      metadata_encrypted: encInbox.metadataEncrypted,
      status: 'pending',
      created_at: T,
    },
  ];

  return {
    hhId,
    userId,
    v1Passphrase,
    v1RecoveryKey,
    household,
    household_members: [{ household_id: hhId, user_id: userId, role: 'owner', created_at: T }],
    user_security_profile,
    clinical_encounters,
    payment_transactions,
    payment_allocations,
    hsa_distributions,
    hsa_distribution_lines,
    encrypted_documents,
    insurance_plans,
    connected_portals,
    longitudinal_metrics,
    local_ai_insights,
    pending_inbox,
    blobs,
    eobPlain,
    prfPlain,
    sbcPlain,
    inboxPlain,
  };
}

describe('M2: Checkpoint-Bootstrapped v1 -> v2 Migrator', () => {
  it('parses decimal strings strictly without floating-point rounding', () => {
    expect(parseDollarsToCentsStrict('19.99')).toBe(1999);
    expect(parseDollarsToCentsStrict(19.99)).toBe(1999);
    expect(parseDollarsToCentsStrict('100.0500')).toBe(10005);
    expect(parseDollarsToCentsStrict('-45.5')).toBe(-4550);
    expect(parseDollarsToCentsStrict('-0.00')).toBe(0);
    expect(parseRateToBpsStrict('0.2000')).toBe(2000);
    expect(parseRateToBpsStrict('0.075')).toBe(750);

    expect(() => parseDollarsToCentsStrict('12.345')).toThrow(/NON_EXACT_DECIMAL_PRECISION/);
    expect(() => parseDollarsToCentsStrict('1e2')).toThrow(/INVALID_DECIMAL_FORMAT/);
    expect(() => parseDollarsToCentsStrict('abc')).toThrow(/INVALID_DECIMAL_FORMAT/);
    expect(() => parseDollarsToCentsStrict(Number.NaN)).toThrow(/INVALID_DECIMAL_FORMAT/);
    expect(() => parseRateToBpsStrict('1.5')).toThrow(/RATE_BPS_OUT_OF_RANGE/);
  });

  it('migrates full 13-table paginated live v1 Supabase (2,050 metrics) with diff=0, delta codes, X25519 inbox, and TS+Python recovery', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-m2-live-'));
    try {
      const fx = await buildSyntheticV1Fixture({ metricCount: 2050 });
      const client = makeMockSupabaseClient(
        {
          households: [fx.household as unknown as Record<string, unknown>],
          household_members: fx.household_members as unknown as Array<Record<string, unknown>>,
          user_security_profile: [fx.user_security_profile as unknown as Record<string, unknown>],
          clinical_encounters: fx.clinical_encounters as unknown as Array<Record<string, unknown>>,
          payment_transactions: fx.payment_transactions as unknown as Array<Record<string, unknown>>,
          payment_allocations: fx.payment_allocations as unknown as Array<Record<string, unknown>>,
          hsa_distributions: fx.hsa_distributions as unknown as Array<Record<string, unknown>>,
          hsa_distribution_lines: fx.hsa_distribution_lines as unknown as Array<Record<string, unknown>>,
          encrypted_documents: fx.encrypted_documents as unknown as Array<Record<string, unknown>>,
          insurance_plans: fx.insurance_plans as unknown as Array<Record<string, unknown>>,
          connected_portals: fx.connected_portals as unknown as Array<Record<string, unknown>>,
          longitudinal_metrics: fx.longitudinal_metrics as unknown as Array<Record<string, unknown>>,
          local_ai_insights: fx.local_ai_insights as unknown as Array<Record<string, unknown>>,
          pending_inbox: fx.pending_inbox as unknown as Array<Record<string, unknown>>,
          v_encounter_substantiation: [],
        },
        fx.blobs,
      );

      // Use pageSize: 50 to prove pagination across 41 pages!
      const snapshot = await loadV1FromLiveSupabase(client, {
        householdId: fx.hhId,
        userId: fx.userId,
        pageSize: 50,
        downloadBlob: async (p) => fx.blobs.get(p)!,
      });
      expect(snapshot.longitudinal_metrics).toHaveLength(2050);

      const storage = new NodeFsVaultStorageAdapter(path.join(tmpRoot, 'vault'));
      const trustStore = new NodeFsExternalTrustStore(path.join(tmpRoot, 'trust'));

      const result = await migrateV1ToV2Genesis({
        snapshot,
        v1Credential: { mode: 'passphrase', passphrase: fx.v1Passphrase },
        v2Passphrase: 'v2-new-passphrase',
        deviceId: 'win-m2-1',
        storage,
        trustStore,
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        argon2: FAST_ARGON2,
        createdAt: T,
      });

      // Tier 1 Parity Gate: diff === 0 everywhere
      expect(result.parityReport.passed).toBe(true);
      expect(result.parityReport.failedChecks).toEqual([]);
      expect(result.checkpointSeq).toBe(0);
      expect(result.createdPersons).toHaveLength(3); // self (Alex Doe + alex doe merged), spouse, dependent
      expect(result.createdHsaAccounts).toHaveLength(2); // Fidelity + HealthEquity

      // Tier 2 Delta Report: zero unexplained deltas & all rule upgrades classified
      expect(result.deltaReport.unexplainedExpenseDeltas).toEqual([]);
      expect(result.deltaReport.codeCounts.PROOF_AMOUNT_NULL_CAPS_AT_B).toBeGreaterThanOrEqual(1);
      expect(result.deltaReport.codeCounts.PRE_HSA_ESTABLISHMENT_DATE).toBeGreaterThanOrEqual(1);
      expect(result.deltaReport.codeCounts.AUTO_COPAY_GRADED_B_AUTO).toBeGreaterThanOrEqual(1);
      expect(result.deltaReport.codeCounts.OVERPAID_CREDIT_DUE_STATUS).toBeGreaterThanOrEqual(1);
      expect(result.deltaReport.codeCounts.PREMIUM_EXPENSE_KIND_NO_EOB_WAIT).toBeGreaterThanOrEqual(1);
      expect(result.deltaReport.codeCounts.STANDALONE_REFUNDED_PAYMENT_VOIDED).toBeGreaterThanOrEqual(1);
      expect(result.deltaReport.codeCounts.PENDING_PAYMENT_EXCLUDED_FROM_NET_PAID).toBeGreaterThanOrEqual(1);
      expect(result.deltaReport.codeCounts.DIRECT_HSA_CARD_PRE_ESTABLISHMENT_OR_INELIGIBLE).toBeGreaterThanOrEqual(1);
      expect(result.deltaReport.codeCounts.UNLINKED_DISTRIBUTION_BALANCE).toBe(1);
      expect(result.deltaReport.v2HouseholdSummary.totalUnlinkedDistributionCents).toBe(50000);

      // Re-open VaultEngine, check genesis manifest, doc upgrades, and stripped OAuth tokens
      const engine = await VaultEngine.open({
        storage,
        trustStore,
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        deviceId: 'win-m2-1',
        passphrase: 'v2-new-passphrase',
      });
      expect(engine.currentSeq).toBe(0);
      expect(engine.commandLog).toHaveLength(0);

      const sbcDoc = engine.db.queryOne(`SELECT doc_type FROM documents WHERE id = ?`, [fx.encrypted_documents[2].id]);
      expect(sbcDoc?.doc_type).toBe('sbc');
      const portalCols = engine.db.queryAll(`PRAGMA table_info(connected_portals)`).map((c) => String(c.name));
      expect(portalCols).not.toContain('access_token_encrypted');

      // Verify resealed Kind=4 X25519 pending_inbox item decrypts cleanly with v2 desktop_secrets.enc
      expect(result.resealedPendingInboxItems).toHaveLength(1);
      const secrets = await openDesktopSecrets({
        kEnc: engine.subkeys.kEnc,
        householdId: engine.householdId,
        envelope: engine.desktopSecretsEnvelope,
      });
      const openedInbox = await openHlv2MailSlot({
        inboxPrivateKeyPkcs8: base64ToBytes(secrets.inboxPrivKeyPkcs8B64),
        inboxPublicKeyRaw: base64ToBytes(secrets.inboxPubKeyX25519B64),
        envelope: result.resealedPendingInboxItems[0].envelope,
        expectedHouseholdId: engine.householdId,
        expectedInboxId: fx.pending_inbox[0].id,
      });
      expect(openedInbox.plaintext).toEqual(fx.inboxPlain);

      // Append a seq=1 command after genesis migration and verify TS + Python recovery!
      await recordPayment(engine, {
        paymentId: 'p_post_mig',
        expenseId: 'e5',
        payee: 'Carrier',
        paymentDate: '2026-06-02',
        amountCents: 40000,
        createdAt: T,
      });
      const exported = await engine.exportFilesSnapshot();
      const restored = await restoreVaultOffline({ files: exported, recoveryKey: result.recoveryKey });
      expect(restored.manifest.checkpointSeq).toBe(0);
      expect(restored.replayedCommands).toHaveLength(1);
      expect(restored.blobs).toHaveLength(3);
      engine.close();

      const py = findPython();
      if (py) {
        const zipPath = path.join(tmpRoot, 'migrated.hlvault2.zip');
        fs.writeFileSync(zipPath, await exportVaultFilesToZip(exported));
        const outDir = path.join(tmpRoot, 'py-out');
        execFileSync(
          py,
          [path.resolve(process.cwd(), 'tools/recover_vault.py'), zipPath, '--out', outDir, '--recovery-key', result.recoveryKey],
          { encoding: 'utf8' },
        );
        const pyDb = new DatabaseSync(path.join(outDir, 'recovered_ledger.sqlite'));
        const cnt = pyDb.prepare('SELECT COUNT(*) AS c FROM longitudinal_metrics').get() as { c: number };
        pyDb.close();
        expect(cnt.c).toBe(2050);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('migrates legacy 9-table .hlvault.zip with BOTH Recovery Key and Passphrase', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-m2-zip-'));
    try {
      const fx = await buildSyntheticV1Fixture({ metricCount: 0 });
      const legacyDocs = fx.encrypted_documents.slice(0, 2);
      const dump = {
        household: fx.household,
        household_members: fx.household_members,
        user_security_profile: fx.user_security_profile,
        clinical_encounters: fx.clinical_encounters,
        payment_transactions: fx.payment_transactions,
        payment_allocations: fx.payment_allocations,
        hsa_distributions: fx.hsa_distributions,
        hsa_distribution_lines: fx.hsa_distribution_lines,
        encrypted_documents: legacyDocs,
      };
      const dbJson = JSON.stringify(dump, null, 2);
      const zip = new JSZip();
      const blobsSha256: Record<string, string> = {};
      for (const doc of legacyDocs) {
        const bytes = fx.blobs.get(doc.storage_path)!;
        blobsSha256[doc.id] = await sha256Hex(bytes);
        zip.file(`blobs/${doc.id}.enc`, bytes);
      }
      zip.file('database.json', dbJson);
      zip.file(
        'manifest.json',
        JSON.stringify({
          schemaVersion: 1,
          exportedAt: T,
          householdId: fx.hhId,
          recordCounts: { clinical_encounters: dump.clinical_encounters.length },
          hashes: { databaseJsonSha256: await sha256Hex(utf8ToBytes(dbJson)), blobsSha256 },
        }),
      );
      const archiveBytes = await zip.generateAsync({ type: 'uint8array' });
      const snapshot = await loadV1FromBackupZip(archiveBytes);
      expect(snapshot.omittedTables).toEqual([
        'insurance_plans',
        'connected_portals',
        'longitudinal_metrics',
        'local_ai_insights',
        'pending_inbox',
      ]);

      for (const mode of ['recovery', 'passphrase'] as const) {
        const storage = new NodeFsVaultStorageAdapter(path.join(tmpRoot, `vault-${mode}`));
        const trustStore = new NodeFsExternalTrustStore(path.join(tmpRoot, `trust-${mode}`));
        const res = await migrateV1ToV2Genesis({
          snapshot,
          v1Credential:
            mode === 'recovery'
              ? { mode: 'recovery', recoveryKey: fx.v1RecoveryKey }
              : { mode: 'passphrase', passphrase: fx.v1Passphrase },
          v2Passphrase: `v2-${mode}`,
          deviceId: 'win-zip-1',
          storage,
          trustStore,
          sqliteFactory: (b) => new NodeSqliteDriver(b),
          argon2: FAST_ARGON2,
          createdAt: T,
        });
        expect(res.parityReport.passed).toBe(true);
        expect(res.deltaReport.unexplainedExpenseDeltas).toEqual([]);
        expect(res.deltaReport.householdNotices).toContain('LEGACY_ZIP_OMITTED_PHASE3_4_TABLES');
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it('rejects tampered v1 database.json SHA-256 and tampered document file_hmac', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-m2-tamper-'));
    try {
      const fx = await buildSyntheticV1Fixture({ metricCount: 0 });

      // 1. Tampered database.json hash
      const badZip = new JSZip();
      badZip.file('database.json', '{"tampered":true}');
      badZip.file(
        'manifest.json',
        JSON.stringify({
          schemaVersion: 1,
          exportedAt: T,
          householdId: fx.hhId,
          recordCounts: {},
          hashes: { databaseJsonSha256: '0'.repeat(64), blobsSha256: {} },
        }),
      );
      await expect(loadV1FromBackupZip(await badZip.generateAsync({ type: 'uint8array' }))).rejects.toThrow(
        /V1_BACKUP_DB_SHA256_MISMATCH/,
      );

      // 2. Tampered file_hmac on encrypted_documents row
      const snapshot = await loadV1FromBackupZip(
        await (async () => {
          const z = new JSZip();
          const docs = fx.encrypted_documents.map((d, i) =>
            i === 0 ? { ...d, file_hmac: 'f'.repeat(64) } : d,
          );
          const dbJson = JSON.stringify({
            household: fx.household,
            household_members: fx.household_members,
            user_security_profile: fx.user_security_profile,
            clinical_encounters: fx.clinical_encounters,
            payment_transactions: fx.payment_transactions,
            payment_allocations: fx.payment_allocations,
            hsa_distributions: fx.hsa_distributions,
            hsa_distribution_lines: fx.hsa_distribution_lines,
            encrypted_documents: docs,
          });
          const blobsSha256: Record<string, string> = {};
          for (const d of docs) {
            const bytes = fx.blobs.get(d.storage_path)!;
            blobsSha256[d.id] = await sha256Hex(bytes);
            z.file(`blobs/${d.id}.enc`, bytes);
          }
          z.file('database.json', dbJson);
          z.file(
            'manifest.json',
            JSON.stringify({
              schemaVersion: 1,
              exportedAt: T,
              householdId: fx.hhId,
              recordCounts: {},
              hashes: { databaseJsonSha256: await sha256Hex(utf8ToBytes(dbJson)), blobsSha256 },
            }),
          );
          return z.generateAsync({ type: 'uint8array' });
        })(),
      );

      await expect(
        migrateV1ToV2Genesis({
          snapshot,
          v1Credential: { mode: 'passphrase', passphrase: fx.v1Passphrase },
          v2Passphrase: 'pw',
          deviceId: 'win-tamper',
          storage: new NodeFsVaultStorageAdapter(path.join(tmpRoot, 'v')),
          trustStore: new NodeFsExternalTrustStore(path.join(tmpRoot, 't')),
          sqliteFactory: (b) => new NodeSqliteDriver(b),
          argon2: FAST_ARGON2,
          createdAt: T,
        }),
      ).rejects.toThrow(/V1_FILE_HMAC_MISMATCH/);

      expect(bytesToUtf8(utf8ToBytes('ok'))).toBe('ok');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it('runs migrate_v1_to_v2 CLI end-to-end with --verify-recovery and --print-report', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-m2-cli-'));
    try {
      const fx = await buildSyntheticV1Fixture({ metricCount: 0 });
      const legacyDocs = fx.encrypted_documents.slice(0, 2);
      const dump = {
        household: fx.household,
        household_members: fx.household_members,
        user_security_profile: fx.user_security_profile,
        clinical_encounters: fx.clinical_encounters,
        payment_transactions: fx.payment_transactions,
        payment_allocations: fx.payment_allocations,
        hsa_distributions: fx.hsa_distributions,
        hsa_distribution_lines: fx.hsa_distribution_lines,
        encrypted_documents: legacyDocs,
      };
      const dbJson = JSON.stringify(dump, null, 2);
      const zip = new JSZip();
      const blobsSha256: Record<string, string> = {};
      for (const doc of legacyDocs) {
        const bytes = fx.blobs.get(doc.storage_path)!;
        blobsSha256[doc.id] = await sha256Hex(bytes);
        zip.file(`blobs/${doc.id}.enc`, bytes);
      }
      zip.file('database.json', dbJson);
      zip.file(
        'manifest.json',
        JSON.stringify({
          schemaVersion: 1,
          exportedAt: T,
          householdId: fx.hhId,
          recordCounts: { clinical_encounters: dump.clinical_encounters.length },
          hashes: { databaseJsonSha256: await sha256Hex(utf8ToBytes(dbJson)), blobsSha256 },
        }),
      );
      const v1ZipPath = path.join(tmpRoot, 'synthetic_v1.hlvault.zip');
      fs.writeFileSync(v1ZipPath, await zip.generateAsync({ type: 'uint8array' }));

      const outVault = path.join(tmpRoot, 'vault');
      const outTrust = path.join(tmpRoot, 'trust');
      const outZip = path.join(tmpRoot, 'migrated.hlvault2.zip');
      const outReport = path.join(tmpRoot, 'report.md');

      const stdout = execFileSync(
        process.execPath,
        [
          path.resolve(process.cwd(), 'tools/migrate_v1_to_v2.mjs'),
          '--zip',
          v1ZipPath,
          '--out-vault',
          outVault,
          '--out-trust',
          outTrust,
          '--out-zip',
          outZip,
          '--out-report',
          outReport,
          '--verify-recovery',
          '--print-report',
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            HL_V1_PASSPHRASE: fx.v1Passphrase,
            HL_V2_PASSPHRASE: 'cli-test-v2-passphrase',
          },
        },
      );

      expect(stdout).toContain('Tier 1 Parity:       PASS (diff=0)');
      expect(stdout).toContain('Tier 1 Raw Accounting Parity:** **PASS (diff = 0)**');
      expect(stdout).toContain('TS Offline Restore (Passphrase + 64-Hex Recovery Key): PASS');
      expect(stdout).toContain('Per-Expense Rule-Upgrade Deltas (PHI-Free)');
      expect(stdout).not.toContain('Alex Doe');
      expect(stdout).not.toContain('Valley Clinic');
      expect(stdout).not.toContain(fx.v1Passphrase);
      if (findPython()) {
        expect(stdout).toContain('Python Break-Glass Recovery (tools/recover_vault.py): PASS');
      }
      expect(fs.existsSync(outReport)).toBe(true);
      expect(fs.existsSync(outZip)).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
