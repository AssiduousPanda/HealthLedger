import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MessageChannel, type MessagePort as NodeMessagePort } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  attachPwaWorkerRuntime,
  bootstrapHouseholdLedger,
  buildQrCompanionPairingPayloadV2,
  bytesToBase64,
  captureToLockedOutboxV2,
  computeSnapshotDataAgeBadgeV2,
  encodeQrCodeMatrixV2,
  evaluateHomeScreenGate,
  flushLockedOutboxV2,
  hydrateReadOnlyCompanionSqliteV2,
  ingestEobExpense,
  MemoryCompanionLocalStoreV2,
  MemoryExternalTrustStore,
  MemoryVaultStorageAdapter,
  type MessageEndpoint,
  parseQrCompanionPairingPayloadV2,
  probeCompanionCapabilitiesV2,
  pullAndDecryptPendingInbox,
  type PwaWorkerRequest,
  type PwaWorkerResponse,
  regenerateInboxKeypairForKeyring,
  renderQrCodeSvgV2,
  syncVaultWithCloud,
  utf8ToBytes,
  VaultEngine,
} from '../index';
import { NodeSqliteDriver } from '../node';
import { InMemorySupabaseV2Backend } from './helpers/mockSupabaseV2';

const T = '2026-09-01T12:00:00.000Z';
const FAST_ARGON2 = { memoryKiB: 8192, iterations: 1, parallelism: 1 };
const OWNER = '11111111-1111-4111-8111-111111111111';

