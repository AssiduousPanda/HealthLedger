'use client';

import React, { useState } from 'react';
import { Archive, CheckCircle2, Download, FileArchive, ShieldCheck, Upload } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import {
  exportEncryptedVaultBackup,
  restoreEncryptedVaultBackup,
  verifyEncryptedVaultBackup,
  type BackupVerificationResult,
} from '@/lib/backup/hlvault';
import { exportIrsAuditBundle } from '@/lib/export/irsAudit';
import { triggerBlobDownload } from '@/lib/format';
import { computeBackupAgeStatus } from '@/lib/hsa/substantiation';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  downloadAndDecryptDocument,
  listDecryptedDistributions,
  listDecryptedDocuments,
  listDecryptedEncounters,
  listDecryptedPayments,
  listHsaDistributionLines,
  listPaymentAllocations,
} from '@/lib/vault/records';

export default function BackupAndAuditPage() {
  const { household, user, dek, hmacKey, refreshAccountState } = useVault();

  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMsg, setBackupMsg] = useState<string | null>(null);

  const [verifyFile, setVerifyFile] = useState<File | null>(null);
  const [verifyMode, setVerifyMode] = useState<'passphrase' | 'recovery'>('passphrase');
  const [verifySecret, setVerifySecret] = useState('');
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyResult, setVerifyResult] = useState<BackupVerificationResult | null>(null);

  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreMsg, setRestoreMsg] = useState<string | null>(null);

  const [auditYear, setAuditYear] = useState<number>(new Date().getFullYear());
  const [auditBusy, setAuditBusy] = useState(false);
  const [auditMsg, setAuditMsg] = useState<string | null>(null);

  const [error, setError] = useState<string | null>(null);

  const backupAge = computeBackupAgeStatus(household?.last_backup_at ?? null);

  async function handleExportCiphertextBackup() {
    if (!household || !user) return;
    setBackupBusy(true);
    setError(null);
    setBackupMsg(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const archive = await exportEncryptedVaultBackup(supabase, household.id, user.id);
      triggerBlobDownload(archive.blob, archive.filename);
      await refreshAccountState();
      setBackupMsg(
        `Exported ${archive.filename} (${archive.manifest.recordCounts.clinical_encounters} encounters, ${archive.manifest.recordCounts.blobs} encrypted blobs). Save into OneDrive/Backups/HealthLedger/.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup export failed');
    } finally {
      setBackupBusy(false);
    }
  }

  async function handleVerifyBackup(e: React.FormEvent) {
    e.preventDefault();
    if (!verifyFile || !verifySecret.trim()) return;
    setVerifyBusy(true);
    setError(null);
    setVerifyResult(null);
    try {
      const buf = await verifyFile.arrayBuffer();
      const res = await verifyEncryptedVaultBackup(
        buf,
        verifyMode === 'passphrase'
          ? { mode: 'passphrase', passphrase: verifySecret }
          : { mode: 'recovery', recoveryKey: verifySecret },
      );
      setVerifyResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setVerifyBusy(false);
    }
  }

  async function handleRestoreBackup() {
    if (!verifyFile || !user) return;
    if (
      !window.confirm(
        'Restore this .hlvault.zip into your active Supabase project? Existing rows with matching IDs will be upserted.',
      )
    ) {
      return;
    }
    setRestoreBusy(true);
    setError(null);
    setRestoreMsg(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const buf = await verifyFile.arrayBuffer();
      const credential = verifySecret.trim()
        ? verifyMode === 'passphrase'
          ? ({ mode: 'passphrase', passphrase: verifySecret } as const)
          : ({ mode: 'recovery', recoveryKey: verifySecret } as const)
        : undefined;
      const res = await restoreEncryptedVaultBackup(supabase, buf, user.id, credential);
      await refreshAccountState();
      setRestoreMsg(
        `Restored ${res.restoredEncounters} encounters, ${res.restoredPayments} payments, ${res.restoredDistributions} HSA distributions, and ${res.restoredDocuments} encrypted blobs.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Restore failed');
    } finally {
      setRestoreBusy(false);
    }
  }

  async function handleExportIrsAudit(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey) return;
    setAuditBusy(true);
    setError(null);
    setAuditMsg(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      const [encounters, payments, allocations, distributions, distLines, documents] =
        await Promise.all([
          listDecryptedEncounters(supabase, ctx),
          listDecryptedPayments(supabase, ctx),
          listPaymentAllocations(supabase, household.id),
          listDecryptedDistributions(supabase, ctx),
          listHsaDistributionLines(supabase, household.id),
          listDecryptedDocuments(supabase, ctx),
        ]);

      const yearEncounters = encounters.filter((enc) => enc.plan_year === auditYear);
      const yearEncIds = new Set(yearEncounters.map((enc) => enc.id));
      const yearAllocs = allocations.filter((a) => yearEncIds.has(a.encounter_id));
      const yearPayIds = new Set(yearAllocs.map((a) => a.payment_id));
      const yearPayments = payments.filter((p) => yearPayIds.has(p.id));
      const yearDists = distributions.filter((d) => d.tax_year === auditYear);
      const yearDocs = documents.filter(
        (d) =>
          (d.encounter_id && yearEncIds.has(d.encounter_id)) ||
          (d.payment_id && yearPayIds.has(d.payment_id)),
      );

      const bundle = await exportIrsAuditBundle({
        label: String(auditYear),
        taxYear: auditYear,
        encounters: yearEncounters,
        payments: yearPayments,
        allocations: yearAllocs,
        distributions: yearDists,
        distributionLines: distLines,
        documents: yearDocs,
        fetchDecryptedDocumentBytes: async (doc) => {
          const { bytes } = await downloadAndDecryptDocument(supabase, dek, doc);
          return bytes;
        },
      });

      triggerBlobDownload(bundle.blob, bundle.filename);
      setAuditMsg(
        `Exported ${bundle.filename} with ${bundle.encounterCount} encounters and ${bundle.documentCount} decrypted proof documents.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'IRS audit export failed');
    } finally {
      setAuditBusy(false);
    }
  }

  return (
    <AppShell>
      <div className="max-w-4xl space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-[#0F172A]">Ciphertext backup & IRS audit export</h1>
          <p className="text-sm text-[#475569]">
            OneDrive backups remain 100% encrypted; IRS audit bundles decrypt only the selected tax
            year on demand.
          </p>
        </div>

        {error && (
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
            {error}
          </div>
        )}

        {/* Section 1: Zero-Decrypt OneDrive Backup */}
        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Archive className="h-5 w-5 text-[#0F5132]" />
              <h2 className="text-lg font-semibold text-[#0F172A]">
                OneDrive ciphertext backup (.hlvault.zip)
              </h2>
            </div>
            <span
              className={`rounded-md px-2.5 py-1 text-xs font-medium tabular-nums ${
                backupAge.level === 'ok'
                  ? 'bg-[#ECFDF5] text-[#0F5132]'
                  : backupAge.level === 'warn'
                    ? 'bg-[#FFFBEB] text-[#B45309]'
                    : 'bg-[#FEF2F2] text-[#B91C1C]'
              }`}
            >
              {backupAge.label}
            </span>
          </div>

          <p className="text-sm text-[#475569]">
            Packages <code className="rounded bg-[#EEF1F4] px-1">manifest.json</code>,{' '}
            <code className="rounded bg-[#EEF1F4] px-1">database.json</code> (all encrypted rows +
            wrapped DEK), and <code className="rounded bg-[#EEF1F4] px-1">blobs/*.enc</code>{' '}
            without decrypting any PHI.
          </p>

          {backupMsg && (
            <div className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-4 py-3 text-sm text-[#0F5132]">
              {backupMsg}
            </div>
          )}

          <button
            type="button"
            disabled={backupBusy}
            onClick={() => void handleExportCiphertextBackup()}
            className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
          >
            <Download className="h-4 w-4" />
            {backupBusy ? 'Packaging ciphertext archive...' : 'Export ciphertext backup'}
          </button>
        </section>

        {/* Section 2: Verify & Restore Drill */}
        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="h-5 w-5 text-[#0F5132]" />
            <h2 className="text-lg font-semibold text-[#0F172A]">Verify & restore drill</h2>
          </div>

          <p className="text-sm text-[#475569]">
            Drop any <code className="rounded bg-[#EEF1F4] px-1">.hlvault.zip</code> backup to verify
            SHA-256 manifest hashes and test-decrypt random database rows and{' '}
            <code className="rounded bg-[#EEF1F4] px-1">.enc</code> blobs locally.
          </p>

          <form onSubmit={handleVerifyBackup} className="space-y-4 text-sm">
            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label className="block font-medium text-[#0F172A]">Backup archive</label>
                <input
                  type="file"
                  accept=".zip,.hlvault.zip"
                  required
                  onChange={(e) => {
                    setVerifyFile(e.target.files?.[0] ?? null);
                    setVerifyResult(null);
                  }}
                  className="mt-1.5 block w-full text-xs text-[#475569] file:mr-3 file:rounded-md file:border file:border-[#E2E6EC] file:bg-[#EEF1F4] file:px-3 file:py-1.5 file:text-xs file:font-medium"
                />
              </div>
              <div>
                <label className="block font-medium text-[#0F172A]">Credential type</label>
                <select
                  value={verifyMode}
                  onChange={(e) => setVerifyMode(e.target.value as 'passphrase' | 'recovery')}
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                >
                  <option value="passphrase">Master passphrase</option>
                  <option value="recovery">Recovery key</option>
                </select>
              </div>
              <div>
                <label className="block font-medium text-[#0F172A]">
                  {verifyMode === 'passphrase' ? 'Passphrase' : 'Recovery key'}
                </label>
                <input
                  type="password"
                  required
                  value={verifySecret}
                  onChange={(e) => setVerifySecret(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-3">
              <button
                type="submit"
                disabled={verifyBusy || !verifyFile}
                className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
              >
                <CheckCircle2 className="h-4 w-4" />
                {verifyBusy ? 'Verifying...' : 'Verify backup'}
              </button>

              <button
                type="button"
                disabled={restoreBusy || !verifyFile}
                onClick={() => void handleRestoreBackup()}
                className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#E2E6EC] bg-white px-4 py-2 font-medium text-[#0F172A] hover:bg-[#EEF1F4] disabled:opacity-50"
              >
                <Upload className="h-4 w-4" />
                {restoreBusy ? 'Restoring to Supabase...' : 'Restore into project'}
              </button>
            </div>
          </form>

          {verifyResult && (
            <div
              className={`rounded-lg border p-4 text-sm ${
                verifyResult.valid
                  ? 'border-[#BBF7D0] bg-[#ECFDF5] text-[#0F5132]'
                  : 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]'
              }`}
            >
              <p className="font-semibold">
                {verifyResult.valid
                  ? 'Backup verification passed'
                  : 'Backup verification reported errors'}
              </p>
              <p className="mt-1 tabular-nums">
                Hashes: {verifyResult.hashesVerified ? 'OK' : 'Failed'} · DEK unwrapped:{' '}
                {verifyResult.dekUnwrapped ? 'Yes' : 'No'} · Sampled rows decrypted:{' '}
                {verifyResult.sampledRowsDecrypted} · Sampled blobs decrypted:{' '}
                {verifyResult.sampledBlobsDecrypted}
              </p>
              {verifyResult.errors.length > 0 && (
                <ul className="mt-2 list-disc pl-5 text-xs">
                  {verifyResult.errors.map((err, i) => (
                    <li key={i}>{err}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {restoreMsg && (
            <div className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-4 py-3 text-sm text-[#0F5132]">
              {restoreMsg}
            </div>
          )}
        </section>

        {/* Section 3: IRS Pub 969 Audit Export */}
        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <FileArchive className="h-5 w-5 text-[#0F5132]" />
            <h2 className="text-lg font-semibold text-[#0F172A]">
              IRS Pub 969 audit bundle (decrypted ZIP)
            </h2>
          </div>
          <p className="text-sm text-[#475569]">
            Decrypts only the selected tax year&apos;s encounters, Form 8889 distribution mapping,
            and linked proof documents into a portable ZIP archive.
          </p>

          <form onSubmit={handleExportIrsAudit} className="flex flex-wrap items-end gap-4 text-sm">
            <div>
              <label className="block font-medium text-[#0F172A]">Tax / plan year</label>
              <input
                type="number"
                value={auditYear}
                onChange={(e) => setAuditYear(Number(e.target.value))}
                className="mt-1.5 w-32 rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
              />
            </div>

            <button
              type="submit"
              disabled={auditBusy}
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2.5 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
            >
              <Download className="h-4 w-4" />
              {auditBusy ? 'Decrypting & zipping...' : 'Export IRS audit bundle'}
            </button>
          </form>

          {auditMsg && (
            <div className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-4 py-3 text-sm text-[#0F5132]">
              {auditMsg}
            </div>
          )}
        </section>
      </div>
    </AppShell>
  );
}
