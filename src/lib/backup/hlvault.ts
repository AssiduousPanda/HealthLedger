import JSZip from 'jszip';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  aadForBlob,
  aadForColumn,
  aadForDekWrap,
  decryptBytes,
  decryptString,
  importAesGcmKey,
  unwrapDekRaw,
  wrapDek,
} from '@/lib/crypto/aes';
import { sha256Hex, utf8ToBytes } from '@/lib/crypto/encoding';
import {
  DEFAULT_KDF_PARAMS,
  derivePassphraseKek,
  deriveRecoveryKek,
  generateSaltBase64,
} from '@/lib/crypto/kdf';
import type {
  BackupDatabaseDump,
  BackupManifest,
  ClinicalEncounterRow,
  EncryptedDocumentRow,
  HouseholdMemberRow,
  HouseholdRow,
  HsaDistributionLineRow,
  HsaDistributionRow,
  PaymentAllocationRow,
  PaymentTransactionRow,
  UserSecurityProfileRow,
} from '@/types/database';

export interface BuiltBackupArchive {
  blob: Blob;
  filename: string;
  manifest: BackupManifest;
}

export async function buildEncryptedVaultArchive(
  dump: BackupDatabaseDump,
  blobsByDocumentId: Record<string, Uint8Array>,
  now: Date = new Date(),
): Promise<BuiltBackupArchive> {
  const zip = new JSZip();
  const databaseJson = JSON.stringify(dump, null, 2);
  const databaseJsonSha256 = await sha256Hex(utf8ToBytes(databaseJson));

  const blobsSha256: Record<string, string> = {};
  const blobsFolder = zip.folder('blobs');

  for (const [documentId, encryptedBytes] of Object.entries(blobsByDocumentId)) {
    const hash = await sha256Hex(encryptedBytes);
    blobsSha256[documentId] = hash;
    blobsFolder?.file(`${documentId}.enc`, encryptedBytes);
  }

  const manifest: BackupManifest = {
    schemaVersion: 1,
    app: 'HealthLedger Vault',
    exportedAt: now.toISOString(),
    householdId: dump.household.id,
    recordCounts: {
      clinical_encounters: dump.clinical_encounters.length,
      payment_transactions: dump.payment_transactions.length,
      payment_allocations: dump.payment_allocations.length,
      hsa_distributions: dump.hsa_distributions.length,
      hsa_distribution_lines: dump.hsa_distribution_lines.length,
      encrypted_documents: dump.encrypted_documents.length,
      blobs: Object.keys(blobsByDocumentId).length,
    },
    hashes: {
      databaseJsonSha256,
      blobsSha256,
    },
  };

  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('database.json', databaseJson);

  const dateStamp = now.toISOString().slice(0, 10);
  const filename = `HealthLedger_Backup_${dateStamp}.hlvault.zip`;
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });

  return { blob, filename, manifest };
}

