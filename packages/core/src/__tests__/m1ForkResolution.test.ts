import { describe, expect, it } from 'vitest';
import {
  bootstrapHouseholdLedger,
  type ForkResolutionPhase,
  ingestEobExpense,
  MemoryExternalTrustStore,
  MemoryVaultStorageAdapter,
  resolveVaultFork,
  resumePendingForkResolution,
  VaultEngine,
} from '../index';
import { NodeSqliteDriver } from '../node';

const T = '2026-04-01T00:00:00Z';
const FAST_ARGON2 = { memoryKiB: 8192, iterations: 1, parallelism: 1 };

async function buildTwoBranchScenario() {
  const localStorage = new MemoryVaultStorageAdapter();
  const localTrust = new MemoryExternalTrustStore();
  const { engine: local, recoveryKey } = await VaultEngine.createNew({
    storage: localStorage,
    trustStore: localTrust,
    sqliteFactory: (b) => new NodeSqliteDriver(b),
    deviceId: 'local-pc',
    householdName: 'Fork Test',
    passphrase: 'pw',
    argon2: FAST_ARGON2,
    createdAt: T,
  });

  await bootstrapHouseholdLedger(local, {
    personId: 'per1', displayName: 'Alice', hsaAccountId: 'hsa1',
    custodianName: 'Fidelity', hsaOpenedDate: '2025-01-01', createdAt: T,
  });

  // Clone identical seq=1 state into a simulated Cloud branch
  const cloudStorage = new MemoryVaultStorageAdapter(localStorage.snapshot());
  const cloudTrust = new MemoryExternalTrustStore();
  const cloud = await VaultEngine.open({
    storage: cloudStorage,
    trustStore: cloudTrust,
    sqliteFactory: (b) => new NodeSqliteDriver(b),
    deviceId: 'cloud-pc',
    recoveryKey,
  });

  // Local commits seq=2, seq=3 AND writes a local checkpoint at seq=3!
  await ingestEobExpense(local, {
    expenseId: 'e_local_2', personId: 'per1', provider: 'Local Clinic',
    description: 'Local visit 2', serviceDate: '2026-03-02', planYear: 2026,
    billedCents: 10000, allowedCents: 8000, patientRespCents: 2000, createdAt: T,
  });
  await ingestEobExpense(local, {
    expenseId: 'e_local_3', personId: 'per1', provider: 'Local Lab',
    description: 'Local lab 3', serviceDate: '2026-03-03', planYear: 2026,
    billedCents: 5000, allowedCents: 5000, patientRespCents: 5000, createdAt: T,
  });
  const localChk3 = await local.createCheckpoint(T);
  local.close();

  // Cloud commits divergent seq=2, seq=3, seq=4
  await ingestEobExpense(cloud, {
    expenseId: 'e_cloud_2', personId: 'per1', provider: 'Cloud Clinic',
    description: 'Cloud visit 2', serviceDate: '2026-03-10', planYear: 2026,
    billedCents: 12000, allowedCents: 9000, patientRespCents: 3000, createdAt: T,
  });
  await ingestEobExpense(cloud, {
    expenseId: 'e_cloud_3', personId: 'per1', provider: 'Cloud Dental',
    description: 'Cloud dental 3', serviceDate: '2026-03-11', planYear: 2026,
    billedCents: 15000, allowedCents: 15000, patientRespCents: 15000, createdAt: T,
  });
  await ingestEobExpense(cloud, {
    expenseId: 'e_cloud_4', personId: 'per1', provider: 'Cloud Rx',
    description: 'Cloud rx 4', serviceDate: '2026-03-12', planYear: 2026,
    billedCents: 4000, allowedCents: 4000, patientRespCents: 4000, createdAt: T,
  });
  const cloudSnapshot = {
    files: cloudStorage.snapshot(),
    latestSeq: cloud.currentSeq,
    latestCommandHash: cloud.currentCommandHash,
  };
  cloud.close();

  return { localStorage, localTrust, cloudSnapshot, localChk3Path: localChk3.path, recoveryKey };
}

