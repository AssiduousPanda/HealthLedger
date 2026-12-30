import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  applyWriteSetToSqlite,
  buildOfflineVaultFiles,
  bytesToHex,
  createVaultKeyring,
  exportVaultFilesToZip,
  hmacSha256Bytes,
  readZipToVaultFiles,
  restoreVaultOffline,
  SQLITE_V2_DDL,
  utf8ToBytes,
} from '../index';

const T = '2026-01-01T00:00:00Z';

function buildFixture(eobFileHmac: string, eobByteSize: number) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-chk-'));
  const dbPath = path.join(tmpDir, 'chk.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(SQLITE_V2_DDL);
  db.prepare(
    'INSERT INTO persons (id, display_name, relationship, created_at) VALUES (?,?,?,?)',
  ).run('per1', 'Alice', 'self', T);
  db.prepare(
    'INSERT INTO hsa_accounts (id, owner_person_id, custodian_name, opened_date, effective_established_date, created_at) VALUES (?,?,?,?,?,?)',
  ).run('hsa1', 'per1', 'Fidelity', '2025-01-01', '2025-01-01', T);
  db.prepare(
    `INSERT INTO expenses (
      id, person_id, plan_year, service_start_date, service_end_date, expense_incurred_date,
      payee_or_provider, expense_kind, category, description, allowed_cents, base_obligation_cents,
      hsa_eligibility, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    'e1', 'per1', 2026, '2026-03-01', '2026-03-01', '2026-03-01',
    'Clinic', 'medical_claim', 'doctor_clinic', 'Office visit', 10000, 10000,
    'eligible', T, T,
  );
  db.prepare(
    `INSERT INTO documents (
      id, blob_id, file_hmac, doc_type, standardized_filename, original_filename, mime_type,
      byte_size, padded_byte_size, created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run('doc_eob', '11111111-aaaa-4000-8000-000000000001', eobFileHmac, 'eob', 'eob.pdf', 'eob.pdf', 'application/pdf', eobByteSize, 65536, T);
  db.prepare(
    `INSERT INTO document_links (id, document_id, target_type, target_id) VALUES (?,?,?,?)`,
  ).run('dl_eob', 'doc_eob', 'expense', 'e1');
  db.close();
  const bytes = new Uint8Array(fs.readFileSync(dbPath));
  fs.rmSync(tmpDir, { recursive: true, force: true });
  return bytes;
}

async function createSampleVault() {
  const householdId = '11111111-2222-4333-8444-555555555555';
  const created = await createVaultKeyring({
    householdId,
    passphrase: 'm0-offline-passphrase',
    argon2: { memoryKiB: 8192, iterations: 1, parallelism: 1 }, // fast unit test cost
  });
  const eobBlobId = '11111111-aaaa-4000-8000-000000000001';
  const prfBlobId = '22222222-bbbb-4000-8000-000000000002';
  const eobBytes = utf8ToBytes('%PDF-1.7 synthetic EOB');
  const prfBytes = utf8ToBytes('PNG synthetic payment receipt');
  const eobFileHmac = bytesToHex(await hmacSha256Bytes(created.subkeys.kHmac, eobBytes));
  const prfFileHmac = bytesToHex(await hmacSha256Bytes(created.subkeys.kHmac, prfBytes));

  const built = await buildOfflineVaultFiles({
    keyring: created.keyring,
    subkeys: created.subkeys,
    desktopSecretsEnvelope: created.desktopSecretsEnvelope,
    deviceId: 'win-desktop-1',
    checkpointSeq: 1,
    checkpointSqliteBytes: buildFixture(eobFileHmac, eobBytes.byteLength),
    commands: [
      {
        commandId: 'aaaaaaaa-1111-4000-8000-000000000002',
        seq: 2,
        commandType: 'RecordPayment',
        createdAt: T,
        writeSet: [
          {
            op: 'insert',
            table: 'payment_transactions',
            pk: { id: 'p1' },
            after: {
              id: 'p1', payment_date: '2026-03-02', payee: 'Clinic',
              total_paid_cents: 10000, import_source: 'manual', created_at: T,
            },
          },
          {
            op: 'insert',
            table: 'payment_allocations',
            pk: { id: 'a1' },
            after: {
              id: 'a1', payment_id: 'p1', expense_id: 'e1',
              allocation_type: 'payment', allocated_cents: 10000, created_at: T,
            },
          },
          {
            op: 'insert',
            table: 'documents',
            pk: { id: 'doc_prf' },
            after: {
              id: 'doc_prf', blob_id: prfBlobId, file_hmac: prfFileHmac, doc_type: 'payment_proof',
              standardized_filename: 'receipt.png', original_filename: 'receipt.png',
              mime_type: 'image/png', documented_amount_cents: 10000,
              byte_size: prfBytes.byteLength, padded_byte_size: 65536, created_at: T,
            },
          },
          {
            op: 'insert',
            table: 'document_links',
            pk: { id: 'dl_prf' },
            after: { id: 'dl_prf', document_id: 'doc_prf', target_type: 'payment', target_id: 'p1' },
          },
        ],
      },
      {
        commandId: 'aaaaaaaa-1111-4000-8000-000000000003',
        seq: 3,
        commandType: 'RecordHsaDistribution',
        createdAt: T,
        writeSet: [
          {
            op: 'insert',
            table: 'hsa_distributions',
            pk: { id: 'd1' },
            after: {
              id: 'd1', hsa_account_id: 'hsa1', tax_year: 2026,
              distribution_date: '2026-05-01', total_cents: 4000, created_at: T,
            },
          },
          {
            op: 'insert',
            table: 'hsa_distribution_lines',
            pk: { id: 'l1' },
            after: {
              id: 'l1', distribution_id: 'd1', expense_id: 'e1',
              allocation_id: 'a1', amount_cents: 4000, created_at: T,
            },
          },
        ],
      },
    ],
    blobs: [
      { blobId: eobBlobId, bytes: eobBytes },
      { blobId: prfBlobId, bytes: prfBytes },
    ],
    createdAt: T,
  });

  return { ...created, ...built, eobBlobId, prfBlobId, eobBytes, prfBytes };
}

function hydrateAndVerify(restored: Awaited<ReturnType<typeof restoreVaultOffline>>, eobBlobId: string, prfBlobId: string, eobBytes: Uint8Array, prfBytes: Uint8Array) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-rec-'));
  const dbPath = path.join(tmpDir, 'recovered_ledger.sqlite');
  fs.writeFileSync(dbPath, restored.checkpointSqliteBytes);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  for (const cmd of restored.replayedCommands) {
    applyWriteSetToSqlite(db, cmd.writeSet);
  }
  const row = db
    .prepare(
      'SELECT available_to_reimburse_cents, net_hsa_reimbursed_cents, substantiation_grade FROM v_expense_substantiation WHERE expense_id = ?',
    )
    .get('e1') as { available_to_reimburse_cents: number; net_hsa_reimbursed_cents: number; substantiation_grade: string };
  expect(row.available_to_reimburse_cents).toBe(6000);
  expect(row.net_hsa_reimbursed_cents).toBe(4000);
  expect(row.substantiation_grade).toBe('A');

  // Verify zero secret columns exist in recovered_ledger.sqlite
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const cols = db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>;
    for (const col of cols) {
      expect(['inbox_privkey_x25519', 'inboxPrivKeyPkcs8B64', 'hmk', 'k_enc']).not.toContain(col.name);
    }
  }
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });

  expect(restored.blobs.get(eobBlobId)).toEqual(eobBytes);
  expect(restored.blobs.get(prfBlobId)).toEqual(prfBytes);
}

