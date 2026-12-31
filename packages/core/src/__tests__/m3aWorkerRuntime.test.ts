import { MessageChannel, type MessagePort as NodeMessagePort } from 'node:worker_threads';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  attachHostStorageBridge,
  attachVaultWorkerRuntime,
  bytesToBase64,
  MemoryExternalTrustStore,
  MemoryVaultStorageAdapter,
  type MessageEndpoint,
  sha256Hex,
  utf8ToBytes,
  type VaultWorkerRequest,
  type VaultWorkerResponse,
} from '../index';
import { createWasmSqliteDriverFactory } from '../wasm';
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
import { derivePassphraseKek } from '../../../../src/lib/crypto/kdf';
import { generateInboxKeypair } from '../../../../src/lib/crypto/rsa';

const FAST_ARGON2 = { memoryKiB: 8192, iterations: 1, parallelism: 1 };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ReqPayload = DistributiveOmit<VaultWorkerRequest, 'id' | 'kind'>;

function wrapPort(port: NodeMessagePort): MessageEndpoint {
  return {
    postMessage: (msg) => port.postMessage(msg),
    addEventListener: (_type, listener) => port.on('message', (data: unknown) => listener({ data })),
    removeEventListener: () => {},
  };
}

function makeClient(endpoint: MessageEndpoint) {
  let seq = 1;
  return async <T extends VaultWorkerResponse>(
    payload: ReqPayload,
  ): Promise<Extract<T, { ok: true }>> => {
    const id = `t_${seq++}`;
    return new Promise((resolve, reject) => {
      const handler = (event: { data: unknown }) => {
        const msg = event.data as VaultWorkerResponse | null;
        if (!msg || typeof msg !== 'object' || msg.id !== id) return;
        if (msg.ok) resolve(msg as Extract<T, { ok: true }>);
        else reject(new Error(msg.error));
      };
      endpoint.addEventListener('message', handler);
      endpoint.postMessage({ kind: 'vault_req', id, ...payload });
    });
  };
}

async function buildTinyV1Zip(passphrase: string): Promise<Uint8Array> {
  const hhId = '11111111-1111-4111-8111-111111111111';
  const userId = '22222222-2222-4222-8222-222222222222';
  const docId = '33333333-3333-4333-8333-333333333333';
  const now = '2026-06-01T00:00:00.000Z';
  const kdfSalt = bytesToBase64(new Uint8Array(16).fill(3));
  const rawDek = generateRandomDekBytes();
  const dek = await importAesGcmKey(rawDek, false);
  const hmacKey = await deriveHmacKey(rawDek);
  const passKek = await derivePassphraseKek(passphrase, kdfSalt, {
    algorithm: 'argon2id',
    ...FAST_ARGON2,
  });
  const inboxKp = await generateInboxKeypair();
  const docPlain = utf8ToBytes('%PDF-1.7 tiny backup');
  const { encryptedBytes, ivBase64 } = await encryptBytes(dek, docPlain, aadForBlob(docId));
  const fileHmac = await computeFileHmac(hmacKey, docPlain);

  const dump = {
    household: {
      id: hhId,
      name: 'Tiny Household',
      inbox_public_key_jwk: inboxKp.publicKeyJwk,
      inbox_private_key_encrypted: await encryptString(
        dek,
        inboxKp.privateKeyPkcs8Base64,
        aadForColumn('households', 'inbox_private_key_encrypted', hhId),
      ),
      hsa_establishment_date: '2025-01-01',
      last_backup_at: now,
      created_at: now,
    },
    household_members: [{ household_id: hhId, user_id: userId, role: 'owner', created_at: now }],
    user_security_profile: {
      user_id: userId,
      default_household_id: hhId,
      kdf_algorithm: 'argon2id',
      kdf_salt: kdfSalt,
      kdf_memory_kib: FAST_ARGON2.memoryKiB,
      kdf_iterations: FAST_ARGON2.iterations,
      kdf_parallelism: FAST_ARGON2.parallelism,
      wrapped_dek_passphrase: await wrapDek(passKek, rawDek, aadForDekWrap('passphrase', userId)),
      wrapped_dek_recovery: null,
      inbox_api_token_hash: null,
      created_at: now,
      updated_at: now,
    },
    clinical_encounters: [
      {
        id: 'e1',
        household_id: hhId,
        plan_year: 2026,
        service_date: '2026-04-01',
        patient_name_encrypted: await encryptString(
          dek,
          'Jordan',
          aadForColumn('clinical_encounters', 'patient_name_encrypted', 'e1'),
        ),
        relationship: 'self',
        provider_encrypted: await encryptString(
          dek,
          'Clinic',
          aadForColumn('clinical_encounters', 'provider_encrypted', 'e1'),
        ),
        provider_address_encrypted: null,
        category: 'doctor_clinic',
        is_preventive: false,
        cpt_codes_encrypted: null,
        diagnosis_codes_encrypted: null,
        service_description_encrypted: await encryptString(
          dek,
          'Visit',
          aadForColumn('clinical_encounters', 'service_description_encrypted', 'e1'),
        ),
        visit_summary_encrypted: null,
        claim_id: null,
        fhir_encounter_id: null,
        payer_eob_fhir_id: null,
        clinical_portal_id: null,
        payer_portal_id: null,
        billed_amount: '100.00',
        allowed_amount: '80.00',
        insurance_paid: '30.00',
        deductible_applied: '50.00',
        coinsurance_applied: null,
        copay_applied: null,
        patient_responsibility: '50.00',
        hsa_eligible: true,
        reimbursed_elsewhere: '0.00',
        other_reimbursement_source: null,
        taken_as_itemized_deduction: false,
        lmn_required: 'no',
        manual_status_override: null,
        is_historical_backfill: false,
        include_in_plan_simulator: true,
        dedup_hash: null,
        created_at: now,
      },
    ],
    payment_transactions: [],
    payment_allocations: [],
    hsa_distributions: [],
    hsa_distribution_lines: [],
    encrypted_documents: [
      {
        id: docId,
        household_id: hhId,
        payment_id: null,
        encounter_id: 'e1',
        doc_type: 'eob',
        standardized_filename: 'eob.pdf',
        original_filename_encrypted: await encryptString(
          dek,
          'eob.pdf',
          aadForColumn('encrypted_documents', 'original_filename_encrypted', docId),
        ),
        file_hmac: fileHmac,
        storage_path: `${hhId}/${docId}.enc`,
        encryption_iv: ivBase64,
        created_at: now,
      },
    ],
  };

  const dbJson = JSON.stringify(dump);
  const zip = new JSZip();
  zip.file('database.json', dbJson);
  zip.file(`blobs/${docId}.enc`, encryptedBytes);
  zip.file(
    'manifest.json',
    JSON.stringify({
      schemaVersion: 1,
      exportedAt: now,
      householdId: hhId,
      recordCounts: { clinical_encounters: 1 },
      hashes: {
        databaseJsonSha256: await sha256Hex(utf8ToBytes(dbJson)),
        blobsSha256: { [docId]: await sha256Hex(encryptedBytes) },
      },
    }),
  );
  return zip.generateAsync({ type: 'uint8array' });
}

