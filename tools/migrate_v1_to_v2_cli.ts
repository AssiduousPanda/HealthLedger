/**
 * M2 CLI runner: migrate a v1 `.hlvault.zip` backup OR read-only live v1 Supabase
 * into a fresh v2 VaultDirectory (seq = 0 genesis checkpoint) + optional `.hlvault2.zip`.
 *
 * Security: never prints passphrases, recovery keys, or patient PHI to stdout.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { createClient } from '@supabase/supabase-js';
import {
  exportVaultFilesToZip,
  formatMigrationReportMarkdown,
  loadV1FromBackupZip,
  loadV1FromLiveSupabase,
  migrateV1ToV2Genesis,
  restoreVaultOffline,
  VaultEngine,
  type V1SupabaseReadClient,
  type V1UnlockCredential,
} from '../packages/core/src/index';
import {
  NodeFsExternalTrustStore,
  NodeFsVaultStorageAdapter,
  NodeSqliteDriver,
} from '../packages/core/src/node';

function printHelp(): void {
  console.log(`HealthLedger Vault — M2 v1 -> v2 Genesis Migrator

Usage:
  node tools/migrate_v1_to_v2.mjs --zip <backup.hlvault.zip> --out-vault <dir> --out-trust <dir> [options]
  node tools/migrate_v1_to_v2.mjs --live-supabase --out-vault <dir> --out-trust <dir> [options]

Options:
  --zip <path>            Path to a v1 .hlvault.zip backup archive
  --live-supabase         Read paginated tables & blobs from live v1 Supabase (read-only)
  --out-vault <dir>       Output v2 VaultDirectory path (created if absent)
  --out-trust <dir>       Output external trust_state.json directory (outside OneDrive)
  --out-zip <path>        Optional output path for .hlvault2.zip archive
  --out-report <path>     Optional output path for Markdown migration report
  --device-id <id>        Device ID for signed genesis head (default: win-migrator-1)
  --verify-recovery       Verify TS offline restore (passphrase + recovery key) and Python recover_vault.py
  --print-report          Print the PHI-free Markdown migration report to stdout
  --help                  Show this help message

Credentials (via env vars or interactive prompt — never logged):
  HL_V1_PASSPHRASE        v1 Master Passphrase
  HL_V1_RECOVERY_KEY      v1 64-hex Recovery Key (alternative to HL_V1_PASSPHRASE)
  HL_V2_PASSPHRASE        New v2 Master Passphrase
  HL_V1_EMAIL             Supabase email (for --live-supabase)
  HL_V1_PASSWORD          Supabase password (for --live-supabase)
`);
}

function findPythonWithRecoveryDeps(): string | null {
  const candidates = [
    process.env.PYTHON_BIN,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312', 'python.exe')
      : null,
    'python',
    'python3',
  ].filter(Boolean) as string[];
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

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function loadEnvLocalIfPresent(): void {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[key]) process.env[key] = val;
  }
}

function promptLine(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function resolveV1Credential(): Promise<V1UnlockCredential> {
  const rec = process.env.HL_V1_RECOVERY_KEY?.trim();
  if (rec) return { mode: 'recovery', recoveryKey: rec };
  const pass = process.env.HL_V1_PASSPHRASE;
  if (pass) return { mode: 'passphrase', passphrase: pass };
  const input = await promptLine('Enter v1 Master Passphrase (or leave blank to enter Recovery Key): ');
  if (input) return { mode: 'passphrase', passphrase: input };
  const recInput = await promptLine('Enter v1 64-hex Recovery Key: ');
  if (!recInput) throw new Error('v1 credential is required');
  return { mode: 'recovery', recoveryKey: recInput };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.length === 0) {
    printHelp();
    return;
  }

  const zipPath = getArg(args, '--zip');
  const liveSupabase = args.includes('--live-supabase');
  const outVault = getArg(args, '--out-vault');
  const outTrust = getArg(args, '--out-trust');
  const outZip = getArg(args, '--out-zip');
  const outReport = getArg(args, '--out-report');
  const deviceId = getArg(args, '--device-id') ?? 'win-migrator-1';
  const verifyRecovery = args.includes('--verify-recovery');
  const printReport = args.includes('--print-report');

  if ((!zipPath && !liveSupabase) || (zipPath && liveSupabase)) {
    throw new Error('Specify exactly one of --zip <path> or --live-supabase');
  }
  if (!outVault || !outTrust) {
    throw new Error('Both --out-vault <dir> and --out-trust <dir> are required');
  }

  const v1Credential = await resolveV1Credential();
  const v2Passphrase =
    process.env.HL_V2_PASSPHRASE || (await promptLine('Enter new v2 Master Passphrase: '));
  if (!v2Passphrase) throw new Error('v2 Master Passphrase is required');

  let snapshot;
  if (zipPath) {
    console.log(`Loading v1 backup archive from ${path.basename(zipPath)}...`);
    snapshot = await loadV1FromBackupZip(new Uint8Array(fs.readFileSync(path.resolve(zipPath))));
  } else {
    loadEnvLocalIfPresent();
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !anonKey) {
      throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_ANON_KEY');
    }
    const email = process.env.HL_V1_EMAIL || (await promptLine('v1 Supabase email: '));
    const password = process.env.HL_V1_PASSWORD || (await promptLine('v1 Supabase password: '));
    const supabase = createClient(url, anonKey);
    const { data: authData, error: authErr } = await supabase.auth.signInWithPassword({ email, password });
    if (authErr || !authData.user) throw new Error(authErr?.message ?? 'Supabase sign-in failed');

    const { data: secRow, error: secErr } = await supabase
      .from('user_security_profile')
      .select('default_household_id')
      .eq('user_id', authData.user.id)
      .single();
    if (secErr || !secRow?.default_household_id) {
      throw new Error(secErr?.message ?? 'Could not resolve default_household_id');
    }

    console.log('Reading paginated v1 Supabase tables & encrypted blobs (read-only)...');
    snapshot = await loadV1FromLiveSupabase(supabase as unknown as V1SupabaseReadClient, {
      householdId: String(secRow.default_household_id),
      userId: authData.user.id,
      onProgress: (stage, count) => {
        if (stage === 'tables_loaded') console.log(`  Loaded tables (${count} encounters + metrics).`);
      },
    });
    await supabase.auth.signOut();
  }

  const storage = new NodeFsVaultStorageAdapter(path.resolve(outVault));
  const trustStore = new NodeFsExternalTrustStore(path.resolve(outTrust));

  console.log('Migrating into v2 seq=0 genesis checkpoint and running Two-Tier verification gate...');
  const result = await migrateV1ToV2Genesis({
    snapshot,
    v1Credential,
    v2Passphrase,
    deviceId,
    storage,
    trustStore,
    sqliteFactory: (bytes) => new NodeSqliteDriver(bytes),
  });

  let zipBytes: Uint8Array<ArrayBuffer> | null = null;
  let exportedFiles: Awaited<ReturnType<VaultEngine['exportFilesSnapshot']>> | null = null;
  if (outZip || verifyRecovery) {
    const engine = await VaultEngine.open({
      storage,
      trustStore,
      sqliteFactory: (bytes) => new NodeSqliteDriver(bytes),
      deviceId,
      passphrase: v2Passphrase,
    });
    try {
      exportedFiles = await engine.exportFilesSnapshot();
      zipBytes = await exportVaultFilesToZip(exportedFiles);
    } finally {
      engine.close();
    }
    if (outZip) {
      fs.mkdirSync(path.dirname(path.resolve(outZip)), { recursive: true });
      fs.writeFileSync(path.resolve(outZip), zipBytes);
      console.log(`Wrote v2 archive: ${path.resolve(outZip)}`);
    }
  }

  let recoveryStatusLines = '';
  if (verifyRecovery && exportedFiles && zipBytes) {
    const expectedBlobCount =
      result.parityReport.checks.find((c) => c.name === 'count.blobs')?.v2Value ?? 0;
    const expectedExpenseCount =
      result.parityReport.checks.find((c) => c.name === 'count.expenses')?.v2Value ?? 0;

    const byPass = await restoreVaultOffline({ files: exportedFiles, passphrase: v2Passphrase });
    const byRec = await restoreVaultOffline({ files: exportedFiles, recoveryKey: result.recoveryKey });
    if (byPass.blobs.size !== expectedBlobCount || byRec.blobs.size !== expectedBlobCount) {
      throw new Error(
        `TS_OFFLINE_RESTORE_BLOB_COUNT_MISMATCH: expected=${expectedBlobCount}, pass=${byPass.blobs.size}, rec=${byRec.blobs.size}`,
      );
    }
    recoveryStatusLines += '  TS Offline Restore (Passphrase + 64-Hex Recovery Key): PASS\n';

    const py = findPythonWithRecoveryDeps();
    if (!py) {
      recoveryStatusLines += '  Python Break-Glass Recovery (tools/recover_vault.py): SKIPPED (python+cryptography+argon2 not found)\n';
    } else {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hlv2-m2-rec-'));
      try {
        const zipForPy = outZip ? path.resolve(outZip) : path.join(tempRoot, 'verify.hlvault2.zip');
        if (!outZip) fs.writeFileSync(zipForPy, zipBytes);
        const recOutDir = path.join(tempRoot, 'py-out');
        const recoverScript = path.resolve(process.cwd(), 'tools/recover_vault.py');
        execFileSync(
          py,
          [recoverScript, zipForPy, '--out', recOutDir, '--recovery-key', result.recoveryKey],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const pyDb = new DatabaseSync(path.join(recOutDir, 'recovered_ledger.sqlite'));
        try {
          const row = pyDb.prepare('SELECT COUNT(*) AS c FROM expenses WHERE deleted_at IS NULL').get() as {
            c: number;
          };
          if (Number(row.c) !== expectedExpenseCount) {
            throw new Error(
              `PYTHON_RECOVERY_EXPENSE_COUNT_MISMATCH: expected=${expectedExpenseCount}, got=${row.c}`,
            );
          }
        } finally {
          pyDb.close();
        }
        recoveryStatusLines += '  Python Break-Glass Recovery (tools/recover_vault.py): PASS\n';
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    }
  }

  const reportMd = formatMigrationReportMarkdown(result);
  if (outReport) {
    fs.mkdirSync(path.dirname(path.resolve(outReport)), { recursive: true });
    fs.writeFileSync(path.resolve(outReport), reportMd, 'utf8');
    console.log(`Wrote migration report: ${path.resolve(outReport)}`);
  }

  console.log(
    `\nM2 Migration COMPLETE:\n` +
      `  Source:              ${result.sourceMode}\n` +
      `  Genesis Checkpoint:  ${result.checkpointFile} (seq=0)\n` +
      `  Tier 1 Parity:       ${result.parityReport.passed ? 'PASS (diff=0)' : 'FAIL'} (${result.parityReport.checks.length} checks)\n` +
      `  Tier 2 Unexplained:  ${result.deltaReport.unexplainedExpenseDeltas.length}\n` +
      `  Persons / HSA Accts: ${result.createdPersons.length} / ${result.createdHsaAccounts.length}\n` +
      `  Resealed Inbox:      ${result.resealedPendingInboxItems.length} item(s)\n` +
      recoveryStatusLines +
      `\nIMPORTANT: Store your newly generated v2 64-hex Recovery Key offline immediately (not printed to stdout).`,
  );

  if (printReport) {
    console.log(`\n${reportMd}`);
  }
}

main().catch((err) => {
  console.error(`Migration failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