function wrapPort(port: NodeMessagePort): MessageEndpoint {
  return {
    postMessage: (msg) => port.postMessage(msg),
    addEventListener: (_type, listener) => port.on('message', (data: unknown) => listener({ data })),
    removeEventListener: () => {},
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type PwaReqPayload = DistributiveOmit<PwaWorkerRequest, 'id' | 'kind'>;

function makePwaClient(endpoint: MessageEndpoint) {
  let seq = 1;
  return async <T extends PwaWorkerResponse>(
    payload: PwaReqPayload,
  ): Promise<Extract<T, { ok: true }>> => {
    const id = `pwat_${seq++}`;
    return new Promise((resolveFn, rejectFn) => {
      const handler = (event: { data: unknown }) => {
        const msg = event.data as PwaWorkerResponse | null;
        if (!msg || typeof msg !== 'object' || msg.id !== id) return;
        endpoint.removeEventListener('message', handler);
        if (msg.ok) resolveFn(msg as Extract<T, { ok: true }>);
        else rejectFn(new Error(msg.error));
      };
      endpoint.addEventListener('message', handler);
      endpoint.postMessage({ kind: 'pwa_req', id, ...payload });
    });
  };
}

async function createDesktopVaultWithExpenseAndPdf() {
  const storage = new MemoryVaultStorageAdapter();
  const trustStore = new MemoryExternalTrustStore();
  const { engine, recoveryKey } = await VaultEngine.createNew({
    storage,
    trustStore,
    sqliteFactory: (b) => new NodeSqliteDriver(b),
    deviceId: 'desktop-win-1',
    householdName: 'Companion Test Household',
    passphrase: 'desktop-passphrase-1',
    argon2: FAST_ARGON2,
    createdAt: T,
  });
  await bootstrapHouseholdLedger(engine, {
    personId: 'per1',
    displayName: 'Sam Rivera',
    hsaAccountId: 'hsa1',
    custodianName: 'Fidelity',
    hsaOpenedDate: '2025-01-01',
    createdAt: T,
  });
  await ingestEobExpense(engine, {
    expenseId: 'exp_pwa_1',
    personId: 'per1',
    provider: 'Cascade Medical Group',
    description: 'Annual lab panel',
    serviceDate: '2026-08-20',
    planYear: 2026,
    billedCents: 35000,
    allowedCents: 22000,
    patientRespCents: 6500,
    createdAt: T,
  });
  const pdfBytes = utf8ToBytes('%PDF-1.7 Cascade Lab EOB');
  const blob = await engine.writeBlob(pdfBytes);
  await engine.commitCommand({
    commandType: 'AttachDoc',
    writeSet: [
      {
        op: 'insert',
        table: 'documents',
        pk: { id: 'doc_pwa_1' },
        after: {
          id: 'doc_pwa_1',
          blob_id: blob.blobId,
          file_hmac: blob.fileHmacHex,
          doc_type: 'eob',
          standardized_filename: 'cascade-lab-eob.pdf',
          original_filename: 'cascade-lab-eob.pdf',
          mime_type: 'application/pdf',
          byte_size: blob.byteSize,
          padded_byte_size: blob.paddedByteSize,
          created_at: T,
        },
      },
      {
        op: 'insert',
        table: 'document_links',
        pk: { id: 'dl_pwa_1' },
        after: {
          id: 'dl_pwa_1',
          document_id: 'doc_pwa_1',
          target_type: 'expense',
          target_id: 'exp_pwa_1',
        },
      },
    ],
  });
  await engine.createCheckpoint(T);
  return { engine, recoveryKey, blobId: blob.blobId, pdfBytes };
}

describe('M5b — Static Config, QR SVG Generator, Home-Screen Gate & iOS 17/18 Probe', () => {
  it('ships valid static vercel.json CSP and SW excluding cross-origin Supabase traffic', () => {
    const vercelJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'apps/pwa/vercel.json'), 'utf8'),
    ) as {
      outputDirectory: string;
      headers: Array<{ headers: Array<{ key: string; value: string }> }>;
    };
    expect(vercelJson.outputDirectory).toBe('dist');
    const csp = vercelJson.headers[0].headers.find((h) => h.key === 'Content-Security-Policy')?.value ?? '';
    expect(csp).toContain('https://*.supabase.co');

    const sw = readFileSync(resolve(process.cwd(), 'apps/pwa/public/sw.js'), 'utf8');
    expect(sw).toContain('url.origin !== self.location.origin');
  });

  it('encodes a full 1-QR Companion pairing payload into a valid ISO/IEC 18004 SVG', () => {
    const payload = buildQrCompanionPairingPayloadV2({
      syncUrl: 'https://example-v2.supabase.co',
      publishableKey: 'sb_publishable_demo_key_123456',
      householdId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      inboxPubKeyX25519B64: bytesToBase64(new Uint8Array(32).fill(7)),
    });
    const text = JSON.stringify(payload);
    const matrix = encodeQrCodeMatrixV2(text);
    expect(matrix.version).toBeGreaterThanOrEqual(7);
    expect(matrix.size).toBe(17 + 4 * matrix.version);
    // Top-left finder corners (0,0), (0,6), (6,0), and center (3,3) must be dark
    expect(matrix.modules[0][0]).toBe(true);
    expect(matrix.modules[0][6]).toBe(true);
    expect(matrix.modules[6][0]).toBe(true);
    expect(matrix.modules[3][3]).toBe(true);

    const svg = renderQrCodeSvgV2(text, { pixelSize: 208 });
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('viewBox="0 0 ');
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(parseQrCompanionPairingPayloadV2(text)).toEqual(payload);
  });

  it('enforces Home-Screen gate, probes iOS 17 vs iOS 18 PRF, and formats Data-Age badges', () => {
    const ios17Ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
    const ios18Ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
    const ios16Ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';

    expect(
      evaluateHomeScreenGate({
        userAgent: ios18Ua,
        isStandaloneDisplayMode: false,
        hostname: 'companion.vercel.app',
      }),
    ).toMatchObject({ allowed: false, reason: 'ios_install_required' });

    expect(
      evaluateHomeScreenGate({
        userAgent: ios18Ua,
        isStandaloneDisplayMode: true,
        hostname: 'companion.vercel.app',
      }),
    ).toMatchObject({ allowed: true, reason: 'standalone' });

    expect(
      evaluateHomeScreenGate({
        userAgent: ios18Ua,
        isStandaloneDisplayMode: false,
        hostname: 'localhost',
      }),
    ).toMatchObject({ allowed: true, reason: 'local_dev' });

    const cap16 = probeCompanionCapabilitiesV2({
      userAgent: ios16Ua,
      hasWebCryptoX25519: false,
      hasPublicKeyCredential: true,
      platformAuthenticatorAvailable: true,
    });
    expect(cap16.canUseLockedOutbox).toBe(false);
    expect(cap16.canEnrollWebAuthnPrf).toBe(false);

    const cap17 = probeCompanionCapabilitiesV2({
      userAgent: ios17Ua,
      hasWebCryptoX25519: true,
      hasPublicKeyCredential: true,
      platformAuthenticatorAvailable: true,
    });
    expect(cap17.canUseLockedOutbox).toBe(true);
    expect(cap17.canUsePassphraseUnlock).toBe(true);
    expect(cap17.canEnrollWebAuthnPrf).toBe(false);

    const cap18 = probeCompanionCapabilitiesV2({
      userAgent: ios18Ua,
      hasWebCryptoX25519: true,
      hasPublicKeyCredential: true,
      platformAuthenticatorAvailable: true,
    });
    expect(cap18.canEnrollWebAuthnPrf).toBe(true);

    const fresh = computeSnapshotDataAgeBadgeV2(T, 12, false, Date.parse(T) + 5 * 60_000);
    expect(fresh).toEqual({ label: 'Synced 5m ago · Seq 12', ageMinutes: 5, isStale: false });

    const offlineOld = computeSnapshotDataAgeBadgeV2(T, 12, true, Date.parse(T) + 3 * 86_400_000);
    expect(offlineOld).toEqual({ label: 'Offline cache 3d ago · Seq 12', ageMinutes: 4320, isStale: true });
  });
});

