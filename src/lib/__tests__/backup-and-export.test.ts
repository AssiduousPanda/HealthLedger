import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  buildEncryptedVaultArchive,
  verifyEncryptedVaultBackup,
} from '@/lib/backup/hlvault';
import {
  aadForBlob,
  aadForColumn,
  aadForDekWrap,
  encryptBytes,
  encryptString,
  generateRandomDekBytes,
  importAesGcmKey,
  wrapDek,
} from '@/lib/crypto/aes';
import { utf8ToBytes } from '@/lib/crypto/encoding';
import {
  DEFAULT_KDF_PARAMS,
  derivePassphraseKek,
  deriveRecoveryKek,
  generateRecoveryKey,
  generateSaltBase64,
} from '@/lib/crypto/kdf';
import { escapeCsvCell, exportIrsAuditBundle } from '@/lib/export/irsAudit';
import type { BackupDatabaseDump, ClinicalEncounter, EncryptedDocument } from '@/types/database';

describe('Ciphertext Backup Archive & Verify Drill', () => {
  it('builds a zero-decrypt .hlvault.zip and passes verification with passphrase or recovery key', async () => {
    const rawDek = generateRandomDekBytes();
    const dek = await importAesGcmKey(rawDek, false);
    const userId = '11111111-1111-1111-1111-111111111111';
    const householdId = '22222222-2222-2222-2222-222222222222';
    const encId = '33333333-3333-3333-3333-333333333333';
    const docId = '44444444-4444-4444-4444-444444444444';

    const passphrase = 'correct-horse-battery-staple-vault-test';
    const salt = generateSaltBase64(16);
    const passKek = await derivePassphraseKek(passphrase, salt, DEFAULT_KDF_PARAMS);
    const wrappedPass = await wrapDek(passKek, rawDek, aadForDekWrap('passphrase', userId));

    const recoveryKey = generateRecoveryKey();
    const recKek = await deriveRecoveryKek(recoveryKey);
    const wrappedRec = await wrapDek(recKek, rawDek, aadForDekWrap('recovery', userId));

    const { encryptedBytes, ivBase64 } = await encryptBytes(
      dek,
      utf8ToBytes('RECEIPT-PDF-CONTENT'),
      aadForBlob(docId),
    );

    const dump: BackupDatabaseDump = {
      household: {
        id: householdId,
        name: 'Test Household',
        inbox_public_key_jwk: { kty: 'RSA' },
        inbox_private_key_encrypted: await encryptString(
          dek,
          'priv-key',
          aadForColumn('households', 'inbox_private_key_encrypted', householdId),
        ),
        hsa_establishment_date: '2024-01-01',
        last_backup_at: null,
        created_at: '2026-01-01T00:00:00Z',
      },
      household_members: [
        {
          household_id: householdId,
          user_id: userId,
          role: 'owner',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      user_security_profile: {
        user_id: userId,
        default_household_id: householdId,
        kdf_algorithm: DEFAULT_KDF_PARAMS.algorithm,
        kdf_salt: salt,
        kdf_memory_kib: DEFAULT_KDF_PARAMS.memoryKiB,
        kdf_iterations: DEFAULT_KDF_PARAMS.iterations,
        kdf_parallelism: DEFAULT_KDF_PARAMS.parallelism,
        wrapped_dek_passphrase: wrappedPass,
        wrapped_dek_recovery: wrappedRec,
        inbox_api_token_hash: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      clinical_encounters: [
        {
          id: encId,
          household_id: householdId,
          plan_year: 2026,
          service_date: '2026-02-01',
          patient_name_encrypted: await encryptString(
            dek,
            'Jane Doe',
            aadForColumn('clinical_encounters', 'patient_name_encrypted', encId),
          ),
          relationship: 'self',
          provider_encrypted: await encryptString(
            dek,
            'Evergreen Health',
            aadForColumn('clinical_encounters', 'provider_encrypted', encId),
          ),
          provider_address_encrypted: null,
          category: 'doctor_clinic',
          is_preventive: false,
          cpt_codes_encrypted: null,
          diagnosis_codes_encrypted: null,
          service_description_encrypted: await encryptString(
            dek,
            'Annual checkup',
            aadForColumn('clinical_encounters', 'service_description_encrypted', encId),
          ),
          visit_summary_encrypted: null,
          claim_id: null,
          fhir_encounter_id: null,
          payer_eob_fhir_id: null,
          clinical_portal_id: null,
          payer_portal_id: null,
          billed_amount: 200,
          allowed_amount: 150,
          insurance_paid: 120,
          deductible_applied: 30,
          coinsurance_applied: 0,
          copay_applied: 0,
          patient_responsibility: 30,
          hsa_eligible: true,
          reimbursed_elsewhere: 0,
          other_reimbursement_source: null,
          taken_as_itemized_deduction: false,
          lmn_required: 'no',
          manual_status_override: null,
          is_historical_backfill: false,
          include_in_plan_simulator: true,
          dedup_hash: null,
          created_at: '2026-02-01T00:00:00Z',
        },
      ],
      payment_transactions: [],
      payment_allocations: [],
      hsa_distributions: [],
      hsa_distribution_lines: [],
      encrypted_documents: [
        {
          id: docId,
          household_id: householdId,
          payment_id: null,
          encounter_id: encId,
          doc_type: 'itemized_receipt',
          standardized_filename: '2026-02-01_itemized_receipt_44444444.pdf',
          original_filename_encrypted: await encryptString(
            dek,
            'receipt.pdf',
            aadForColumn('encrypted_documents', 'original_filename_encrypted', docId),
          ),
          file_hmac: 'abc',
          storage_path: `${householdId}/${docId}.enc`,
          encryption_iv: ivBase64,
          created_at: '2026-02-01T00:00:00Z',
        },
      ],
    };

    const archive = await buildEncryptedVaultArchive(
      dump,
      { [docId]: encryptedBytes },
      new Date('2026-06-01T12:00:00Z'),
    );
    expect(archive.filename).toBe('HealthLedger_Backup_2026-06-01.hlvault.zip');

    const bytes = await archive.blob.arrayBuffer();
    const passCheck = await verifyEncryptedVaultBackup(bytes, {
      mode: 'passphrase',
      passphrase,
    });
    expect(passCheck.valid).toBe(true);
    expect(passCheck.hashesVerified).toBe(true);
    expect(passCheck.dekUnwrapped).toBe(true);
    expect(passCheck.sampledRowsDecrypted).toBe(1);
    expect(passCheck.sampledBlobsDecrypted).toBe(1);

    const recCheck = await verifyEncryptedVaultBackup(bytes, {
      mode: 'recovery',
      recoveryKey,
    });
    expect(recCheck.valid).toBe(true);

    const badPass = await verifyEncryptedVaultBackup(bytes, {
      mode: 'passphrase',
      passphrase: 'not-the-right-passphrase',
    });
    expect(badPass.valid).toBe(false);
    expect(badPass.dekUnwrapped).toBe(false);
  });
});

describe('IRS Audit Bundle & CSV Formula Escaping', () => {
  it('escapes formula injection prefixes and packages audit CSVs + decrypted proof files', async () => {
    expect(escapeCsvCell('=CMD()')).toBe("'=CMD()");
    expect(escapeCsvCell('+123')).toBe("'+123");
    expect(escapeCsvCell('Normal, Text')).toBe('"Normal, Text"');

    const enc: ClinicalEncounter = {
      id: 'enc-1',
      household_id: 'hh-1',
      plan_year: 2026,
      service_date: '2026-04-10',
      patient_name: 'Jane Doe',
      relationship: 'self',
      provider: '=EvilProvider',
      provider_address: '',
      category: 'doctor_clinic',
      is_preventive: false,
      cpt_codes: '99213',
      diagnosis_codes: '',
      service_description: 'Office visit',
      visit_summary: '',
      claim_id: 'CLM-1',
      billed_amount: 150,
      allowed_amount: 120,
      insurance_paid: 90,
      deductible_applied: 30,
      coinsurance_applied: 0,
      copay_applied: 0,
      patient_responsibility: 30,
      hsa_eligible: true,
      reimbursed_elsewhere: 0,
      other_reimbursement_source: null,
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
      manual_status_override: null,
      is_historical_backfill: false,
      include_in_plan_simulator: true,
      created_at: '2026-04-10T00:00:00Z',
      substantiation: {
        encounter_id: 'enc-1',
        household_id: 'hh-1',
        plan_year: 2026,
        service_date: '2026-04-10',
        patient_responsibility: 30,
        hsa_eligible: true,
        taken_as_itemized_deduction: false,
        net_paid: 30,
        paid_with_hsa_amount: 0,
        hsa_reimbursed_amount: 30,
        hsa_reimbursable_remaining: 0,
        has_itemized_receipt: true,
        has_eob: true,
        has_payment_proof: true,
        has_lmn: false,
        substantiation_grade: 'A',
        derived_encounter_status: 'paid_in_full',
      },
    };

    const doc: EncryptedDocument = {
      id: 'doc-1',
      household_id: 'hh-1',
      payment_id: null,
      encounter_id: 'enc-1',
      doc_type: 'itemized_receipt',
      standardized_filename: '2026-04-10_itemized_receipt_doc-1.pdf',
      original_filename: 'receipt.pdf',
      file_hmac: 'hmac',
      storage_path: 'hh-1/doc-1.enc',
      encryption_iv: 'iv',
      created_at: '2026-04-10T00:00:00Z',
    };

    const bundle = await exportIrsAuditBundle({
      label: '2026',
      taxYear: 2026,
      encounters: [enc],
      payments: [],
      allocations: [],
      distributions: [],
      distributionLines: [],
      documents: [doc],
      fetchDecryptedDocumentBytes: async () => utf8ToBytes('DECRYPTED-PDF'),
    });

    expect(bundle.filename).toBe('HealthLedger_IRS_Audit_2026.zip');
    expect(bundle.encounterCount).toBe(1);
    expect(bundle.documentCount).toBe(1);

    const loaded = await JSZip.loadAsync(await bundle.blob.arrayBuffer());
    const csv = await loaded.file('audit_ledger.csv')?.async('string');
    expect(csv).toContain("'=EvilProvider");
    const docEntry = await loaded
      .file('documents/2026-04-10_itemized_receipt_doc-1.pdf')
      ?.async('string');
    expect(docEntry).toBe('DECRYPTED-PDF');
  });
});
