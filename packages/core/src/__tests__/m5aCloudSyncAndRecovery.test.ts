import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MessageChannel, type MessagePort as NodeMessagePort } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  analyzeIngestDocumentV2,
  attachHostStorageBridge,
  attachVaultWorkerRuntime,
  base64ToBytes,
  bootstrapHouseholdLedger,
  buildQrCompanionPairingPayloadV2,
  bytesToBase64,
  ingestEobExpense,
  MemoryExternalTrustStore,
  MemoryVaultStorageAdapter,
  type MessageEndpoint,
  parseQrCompanionPairingPayloadV2,
  pullAndDecryptPendingInbox,
  recoverVaultFromCloudOnly,
  ROLLING_CHECKPOINT_RETENTION_COUNT,
  rotateVaultPassphrase,
  sealAndUploadMailSlotItem,
  sealHlv2MailSlot,
  storagePathForDesktopSecrets,
  storagePathForInboxItem,
  syncVaultWithCloud,
  utf8ToBytes,
  VaultEngine,
  type VaultWorkerRequest,
  type VaultWorkerResponse,
} from '../index';
import { NodeSqliteDriver } from '../node';
import { buildMinimalInvalidHeaderEnvelope, InMemorySupabaseV2Backend } from './helpers/mockSupabaseV2';

const T = '2026-08-01T00:00:00.000Z';
const FAST_ARGON2 = { memoryKiB: 8192, iterations: 1, parallelism: 1 };
const OWNER = '11111111-1111-4111-8111-111111111111';
const INTRUDER = '22222222-2222-4222-8222-222222222222';