export async function exportEncryptedVaultBackup(
  supabase: SupabaseClient,
  householdId: string,
  userId: string,
): Promise<BuiltBackupArchive> {
  const [
    hhRes,
    membersRes,
    secRes,
    encRes,
    payRes,
    allocRes,
    distRes,
    distLinesRes,
    docsRes,
  ] = await Promise.all([
    supabase.from('households').select('*').eq('id', householdId).single(),
    supabase.from('household_members').select('*').eq('household_id', householdId),
    supabase.from('user_security_profile').select('*').eq('user_id', userId).single(),
    supabase.from('clinical_encounters').select('*').eq('household_id', householdId),
    supabase.from('payment_transactions').select('*').eq('household_id', householdId),
    supabase.from('payment_allocations').select('*').eq('household_id', householdId),
    supabase.from('hsa_distributions').select('*').eq('household_id', householdId),
    supabase.from('hsa_distribution_lines').select('*').eq('household_id', householdId),
    supabase.from('encrypted_documents').select('*').eq('household_id', householdId),
  ]);

  if (hhRes.error || !hhRes.data) throw new Error(hhRes.error?.message ?? 'Household not found');
  if (secRes.error || !secRes.data) throw new Error(secRes.error?.message ?? 'Security profile not found');
  if (membersRes.error) throw new Error(membersRes.error.message);
  if (encRes.error) throw new Error(encRes.error.message);
  if (payRes.error) throw new Error(payRes.error.message);
  if (allocRes.error) throw new Error(allocRes.error.message);
  if (distRes.error) throw new Error(distRes.error.message);
  if (distLinesRes.error) throw new Error(distLinesRes.error.message);
  if (docsRes.error) throw new Error(docsRes.error.message);

  const documents = (docsRes.data ?? []) as EncryptedDocumentRow[];
  const blobsByDocumentId: Record<string, Uint8Array> = {};

  for (const doc of documents) {
    const { data: signed, error: signErr } = await supabase.storage
      .from('phi-vault')
      .createSignedUrl(doc.storage_path, 120);
    if (signErr || !signed) {
      throw new Error(signErr?.message ?? `Failed to sign backup blob ${doc.id}`);
    }
    const resp = await fetch(signed.signedUrl);
    if (!resp.ok) {
      throw new Error(`Failed to fetch encrypted blob ${doc.id} (${resp.status})`);
    }
    blobsByDocumentId[doc.id] = new Uint8Array(await resp.arrayBuffer());
  }

  const dump: BackupDatabaseDump = {
    household: hhRes.data as HouseholdRow,
    household_members: (membersRes.data ?? []) as HouseholdMemberRow[],
    user_security_profile: secRes.data as UserSecurityProfileRow,
    clinical_encounters: (encRes.data ?? []) as ClinicalEncounterRow[],
    payment_transactions: (payRes.data ?? []) as PaymentTransactionRow[],
    payment_allocations: (allocRes.data ?? []) as PaymentAllocationRow[],
    hsa_distributions: (distRes.data ?? []) as HsaDistributionRow[],
    hsa_distribution_lines: (distLinesRes.data ?? []) as HsaDistributionLineRow[],
    encrypted_documents: documents,
  };

  const archive = await buildEncryptedVaultArchive(dump, blobsByDocumentId);

  const { error: updateErr } = await supabase
    .from('households')
    .update({ last_backup_at: archive.manifest.exportedAt })
    .eq('id', householdId);

  if (updateErr) {
    throw new Error(`Backup exported, but failed to update last_backup_at: ${updateErr.message}`);
  }

  return archive;
}

export interface BackupVerificationResult {
  valid: boolean;
  manifest: BackupManifest;
  hashesVerified: boolean;
  dekUnwrapped: boolean;
  sampledRowsDecrypted: number;
  sampledBlobsDecrypted: number;
  errors: string[];
}

function sampleUpTo<T>(items: ReadonlyArray<T>, maxCount: number): T[] {
  if (items.length <= maxCount) {
    return [...items];
  }
  const copy = [...items];
  const out: T[] = [];
  for (let i = 0; i < maxCount; i++) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    const idx = buf[0] % copy.length;
    out.push(copy[idx]);
    copy.splice(idx, 1);
  }
  return out;
}

