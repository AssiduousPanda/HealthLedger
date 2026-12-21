'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, Link2, Plus, Stethoscope, Trash2, X } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import { inferCategoryFromText } from '@/lib/ai/eobParser';
import { CATEGORY_LABELS, formatCurrency, formatDate } from '@/lib/format';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  createPaymentAllocation,
  deletePayment,
  deletePaymentAllocation,
  listDecryptedEncounters,
  listDecryptedPayments,
  listPaymentAllocations,
  upsertEncryptedEncounter,
  upsertEncryptedPayment,
  type UpsertEncounterInput,
  type UpsertPaymentInput,
} from '@/lib/vault/records';
import type {
  AllocationType,
  ClinicalEncounter,
  EncounterCategory,
  PaymentAllocationRow,
  PaymentStatus,
  PaymentTransaction,
  RelationshipType,
} from '@/types/database';

const DEFAULT_PAYMENT = (): UpsertPaymentInput => ({
  payment_date: new Date().toISOString().slice(0, 10),
  payee: '',
  total_paid: 0,
  payment_method: 'Credit card',
  paid_directly_with_hsa: false,
  receipt_serial: '',
  payment_status: 'paid',
  notes: '',
});

export default function PaymentsPage() {
  const { household, dek, hmacKey } = useVault();
  const [payments, setPayments] = useState<PaymentTransaction[]>([]);
  const [encounters, setEncounters] = useState<ClinicalEncounter[]>([]);
  const [allocations, setAllocations] = useState<PaymentAllocationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<UpsertPaymentInput>(DEFAULT_PAYMENT);
  const [saving, setSaving] = useState(false);

  const [allocatingFor, setAllocatingFor] = useState<PaymentTransaction | null>(null);
  const [allocEncounterId, setAllocEncounterId] = useState('');
  const [allocType, setAllocType] = useState<AllocationType>('payment');
  const [allocAmount, setAllocAmount] = useState('');

  // Create encounter from unallocated payment modal
  const [creatingFromPayment, setCreatingFromPayment] = useState<{
    payment: PaymentTransaction;
    remaining: number;
  } | null>(null);
  const [encForm, setEncForm] = useState<UpsertEncounterInput | null>(null);
  const [creatingEnc, setCreatingEnc] = useState(false);

  const loadData = useCallback(async () => {
    if (!household || !dek || !hmacKey) return;
    setLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      const [payList, encList, allocList] = await Promise.all([
        listDecryptedPayments(supabase, ctx),
        listDecryptedEncounters(supabase, ctx),
        listPaymentAllocations(supabase, household.id),
      ]);
      setPayments(payList);
      setEncounters(encList);
      setAllocations(allocList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load payments');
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

  const allocatedByPaymentId = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of allocations) {
      map.set(a.payment_id, Math.round(((map.get(a.payment_id) ?? 0) + a.allocated_amount) * 100) / 100);
    }
    return map;
  }, [allocations]);

  const unallocatedPayments = useMemo(() => {
    return payments
      .map((pay) => {
        const allocated = allocatedByPaymentId.get(pay.id) ?? 0;
        const remaining = Math.round((pay.total_paid - allocated) * 100) / 100;
        return { payment: pay, allocated, remaining };
      })
      .filter((entry) => entry.remaining > 0.009);
  }, [allocatedByPaymentId, payments]);

  const totalUnallocatedDollars = useMemo(
    () =>
      Math.round(unallocatedPayments.reduce((sum, item) => sum + item.remaining, 0) * 100) / 100,
    [unallocatedPayments],
  );

  function openCreateEncounterForPayment(pay: PaymentTransaction, remaining: number) {
    const svcDate = pay.payment_date || new Date().toISOString().slice(0, 10);
    const inferredCategory = inferCategoryFromText(`${pay.payee} ${pay.notes ?? ''}`) ?? 'other';
    setCreatingFromPayment({ payment: pay, remaining });
    setEncForm({
      plan_year: Number(svcDate.slice(0, 4)) || new Date().getFullYear(),
      service_date: svcDate,
      patient_name: encounters[0]?.patient_name ?? '',
      relationship: 'self',
      provider: pay.payee,
      provider_address: '',
      category: inferredCategory,
      is_preventive: false,
      cpt_codes: '',
      diagnosis_codes: '',
      service_description: pay.notes?.trim()
        ? pay.notes.trim()
        : `Medical service — ${pay.payee}`,
      visit_summary: `Created from unallocated payment (${formatDate(pay.payment_date)}, ${formatCurrency(remaining)}${pay.payment_method ? `, ${pay.payment_method}` : ''}).`,
      claim_id: '',
      billed_amount: null,
      allowed_amount: remaining,
      insurance_paid: 0,
      deductible_applied: null,
      coinsurance_applied: null,
      copay_applied: null,
      patient_responsibility: remaining,
      hsa_eligible: inferredCategory !== 'premium',
      reimbursed_elsewhere: 0,
      other_reimbursement_source: '',
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
      manual_status_override: null,
      is_historical_backfill: false,
      include_in_plan_simulator: inferredCategory !== 'premium',
    });
  }

  async function handleCreateEncounterFromPayment(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey || !creatingFromPayment || !encForm) return;
    setCreatingEnc(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      const encounterId = await upsertEncryptedEncounter(supabase, ctx, encForm);
      const allocAmt = Math.min(
        creatingFromPayment.remaining,
        encForm.patient_responsibility > 0 ? encForm.patient_responsibility : creatingFromPayment.remaining,
      );
      await createPaymentAllocation(supabase, household.id, {
        payment_id: creatingFromPayment.payment.id,
        encounter_id: encounterId,
        allocation_type: 'payment',
        allocated_amount: Math.round(allocAmt * 100) / 100,
      });
      setCreatingFromPayment(null);
      setEncForm(null);
      await loadData();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to create encounter from payment',
      );
    } finally {
      setCreatingEnc(false);
    }
  }

  async function handleSavePayment(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey) return;
    setSaving(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await upsertEncryptedPayment(supabase, { householdId: household.id, dek, hmacKey }, form);
      setShowForm(false);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save payment');
    } finally {
      setSaving(false);
    }
  }

  async function handleAddAllocation(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !allocatingFor) return;
    setError(null);

    const amt = Number(allocAmount);
    if (!allocEncounterId || !Number.isFinite(amt) || amt === 0) {
      setError('Select an encounter and enter a non-zero allocation amount.');
      return;
    }

    const signedAmt = allocType === 'refund' ? -Math.abs(amt) : Math.abs(amt);
    const existingSum = allocations
      .filter((a) => a.payment_id === allocatingFor.id)
      .reduce((sum, a) => sum + a.allocated_amount, 0);

    if (Math.abs(existingSum + signedAmt) > Math.abs(allocatingFor.total_paid) + 0.001) {
      setError('Allocated total cannot exceed payment total.');
      return;
    }

    try {
      const supabase = getSupabaseBrowserClient();
      await createPaymentAllocation(supabase, household.id, {
        payment_id: allocatingFor.id,
        encounter_id: allocEncounterId,
        allocation_type: allocType,
        allocated_amount: signedAmt,
      });
      setAllocAmount('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create allocation');
    }
  }

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-[#0F172A]">Payments & allocations</h1>
            <p className="text-sm text-[#475569]">
              Track cash outflows or refunds and allocate them across clinical encounters.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setForm(DEFAULT_PAYMENT());
              setShowForm(true);
            }}
            className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26]"
          >
            <Plus className="h-4 w-4" />
            New payment / refund
          </button>
        </div>

        {error && (
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
            {error}
          </div>
        )}

        {/* Unallocated Payments Section */}
        {!loading && unallocatedPayments.length > 0 && (
          <section className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#FDE68A] px-5 py-3.5">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 text-[#B45309]" />
                <h2 className="text-sm font-semibold text-[#0F172A]">
                  Unallocated payments ({unallocatedPayments.length})
                </h2>
              </div>
              <span className="text-xs font-semibold tabular-nums text-[#B45309]">
                {formatCurrency(totalUnallocatedDollars)} unlinked
              </span>
            </div>
            <div className="divide-y divide-[#FDE68A]/70 bg-white">
              {unallocatedPayments.map(({ payment, allocated, remaining }) => (
                <div
                  key={payment.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 text-sm hover:bg-[#F7F8F9]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium tabular-nums text-[#0F172A]">
                        {formatDate(payment.payment_date)}
                      </span>
                      <span className="font-semibold text-[#0F172A]">{payment.payee}</span>
                      {payment.payment_method && (
                        <span className="text-xs text-[#475569]">· {payment.payment_method}</span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-[#475569] tabular-nums">
                      {allocated > 0.009
                        ? `${formatCurrency(remaining)} remaining of ${formatCurrency(payment.total_paid)} total`
                        : `${formatCurrency(remaining)} not linked to any encounter`}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => openCreateEncounterForPayment(payment, remaining)}
                      className="hl-transition inline-flex items-center gap-1.5 rounded-lg bg-[#0F5132] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0B3D26]"
                    >
                      <Stethoscope className="h-3.5 w-3.5" />
                      Create encounter
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAllocatingFor(payment);
                        setAllocType('payment');
                        setAllocEncounterId(encounters[0]?.id ?? '');
                        setAllocAmount(String(remaining));
                      }}
                      className="hl-transition inline-flex items-center gap-1 rounded-lg border border-[#E2E6EC] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
                    >
                      <Link2 className="h-3.5 w-3.5 text-[#0F5132]" />
                      Link existing
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        <div className="rounded-xl border border-[#E2E6EC] bg-white overflow-hidden">
          {loading ? (
            <div className="p-6 text-sm text-[#475569]">Decrypting payments...</div>
          ) : payments.length === 0 ? (
            <div className="p-6 text-sm text-[#475569]">No payment transactions recorded yet.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[#E2E6EC] bg-[#EEF1F4] text-xs font-medium text-[#475569]">
                  <tr>
                    <th className="px-4 py-3">Date</th>
                    <th className="px-4 py-3">Payee</th>
                    <th className="px-4 py-3">Method</th>
                    <th className="px-4 py-3">HSA direct</th>
                    <th className="px-4 py-3 text-right">Total</th>
                    <th className="px-4 py-3 text-right">Allocated</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E6EC]">
                  {payments.map((pay) => {
                    const payAllocs = allocations.filter((a) => a.payment_id === pay.id);
                    const allocSum = payAllocs.reduce((s, a) => s + a.allocated_amount, 0);
                    return (
                      <tr key={pay.id} className="hover:bg-[#F7F8F9]">
                        <td className="px-4 py-3 tabular-nums">{formatDate(pay.payment_date)}</td>
                        <td className="px-4 py-3 font-medium text-[#0F172A]">{pay.payee}</td>
                        <td className="px-4 py-3 text-[#475569]">{pay.payment_method ?? '—'}</td>
                        <td className="px-4 py-3 text-[#475569]">
                          {pay.paid_directly_with_hsa ? 'Yes' : 'No'}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums font-medium">
                          {formatCurrency(pay.total_paid)}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums text-[#0F5132]">
                          {formatCurrency(allocSum)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => {
                                setAllocatingFor(pay);
                                setAllocType(pay.total_paid < 0 ? 'refund' : 'payment');
                                setAllocEncounterId(encounters[0]?.id ?? '');
                              }}
                              className="inline-flex items-center gap-1 text-xs font-medium text-[#0F5132] hover:underline"
                            >
                              <Link2 className="h-3.5 w-3.5" />
                              Allocate ({payAllocs.length})
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                if (!household || !window.confirm('Delete this payment?')) return;
                                const supabase = getSupabaseBrowserClient();
                                await deletePayment(supabase, household.id, pay.id);
                                await loadData();
                              }}
                              aria-label="Delete payment"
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

      {/* New Payment Modal */}
      {showForm && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-lg rounded-xl border border-[#E2E6EC] bg-white p-6">
            <div className="flex items-center justify-between border-b border-[#E2E6EC] pb-4">
              <h2 className="text-lg font-semibold text-[#0F172A]">New payment or refund</h2>
              <button
                type="button"
                onClick={() => setShowForm(false)}
                className="text-[#475569] hover:text-[#0F172A]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handleSavePayment} className="mt-4 space-y-4 text-sm">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block font-medium">Payment date</label>
                  <input
                    type="date"
                    required
                    value={form.payment_date}
                    onChange={(e) => setForm((p) => ({ ...p, payment_date: e.target.value }))}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium">
                    Amount ($) (negative for refund)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    required
                    value={form.total_paid}
                    onChange={(e) => setForm((p) => ({ ...p, total_paid: Number(e.target.value) }))}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium">Payee (encrypted)</label>
                <input
                  type="text"
                  required
                  value={form.payee}
                  onChange={(e) => setForm((p) => ({ ...p, payee: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block font-medium">Payment method</label>
                  <input
                    type="text"
                    value={form.payment_method ?? ''}
                    onChange={(e) => setForm((p) => ({ ...p, payment_method: e.target.value }))}
                    placeholder="Chase Sapphire, HSA Debit, Check"
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-medium">Status</label>
                  <select
                    value={form.payment_status}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, payment_status: e.target.value as PaymentStatus }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                  >
                    <option value="paid">Paid</option>
                    <option value="pending">Pending</option>
                    <option value="refunded">Refunded</option>
                  </select>
                </div>
              </div>

              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.paid_directly_with_hsa}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, paid_directly_with_hsa: e.target.checked }))
                  }
                  className="h-4 w-4 accent-[#0F5132]"
                />
                <span>Paid directly from HSA account (not eligible for future reimbursement)</span>
              </label>

              <div>
                <label className="block font-medium">Notes (encrypted)</label>
                <input
                  type="text"
                  value={form.notes ?? ''}
                  onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                />
              </div>

              <div className="flex justify-end gap-3 border-t border-[#E2E6EC] pt-4">
                <button
                  type="button"
                  onClick={() => setShowForm(false)}
                  className="rounded-lg border border-[#E2E6EC] px-4 py-2 text-[#475569]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                >
                  {saving ? 'Encrypting...' : 'Save payment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create Encounter From Unallocated Payment Modal */}
      {creatingFromPayment && encForm && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
          <div className="max-h-[90dvh] w-full max-w-xl overflow-y-auto rounded-xl border border-[#E2E6EC] bg-white p-6">
            <div className="flex items-center justify-between border-b border-[#E2E6EC] pb-4">
              <div>
                <h2 className="text-lg font-semibold text-[#0F172A]">
                  Create encounter from payment
                </h2>
                <p className="text-xs text-[#475569] tabular-nums">
                  Will automatically allocate {formatCurrency(creatingFromPayment.remaining)} from{' '}
                  {creatingFromPayment.payment.payee} ({formatDate(creatingFromPayment.payment.payment_date)})
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setCreatingFromPayment(null);
                  setEncForm(null);
                }}
                className="text-[#475569] hover:text-[#0F172A]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleCreateEncounterFromPayment} className="mt-4 space-y-4 text-sm">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block font-medium text-[#0F172A]">Service date</label>
                  <input
                    type="date"
                    required
                    value={encForm.service_date}
                    onChange={(e) => {
                      const d = e.target.value;
                      setEncForm((prev) =>
                        prev
                          ? {
                              ...prev,
                              service_date: d,
                              plan_year: d ? Number(d.slice(0, 4)) : prev.plan_year,
                            }
                          : prev,
                      );
                    }}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">
                    Patient responsibility ($)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={encForm.patient_responsibility}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setEncForm((prev) =>
                        prev
                          ? {
                              ...prev,
                              patient_responsibility: val,
                              allowed_amount: val,
                            }
                          : prev,
                      );
                    }}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium text-[#0F172A]">Provider</label>
                <input
                  type="text"
                  required
                  value={encForm.provider}
                  onChange={(e) =>
                    setEncForm((prev) => (prev ? { ...prev, provider: e.target.value } : prev))
                  }
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block font-medium text-[#0F172A]">Patient name</label>
                  <input
                    type="text"
                    value={encForm.patient_name}
                    onChange={(e) =>
                      setEncForm((prev) =>
                        prev ? { ...prev, patient_name: e.target.value } : prev,
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Relationship</label>
                  <select
                    value={encForm.relationship}
                    onChange={(e) =>
                      setEncForm((prev) =>
                        prev
                          ? { ...prev, relationship: e.target.value as RelationshipType }
                          : prev,
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                  >
                    <option value="self">Self</option>
                    <option value="spouse">Spouse</option>
                    <option value="dependent">Dependent</option>
                  </select>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block font-medium text-[#0F172A]">Category</label>
                  <select
                    value={encForm.category}
                    onChange={(e) => {
                      const cat = e.target.value as EncounterCategory;
                      setEncForm((prev) =>
                        prev
                          ? {
                              ...prev,
                              category: cat,
                              hsa_eligible: cat !== 'premium',
                              include_in_plan_simulator: cat !== 'premium',
                            }
                          : prev,
                      );
                    }}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                  >
                    {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-end pb-2">
                  <label className="flex items-center gap-2 text-sm text-[#0F172A]">
                    <input
                      type="checkbox"
                      checked={encForm.hsa_eligible}
                      onChange={(e) =>
                        setEncForm((prev) =>
                          prev ? { ...prev, hsa_eligible: e.target.checked } : prev,
                        )
                      }
                      className="h-4 w-4 accent-[#0F5132]"
                    />
                    <span>HSA eligible expense</span>
                  </label>
                </div>
              </div>

              <div>
                <label className="block font-medium text-[#0F172A]">Service description</label>
                <input
                  type="text"
                  required
                  value={encForm.service_description}
                  onChange={(e) =>
                    setEncForm((prev) =>
                      prev ? { ...prev, service_description: e.target.value } : prev,
                    )
                  }
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                />
              </div>

              <div className="flex justify-end gap-3 border-t border-[#E2E6EC] pt-4">
                <button
                  type="button"
                  onClick={() => {
                    setCreatingFromPayment(null);
                    setEncForm(null);
                  }}
                  className="rounded-lg border border-[#E2E6EC] px-4 py-2 text-[#475569]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingEnc}
                  className="rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                >
                  {creatingEnc ? 'Creating & linking...' : 'Create encounter & link payment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Allocation Modal */}
      {allocatingFor && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-xl rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-[#E2E6EC] pb-3">
              <div>
                <h2 className="text-lg font-semibold text-[#0F172A]">
                  Allocate {allocatingFor.payee} ({formatCurrency(allocatingFor.total_paid)})
                </h2>
                <p className="text-xs text-[#475569]">
                  {formatDate(allocatingFor.payment_date)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAllocatingFor(null)}
                className="text-[#475569] hover:text-[#0F172A]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-2">
              {allocations
                .filter((a) => a.payment_id === allocatingFor.id)
                .map((a) => {
                  const enc = encounters.find((e) => e.id === a.encounter_id);
                  return (
                    <div
                      key={a.id}
                      className="flex items-center justify-between rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm"
                    >
                      <div>
                        <span className="font-medium text-[#0F172A]">
                          {enc ? `${enc.service_date} · ${enc.provider}` : a.encounter_id}
                        </span>
                        <span className="ml-2 text-xs text-[#475569]">({a.allocation_type})</span>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="tabular-nums font-medium">
                          {formatCurrency(a.allocated_amount)}
                        </span>
                        <button
                          type="button"
                          onClick={async () => {
                            if (!household) return;
                            const supabase = getSupabaseBrowserClient();
                            await deletePaymentAllocation(supabase, household.id, a.id);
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

            <form onSubmit={handleAddAllocation} className="grid gap-3 border-t border-[#E2E6EC] pt-4 sm:grid-cols-3 text-sm">
              <select
                value={allocEncounterId}
                onChange={(e) => setAllocEncounterId(e.target.value)}
                className="sm:col-span-2 rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
              >
                <option value="">Select encounter...</option>
                {encounters.map((enc) => (
                  <option key={enc.id} value={enc.id}>
                    {enc.service_date} — {enc.provider} ({formatCurrency(enc.patient_responsibility)})
                  </option>
                ))}
              </select>
              <input
                type="number"
                step="0.01"
                placeholder="Amount"
                value={allocAmount}
                onChange={(e) => setAllocAmount(e.target.value)}
                className="rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
              />
              <select
                value={allocType}
                onChange={(e) => setAllocType(e.target.value as AllocationType)}
                className="rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
              >
                <option value="payment">Payment allocation</option>
                <option value="refund">Refund allocation</option>
              </select>
              <button
                type="submit"
                className="sm:col-span-2 rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26]"
              >
                Add allocation
              </button>
            </form>
          </div>
        </div>
      )}
    </AppShell>
  );
}