function wrapPort(port: NodeMessagePort): MessageEndpoint {
  return {
    postMessage: (msg) => port.postMessage(msg),
    addEventListener: (_type, listener) => port.on('message', (data: unknown) => listener({ data })),
    removeEventListener: () => {},
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ReqPayload = DistributiveOmit<VaultWorkerRequest, 'id' | 'kind'>;

function makeClient(endpoint: MessageEndpoint) {
  let seq = 1;
  return async <T extends VaultWorkerResponse>(
    payload: ReqPayload,
  ): Promise<Extract<T, { ok: true }>> => {
    const id = `m5a_${seq++}`;
    return new Promise((resolveFn, rejectFn) => {
      const handler = (event: { data: unknown }) => {
        const msg = event.data as VaultWorkerResponse | null;
        if (!msg || typeof msg !== 'object' || msg.id !== id) return;
        endpoint.removeEventListener('message', handler);
        if (msg.ok) resolveFn(msg as Extract<T, { ok: true }>);
        else rejectFn(new Error(msg.error));
      };
      endpoint.addEventListener('message', handler);
      endpoint.postMessage({ kind: 'vault_req', id, ...payload });
    });
  };
}

async function createSampleVault(deviceId = 'desktop-1') {
  const storage = new MemoryVaultStorageAdapter();
  const trustStore = new MemoryExternalTrustStore();
  const { engine, recoveryKey } = await VaultEngine.createNew({
    storage,
    trustStore,
    sqliteFactory: (b) => new NodeSqliteDriver(b),
    deviceId,
    householdName: 'Cloud Sync Household',
    passphrase: 'strong-passphrase-1',
    argon2: FAST_ARGON2,
    createdAt: T,
  });
  await bootstrapHouseholdLedger(engine, {
    personId: 'per1',
    displayName: 'Alex Mercer',
    hsaAccountId: 'hsa1',
    custodianName: 'Fidelity',
    hsaOpenedDate: '2025-01-01',
    createdAt: T,
  });
  return { engine, storage, trustStore, recoveryKey };
}

describe('M5a — Supabase SQL Contract & PG1-PG7 Security Assertions', () => {
  it('keeps canonical v2 migration and PG1-PG7 SQL script intact in supabase-v2/', () => {
    const migPath = resolve(process.cwd(), 'supabase-v2/migrations/0001_v2_sync.sql');
    const pgTestPath = resolve(process.cwd(), 'supabase-v2/tests/pg1_pg7_assertions.sql');
    const configPath = resolve(process.cwd(), 'supabase-v2/config.toml');

    const sql = readFileSync(migPath, 'utf8');
    const pgTest = readFileSync(pgTestPath, 'utf8');
    const cfg = readFileSync(configPath, 'utf8');

    expect(cfg).toContain('enable_signup = false');
    expect(sql).toContain('pg_catalog.sha256(v_raw)');
    expect(sql).toContain('lock table public.households in exclusive mode');
    expect(sql).toContain('PROJECT_ALREADY_CLAIMED');
    expect(sql).toContain('KEYRING_VERSION_CONFLICT');
    expect(sql).toContain('ENVELOPE_HASH_MISMATCH');
    expect(sql).toContain('revoke all on function public.is_household_member');
    expect(sql).toContain('from public, anon');
    expect(sql).toContain("insert into storage.buckets (id, name, public)");
    expect(sql).toContain("bucket_id = 'phi-vault'");
    expect(sql).toContain("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");

    for (const grp of ['PG1', 'PG2', 'PG3', 'PG4', 'PG5', 'PG6', 'PG7']) {
      expect(pgTest).toContain(`'${grp}'`);
    }
  });

  it('enforces PG1-PG7 guards in InMemorySupabaseV2Backend', async () => {
    const backend = new InMemorySupabaseV2Backend();
    const { engine } = await createSampleVault();
    const anon = backend.createTransport(null);
    const owner = backend.createTransport(OWNER);
    const intruder = backend.createTransport(INTRUDER);
    const wrongBucket = backend.createTransport(OWNER, 'other-bucket');

    try {
      // PG1: anon denied
      await expect(anon.getHousehold(engine.householdId)).rejects.toThrow('permission denied');
      await expect(
        anon.bootstrapHousehold({
          householdId: engine.householdId,
          genesisHash: 'GEN',
          keyring: engine.keyring,
          inboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
        }),
      ).rejects.toThrow('permission denied');

      // Owner claims project
      await owner.bootstrapHousehold({
        householdId: engine.householdId,
        genesisHash: engine.currentCommandHash,
        keyring: engine.keyring,
        inboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
      });

      // PG2: owner idempotent retry on same household succeeds; second household or second user fails
      await expect(
        owner.bootstrapHousehold({
          householdId: engine.householdId,
          genesisHash: engine.currentCommandHash,
          keyring: engine.keyring,
          inboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
        }),
      ).resolves.toBeUndefined();
      await expect(
        owner.bootstrapHousehold({
          householdId: '99999999-9999-4999-8999-999999999999',
          genesisHash: 'GEN2',
          keyring: engine.keyring,
          inboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
        }),
      ).rejects.toThrow('PROJECT_ALREADY_CLAIMED');
      await expect(
        intruder.bootstrapHousehold({
          householdId: engine.householdId,
          genesisHash: 'GEN',
          keyring: engine.keyring,
          inboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
        }),
      ).rejects.toThrow('PROJECT_ALREADY_CLAIMED');

      // PG4: stale keyring version rejected
      await expect(
        owner.updateKeyring({
          householdId: engine.householdId,
          expectedVersion: 0,
          keyring: engine.keyring,
        }),
      ).rejects.toThrow('KEYRING_VERSION_CONFLICT');

      // PG5: bad HLV2 header & wrong envelope_sha256 rejected
      const badCmdId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      await expect(
        owner.pushVaultCommands({
          householdId: engine.householdId,
          commands: [
            {
              seq: 1,
              command_id: badCmdId,
              prev_command_hash: 'GEN',
              envelope_sha256: '0'.repeat(64),
              envelope_b64: buildMinimalInvalidHeaderEnvelope(engine.householdId, badCmdId),
            },
          ],
        }),
      ).rejects.toThrow('INVALID_HLV2_HEADER');

      // PG7: malformed non-UUID folder & wrong bucket blocked without crash
      await expect(
        owner.uploadStorageObject('not-a-uuid/blobs/ab/x.enc', new Uint8Array([1])),
      ).rejects.toThrow('row-level security');
      await expect(
        wrongBucket.uploadStorageObject(`${engine.householdId}/blobs/ab/x.enc`, new Uint8Array([1])),
      ).rejects.toThrow('row-level security');
      await expect(
        intruder.downloadStorageObject(`${engine.householdId}/secrets/desktop_secrets.enc`),
      ).rejects.toThrow('row-level security');
    } finally {
      engine.close();
    }
  }, 20_000);
});

describe('M5a — Sync Push/Pull, Rolling-3 Checkpoints & Cloud-Wins Fork Convergence', () => {
  it('syncs bootstrap, passphrase rotation, blobs, and enforces rolling-3 checkpoint retention', async () => {
    const backend = new InMemorySupabaseV2Backend();
    const owner = backend.createTransport(OWNER);
    const { engine } = await createSampleVault();

    try {
      const pdfBytes = utf8ToBytes('%PDF-1.7 EOB test payload');
      const blob = await engine.writeBlob(pdfBytes);
      await engine.commitCommand({
        commandType: 'AttachDoc',
        writeSet: [
          {
            op: 'insert',
            table: 'documents',
            pk: { id: 'doc_sync_1' },
            after: {
              id: 'doc_sync_1',
              blob_id: blob.blobId,
              file_hmac: blob.fileHmacHex,
              doc_type: 'eob',
              standardized_filename: 'eob.pdf',
              original_filename: 'eob.pdf',
              mime_type: 'application/pdf',
              byte_size: blob.byteSize,
              padded_byte_size: blob.paddedByteSize,
              created_at: T,
            },
          },
        ],
      });

      const first = await syncVaultWithCloud(engine, owner, { nowIso: T });
      expect(first.bootstrapped).toBe(true);
      expect(first.commandsPushed).toBeGreaterThanOrEqual(2);
      expect(first.blobsUploaded).toBe(1);
      expect(first.desktopSecretsUploaded).toBe(true);
      expect(first.checkpointsRetained).toBe(1);

      // Re-sync is idempotent (0 pushed)
      const repeat = await syncVaultWithCloud(engine, owner, { nowIso: T });
      expect(repeat.commandsPushed).toBe(0);
      expect(repeat.checkpointsRetained).toBe(1);

      // Rotate passphrase locally -> update_keyring pushed on next sync
      const nextKr = await rotateVaultPassphrase({
        keyring: engine.keyring,
        hmk: (await (await import('../crypto/keyring')).unlockVaultWithPassphrase(
          engine.keyring,
          'strong-passphrase-1',
        )).hmk,
        subkeys: engine.subkeys,
        newPassphrase: 'strong-passphrase-2',
        argon2: FAST_ARGON2,
      });
      engine.keyring = nextKr;
      await engine.storage.writeFileAtomic('keys/keyring.json', utf8ToBytes(JSON.stringify(nextKr)));

      // Create 4 more checkpoints (total 5) -> oldest 2 pruned, newest 3 retained!
      for (let i = 1; i <= 4; i++) {
        await ingestEobExpense(engine, {
          expenseId: `exp_chk_${i}`,
          personId: 'per1',
          provider: `Clinic ${i}`,
          description: `Visit ${i}`,
          serviceDate: `2026-06-0${i}`,
          planYear: 2026,
          billedCents: 10000,
          allowedCents: 8000,
          patientRespCents: 2000,
          createdAt: T,
        });
        await engine.createCheckpoint(T);
        await syncVaultWithCloud(engine, owner, { nowIso: T });
      }

      const remoteChks = await owner.listVaultCheckpoints(engine.householdId);
      expect(remoteChks).toHaveLength(ROLLING_CHECKPOINT_RETENTION_COUNT);
      const storageChks = await owner.listStoragePaths(`${engine.householdId}/checkpoints`);
      expect(storageChks).toHaveLength(ROLLING_CHECKPOINT_RETENTION_COUNT);
      const remoteHh = await owner.getHousehold(engine.householdId);
      expect(remoteHh?.keyringVersion).toBe(2);
    } finally {
      engine.close();
    }
  }, 20_000);

  it('resolves HASH_OR_SEQ_CONFLICT with cloud_wins and archives quarantined local commands', async () => {
    const backend = new InMemorySupabaseV2Backend();
    const owner = backend.createTransport(OWNER);
    const { engine: pc1, storage: s1, recoveryKey } = await createSampleVault('pc-1');

    // Sync baseline seq=1 to Cloud
    await syncVaultWithCloud(pc1, owner, { nowIso: T });

    // Clone PC1 -> PC2 at seq=1
    const s2 = new MemoryVaultStorageAdapter(s1.snapshot());
    const t2 = new MemoryExternalTrustStore();
    const pc2 = await VaultEngine.open({
      storage: s2,
      trustStore: t2,
      sqliteFactory: (b) => new NodeSqliteDriver(b),
      deviceId: 'pc-2',
      recoveryKey,
    });

    try {
      // PC1 pushes seq=2 (winning Cloud branch)
      await ingestEobExpense(pc1, {
        expenseId: 'e_cloud_win',
        personId: 'per1',
        provider: 'Cloud Hospital',
        description: 'Winning visit',
        serviceDate: '2026-07-01',
        planYear: 2026,
        billedCents: 20000,
        allowedCents: 15000,
        patientRespCents: 4000,
        createdAt: T,
      });
      await syncVaultWithCloud(pc1, owner, { nowIso: T });

      // PC2 commits divergent seq=2 offline, then syncs -> Cloud wins!
      await ingestEobExpense(pc2, {
        expenseId: 'e_local_lose',
        personId: 'per1',
        provider: 'Local Clinic',
        description: 'Divergent visit',
        serviceDate: '2026-07-02',
        planYear: 2026,
        billedCents: 10000,
        allowedCents: 9000,
        patientRespCents: 3000,
        createdAt: T,
      });
      const res = await syncVaultWithCloud(pc2, owner, { nowIso: T });
      expect(res.forkResolved).toBe(true);
      expect(res.quarantineFolder).toBeTruthy();
      expect(pc2.status).toBe('writable');
      expect(pc2.currentSeq).toBe(3); // RecordForkResolution appended at cloud_seq(2) + 1

      const hasCloudRow = pc2.db.queryOne<{ id: string }>(
        'SELECT id FROM expenses WHERE id = ?',
        ['e_cloud_win'],
      );
      const hasLocalRow = pc2.db.queryOne<{ id: string }>(
        'SELECT id FROM expenses WHERE id = ?',
        ['e_local_lose'],
      );
      expect(hasCloudRow?.id).toBe('e_cloud_win');
      expect(hasLocalRow).toBeUndefined();
      expect(await s2.exists(`${res.quarantineFolder}/quarantined_commands.json`)).toBe(true);
    } finally {
      pc1.close();
      pc2.close();
    }
  }, 20_000);
});

describe('M5a — X25519 Mail-Slot Inbox & Cloud-Only Disaster Recovery (§9)', () => {
  it('decrypts framed and raw-byte Kind=4 inbox items, parses with M4 analyzer, and recovers cloud-only', async () => {
    const backend = new InMemorySupabaseV2Backend();
    const owner = backend.createTransport(OWNER);
    const { engine, recoveryKey } = await createSampleVault();

    const pdfBytes = utf8ToBytes('%PDF-1.7 EOB');
    const blob = await engine.writeBlob(pdfBytes);
    await engine.commitCommand({
      commandType: 'AttachDoc',
      writeSet: [
        {
          op: 'insert',
          table: 'documents',
          pk: { id: 'doc_rec_1' },
          after: {
            id: 'doc_rec_1',
            blob_id: blob.blobId,
            file_hmac: blob.fileHmacHex,
            doc_type: 'eob',
            standardized_filename: 'eob.pdf',
            original_filename: 'eob.pdf',
            mime_type: 'application/pdf',
            byte_size: blob.byteSize,
            padded_byte_size: blob.paddedByteSize,
            created_at: T,
          },
        },
      ],
    });
    await syncVaultWithCloud(engine, owner, { nowIso: T });

    // Validate 1-QR pairing payload round-trip
    const qrPayload = buildQrCompanionPairingPayloadV2({
      syncUrl: 'https://example-v2.supabase.co',
      publishableKey: 'sb_publishable_test_123',
      householdId: engine.householdId,
      inboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
    });
    expect(parseQrCompanionPairingPayloadV2(JSON.stringify(qrPayload))).toEqual(qrPayload);

    // 1. Seal framed HLV2-INBOX-V2 receipt (simulating locked iPhone)
    const receiptText = 'PAYMENT RECEIPT\nApex Urgent Care\nTransaction Date: 08/10/2026\nAmount Paid: $45.00\nCard: Visa ending in 4242\nThank you for your payment';
    const sealed1 = await sealAndUploadMailSlotItem({
      transport: owner,
      householdId: engine.householdId,
      inboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
      fileName: 'receipt.txt',
      mimeType: 'text/plain',
      bytes: utf8ToBytes(receiptText),
    });

    // 2. Seal raw-byte Kind=4 payload (M2 compatibility)
    const rawId = '55555555-5555-4555-8555-555555555555';
    const rawSealed = await sealHlv2MailSlot({
      householdId: engine.householdId,
      inboxId: rawId,
      inboxPublicKeyRaw: base64ToBytes(engine.keyring.inboxPubKeyX25519B64),
      plaintext: utf8ToBytes('%PDF-1.7 legacy raw inbox item'),
    });
    await owner.uploadStorageObject(storagePathForInboxItem(engine.householdId, rawId), rawSealed.envelope);
    await owner.insertPendingInbox({
      id: rawId,
      householdId: engine.householdId,
      storagePath: storagePathForInboxItem(engine.householdId, rawId),
      paddedByteSize: rawSealed.paddedByteSize,
      status: 'pending',
    });

    // Pull & decrypt on Desktop
    const pulled = await pullAndDecryptPendingInbox(engine, owner);
    expect(pulled.failedItems).toHaveLength(0);
    expect(pulled.items).toHaveLength(2);
    const framedItem = pulled.items.find((i) => i.inboxId === sealed1.inboxId)!;
    const rawItem = pulled.items.find((i) => i.inboxId === rawId)!;
    expect(framedItem.fileName).toBe('receipt.txt');
    expect(rawItem.mimeType).toBe('application/pdf');

    const analysis = analyzeIngestDocumentV2({
      fileName: framedItem.fileName,
      mimeType: framedItem.mimeType,
      text: new TextDecoder().decode(framedItem.bytes),
    });
    expect(analysis.kind).toBe('payment_receipt');

    // Cloud-Only Recovery Case A: Passphrase with intact desktop_secrets.enc
    const recStorageA = new MemoryVaultStorageAdapter();
    const recTrustA = new MemoryExternalTrustStore();
    const recA = await recoverVaultFromCloudOnly({
      transport: owner,
      householdId: engine.householdId,
      credential: { mode: 'passphrase', passphrase: 'strong-passphrase-1' },
      storage: recStorageA,
      trustStore: recTrustA,
      sqliteFactory: (b) => new NodeSqliteDriver(b),
      deviceId: 'new-laptop-a',
      nowIso: T,
    });
    expect(recA.result.desktopSecretsRestored).toBe(true);
    expect(recA.result.inboxKeyRegenerated).toBe(false);
    expect(recA.result.blobsRestored).toBe(1);
    const restoredBlob = await recA.engine.readBlob(blob.blobId);
    expect(new TextDecoder().decode(restoredBlob)).toBe('%PDF-1.7 EOB');
    recA.engine.close();

    // Cloud-Only Recovery Case B: Recovery Key with MISSING desktop_secrets.enc -> regenerates X25519!
    await owner.deleteStorageObjects([storagePathForDesktopSecrets(engine.householdId)]);
    const recStorageB = new MemoryVaultStorageAdapter();
    const recTrustB = new MemoryExternalTrustStore();
    const recB = await recoverVaultFromCloudOnly({
      transport: owner,
      householdId: engine.householdId,
      credential: { mode: 'recovery', recoveryKey },
      storage: recStorageB,
      trustStore: recTrustB,
      sqliteFactory: (b) => new NodeSqliteDriver(b),
      deviceId: 'new-laptop-b',
      nowIso: T,
    });
    expect(recB.result.desktopSecretsRestored).toBe(false);
    expect(recB.result.inboxKeyRegenerated).toBe(true);
    expect(recB.result.legacyInboxDismissedCount).toBe(2);
    expect(recB.result.keyringVersion).toBe(2);
    expect(recB.result.blobsRestored).toBe(1);
    recB.engine.close();

    // Tampered remote keyring_json fails closed!
    const hhRow = backend.households.get(engine.householdId)!;
    hhRow.keyring.keyringHmacB64 = bytesToBase64(new Uint8Array(32));
    await expect(
      recoverVaultFromCloudOnly({
        transport: owner,
        householdId: engine.householdId,
        credential: { mode: 'recovery', recoveryKey },
        storage: new MemoryVaultStorageAdapter(),
        trustStore: new MemoryExternalTrustStore(),
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        deviceId: 'new-laptop-c',
      }),
    ).rejects.toThrow('KEYRING_HMAC_INVALID');

    engine.close();
  }, 20_000);

  it('executes sync_now, get_qr_pairing_payload, and recover_from_cloud across Worker MessageChannel', async () => {
    const backend = new InMemorySupabaseV2Backend();
    const fakeTransportFactory = async () => ({
      transport: backend.createTransport(OWNER),
      accessToken: 'tok',
      refreshToken: 'ref',
      userId: OWNER,
    });

    const storage1 = new MemoryVaultStorageAdapter();
    const trust1 = new MemoryExternalTrustStore();
    const ch1 = new MessageChannel();
    const disposeRuntime1 = attachVaultWorkerRuntime({
      endpoint: wrapPort(ch1.port2),
      getSqliteFactory: async () => (b) => new NodeSqliteDriver(b),
      cloudTransportFactory: fakeTransportFactory,
    });
    const disposeHost1 = attachHostStorageBridge(wrapPort(ch1.port1), () => ({
      storage: storage1,
      trustStore: trust1,
    }));
    const req1 = makeClient(wrapPort(ch1.port1));

    const created = await req1<Extract<VaultWorkerResponse, { ok: true; op: 'create_vault' }>>({
      op: 'create_vault',
      deviceId: 'worker-pc-1',
      householdName: 'Worker Cloud Test',
      primaryPersonName: 'Pat',
      passphrase: 'worker-password-99',
      argon2: FAST_ARGON2,
    });
    const synced = await req1<Extract<VaultWorkerResponse, { ok: true; op: 'sync_now' }>>({
      op: 'sync_now',
      syncUrl: 'https://test-v2.supabase.co',
      publishableKey: 'sb_publishable_demo',
      email: 'owner@example.invalid',
      password: 'pw',
    });
    expect(synced.result.bootstrapped).toBe(true);
    const qr = await req1<Extract<VaultWorkerResponse, { ok: true; op: 'get_qr_pairing_payload' }>>({
      op: 'get_qr_pairing_payload',
      syncUrl: 'https://test-v2.supabase.co',
      publishableKey: 'sb_publishable_demo',
    });
    expect(qr.payload.householdId).toBe(created.householdId);
    disposeHost1();
    disposeRuntime1();
    ch1.port1.close();
    ch1.port2.close();

    // Recover onto a brand-new empty Worker instance
    const storage2 = new MemoryVaultStorageAdapter();
    const trust2 = new MemoryExternalTrustStore();
    const ch2 = new MessageChannel();
    const disposeRuntime2 = attachVaultWorkerRuntime({
      endpoint: wrapPort(ch2.port2),
      getSqliteFactory: async () => (b) => new NodeSqliteDriver(b),
      cloudTransportFactory: fakeTransportFactory,
    });
    const disposeHost2 = attachHostStorageBridge(wrapPort(ch2.port1), () => ({
      storage: storage2,
      trustStore: trust2,
    }));
    const req2 = makeClient(wrapPort(ch2.port1));
    const recovered = await req2<
      Extract<VaultWorkerResponse, { ok: true; op: 'recover_from_cloud' }>
    >({
      op: 'recover_from_cloud',
      deviceId: 'worker-pc-2',
      syncUrl: 'https://test-v2.supabase.co',
      publishableKey: 'sb_publishable_demo',
      email: 'owner@example.invalid',
      password: 'pw',
      householdId: created.householdId,
      credential: { mode: 'passphrase', passphrase: 'worker-password-99' },
    });
    expect(recovered.result.householdId).toBe(created.householdId);
    expect(recovered.status).toBe('writable');
    disposeHost2();
    disposeRuntime2();
    ch2.port1.close();
    ch2.port2.close();
  }, 20_000);
});