export async function verifyEncryptedVaultBackup(
  archiveBytes: ArrayBuffer | Uint8Array,
  credential: { mode: 'passphrase'; passphrase: string } | { mode: 'recovery'; recoveryKey: string },
): Promise<BackupVerificationResult> {
  const zip = await JSZip.loadAsync(archiveBytes);
  const manifestFile = zip.file('manifest.json');
  const dbFile = zip.file('database.json');

  if (!manifestFile || !dbFile) {
    throw new Error('Archive is missing manifest.json or database.json');
  }

  const manifest = JSON.parse(await manifestFile.async('string')) as BackupManifest;
  if (manifest.schemaVersion !== 1) {
    throw new Error(`Unsupported backup schemaVersion: ${String(manifest.schemaVersion)}`);
  }
  const databaseJsonText = await dbFile.async('string');
  const dump = JSON.parse(databaseJsonText) as BackupDatabaseDump;
  const errors: string[] = [];

  // 1. Verify SHA-256 hashes of database.json and every .enc blob
  let hashesVerified = true;
  const actualDbSha = await sha256Hex(utf8ToBytes(databaseJsonText));
  if (actualDbSha !== manifest.hashes.databaseJsonSha256) {
    hashesVerified = false;
    errors.push('database.json SHA-256 hash mismatch');
  }

  for (const doc of dump.encrypted_documents) {
    if (!manifest.hashes.blobsSha256[doc.id]) {
      hashesVerified = false;
      errors.push(`Document ${doc.id} is missing from manifest.hashes.blobsSha256`);
    }
  }

  const blobCache = new Map<string, Uint8Array>();
  for (const [docId, expectedHash] of Object.entries(manifest.hashes.blobsSha256)) {
    const entry = zip.file(`blobs/${docId}.enc`);
    if (!entry) {
      hashesVerified = false;
      errors.push(`Missing encrypted blob blobs/${docId}.enc`);
      continue;
    }
    const bytes = new Uint8Array(await entry.async('uint8array'));
    blobCache.set(docId, bytes);
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== expectedHash) {
      hashesVerified = false;
      errors.push(`SHA-256 mismatch on blobs/${docId}.enc`);
    }
  }

  // 2. Unwrap DEK using supplied credential
  let dek: CryptoKey | null = null;
  const profile = dump.user_security_profile;
  try {
    let rawDek: Uint8Array<ArrayBuffer>;
    if (credential.mode === 'passphrase') {
      const kek = await derivePassphraseKek(credential.passphrase, profile.kdf_salt, {
        algorithm: profile.kdf_algorithm,
        memoryKiB: profile.kdf_memory_kib,
        iterations: profile.kdf_iterations,
        parallelism: profile.kdf_parallelism,
      });
      rawDek = await unwrapDekRaw(
        kek,
        profile.wrapped_dek_passphrase,
        aadForDekWrap('passphrase', profile.user_id),
      );
    } else {
      if (!profile.wrapped_dek_recovery) {
        throw new Error('Backup does not contain a recovery-wrapped DEK');
      }
      const kek = await deriveRecoveryKek(credential.recoveryKey);
      rawDek = await unwrapDekRaw(
        kek,
        profile.wrapped_dek_recovery,
        aadForDekWrap('recovery', profile.user_id),
      );
    }
    try {
      dek = await importAesGcmKey(rawDek, false);
    } finally {
      rawDek.fill(0);
    }
  } catch (err) {
    errors.push(
      `Failed to unwrap Household DEK: ${err instanceof Error ? err.message : 'Invalid credential'}`,
    );
  }

  // 3. Random sample decryption across DB rows and .enc blobs
  let sampledRowsDecrypted = 0;
  let sampledBlobsDecrypted = 0;

  if (dek) {
    const sampledEncounters = sampleUpTo(dump.clinical_encounters, 6);
    for (const row of sampledEncounters) {
      try {
        await decryptString(
          dek,
          row.provider_encrypted,
          aadForColumn('clinical_encounters', 'provider_encrypted', row.id),
        );
        await decryptString(
          dek,
          row.service_description_encrypted,
          aadForColumn('clinical_encounters', 'service_description_encrypted', row.id),
        );
        sampledRowsDecrypted++;
      } catch {
        errors.push(`Encounter row ${row.id} failed AAD decryption`);
      }
    }

    const sampledPayments = sampleUpTo(dump.payment_transactions, 4);
    for (const pay of sampledPayments) {
      try {
        await decryptString(
          dek,
          pay.payee_encrypted,
          aadForColumn('payment_transactions', 'payee_encrypted', pay.id),
        );
        sampledRowsDecrypted++;
      } catch {
        errors.push(`Payment row ${pay.id} failed AAD decryption`);
      }
    }

    const sampledDocIds = sampleUpTo(Object.keys(manifest.hashes.blobsSha256), 5);
    for (const docId of sampledDocIds) {
      const bytes = blobCache.get(docId);
      if (!bytes) continue;
      try {
        await decryptBytes(dek, bytes, aadForBlob(docId));
        sampledBlobsDecrypted++;
      } catch {
        errors.push(`Blob ${docId}.enc failed AAD decryption`);
      }
    }
  }

  return {
    valid: hashesVerified && dek !== null && errors.length === 0,
    manifest,
    hashesVerified,
    dekUnwrapped: dek !== null,
    sampledRowsDecrypted,
    sampledBlobsDecrypted,
    errors,
  };
}

export interface RestoreBackupResult {
  restoredEncounters: number;
  restoredPayments: number;
  restoredAllocations: number;
  restoredDistributions: number;
  restoredDocuments: number;
}

export type BackupCredential =
  | { mode: 'passphrase'; passphrase: string }
  | { mode: 'recovery'; recoveryKey: string };

