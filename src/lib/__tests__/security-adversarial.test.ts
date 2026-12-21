import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  buildEncryptedVaultArchive,
  restoreEncryptedVaultBackup,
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
import { sha256Hex, utf8ToBytes } from '@/lib/crypto/encoding';
import {
  DEFAULT_KDF_PARAMS,
  derivePassphraseKek,
  generateSaltBase64,
} from '@/lib/crypto/kdf';
import { escapeCsvCell } from '@/lib/export/irsAudit';
import { buildStandardizedFilename } from '@/lib/vault/records';
import type { BackupDatabaseDump, BackupManifest } from '@/types/database';

async function makeFixtureBackup() {
  const rawDek = generateRandomDekBytes();
  const dek = await importAesGcmKey(rawDek, false);
  const userId = '11111111-1111-1111-1111-111111111111';
  const householdId = '22222222-2222-2222-2222-222222222222';
  const enc1 = '33333333-3333-3333-3333-333333333333';
  const enc2 = '44444444-4444-4444-4444-444444444444';
  const docId = '55555555-5555-5555-5555-555555555555';

  const passphrase = 'adversarial-test-vault-passphrase-1';
  const salt = generateSaltBase64(16);
  const passKek = await derivePassphraseKek(passphrase, salt, DEFAULT_KDF_PARAMS);
  const wrappedPass = await wrapDek(passKek, rawDek, aadForDekWrap('passphrase', userId));

  const { encryptedBytes, ivBase64 } = await encryptBytes(
    dek,
    utf8ToBytes('EOB-BYTES'),
    aadForBlob(docId),
  );

  const dump: BackupDatabaseDump = {
    household: {
      id: householdId,
      name: 'Adversarial Test',
      inbox_public_key_jwk: { kty: 'RSA' },
      inbox_private_key_encrypted: await encryptString(
        dek,
        'priv',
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
      wrapped_dek_recovery: null,
      inbox_api_token_hash: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
    clinical_encounters: [
      {
        id: enc1,
        household_id: householdId,
        plan_year: 2026,
        service_date: '2026-02-01',
        patient_name_encrypted: await encryptString(
          dek,
          'Alice',
          aadForColumn('clinical_encounters', 'patient_name_encrypted', enc1),
        ),
        relationship: 'self',
        provider_encrypted: await encryptString(
          dek,
          'Clinic A',
          aadForColumn('clinical_encounters', 'provider_encrypted', enc1),
        ),
        provider_address_encrypted: null,
        category: 'doctor_clinic',
        is_preventive: false,
        cpt_codes_encrypted: null,
        diagnosis_codes_encrypted: null,
        service_description_encrypted: await encryptString(
          dek,
          'Visit A',
          aadForColumn('clinical_encounters', 'service_description_encrypted', enc1),
        ),
        visit_summary_encrypted: null,
        claim_id: null,
        fhir_encounter_id: null,
        payer_eob_fhir_id: null,
        clinical_portal_id: null,
        payer_portal_id: null,
        billed_amount: 100,
        allowed_amount: 80,
        insurance_paid: 60,
        deductible_applied: 20,
        coinsurance_applied: 0,
        copay_applied: 0,
        patient_responsibility: 20,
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
      {
        id: enc2,
        household_id: householdId,
        plan_year: 2026,
        service_date: '2026-02-02',
        patient_name_encrypted: await encryptString(
          dek,
          'Bob',
          aadForColumn('clinical_encounters', 'patient_name_encrypted', enc2),
        ),
        relationship: 'spouse',
        provider_encrypted: await encryptString(
          dek,
          'Clinic B',
          aadForColumn('clinical_encounters', 'provider_encrypted', enc2),
        ),
        provider_address_encrypted: null,
        category: 'specialist',
        is_preventive: false,
        cpt_codes_encrypted: null,
        diagnosis_codes_encrypted: null,
        service_description_encrypted: await encryptString(
          dek,
          'Visit B',
          aadForColumn('clinical_encounters', 'service_description_encrypted', enc2),
        ),
        visit_summary_encrypted: null,
        claim_id: null,
        fhir_encounter_id: null,
        payer_eob_fhir_id: null,
        clinical_portal_id: null,
        payer_portal_id: null,
        billed_amount: 200,
        allowed_amount: 150,
        insurance_paid: 100,
        deductible_applied: 50,
        coinsurance_applied: 0,
        copay_applied: 0,
        patient_responsibility: 50,
        hsa_eligible: true,
        reimbursed_elsewhere: 0,
        other_reimbursement_source: null,
        taken_as_itemized_deduction: false,
        lmn_required: 'no',
        manual_status_override: null,
        is_historical_backfill: false,
        include_in_plan_simulator: true,
        dedup_hash: null,
        created_at: '2026-02-02T00:00:00Z',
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
        encounter_id: enc1,
        doc_type: 'eob',
        standardized_filename: '2026-02-01_eob_55555555.pdf',
        original_filename_encrypted: await encryptString(
          dek,
          'eob.pdf',
          aadForColumn('encrypted_documents', 'original_filename_encrypted', docId),
        ),
        file_hmac: 'hmac',
        storage_path: `${householdId}/${docId}.enc`,
        encryption_iv: ivBase64,
        created_at: '2026-02-01T00:00:00Z',
      },
    ],
  };

  const archive = await buildEncryptedVaultArchive(dump, { [docId]: encryptedBytes });
  return { archiveBytes: await archive.blob.arrayBuffer(), passphrase, docId, householdId };
}

describe('Adversarial Backup Integrity & AAD Tamper Detection', () => {
  it('detects tampered database.json and tampered encrypted blob bytes', async () => {
    const { archiveBytes, passphrase, docId } = await makeFixtureBackup();

    // Tamper database.json
    const zipDb = await JSZip.loadAsync(archiveBytes);
    const dbText = await zipDb.file('database.json')!.async('string');
    zipDb.file('database.json', dbText.replace('Adversarial Test', 'Tampered Name'));
    const tamperedDbZip = await zipDb.generateAsync({ type: 'arraybuffer' });

    const dbRes = await verifyEncryptedVaultBackup(tamperedDbZip, {
      mode: 'passphrase',
      passphrase,
    });
    expect(dbRes.valid).toBe(false);
    expect(dbRes.hashesVerified).toBe(false);

    // Flip 1 byte in encrypted blob
    const zipBlob = await JSZip.loadAsync(archiveBytes);
    const blobBytes = new Uint8Array(await zipBlob.file(`blobs/${docId}.enc`)!.async('uint8array'));
    blobBytes[blobBytes.length - 1] ^= 0xff;
    zipBlob.file(`blobs/${docId}.enc`, blobBytes);
    const tamperedBlobZip = await zipBlob.generateAsync({ type: 'arraybuffer' });

    const blobRes = await verifyEncryptedVaultBackup(tamperedBlobZip, {
      mode: 'passphrase',
      passphrase,
    });
    expect(blobRes.valid).toBe(false);
    expect(blobRes.hashesVerified).toBe(false);
    expect(blobRes.sampledBlobsDecrypted).toBe(0);
  });

  it('rejects backups where encrypted_documents omits a hash in manifest.hashes.blobsSha256', async () => {
    const { archiveBytes, passphrase, docId } = await makeFixtureBackup();
    const zip = await JSZip.loadAsync(archiveBytes);
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as BackupManifest;
    delete manifest.hashes.blobsSha256[docId];
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));

    const res = await verifyEncryptedVaultBackup(await zip.generateAsync({ type: 'arraybuffer' }), {
      mode: 'passphrase',
      passphrase,
    });
    expect(res.valid).toBe(false);
    expect(res.hashesVerified).toBe(false);
  });

  it('detects ciphertext row-swap attacks even when manifest hashes are recomputed', async () => {
    const { archiveBytes, passphrase } = await makeFixtureBackup();
    const zip = await JSZip.loadAsync(archiveBytes);
    const dump = JSON.parse(await zip.file('database.json')!.async('string')) as BackupDatabaseDump;
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as BackupManifest;

    // Attacker swaps provider_encrypted between encounter 0 and encounter 1 and updates manifest hash
    const tmp = dump.clinical_encounters[0].provider_encrypted;
    dump.clinical_encounters[0].provider_encrypted =
      dump.clinical_encounters[1].provider_encrypted;
    dump.clinical_encounters[1].provider_encrypted = tmp;

    const newDbText = JSON.stringify(dump, null, 2);
    manifest.hashes.databaseJsonSha256 = await sha256Hex(utf8ToBytes(newDbText));
    zip.file('database.json', newDbText);
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));

    const res = await verifyEncryptedVaultBackup(await zip.generateAsync({ type: 'arraybuffer' }), {
      mode: 'passphrase',
      passphrase,
    });
    expect(res.hashesVerified).toBe(true);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('failed AAD decryption'))).toBe(true);
  });

  it('rejects restore with path-traversal storage_path or missing credential for cross-user restore', async () => {
    const { archiveBytes } = await makeFixtureBackup();
    const fakeSupabase = {} as Parameters<typeof restoreEncryptedVaultBackup>[0];

    await expect(
      restoreEncryptedVaultBackup(
        fakeSupabase,
        archiveBytes,
        '99999999-9999-9999-9999-999999999999',
      ),
    ).rejects.toThrow(/different Supabase user ID/i);

    const zip = await JSZip.loadAsync(archiveBytes);
    const dump = JSON.parse(await zip.file('database.json')!.async('string')) as BackupDatabaseDump;
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as BackupManifest;
    dump.encrypted_documents[0].storage_path = '../../evil/path.enc';
    const newDbText = JSON.stringify(dump, null, 2);
    manifest.hashes.databaseJsonSha256 = await sha256Hex(utf8ToBytes(newDbText));
    zip.file('database.json', newDbText);
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));

    await expect(
      restoreEncryptedVaultBackup(
        fakeSupabase,
        await zip.generateAsync({ type: 'arraybuffer' }),
        '11111111-1111-1111-1111-111111111111',
      ),
    ).rejects.toThrow(/Invalid storage_path/i);
  });
});

describe('Filename Sanitization & CSV Injection Escaping', () => {
  it('strips dangerous extensions and path traversal from standardized filenames', () => {
    const f1 = buildStandardizedFilename('other', '../../etc', '../../evil.svg', 'abcdef12-3456');
    const f2 = buildStandardizedFilename('eob', '2026-05-01', '<script>.html', 'abcdef12-3456');
    expect(f1).not.toContain('..');
    expect(f1).not.toContain('/');
    expect(f1.endsWith('.bin')).toBe(true);
    expect(f2).toBe('2026-05-01_eob_abcdef12.bin');
  });

  it('escapes all spreadsheet formula prefixes', () => {
    expect(escapeCsvCell('=1+1')).toBe("'=1+1");
    expect(escapeCsvCell('+cmd')).toBe("'+cmd");
    expect(escapeCsvCell('-cmd')).toBe("'-cmd");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('\t=1')).toBe("'\t=1");
    expect(escapeCsvCell('\r=1')).toBe('"\'\r=1"');
  });
});
