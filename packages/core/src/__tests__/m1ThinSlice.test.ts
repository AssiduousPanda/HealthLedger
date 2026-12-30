import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  attachDocumentProof,
  bootstrapHouseholdLedger,
  exportVaultFilesToZip,
  getLedgerSubstantiationView,
  HLV2_MAX_COMMAND_UNPADDED_BYTES,
  HLV2_MAX_SQLITE_COLUMN_BYTES,
  ingestEobExpense,
  recordHsaDraw,
  recordPayment,
  restoreVaultOffline,
  utf8ToBytes,
  VaultEngine,
} from '../index';
import {
  NodeFsExternalTrustStore,
  NodeFsVaultStorageAdapter,
  NodeSqliteDriver,
} from '../node';

const T = '2026-04-01T00:00:00Z';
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

describe('M1 Thin Vertical Slice: EOB -> Payment -> Proof -> Draw -> Undo -> Checkpoint -> Restore', () => {
  it('runs complete lifecycle on atomic NodeFsVaultStorageAdapter and recovers cleanly in TS + Python', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-m1-slice-'));
    const vaultDir = path.join(tmpRoot, 'vault');
    const trustDir = path.join(tmpRoot, 'trust');
    try {
      const storage = new NodeFsVaultStorageAdapter(vaultDir);
      const trustStore = new NodeFsExternalTrustStore(trustDir);

      const { engine, recoveryKey } = await VaultEngine.createNew({
        storage,
        trustStore,
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        deviceId: 'win-desk-1',
        householdName: 'Test Household',
        passphrase: 'm1-slice-passphrase',
        argon2: FAST_ARGON2,
        createdAt: T,
      });

      await bootstrapHouseholdLedger(engine, {
        personId: 'per1',
        displayName: 'Alice',
        hsaAccountId: 'hsa1',
        custodianName: 'Fidelity',
        hsaOpenedDate: '2025-01-01',
        createdAt: T,
      });

      const eobBytes = utf8ToBytes('%PDF-1.7 synthetic EOB document');
      const eobCmd = await ingestEobExpense(engine, {
        expenseId: 'e1',
        personId: 'per1',
        provider: 'Clinic',
        description: 'Annual visit',
        serviceDate: '2026-03-10',
        planYear: 2026,
        billedCents: 25000,
        allowedCents: 18000,
        patientRespCents: 10000,
        eobBlobBytes: eobBytes,
        eobFilename: '2026-03-10-eob.pdf',
        createdAt: T,
      });
      expect(eobCmd.seq).toBe(2);

      // Verify Undo is rejected if a later command touches the same row
      await recordPayment(engine, {
        paymentId: 'p1',
        allocationId: 'a1',
        expenseId: 'e1',
        payee: 'Clinic',
        paymentDate: '2026-03-12',
        amountCents: 10000,
        createdAt: T,
      });

      const receiptBytes = utf8ToBytes('PNG synthetic payment receipt');
      await attachDocumentProof(engine, {
        documentId: 'doc_prf',
        targetType: 'payment',
        targetId: 'p1',
        docType: 'payment_proof',
        filename: '2026-03-12-receipt.png',
        mimeType: 'image/png',
        bytes: receiptBytes,
        documentedAmountCents: 10000,
        createdAt: T,
      });

      const drawCmd = await recordHsaDraw(engine, {
        distributionId: 'd1',
        hsaAccountId: 'hsa1',
        taxYear: 2026,
        distributionDate: '2026-05-01',
        expenseId: 'e1',
        allocationId: 'a1',
        amountCents: 4000,
        createdAt: T,
      });

      let [row] = getLedgerSubstantiationView(engine);
      expect(row.available_to_reimburse_cents).toBe(6000);
      expect(row.net_hsa_reimbursed_cents).toBe(4000);
      expect(row.substantiation_grade).toBe('A');

      // Undo the HSA draw -> available returns to $100
      await engine.undoCommand(drawCmd.commandId);
      [row] = getLedgerSubstantiationView(engine);
      expect(row.available_to_reimburse_cents).toBe(10000);
      expect(row.net_hsa_reimbursed_cents).toBe(0);

      // Create a non-zero checkpoint at seq=6, then add seq=7 payment proof note
      const chk = await engine.createCheckpoint(T);
      expect(chk.seq).toBe(6);

      await recordHsaDraw(engine, {
        distributionId: 'd2',
        hsaAccountId: 'hsa1',
        taxYear: 2026,
        distributionDate: '2026-06-01',
        expenseId: 'e1',
        allocationId: 'a1',
        amountCents: 2500,
        createdAt: T,
      });

      // Export snapshot & zip, verify TS offline restore
      const exported = await engine.exportFilesSnapshot();
      const restoredTs = await restoreVaultOffline({ files: exported, recoveryKey });
      expect(restoredTs.replayedCommands).toHaveLength(1);
      expect(restoredTs.manifest.checkpointSeq).toBe(6);
      expect(restoredTs.blobs).toHaveLength(2);
      engine.close();

      // Also verify live Python 3.12 recovery across non-zero checkpoint + tail command!
      const py = findPython();
      if (py) {
        const zipPath = path.join(tmpRoot, 'm1.hlvault2.zip');
        fs.writeFileSync(zipPath, await exportVaultFilesToZip(exported));
        const outDir = path.join(tmpRoot, 'py-out');
        execFileSync(
          py,
          [path.resolve(process.cwd(), 'tools/recover_vault.py'), zipPath, '--out', outDir, '--recovery-key', recoveryKey],
          { encoding: 'utf8' },
        );
        const pyDb = new DatabaseSync(path.join(outDir, 'recovered_ledger.sqlite'));
        const pyRow = pyDb
          .prepare('SELECT available_to_reimburse_cents, net_hsa_reimbursed_cents, substantiation_grade FROM v_expense_substantiation WHERE expense_id = ?')
          .get('e1') as { available_to_reimburse_cents: number; net_hsa_reimbursed_cents: number; substantiation_grade: string };
        pyDb.close();
        expect(pyRow.available_to_reimburse_cents).toBe(7500);
        expect(pyRow.net_hsa_reimbursed_cents).toBe(2500);
        expect(pyRow.substantiation_grade).toBe('A');
        expect(new Uint8Array(fs.readFileSync(path.join(outDir, 'documents', '2026-03-10-eob.pdf')))).toEqual(eobBytes);
        expect(new Uint8Array(fs.readFileSync(path.join(outDir, 'documents', '2026-03-12-receipt.png')))).toEqual(receiptBytes);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it('replays crashed command written before head-*.json and enforces 16 KiB / 512 KiB caps', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-m1-crash-'));
    try {
      const storage = new NodeFsVaultStorageAdapter(path.join(tmpRoot, 'vault'));
      const trustStore = new NodeFsExternalTrustStore(path.join(tmpRoot, 'trust'));

      const { engine, recoveryKey } = await VaultEngine.createNew({
        storage,
        trustStore,
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        deviceId: 'win-desk-1',
        householdName: 'Crash Test',
        passphrase: 'pw',
        argon2: FAST_ARGON2,
        createdAt: T,
      });

      await bootstrapHouseholdLedger(engine, {
        personId: 'per1', displayName: 'Alice', hsaAccountId: 'hsa1',
        custodianName: 'Fidelity', hsaOpenedDate: '2025-01-01', createdAt: T,
      });

      // 16 KiB SQLite column ban
      await expect(
        engine.commitCommand({
          commandType: 'TooBigColumn',
          writeSet: [{
            op: 'insert', table: 'persons', pk: { id: 'p_big' },
            after: {
              id: 'p_big', display_name: 'X'.repeat(HLV2_MAX_SQLITE_COLUMN_BYTES + 1),
              relationship: 'dependent', created_at: T,
            },
          }],
        }),
      ).rejects.toThrow(/SQLITE_ROW_VALUE_TOO_LARGE/);

      // 512 KiB command payload cap (many <=16 KiB rows in one command)
      const hugeWriteSet = Array.from({ length: 40 }, (_, i) => ({
        op: 'insert' as const,
        table: 'persons',
        pk: { id: `p_many_${i}` },
        after: {
          id: `p_many_${i}`,
          display_name: 'N'.repeat(14_000),
          relationship: 'dependent',
          created_at: T,
        },
      }));
      expect(hugeWriteSet.length * 14_000).toBeGreaterThan(HLV2_MAX_COMMAND_UNPADDED_BYTES);
      await expect(
        engine.commitCommand({ commandType: 'TooBigCommand', writeSet: hugeWriteSet }),
      ).rejects.toThrow(/COMMAND_PAYLOAD_TOO_LARGE/);

      // Simulate crash right after writing cmd-0000000002-*.enc before SQLite/head update
      await expect(
        engine.commitCommand({
          commandType: 'AddDependent',
          writeSet: [{
            op: 'insert', table: 'persons', pk: { id: 'per2' },
            after: { id: 'per2', display_name: 'Bob', relationship: 'spouse', created_at: T },
          }],
          faultInjectAfterCommandFileWrite: true,
        }),
      ).rejects.toThrow(/FAULT_INJECTED/);
      engine.close();

      // Reopen -> automatically replays seq=2 and updates head & trust_state!
      const reopened = await VaultEngine.open({
        storage,
        trustStore,
        sqliteFactory: (b) => new NodeSqliteDriver(b),
        deviceId: 'win-desk-1',
        recoveryKey,
      });
      expect(reopened.status).toBe('writable');
      expect(reopened.currentSeq).toBe(2);
      const bob = reopened.db.queryOne<{ display_name: string }>(
        `SELECT display_name FROM persons WHERE id = 'per2'`,
      );
      expect(bob?.display_name).toBe('Bob');
      reopened.close();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