describe('M0 Exit Gate: offline VaultDirectory & .hlvault2.zip recovery', () => {
  it('restores cleanly from VaultDirectory + Recovery Key ONLY', async () => {
    const v = await createSampleVault();
    const restored = await restoreVaultOffline({ files: v.files, recoveryKey: v.recoveryKey });
    hydrateAndVerify(restored, v.eobBlobId, v.prfBlobId, v.eobBytes, v.prfBytes);
  });

  it('restores cleanly from .hlvault2.zip + Master Passphrase ONLY', async () => {
    const v = await createSampleVault();
    const zipBytes = await exportVaultFilesToZip(v.files);
    const unzipped = await readZipToVaultFiles(zipBytes);
    const restored = await restoreVaultOffline({ files: unzipped, passphrase: 'm0-offline-passphrase' });
    hydrateAndVerify(restored, v.eobBlobId, v.prfBlobId, v.eobBytes, v.prfBytes);
  });

  it('rejects tampered keyring, manifest, tail rollback, dropped command, and tampered blob', async () => {
    const v = await createSampleVault();

    // 1. Tampered inboxPubKeyX25519B64 in keyring.json
    const badKr = new Map(v.files);
    badKr.set(
      'keys/keyring.json',
      utf8ToBytes(JSON.stringify({ ...v.keyring, inboxPubKeyX25519B64: btoa('z'.repeat(32)) })),
    );
    await expect(restoreVaultOffline({ files: badKr, recoveryKey: v.recoveryKey })).rejects.toThrow(
      /KEYRING_HMAC_INVALID/,
    );

    // 2. Tampered manifest.json
    const badMan = new Map(v.files);
    badMan.set(
      'manifest.json',
      utf8ToBytes(JSON.stringify({ ...v.manifest, latestSeq: 2 })),
    );
    await expect(restoreVaultOffline({ files: badMan, recoveryKey: v.recoveryKey })).rejects.toThrow(
      /MANIFEST_HMAC_INVALID/,
    );

    // 3. Dropped tail command file
    const missingCmd = new Map(v.files);
    missingCmd.delete(v.manifest.commandFiles[0].path);
    await expect(restoreVaultOffline({ files: missingCmd, recoveryKey: v.recoveryKey })).rejects.toThrow(
      /Missing command file/,
    );

    // 4. Tampered blob ciphertext
    const badBlob = new Map(v.files);
    const blobPath = v.manifest.blobs[0].path;
    const tamperedBytes = new Uint8Array(badBlob.get(blobPath)!);
    tamperedBytes[tamperedBytes.byteLength - 1] ^= 0xff;
    badBlob.set(blobPath, tamperedBytes);
    await expect(restoreVaultOffline({ files: badBlob, recoveryKey: v.recoveryKey })).rejects.toThrow();
  });
});