describe('M5b — Locked X25519 Outbox, Read-Only Offline Worker & Anti-Rollback', () => {
  it('captures ciphertext-only offline items, flushes online, and decrypts cleanly on Desktop', async () => {
    const backend = new InMemorySupabaseV2Backend();
    const owner = backend.createTransport(OWNER);
    const { engine } = await createDesktopVaultWithExpenseAndPdf();
    await syncVaultWithCloud(engine, owner, { nowIso: T });

    const pwaStore = new MemoryCompanionLocalStoreV2();
    const profile = {
      format: 'HLV2-COMPANION-PROFILE' as const,
      version: 2 as const,
      syncUrl: 'https://test-v2.supabase.co',
      publishableKey: 'sb_publishable_demo',
      householdId: engine.householdId,
      pinnedInboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
      pairedAt: T,
    };
    await pwaStore.writeProfile(profile);

    try {
      // Capture two sensitive receipts while locked & offline
      await captureToLockedOutboxV2({
        store: pwaStore,
        profile,
        fileName: 'sensitive-pharmacy-receipt.txt',
        mimeType: 'text/plain',
        bytes: utf8ToBytes('Rx Insulin Copay $35.00 SECRET_PHI_TOKEN'),
        capturedAt: T,
      });
      await captureToLockedOutboxV2({
        store: pwaStore,
        profile,
        fileName: 'dental-eob.pdf',
        mimeType: 'application/pdf',
        bytes: utf8ToBytes('%PDF-1.7 SECRET_DENTAL_SCAN'),
        capturedAt: T,
      });

      // Verify ZERO plaintext bytes or filenames exist in local outbox storage
      const queued = await pwaStore.listOutbox();
      expect(queued).toHaveLength(2);
      const serialized = JSON.stringify(
        queued.map((q) => ({ ...q, envelope: bytesToBase64(q.envelope) })),
      );
      expect(serialized).not.toContain('sensitive-pharmacy-receipt');
      expect(serialized).not.toContain('SECRET_PHI_TOKEN');
      expect(serialized).not.toContain('dental-eob.pdf');

      // Flush online -> Desktop decrypts exact payloads
      const flushed = await flushLockedOutboxV2({
        store: pwaStore,
        transport: owner,
        householdId: engine.householdId,
      });
      expect(flushed).toEqual({ uploaded: 2, remaining: 0, failed: [] });

      const pulled = await pullAndDecryptPendingInbox(engine, owner);
      expect(pulled.failedItems).toHaveLength(0);
      expect(pulled.items).toHaveLength(2);
      expect(pulled.items.map((i) => i.fileName).sort()).toEqual([
        'dental-eob.pdf',
        'sensitive-pharmacy-receipt.txt',
      ]);
      const rx = pulled.items.find((i) => i.fileName === 'sensitive-pharmacy-receipt.txt')!;
      expect(new TextDecoder().decode(rx.bytes)).toContain('SECRET_PHI_TOKEN');
    } finally {
      engine.close();
    }
  }, 20_000);

  it('hydrates online, enrolls local-only PRF, reboots 100% offline via PRF, blocks SQL writes & decrypts PDF', async () => {
    const backend = new InMemorySupabaseV2Backend();
    const owner = backend.createTransport(OWNER);
    const { engine, blobId, pdfBytes } = await createDesktopVaultWithExpenseAndPdf();
    await syncVaultWithCloud(engine, owner, { nowIso: T });
    const initialCloudKr = JSON.stringify((await owner.getHousehold(engine.householdId))!.keyring);

    const pwaStore = new MemoryCompanionLocalStoreV2();
    await pwaStore.writeProfile({
      format: 'HLV2-COMPANION-PROFILE',
      version: 2,
      syncUrl: 'https://test-v2.supabase.co',
      publishableKey: 'sb_publishable_demo',
      householdId: engine.householdId,
      pinnedInboxPubKeyX25519B64: engine.keyring.inboxPubKeyX25519B64,
      pairedAt: T,
    });

    const onlineFactory = async () => ({
      transport: owner,
      accessToken: 'tok',
      refreshToken: 'ref',
      userId: OWNER,
    });

    const ch1 = new MessageChannel();
    const dispose1 = attachPwaWorkerRuntime({
      endpoint: wrapPort(ch1.port2),
      store: pwaStore,
      getSqliteFactory: async () => (b) => new NodeSqliteDriver(b),
      transportFactory: onlineFactory,
    });
    const req1 = makePwaClient(wrapPort(ch1.port1));

    const unlockedOnline = await req1<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_unlock' }>>({
      op: 'pwa_unlock',
      householdId: engine.householdId,
      credential: { mode: 'passphrase', passphrase: 'desktop-passphrase-1' },
      refreshOnline: true,
      syncConfig: {
        syncUrl: 'https://test-v2.supabase.co',
        publishableKey: 'sb_publishable_demo',
        accessToken: 'tok',
        refreshToken: 'ref',
      },
    });
    expect(unlockedOnline.usedOfflineCache).toBe(false);
    expect(unlockedOnline.latestSeq).toBe(engine.currentSeq);

    // Enroll local-only Face ID PRF wrap -> must NOT touch cloud keyring.json!
    const fakePrfOutput = new Uint8Array(32).fill(42);
    const enrolled = await req1<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_enroll_prf' }>>({
      op: 'pwa_enroll_prf',
      rpId: 'companion.vercel.app',
      credentialIdB64Url: 'cred_ios18_demo',
      prfOutput: fakePrfOutput,
    });
    expect(JSON.stringify((await owner.getHousehold(engine.householdId))!.keyring)).toBe(
      initialCloudKr,
    );

    // Read-only SQL works & PDF blob is downloaded + cached encrypted
    const rows = await req1<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_query_sql' }>>({
      op: 'pwa_query_sql',
      sql: 'SELECT payee_or_provider, base_obligation_cents FROM expenses WHERE id = ?',
      params: ['exp_pwa_1'],
    });
    expect(rows.rows).toEqual([
      { payee_or_provider: 'Cascade Medical Group', base_obligation_cents: 6500 },
    ]);

    const docOnline = await req1<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_read_blob' }>>({
      op: 'pwa_read_blob',
      blobId,
      syncConfig: {
        syncUrl: 'https://test-v2.supabase.co',
        publishableKey: 'sb_publishable_demo',
        accessToken: 'tok',
        refreshToken: 'ref',
      },
    });
    expect(new Uint8Array(docOnline.bytes)).toEqual(pdfBytes);

    // Lock & destroy Worker -> reboot 100% offline with failing transport!
    await req1({ op: 'pwa_lock' });
    dispose1();
    ch1.port1.close();
    ch1.port2.close();

    const offlineFactory = async () => {
      throw new Error('NETWORK_OFFLINE');
    };
    const ch2 = new MessageChannel();
    const dispose2 = attachPwaWorkerRuntime({
      endpoint: wrapPort(ch2.port2),
      store: pwaStore,
      getSqliteFactory: async () => (b) => new NodeSqliteDriver(b),
      transportFactory: offlineFactory,
    });
    const req2 = makePwaClient(wrapPort(ch2.port1));

    const unlockedOffline = await req2<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_unlock' }>>({
      op: 'pwa_unlock',
      householdId: engine.householdId,
      credential: {
        mode: 'prf',
        prfRecord: enrolled.prfRecord,
        rpId: 'companion.vercel.app',
        prfOutput: fakePrfOutput,
      },
      refreshOnline: true,
      syncConfig: {
        syncUrl: 'https://test-v2.supabase.co',
        publishableKey: 'sb_publishable_demo',
        accessToken: 'tok',
        refreshToken: 'ref',
      },
    });
    expect(unlockedOffline.usedOfflineCache).toBe(true);

    // Read SQLite & cached PDF blob offline!
    const docOffline = await req2<Extract<PwaWorkerResponse, { ok: true; op: 'pwa_read_blob' }>>({
      op: 'pwa_read_blob',
      blobId,
    });
    expect(new Uint8Array(docOffline.bytes)).toEqual(pdfBytes);

    // Strict read-only guard rejects mutations!
    await expect(
      req2({ op: 'pwa_query_sql', sql: 'DELETE FROM expenses WHERE id = "exp_pwa_1"' }),
    ).rejects.toThrow('SQL_READONLY_VIOLATION');

    dispose2();
    ch2.port1.close();
    ch2.port2.close();
    engine.close();
  }, 20_000);

  it('verifies keyring HMAC before updating pinned inbox_pk and blocks seq/keyring rollbacks', async () => {
    const backend = new InMemorySupabaseV2Backend();
    const owner = backend.createTransport(OWNER);
    const { engine } = await createDesktopVaultWithExpenseAndPdf();
    await syncVaultWithCloud(engine, owner, { nowIso: T });

    const pwaStore = new MemoryCompanionLocalStoreV2();
    const initialInboxPk = engine.keyring.inboxPubKeyX25519B64;
    await pwaStore.writeProfile({
      format: 'HLV2-COMPANION-PROFILE',
      version: 2,
      syncUrl: 'https://test-v2.supabase.co',
      publishableKey: 'sb_publishable_demo',
      householdId: engine.householdId,
      pinnedInboxPubKeyX25519B64: initialInboxPk,
      pairedAt: T,
    });

    // Baseline hydration establishes trust_state (seq=3, keyringVersion=1)
    const base = await hydrateReadOnlyCompanionSqliteV2({
      store: pwaStore,
      householdId: engine.householdId,
      credential: { mode: 'passphrase', passphrase: 'desktop-passphrase-1' },
      sqliteFactory: (b) => new NodeSqliteDriver(b),
      transport: owner,
      refreshOnline: true,
    });
    const savedSnapshot = (await pwaStore.readSnapshot(engine.householdId))!;
    base.db.close();

    // Tampered keyring HMAC fails closed & preserves pinned inbox_pk
    const tamperedSnap = {
      ...savedSnapshot,
      keyring: {
        ...savedSnapshot.keyring,
        inboxPubKeyX25519B64: bytesToBase64(new Uint8Array(32).fill(9)),
        keyringHmacB64: bytesToBase64(new Uint8Array(32)),
      },
    };
    await pwaStore.writeSnapshot(tamperedSnap);
    await expect(
      hydrateReadOnlyCompanionSqliteV2({
        store: pwaStore,
        householdId: engine.householdId,
        credential: { mode: 'passphrase', passphrase: 'desktop-passphrase-1' },
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        refreshOnline: false,
      }),
    ).rejects.toThrow('KEYRING_HMAC_INVALID');
    expect((await pwaStore.readProfile())?.pinnedInboxPubKeyX25519B64).toBe(initialInboxPk);

    // Legitimate inbox key rotation updates pinned inbox_pk after HMAC check
    const rotated = await regenerateInboxKeypairForKeyring({
      keyring: engine.keyring,
      subkeys: engine.subkeys,
      createdAt: T,
    });
    engine.keyring = rotated.keyring;
    engine.desktopSecretsEnvelope = rotated.desktopSecretsEnvelope;
    await syncVaultWithCloud(engine, owner, { nowIso: T });

    const afterRotate = await hydrateReadOnlyCompanionSqliteV2({
      store: pwaStore,
      householdId: engine.householdId,
      credential: { mode: 'passphrase', passphrase: 'desktop-passphrase-1' },
      sqliteFactory: (b) => new NodeSqliteDriver(b),
      transport: owner,
      refreshOnline: true,
    });
    expect(afterRotate.pinnedInboxKeyUpdated).toBe(true);
    expect((await pwaStore.readProfile())?.pinnedInboxPubKeyX25519B64).toBe(
      rotated.keyring.inboxPubKeyX25519B64,
    );
    afterRotate.db.close();

    // Replayed older snapshot (keyringVersion=1 < minKeyringVersion=2) rejected!
    await pwaStore.writeSnapshot(savedSnapshot);
    await expect(
      hydrateReadOnlyCompanionSqliteV2({
        store: pwaStore,
        householdId: engine.householdId,
        credential: { mode: 'passphrase', passphrase: 'desktop-passphrase-1' },
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        refreshOnline: false,
      }),
    ).rejects.toThrow('KEYRING_ROLLBACK_DETECTED');

    engine.close();
  }, 20_000);
});