describe('M3a: VaultWorkerRuntime + StorageBridge over MessageChannel with WasmSqliteDriver', () => {
  it('supports full vault lifecycle, read-only SQL guard, PRF wrap/unlock, passphrase rotation, backup drill, and v1 migration', async () => {
    const channel = new MessageChannel();
    const hostEndpoint = wrapPort(channel.port1);
    const workerEndpoint = wrapPort(channel.port2);

    const storage = new MemoryVaultStorageAdapter();
    const trustStore = new MemoryExternalTrustStore();
    const detachHost = attachHostStorageBridge(hostEndpoint, () => ({ storage, trustStore }));
    const detachWorker = attachVaultWorkerRuntime({
      endpoint: workerEndpoint,
      getSqliteFactory: createWasmSqliteDriverFactory,
    });
    const call = makeClient(hostEndpoint);

    try {
      const created = await call<Extract<VaultWorkerResponse, { ok: true; op: 'create_vault' }>>({
        op: 'create_vault',
        deviceId: 'win-test-1',
        householdName: 'Test Home',
        primaryPersonName: 'Alice',
        passphrase: 'initial-password',
        argon2: FAST_ARGON2,
      });
      expect(created.householdId).toMatch(/^[0-9a-f-]{36}$/);

      const peek = await call<Extract<VaultWorkerResponse, { ok: true; op: 'peek_keyring' }>>({
        op: 'peek_keyring',
      });
      expect(peek.exists).toBe(true);
      expect(peek.householdId).toBe(created.householdId);

      // Read-only SQL guard allows SELECT and blocks mutating SQL
      const rows = await call<Extract<VaultWorkerResponse, { ok: true; op: 'query_sql' }>>({
        op: 'query_sql',
        sql: 'SELECT display_name FROM persons WHERE deleted_at IS NULL',
      });
      expect(rows.rows).toEqual([{ display_name: 'Alice' }]);

      await expect(
        call({ op: 'query_sql', sql: 'DELETE FROM persons' }),
      ).rejects.toThrow(/SQL_READONLY_VIOLATION/);
      await expect(
        call({ op: 'query_sql', sql: 'SELECT 1; DROP TABLE persons' }),
      ).rejects.toThrow(/SQL_READONLY_VIOLATION/);

      // Enroll PRF inside Worker without ever exposing HMK
      const prfOutput = new Uint8Array(32).fill(9);
      const enrolled = await call<Extract<VaultWorkerResponse, { ok: true; op: 'enroll_prf' }>>({
        op: 'enroll_prf',
        rpId: 'tauri.localhost',
        credentialIdB64Url: 'cred-abc',
        prfOutput,
      });

      await call({ op: 'lock' });
      const lockedStatus = await call<Extract<VaultWorkerResponse, { ok: true; op: 'status' }>>({
        op: 'status',
      });
      expect(lockedStatus.unlocked).toBe(false);

      // Unlock with PRF wrap
      const reopened = await call<Extract<VaultWorkerResponse, { ok: true; op: 'open_vault' }>>({
        op: 'open_vault',
        deviceId: 'win-test-1',
        mode: 'prf',
        prfRecord: enrolled.prfRecord,
        rpId: 'tauri.localhost',
        prfOutput,
      });
      expect(reopened.householdId).toBe(created.householdId);

      // Write encrypted watch-folder document blob & read back
      const sampleDoc = utf8ToBytes('%PDF-1.7 watch drop');
      const written = await call<
        Extract<VaultWorkerResponse, { ok: true; op: 'write_blob_and_commit' }>
      >({
        op: 'write_blob_and_commit',
        bytes: sampleDoc,
        docType: 'other',
        filename: 'drop.pdf',
        mimeType: 'application/pdf',
      });
      const docs = await call<Extract<VaultWorkerResponse, { ok: true; op: 'query_sql' }>>({
        op: 'query_sql',
        sql: 'SELECT blob_id FROM documents WHERE id = ?',
        params: [written.documentId],
      });
      const readBack = await call<Extract<VaultWorkerResponse, { ok: true; op: 'read_blob' }>>({
        op: 'read_blob',
        blobId: String(docs.rows[0].blob_id),
      });
      expect(readBack.bytes).toEqual(sampleDoc);

      // Rotate passphrase & verify export + offline verification drill
      const rotated = await call<
        Extract<VaultWorkerResponse, { ok: true; op: 'rotate_passphrase' }>
      >({
        op: 'rotate_passphrase',
        newPassphrase: 'rotated-password-99',
        argon2: FAST_ARGON2,
      });
      expect(rotated.keyringVersion).toBe(2);

      const backup = await call<
        Extract<VaultWorkerResponse, { ok: true; op: 'export_backup_zip' }>
      >({ op: 'export_backup_zip' });
      const verifiedByPass = await call<
        Extract<VaultWorkerResponse, { ok: true; op: 'verify_backup_zip' }>
      >({
        op: 'verify_backup_zip',
        zipBytes: backup.zipBytes,
        credential: { mode: 'passphrase', passphrase: 'rotated-password-99' },
      });
      expect(verifiedByPass.summary.valid).toBe(true);
      expect(verifiedByPass.summary.documentCount).toBe(1);

      const verifiedByRec = await call<
        Extract<VaultWorkerResponse, { ok: true; op: 'verify_backup_zip' }>
      >({
        op: 'verify_backup_zip',
        zipBytes: backup.zipBytes,
        credential: { mode: 'recovery', recoveryKey: created.recoveryKey },
      });
      expect(verifiedByRec.summary.valid).toBe(true);

      // Also verify in-Worker v1 .hlvault.zip migration into fresh VaultDirectory
      const migChannel = new MessageChannel();
      const migHost = wrapPort(migChannel.port1);
      const migWorker = wrapPort(migChannel.port2);
      const migStorage = new MemoryVaultStorageAdapter();
      const migTrust = new MemoryExternalTrustStore();
      const detachMigHost = attachHostStorageBridge(migHost, () => ({
        storage: migStorage,
        trustStore: migTrust,
      }));
      const detachMigWorker = attachVaultWorkerRuntime({
        endpoint: migWorker,
        getSqliteFactory: createWasmSqliteDriverFactory,
      });
      const migCall = makeClient(migHost);
      try {
        const v1Zip = await buildTinyV1Zip('tiny-v1-pass');
        const mig = await migCall<Extract<VaultWorkerResponse, { ok: true; op: 'migrate_v1_zip' }>>({
          op: 'migrate_v1_zip',
          deviceId: 'win-mig-1',
          zipBytes: v1Zip,
          v1Credential: { mode: 'passphrase', passphrase: 'tiny-v1-pass' },
          v2Passphrase: 'tiny-v2-password',
          argon2: FAST_ARGON2,
        });
        expect(mig.result.parityReport.passed).toBe(true);
        expect(mig.seq).toBe(0);
      } finally {
        detachMigWorker();
        detachMigHost();
        migChannel.port1.close();
        migChannel.port2.close();
      }
    } finally {
      detachWorker();
      detachHost();
      channel.port1.close();
      channel.port2.close();
    }
  }, 20_000);
});