function findPythonExecutable(): string | null {
  const candidates: string[] = [];
  if (process.env.PYTHON_BIN) candidates.push(process.env.PYTHON_BIN);
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312', 'python.exe'));
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python313', 'python.exe'));
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python311', 'python.exe'));
  }
  candidates.push('python', 'python3');

  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['-c', 'import cryptography, argon2; print("ok")'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (out.trim() === 'ok') return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}

describe('Cross-language Python tools/recover_vault.py E2E verification', () => {
  const pythonBin = findPythonExecutable();
  const maybeIt = pythonBin ? it : it.skip;
  const scriptPath = path.resolve(process.cwd(), 'tools', 'recover_vault.py');
  const vectorsPath = path.resolve(
    process.cwd(),
    'packages',
    'core',
    'src',
    'crypto',
    'vectors',
    'hlv2-v2-vectors.json',
  );

  maybeIt('verifies canonical HLV2 golden vectors via Python 3.11+', () => {
    const out = execFileSync(pythonBin!, [scriptPath, '--verify-vectors', vectorsPath], {
      encoding: 'utf8',
    });
    expect(out).toContain('OK: all HLV2 vectors passed');
    expect(out).toContain('passphrase verified');
  }, 15_000);

  maybeIt('recovers TS-generated VaultDirectory (--recovery-key) and .hlvault2.zip (--passphrase)', async () => {
    const v = await createSampleVault();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-py-e2e-'));
    try {
      // 1. Write VaultDirectory to disk and recover via --recovery-key
      const vaultDir = path.join(tmpRoot, 'vault-dir');
      for (const [rel, bytes] of v.files.entries()) {
        const dest = path.join(vaultDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, bytes);
      }
      const outDir1 = path.join(tmpRoot, 'out-dir');
      execFileSync(pythonBin!, [scriptPath, vaultDir, '--out', outDir1, '--recovery-key', v.recoveryKey], {
        encoding: 'utf8',
      });

      const db1 = new DatabaseSync(path.join(outDir1, 'recovered_ledger.sqlite'));
      const row1 = db1
        .prepare(
          'SELECT available_to_reimburse_cents, net_hsa_reimbursed_cents, substantiation_grade FROM v_expense_substantiation WHERE expense_id = ?',
        )
        .get('e1') as { available_to_reimburse_cents: number; net_hsa_reimbursed_cents: number; substantiation_grade: string };
      db1.close();
      expect(row1.available_to_reimburse_cents).toBe(6000);
      expect(row1.net_hsa_reimbursed_cents).toBe(4000);
      expect(row1.substantiation_grade).toBe('A');
      expect(new Uint8Array(fs.readFileSync(path.join(outDir1, 'documents', 'eob.pdf')))).toEqual(v.eobBytes);
      expect(new Uint8Array(fs.readFileSync(path.join(outDir1, 'documents', 'receipt.png')))).toEqual(v.prfBytes);

      // 2. Write .hlvault2.zip to disk and recover via --passphrase
      const zipPath = path.join(tmpRoot, 'backup.hlvault2.zip');
      fs.writeFileSync(zipPath, await exportVaultFilesToZip(v.files));
      const outDir2 = path.join(tmpRoot, 'out-zip');
      execFileSync(pythonBin!, [scriptPath, zipPath, '--out', outDir2, '--passphrase', 'm0-offline-passphrase'], {
        encoding: 'utf8',
      });

      const db2 = new DatabaseSync(path.join(outDir2, 'recovered_ledger.sqlite'));
      const row2 = db2
        .prepare(
          'SELECT available_to_reimburse_cents, net_hsa_reimbursed_cents, substantiation_grade FROM v_expense_substantiation WHERE expense_id = ?',
        )
        .get('e1') as { available_to_reimburse_cents: number; net_hsa_reimbursed_cents: number; substantiation_grade: string };
      db2.close();
      expect(row2.available_to_reimburse_cents).toBe(6000);
      expect(row2.net_hsa_reimbursed_cents).toBe(4000);
      expect(row2.substantiation_grade).toBe('A');
      expect(new Uint8Array(fs.readFileSync(path.join(outDir2, 'documents', 'eob.pdf')))).toEqual(v.eobBytes);
      expect(new Uint8Array(fs.readFileSync(path.join(outDir2, 'documents', 'receipt.png')))).toEqual(v.prfBytes);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);
});