export async function restoreEncryptedVaultBackup(
  supabase: SupabaseClient,
  archiveBytes: ArrayBuffer | Uint8Array,
  currentUserId: string,
  credential?: BackupCredential,
): Promise<RestoreBackupResult> {
  const zip = await JSZip.loadAsync(archiveBytes);
  const manifestFile = zip.file('manifest.json');
  const dbFile = zip.file('database.json');

  if (!manifestFile || !dbFile) {
    throw new Error('Archive is missing manifest.json or database.json');
  }

  const manifest = JSON.parse(await manifestFile.async('string')) as BackupManifest;
  if (manifest.schemaVersion !== 1) {
    throw new Error(`Unsupported backup schemaVersion: ${String(manifest.schemaVersion)}`);
  }

  const databaseJsonText = await dbFile.async('string');
  const actualDbSha = await sha256Hex(utf8ToBytes(databaseJsonText));
  if (actualDbSha !== manifest.hashes.databaseJsonSha256) {
    throw new Error('Backup integrity check failed: database.json SHA-256 mismatch');
  }

  const dump = JSON.parse(databaseJsonText) as BackupDatabaseDump;
  const householdId = dump.household.id;

  // Validate storage paths and manifest completeness before modifying Supabase state
  for (const doc of dump.encrypted_documents) {
    const expectedPath = `${householdId}/${doc.id}.enc`;
    if (doc.storage_path !== expectedPath) {
      throw new Error(`Invalid storage_path in backup for document ${doc.id}`);
    }
    if (!manifest.hashes.blobsSha256[doc.id]) {
      throw new Error(`Document ${doc.id} is missing from manifest.hashes.blobsSha256`);
    }
  }

  let targetSalt = dump.user_security_profile.kdf_salt;
  let targetMemory = dump.user_security_profile.kdf_memory_kib;
  let targetIterations = dump.user_security_profile.kdf_iterations;
  let targetParallelism = dump.user_security_profile.kdf_parallelism;
  let targetWrappedPassphrase = dump.user_security_profile.wrapped_dek_passphrase;
  let targetWrappedRecovery = dump.user_security_profile.wrapped_dek_recovery;

  if (currentUserId !== dump.user_security_profile.user_id) {
    if (!credential) {
      throw new Error(
        'Backup was created under a different Supabase user ID. Enter your Master Passphrase or Recovery Key above so the DEK can be re-wrapped for the active user.',
      );
    }
    const backupProfile = dump.user_security_profile;
    let rawDek: Uint8Array<ArrayBuffer>;
    if (credential.mode === 'passphrase') {
      const oldKek = await derivePassphraseKek(credential.passphrase, backupProfile.kdf_salt, {
        algorithm: backupProfile.kdf_algorithm,
        memoryKiB: backupProfile.kdf_memory_kib,
        iterations: backupProfile.kdf_iterations,
        parallelism: backupProfile.kdf_parallelism,
      });
      rawDek = await unwrapDekRaw(
        oldKek,
        backupProfile.wrapped_dek_passphrase,
        aadForDekWrap('passphrase', backupProfile.user_id),
      );
      try {
        targetSalt = generateSaltBase64(16);
        targetMemory = DEFAULT_KDF_PARAMS.memoryKiB;
        targetIterations = DEFAULT_KDF_PARAMS.iterations;
        targetParallelism = DEFAULT_KDF_PARAMS.parallelism;
        const newPassKek = await derivePassphraseKek(
          credential.passphrase,
          targetSalt,
          DEFAULT_KDF_PARAMS,
        );
        targetWrappedPassphrase = await wrapDek(
          newPassKek,
          rawDek,
          aadForDekWrap('passphrase', currentUserId),
        );
        targetWrappedRecovery = null;
      } finally {
        rawDek.fill(0);
      }
    } else {
      if (!backupProfile.wrapped_dek_recovery) {
        throw new Error('Backup does not contain a recovery-wrapped DEK');
      }
      const recKek = await deriveRecoveryKek(credential.recoveryKey);
      rawDek = await unwrapDekRaw(
        recKek,
        backupProfile.wrapped_dek_recovery,
        aadForDekWrap('recovery', backupProfile.user_id),
      );
      try {
        targetWrappedRecovery = await wrapDek(
          recKek,
          rawDek,
          aadForDekWrap('recovery', currentUserId),
        );
      } finally {
        rawDek.fill(0);
      }
    }
  }

  // Ensure household & security profile exist or are initialized via RPC if restoring into a blank project
  const { data: existingHh, error: existingHhErr } = await supabase
    .from('households')
    .select('id')
    .eq('id', householdId)
    .maybeSingle();

  if (existingHhErr) {
    throw new Error(`Failed to check existing household: ${existingHhErr.message}`);
  }

  if (!existingHh) {
    const { error: rpcErr } = await supabase.rpc('create_household_with_profile', {
      p_household_id: householdId,
      p_household_name: dump.household.name,
      p_inbox_public_key_jwk: dump.household.inbox_public_key_jwk,
      p_inbox_private_key_encrypted: dump.household.inbox_private_key_encrypted,
      p_hsa_establishment_date: dump.household.hsa_establishment_date,
      p_kdf_salt: targetSalt,
      p_kdf_memory_kib: targetMemory,
      p_kdf_iterations: targetIterations,
      p_kdf_parallelism: targetParallelism,
      p_wrapped_dek_passphrase: targetWrappedPassphrase,
      p_wrapped_dek_recovery: targetWrappedRecovery,
    });
    if (rpcErr) {
      throw new Error(`Failed to initialize household during restore: ${rpcErr.message}`);
    }
  } else {
    const { error: hhUpdateErr } = await supabase
      .from('households')
      .update({
        name: dump.household.name,
        hsa_establishment_date: dump.household.hsa_establishment_date,
        last_backup_at: dump.household.last_backup_at,
      })
      .eq('id', householdId);
    if (hhUpdateErr) {
      throw new Error(`Failed to update household metadata: ${hhUpdateErr.message}`);
    }

    const { error: secUpdateErr } = await supabase
      .from('user_security_profile')
      .update({
        kdf_salt: targetSalt,
        kdf_memory_kib: targetMemory,
        kdf_iterations: targetIterations,
        kdf_parallelism: targetParallelism,
        wrapped_dek_passphrase: targetWrappedPassphrase,
        wrapped_dek_recovery: targetWrappedRecovery,
      })
      .eq('user_id', currentUserId);
    if (secUpdateErr) {
      throw new Error(`Failed to update security profile: ${secUpdateErr.message}`);
    }
  }

  // Upload encrypted blobs first (or upsert)
  for (const doc of dump.encrypted_documents) {
    const entry = zip.file(`blobs/${doc.id}.enc`);
    if (!entry) {
      throw new Error(`Missing blob blobs/${doc.id}.enc in backup archive`);
    }
    const bytes = new Uint8Array(await entry.async('uint8array'));
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== manifest.hashes.blobsSha256[doc.id]) {
      throw new Error(`Blob hash mismatch for ${doc.id}`);
    }
    const { error: uploadErr } = await supabase.storage
      .from('phi-vault')
      .upload(doc.storage_path, new Blob([bytes], { type: 'application/octet-stream' }), {
        upsert: true,
        contentType: 'application/octet-stream',
      });
    if (uploadErr) {
      throw new Error(`Failed to upload restored blob ${doc.id}: ${uploadErr.message}`);
    }
  }

  // Replay relational tables in FK dependency order
  if (dump.clinical_encounters.length > 0) {
    const { error } = await supabase
      .from('clinical_encounters')
      .upsert(dump.clinical_encounters, { onConflict: 'id' });
    if (error) throw new Error(`Restore encounters failed: ${error.message}`);
  }

  if (dump.payment_transactions.length > 0) {
    const { error } = await supabase
      .from('payment_transactions')
      .upsert(dump.payment_transactions, { onConflict: 'id' });
    if (error) throw new Error(`Restore payments failed: ${error.message}`);
  }

  if (dump.payment_allocations.length > 0) {
    const { error } = await supabase
      .from('payment_allocations')
      .upsert(dump.payment_allocations, { onConflict: 'id' });
    if (error) throw new Error(`Restore allocations failed: ${error.message}`);
  }

  if (dump.hsa_distributions.length > 0) {
    const { error } = await supabase
      .from('hsa_distributions')
      .upsert(dump.hsa_distributions, { onConflict: 'id' });
    if (error) throw new Error(`Restore distributions failed: ${error.message}`);
  }

  if (dump.hsa_distribution_lines.length > 0) {
    const { error } = await supabase
      .from('hsa_distribution_lines')
      .upsert(dump.hsa_distribution_lines, { onConflict: 'id' });
    if (error) throw new Error(`Restore distribution lines failed: ${error.message}`);
  }

  if (dump.encrypted_documents.length > 0) {
    const { error } = await supabase
      .from('encrypted_documents')
      .upsert(dump.encrypted_documents, { onConflict: 'id' });
    if (error) throw new Error(`Restore documents failed: ${error.message}`);
  }

  return {
    restoredEncounters: dump.clinical_encounters.length,
    restoredPayments: dump.payment_transactions.length,
    restoredAllocations: dump.payment_allocations.length,
    restoredDistributions: dump.hsa_distributions.length,
    restoredDocuments: dump.encrypted_documents.length,
  };
}
