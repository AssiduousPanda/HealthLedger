'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Link2, Plus, Trash2, X } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import { formatCurrency, formatDate } from '@/lib/format';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  createHsaDistribution,
  createHsaDistributionLine,
  deleteHsaDistribution,
  deleteHsaDistributionLine,
  listDecryptedDistributions,
  listDecryptedEncounters,
  listDecryptedPayments,
  listHsaDistributionLines,
  listPaymentAllocations,
  markEncounterPaidStandingRule,
} from '@/lib/vault/records';
import type {
  ClinicalEncounter,
  HsaDistribution,
  HsaDistributionLineRow,
  PaymentAllocationRow,
  PaymentTransaction,
} from '@/types/database';

export default function HsaDistributionsPage() {
  const { household, dek, hmacKey } = useVault();
  const [distributions, setDistributions] = useState<HsaDistribution[]>([]);
  const [lines, setLines] = useState<HsaDistributionLineRow[]>([]);
  const [allocations, setAllocations] = useState<PaymentAllocationRow[]>([]);
  const [payments, setPayments] = useState<PaymentTransaction[]>([]);
  const [encounters, setEncounters] = useState<ClinicalEncounter[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [distDate, setDistDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [taxYear, setTaxYear] = useState(() => new Date().getFullYear());
  const [totalAmount, setTotalAmount] = useState('');
  const [custodian, setCustodian] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [notes, setNotes] = useState('');

  const [activeDist, setActiveDist] = useState<HsaDistribution | null>(null);
  const [selectedAllocId, setSelectedAllocId] = useState('');
  const [lineAmount, setLineAmount] = useState('');
  const [settlingId, setSettlingId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (!household || !dek || !hmacKey) return;
    setLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      const [distList, lineList, allocList, payList, encList] = await Promise.all([
        listDecryptedDistributions(supabase, ctx),
        listHsaDistributionLines(supabase, household.id),
        listPaymentAllocations(supabase, household.id),
        listDecryptedPayments(supabase, ctx),
        listDecryptedEncounters(supabase, ctx),
      ]);
      setDistributions(distList);
      setLines(lineList);
      setAllocations(allocList);
      setPayments(payList);
      setEncounters(encList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load HSA distributions');
    } finally {
      setLoading(false);
    }
  }, [dek, hmacKey, household]);

  useEffect(() => {
    const id = setTimeout(() => {
      void loadData();
    }, 0);
    return () => clearTimeout(id);
  }, [loadData]);

  async function handleCreateDistribution(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey) return;
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await createHsaDistribution(
        supabase,
        { householdId: household.id, dek, hmacKey },
        {
          tax_year: taxYear,
          distribution_date: distDate,
          total_amount: Number(totalAmount),
          custodian_name: custodian,
          confirmation_number: confirmation,
          notes,
        },
      );
      setShowCreate(false);
      setTotalAmount('');
      setNotes('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create distribution');
    }
  }

  async function handleAddLine(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !activeDist) return;
    setError(null);
    const amt = Number(lineAmount);
    if (!selectedAllocId || !Number.isFinite(amt) || amt <= 0) {
      setError('Select an eligible payment allocation and enter a positive amount.');
      return;
    }

    try {
      const supabase = getSupabaseBrowserClient();
      await createHsaDistributionLine(supabase, household.id, {
        distribution_id: activeDist.id,
        allocation_id: selectedAllocId,
        amount: amt,
      });
      setLineAmount('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add distribution line');
    }
  }

  const eligibleAllocations = allocations.filter((a) => {
    if (a.allocation_type !== 'payment') return false;
    const pay = payments.find((p) => p.id === a.payment_id);
    return pay && !pay.paid_directly_with_hsa;
  });

  const unpaidEobEncounters = encounters.filter(
    (e) =>
      e.hsa_eligible &&
      !e.taken_as_itemized_deduction &&
      e.patient_responsibility - e.substantiation.net_paid > 0.01,
  );

  async function handleSettleEncounterStandingRule(enc: ClinicalEncounter) {
    if (!household || !dek || !hmacKey) return;
    setSettlingId(enc.id);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await markEncounterPaidStandingRule(
        supabase,
        { householdId: household.id, dek, hmacKey },
        enc,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark encounter paid');
    } finally {
      setSettlingId(null);
    }
  }

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-[#0F172A]">HSA distributions</h1>
            <p className="text-sm text-[#475569]">
              Reconcile lump-sum or partial HSA reimbursements against out-of-pocket allocations.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26]"
          >
            <Plus className="h-4 w-4" />
            Record distribution
          </button>
        </div>

        {error && (
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
            {error}
          </div>
        )}

        {!loading && unpaidEobEncounters.length > 0 && (
          <div className="rounded-xl border border-[#E2E6EC] bg-white p-5 space-y-3">
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A]">
                Unsettled EOB Balances ({unpaidEobEncounters.length})
              </h2>
              <p className="text-xs text-[#475569]">
                Deductible and coinsurance EOBs wait for payment receipts by default. For older
                settled visits without a saved card receipt, mark them paid out-of-pocket to bank
                them at Grade B.
              </p>
            </div>
            <div className="divide-y divide-[#E2E6EC] rounded-lg border border-[#E2E6EC]">
              {unpaidEobEncounters.slice(0, 12).map((enc) => {
                const unpaid =
                  Math.round(
                    (enc.patient_responsibility - enc.substantiation.net_paid) * 100,
                  ) / 100;
                return (
                  <div
                    key={enc.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
                  >
                    <div>
                      <span className="font-mono text-[#475569]">{formatDate(enc.service_date)}</span>{' '}
                      · <span className="font-semibold text-[#0F172A]">{enc.provider}</span>{' '}
                      <span className="text-[#475569]">({enc.service_description})</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="font-mono font-semibold text-[#0F172A]">
                        {formatCurrency(unpaid)} unpaid
                      </span>
                      <button
                        type="button"
                        disabled={settlingId === enc.id}
                        onClick={() => void handleSettleEncounterStandingRule(enc)}
                        className="inline-flex items-center gap-1 rounded-md border border-[#BBF7D0] bg-[#ECFDF5] px-2.5 py-1 font-medium text-[#0F5132] hover:bg-[#D1FAE5] disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {settlingId === enc.id ? 'Saving...' : 'Mark Paid (No Receipt Saved)'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="rounded-xl border border-[#E2E6EC] bg-white overflow-hidden">
          {loading ? (
            <div className="p-6 text-sm text-[#475569]">Decrypting distributions...</div>
          ) : distributions.length === 0 ? (
            <div className="p-6 text-sm text-[#475569]">No HSA distributions recorded yet.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[#E2E6EC] bg-[#EEF1F4] text-xs font-medium text-[#475569]">
                  <tr>
                    <th className="px-4 py-3">Date</th>
                    <th className="px-4 py-3">Tax year</th>
                    <th className="px-4 py-3">Custodian</th>
                    <th className="px-4 py-3">Confirmation</th>
                    <th className="px-4 py-3 text-right">Total</th>
                    <th className="px-4 py-3 text-right">Reconciled</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E6EC]">
                  {distributions.map((dist) => {
                    const distLines = lines.filter((l) => l.distribution_id === dist.id);
                    const used = distLines.reduce((s, l) => s + l.amount, 0);
                    const unreconciled = dist.total_amount - used > 0.01;
                    return (
                      <tr key={dist.id} className="hover:bg-[#F7F8F9]">
                        <td className="px-4 py-3 tabular-nums">{formatDate(dist.distribution_date)}</td>
                        <td className="px-4 py-3 tabular-nums">{dist.tax_year}</td>
                        <td className="px-4 py-3 font-medium text-[#0F172A]">
                          {dist.custodian_name ?? '—'}
                        </td>
                        <td className="px-4 py-3 text-[#475569]">
                          {dist.confirmation_number ?? '—'}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums font-medium">
                          {formatCurrency(dist.total_amount)}
                        </td>
                        <td
                          className={`px-4 py-3 text-right tabular-nums font-medium ${
                            unreconciled ? 'text-[#B45309]' : 'text-[#0F5132]'
                          }`}
                        >
                          {formatCurrency(used)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => {
                                setActiveDist(dist);
                                setSelectedAllocId(eligibleAllocations[0]?.id ?? '');
                              }}
                              className="inline-flex items-center gap-1 text-xs font-medium text-[#0F5132] hover:underline"
                            >
                              <Link2 className="h-3.5 w-3.5" />
                              Match lines ({distLines.length})
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                if (!household || !window.confirm('Delete this HSA distribution?'))
                                  return;
                                const supabase = getSupabaseBrowserClient();
                                await deleteHsaDistribution(supabase, household.id, dist.id);
                                await loadData();
                              }}
                              aria-label="Delete distribution"
                              className="text-[#475569] hover:text-[#B91C1C]"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Create Distribution Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-lg rounded-xl border border-[#E2E6EC] bg-white p-6">
            <div className="flex items-center justify-between border-b border-[#E2E6EC] pb-3">
              <h2 className="text-lg font-semibold text-[#0F172A]">Record HSA distribution</h2>
              <button type="button" onClick={() => setShowCreate(false)}>
                <X className="h-5 w-5 text-[#475569]" />
              </button>
            </div>
            <form onSubmit={handleCreateDistribution} className="mt-4 space-y-4 text-sm">
              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label className="block font-medium">Distribution date</label>
                  <input
                    type="date"
                    required
                    value={distDate}
                    onChange={(e) => {
                      setDistDate(e.target.value);
                      if (e.target.value) setTaxYear(Number(e.target.value.slice(0, 4)));
                    }}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium">Tax year (1099-SA)</label>
                  <input
                    type="number"
                    required
                    value={taxYear}
                    onChange={(e) => setTaxYear(Number(e.target.value))}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium">Total amount ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={totalAmount}
                    onChange={(e) => setTotalAmount(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block font-medium">Custodian (Fidelity, HealthEquity...)</label>
                  <input
                    type="text"
                    value={custodian}
                    onChange={(e) => setCustodian(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-medium">Confirmation number</label>
                  <input
                    type="text"
                    value={confirmation}
                    onChange={(e) => setConfirmation(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium">Notes (encrypted)</label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                />
              </div>

              <div className="flex justify-end gap-3 border-t border-[#E2E6EC] pt-4">
                <button
                  type="button"
                  onClick={() => setShowCreate(false)}
                  className="rounded-lg border border-[#E2E6EC] px-4 py-2 text-[#475569]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26]"
                >
                  Save distribution
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Line Allocator Modal */}
      {activeDist && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-xl rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-[#E2E6EC] pb-3">
              <div>
                <h2 className="text-lg font-semibold text-[#0F172A]">
                  Distribution lines ({formatCurrency(activeDist.total_amount)})
                </h2>
                <p className="text-xs text-[#475569]">
                  {formatDate(activeDist.distribution_date)} · Tax year {activeDist.tax_year}
                </p>
              </div>
              <button type="button" onClick={() => setActiveDist(null)}>
                <X className="h-5 w-5 text-[#475569]" />
              </button>
            </div>

            <div className="space-y-2">
              {lines
                .filter((l) => l.distribution_id === activeDist.id)
                .map((l) => {
                  const alloc = allocations.find((a) => a.id === l.allocation_id);
                  const enc = alloc
                    ? encounters.find((e) => e.id === alloc.encounter_id)
                    : undefined;
                  return (
                    <div
                      key={l.id}
                      className="flex items-center justify-between rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm"
                    >
                      <span>
                        {enc
                          ? `${enc.service_date} · ${enc.provider}`
                          : l.allocation_id}
                      </span>
                      <div className="flex items-center gap-3">
                        <span className="tabular-nums font-medium">
                          {formatCurrency(l.amount)}
                        </span>
                        <button
                          type="button"
                          onClick={async () => {
                            if (!household) return;
                            const supabase = getSupabaseBrowserClient();
                            await deleteHsaDistributionLine(supabase, household.id, l.id);
                            await loadData();
                          }}
                          className="text-[#475569] hover:text-[#B91C1C]"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
            </div>

            <form onSubmit={handleAddLine} className="grid gap-3 border-t border-[#E2E6EC] pt-4 sm:grid-cols-3 text-sm">
              <select
                value={selectedAllocId}
                onChange={(e) => setSelectedAllocId(e.target.value)}
                className="sm:col-span-2 rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
              >
                <option value="">Select eligible payment allocation...</option>
                {eligibleAllocations.map((a) => {
                  const enc = encounters.find((e) => e.id === a.encounter_id);
                  const alreadyReimbursed = lines
                    .filter((l) => l.allocation_id === a.id)
                    .reduce((s, l) => s + l.amount, 0);
                  const rem = Math.max(0, a.allocated_amount - alreadyReimbursed);
                  return (
                    <option key={a.id} value={a.id}>
                      {enc ? `${enc.service_date} — ${enc.provider}` : a.id} (Avail:{' '}
                      {formatCurrency(rem)})
                    </option>
                  );
                })}
              </select>
              <input
                type="number"
                step="0.01"
                min="0.01"
                placeholder="Amount"
                value={lineAmount}
                onChange={(e) => setLineAmount(e.target.value)}
                className="rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
              />
              <button
                type="submit"
                className="sm:col-span-3 rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26]"
              >
                Link reimbursement line
              </button>
            </form>
          </div>
        </div>
      )}
    </AppShell>
  );
}
