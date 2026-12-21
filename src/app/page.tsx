'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AlertTriangle, Archive, ArrowRight, ShieldAlert } from 'lucide-react';
import {
  EncounterLedgerHeader,
  EncounterLedgerRow,
} from '@/components/encounters/EncounterLedgerRow';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import { formatCurrency } from '@/lib/format';
import {
  collectComplianceWarnings,
  computeBackupAgeStatus,
  type ComplianceWarning,
} from '@/lib/hsa/substantiation';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  listDecryptedDistributions,
  listDecryptedEncounters,
  listDecryptedPayments,
  listHsaDistributionLines,
} from '@/lib/vault/records';
import type { ClinicalEncounter, HsaDistribution, PaymentTransaction } from '@/types/database';

export default function DashboardPage() {
  const router = useRouter();
  const { household, dek, hmacKey } = useVault();
  const [encounters, setEncounters] = useState<ClinicalEncounter[]>([]);
  const [payments, setPayments] = useState<PaymentTransaction[]>([]);
  const [warnings, setWarnings] = useState<ComplianceWarning[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!household || !dek || !hmacKey) return;
    let cancelled = false;

    async function load() {
      if (!household || !dek || !hmacKey) return;
      setLoading(true);
      setError(null);
      try {
        const supabase = getSupabaseBrowserClient();
        const ctx = { householdId: household.id, dek, hmacKey };
        const [encList, payList, distList, lineList] = await Promise.all([
          listDecryptedEncounters(supabase, ctx),
          listDecryptedPayments(supabase, ctx),
          listDecryptedDistributions(supabase, ctx),
          listHsaDistributionLines(supabase, household.id),
        ]);

        if (cancelled) return;

        const distWithLines: Array<HsaDistribution & { allocated_line_total: number }> =
          distList.map((d) => ({
            ...d,
            allocated_line_total: lineList
              .filter((l) => l.distribution_id === d.id)
              .reduce((acc, l) => acc + l.amount, 0),
          }));

        setEncounters(encList);
        setPayments(payList);
        setWarnings(
          collectComplianceWarnings(
            encList,
            distWithLines,
            household.hsa_establishment_date,
          ),
        );
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load dashboard');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [dek, hmacKey, household]);

  const totalHsaReimbursable = encounters.reduce(
    (sum, e) => sum + e.substantiation.hsa_reimbursable_remaining,
    0,
  );
  const totalOutOfPocketPaid = payments
    .filter((p) => !p.paid_directly_with_hsa)
    .reduce((sum, p) => sum + p.total_paid, 0);
  const totalDirectHsaPaid = payments
    .filter((p) => p.paid_directly_with_hsa)
    .reduce((sum, p) => sum + p.total_paid, 0);

  const gradeCounts = {
    A: encounters.filter((e) => e.substantiation.substantiation_grade === 'A').length,
    B: encounters.filter((e) => e.substantiation.substantiation_grade === 'B').length,
    C: encounters.filter((e) => e.substantiation.substantiation_grade === 'C').length,
  };

  const backupAge = computeBackupAgeStatus(household?.last_backup_at ?? null);

  return (
    <AppShell flush>
      <div className="flex flex-1 flex-col bg-white">
        {/* Flush Top Page Header */}
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E6EC] px-4 py-5 sm:px-7">
          <div>
            <h1 className="text-2xl font-bold text-[#0F172A]">
              {household?.name ?? 'Household'} Vault
            </h1>
            <p className="mt-0.5 text-sm text-[#475569]">
              HSA establishment date:{' '}
              <span className="tabular-nums font-medium text-[#0F172A]">
                {household?.hsa_establishment_date ?? 'Not set'}
              </span>
            </p>
          </div>

          <div className="flex items-center gap-3">
            <Link
              href="/backup"
              className={`hl-transition inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-sm font-medium tabular-nums ${
                backupAge.level === 'ok'
                  ? 'border-[#BBF7D0] bg-[#ECFDF5] text-[#0F5132]'
                  : backupAge.level === 'warn'
                    ? 'border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]'
                    : 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]'
              }`}
            >
              <Archive className="h-4 w-4" />
              {backupAge.label}
            </Link>
            <Link
              href="/encounters"
              className="hl-transition inline-flex items-center gap-1.5 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26]"
            >
              Add encounter
            </Link>
          </div>
        </header>

        {error && (
          <div className="border-b border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C] sm:px-7">
            {error}
          </div>
        )}

        {/* Flush 4-Column Financial & Substantiation Strip */}
        <section className="grid divide-y divide-[#E2E6EC] border-b border-[#E2E6EC] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
          <div className="px-4 py-5 sm:px-7">
            <p className="text-[13px] font-medium text-[#475569]">HSA reimbursable remaining</p>
            <p className="mt-1.5 text-2xl font-bold tabular-nums text-[#0F5132]">
              {formatCurrency(totalHsaReimbursable)}
            </p>
            <p className="mt-1 text-[13px] text-[#475569]">
              Eligible out-of-pocket in HSA bank
            </p>
          </div>

          <div className="px-4 py-5 sm:px-7">
            <p className="text-[13px] font-medium text-[#475569]">Paid out-of-pocket (non-HSA)</p>
            <p className="mt-1.5 text-2xl font-bold tabular-nums text-[#0F172A]">
              {formatCurrency(totalOutOfPocketPaid)}
            </p>
            <p className="mt-1 text-[13px] text-[#475569]">
              Personal card, bank, or check outflows
            </p>
          </div>

          <div className="px-4 py-5 sm:px-7">
            <p className="text-[13px] font-medium text-[#475569]">Paid directly with HSA</p>
            <p className="mt-1.5 text-2xl font-bold tabular-nums text-[#0F172A]">
              {formatCurrency(totalDirectHsaPaid)}
            </p>
            <p className="mt-1 text-[13px] text-[#475569]">
              HSA debit card or custodian check
            </p>
          </div>

          <div className="px-4 py-5 sm:px-7">
            <p className="text-[13px] font-medium text-[#475569]">Substantiation grades</p>
            <div className="mt-1.5 flex items-baseline gap-4 tabular-nums">
              <span className="text-xl font-bold text-[#0F5132]">A: {gradeCounts.A}</span>
              <span className="text-xl font-bold text-[#B45309]">B: {gradeCounts.B}</span>
              <span className="text-xl font-bold text-[#B91C1C]">C: {gradeCounts.C}</span>
            </div>
            <p className="mt-1 text-[13px] text-[#475569]">
              Derived from encrypted proof documents
            </p>
          </div>
        </section>

        {/* Compliance Warnings */}
        {warnings.length > 0 && (
          <section className="space-y-3 border-b border-[#FDE68A] bg-[#FFFBEB] px-4 py-4 sm:px-7">
            <div className="flex items-center gap-2 text-[#B45309]">
              <AlertTriangle className="h-4 w-4" />
              <h2 className="text-sm font-semibold text-[#0F172A]">
                IRS Publication 969 compliance alerts ({warnings.length})
              </h2>
            </div>
            <ul className="space-y-2">
              {warnings.map((w) => (
                <li
                  key={w.id}
                  className="flex items-start gap-2.5 rounded-lg border border-[#E2E6EC] bg-white px-4 py-2.5 text-sm"
                >
                  <ShieldAlert
                    className={`mt-0.5 h-4 w-4 shrink-0 ${
                      w.severity === 'red' ? 'text-[#B91C1C]' : 'text-[#B45309]'
                    }`}
                  />
                  <div>
                    <p className="font-medium text-[#0F172A]">{w.title}</p>
                    <p className="text-xs text-[#475569]">{w.detail}</p>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Flush Recent Clinical Encounters Ledger */}
        <section className="flex flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-[#E2E6EC] bg-[#EEF1F4] px-4 py-3 sm:px-7">
            <h2 className="text-[15px] font-semibold text-[#0F172A]">Recent clinical encounters</h2>
            <Link
              href="/encounters"
              className="inline-flex items-center gap-1 text-sm font-semibold text-[#0F5132] hover:underline"
            >
              View all <ArrowRight className="h-4 w-4" />
            </Link>
          </div>

          {loading ? (
            <div className="px-4 py-6 text-sm text-[#475569] sm:px-7">
              Decrypting vault records...
            </div>
          ) : encounters.length === 0 ? (
            <div className="px-4 py-6 text-sm text-[#475569] sm:px-7">
              No clinical encounters recorded yet. Add your first encounter to start tracking HSA
              substantiation.
            </div>
          ) : (
            <div>
              <EncounterLedgerHeader />
              {encounters.slice(0, 8).map((enc) => (
                <EncounterLedgerRow
                  key={enc.id}
                  encounter={enc}
                  onSelect={() =>
                    router.push(`/encounters?detail=${encodeURIComponent(enc.id)}&from=dashboard`)
                  }
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </AppShell>
  );
}