describe('M1 Two-Branch Fork Resolution, Crash-Resume, Rollback & Out-of-Order Sync', () => {
  const crashPhases: ForkResolutionPhase[] = [
    'intent_written',
    'files_quarantined',
    'sqlite_rebuilt',
    'resolution_appended',
  ];

  for (const crashAt of crashPhases) {
    it(`cloud-always-wins resolves cleanly and resumes after crashing at phase "${crashAt}"`, async () => {
      const { localStorage, localTrust, cloudSnapshot, localChk3Path, recoveryKey } =
        await buildTwoBranchScenario();

      // Merge cloud commands into localStorage to simulate divergent OneDrive/sync arrival
      const merged = new MemoryVaultStorageAdapter(localStorage.snapshot());
      for (const [k, v] of cloudSnapshot.files.entries()) {
        if (k.startsWith('commands/cloud-pc/') || k.startsWith('heads/head-cloud-pc-')) {
          await merged.writeFileAtomic(k, v);
        }
      }

      const detected = await VaultEngine.open({
        storage: merged,
        trustStore: localTrust,
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        deviceId: 'local-pc',
        recoveryKey,
      });
      expect(detected.status).toBe('read_only_fork_detected');
      expect(detected.forkInfo?.forkAncestorSeq).toBe(1);
      expect(detected.forkInfo?.divergentPaths).toContain(localChk3Path);

      // Inject crash at target phase
      await expect(
        resolveVaultFork(detected, {
          mode: 'cloud_wins',
          forkAncestorSeq: 1,
          winningLatestSeq: cloudSnapshot.latestSeq,
          winningLatestCommandHash: cloudSnapshot.latestCommandHash,
          cloudSnapshot,
          nowIso: '2026-04-02T12:00:00Z',
          onPhase: (p) => {
            if (p === crashAt) throw new Error(`CRASH_AT_${p}`);
          },
        }),
      ).rejects.toThrow(`CRASH_AT_${crashAt}`);
      detected.close();

      // Intent marker MUST still be persisted on disk/trustStore
      expect(await localTrust.readForkIntent(detected.householdId)).not.toBeNull();

      // Reopen -> auto-resumes pending fork resolution!
      const recovered = await VaultEngine.open({
        storage: merged,
        trustStore: localTrust,
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        deviceId: 'local-pc',
        recoveryKey,
        onResumeForkIntent: async (intent, eng) => {
          await resumePendingForkResolution(intent, eng);
        },
      });

      expect(recovered.status).toBe('writable');
      expect(await localTrust.readForkIntent(recovered.householdId)).toBeNull();

      // Losing local checkpoint seq=3 must have been quarantined!
      const liveCheckpoints = await merged.listFiles('checkpoints');
      expect(liveCheckpoints).not.toContain(localChk3Path);
      const quarantined = await merged.listFiles('quarantine');
      expect(quarantined.some((p) => p.endsWith(localChk3Path))).toBe(true);
      expect(quarantined.some((p) => p.endsWith('quarantined_commands.json'))).toBe(true);

      // Cloud expenses exist; local expenses do NOT
      const ids = recovered.db
        .queryAll<{ id: string }>('SELECT id FROM expenses ORDER BY id')
        .map((r) => r.id);
      expect(ids).toEqual(['e_cloud_2', 'e_cloud_3', 'e_cloud_4']);

      // Exactly one RecordForkResolution command appended at seq=5
      const resolutions = recovered.commandLog.filter(
        (c) => c.payload.commandType === 'RecordForkResolution',
      );
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0].seq).toBe(5);

      // Vault is writable again at seq=6!
      const next = await ingestEobExpense(recovered, {
        expenseId: 'e_post_resolve', personId: 'per1', provider: 'After Fork',
        description: 'New claim', serviceDate: '2026-04-03', planYear: 2026,
        billedCents: 6000, allowedCents: 6000, patientRespCents: 1000, createdAt: T,
      });
      expect(next.seq).toBe(6);
      recovered.close();
    });
  }

  it('detects OneDrive out-of-order head before command and external trust_state rollback', async () => {
    const storage = new MemoryVaultStorageAdapter();
    const trust = new MemoryExternalTrustStore();
    const { engine, recoveryKey } = await VaultEngine.createNew({
      storage, trustStore: trust, sqliteFactory: (b) => new NodeSqliteDriver(b),
      deviceId: 'pc1', householdName: 'Sync Test', passphrase: 'pw', argon2: FAST_ARGON2, createdAt: T,
    });
    await bootstrapHouseholdLedger(engine, {
      personId: 'per1', displayName: 'Alice', hsaAccountId: 'hsa1',
      custodianName: 'Fidelity', hsaOpenedDate: '2025-01-01', createdAt: T,
    });
    const cmd2 = await ingestEobExpense(engine, {
      expenseId: 'e2', personId: 'per1', provider: 'Clinic',
      description: 'Visit', serviceDate: '2026-03-02', planYear: 2026,
      billedCents: 5000, allowedCents: 5000, patientRespCents: 5000, createdAt: T,
    });
    engine.close();

    // Delete cmd2 file while keeping head seq=2 -> waiting_for_synced_file
    const missingCmdStorage = new MemoryVaultStorageAdapter(storage.snapshot());
    await missingCmdStorage.deleteFile(cmd2.path);
    const waiting = await VaultEngine.open({
      storage: missingCmdStorage, trustStore: trust, sqliteFactory: (b) => new NodeSqliteDriver(b),
      deviceId: 'pc1', recoveryKey,
    });
    expect(waiting.status).toBe('waiting_for_synced_file');
    expect(waiting.waitingInfo?.missingSeq).toBe(2);
    waiting.close();

    // Delete BOTH cmd2 file and seq=2 head while external trust_state expects seq=2 -> rollback detected!
    const rolledBack = new MemoryVaultStorageAdapter(missingCmdStorage.snapshot());
    for (const hp of await rolledBack.listFiles('heads')) {
      if (hp.includes('0000000002')) await rolledBack.deleteFile(hp);
    }
    const rbEngine = await VaultEngine.open({
      storage: rolledBack, trustStore: trust, sqliteFactory: (b) => new NodeSqliteDriver(b),
      deviceId: 'pc1', recoveryKey,
    });
    expect(rbEngine.status).toBe('read_only_rollback_detected');
    rbEngine.close();
  });
});
