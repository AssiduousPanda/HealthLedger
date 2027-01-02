/**
 * Record Payment or Canonical Negative Refund modal (`M3b`).
 * Refunds create signed negative `'paid'` rows linked via `refund_of_payment_id`
 * matching `trg_refund_parent_ins` in `SQLITE_V2_DDL`.
 */

import { useState } from 'react';
import { FilePlus2, X } from 'lucide-react';
import type { RowMutation } from '../../../../../packages/core/src/index';
import { centsToDollarsInput, formatCents, parseDollarsToCentsInput, todayIsoDate } from '../../lib/money';
import { pickDocumentFile } from '../../lib/platformHost';
import { useVaultSession } from '../../worker/vaultClient';

interface PaymentFormModalProps {
  mode: 'payment' | 'refund';
  expenses: Array<{ id: string; service_start_date: string; payee_or_provider: string; balance_cents: number }>;
  hsaAccounts: Array<{ id: string; custodian_name: string }>;
  parentPayments: Array<{ id: string; payment_date: string; payee: string; total_paid_cents: number; refunded_cents: number }>;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function PaymentFormModal({
  mode,
  expenses,
  hsaAccounts,
  parentPayments,
  onClose,
  onSaved,
}: PaymentFormModalProps) {
  const session = useVaultSession();
  const [paymentDate, setPaymentDate] = useState(todayIsoDate());
  const [payee, setPayee] = useState(expenses[0]?.payee_or_provider ?? '');
  const [amount, setAmount] = useState(
    expenses[0] && expenses[0].balance_cents > 0 ? centsToDollarsInput(expenses[0].balance_cents) : '',
  );
  const [method, setMethod] = useState('card');
  const [cardLast4, setCardLast4] = useState('');
  const [paidWithHsa, setPaidWithHsa] = useState(false);
  const [hsaAccountId, setHsaAccountId] = useState(hsaAccounts[0]?.id ?? '');
  const [parentPaymentId, setParentPaymentId] = useState(parentPayments[0]?.id ?? '');
  const [notes, setNotes] = useState('');
  const [allocs, setAllocs] = useState<Array<{ expenseId: string; amount: string }>>(
    expenses[0]
      ? [
          {
            expenseId: expenses[0].id,
            amount: expenses[0].balance_cents > 0 ? centsToDollarsInput(expenses[0].balance_cents) : '',
          },
        ]
      : [],
  );
  const [proofFile, setProofFile] = useState<{
    name: string;
    mimeType: string;
    bytes: Uint8Array<ArrayBuffer>;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handlePickProof() {
    const picked = await pickDocumentFile('Attach payment confirmation');
    if (picked) setProofFile(picked);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const totalCents = parseDollarsToCentsInput(amount, { allowZero: false });
    if (totalCents === null || totalCents <= 0) {
      setError('Enter a positive dollar amount.');
      return;
    }

    const now = new Date().toISOString();
    const paymentId = `pay_${crypto.randomUUID()}`;
    const writeSet: RowMutation[] = [];

    if (mode === 'refund') {
      const parent = parentPayments.find((p) => p.id === parentPaymentId);
      if (!parent) {
        setError('Select the original payment being refunded.');
        return;
      }
      const maxRefundable = Math.max(0, Number(parent.total_paid_cents) - Math.abs(Number(parent.refunded_cents)));
      if (totalCents > maxRefundable) {
        setError(`Refund exceeds remaining refundable balance (${formatCents(maxRefundable)}).`);
        return;
      }

      const parsedAllocs: Array<{ expenseId: string; cents: number }> = [];
      let sumAbs = 0;
      for (const a of allocs) {
        if (!a.expenseId || !a.amount.trim()) continue;
        const c = parseDollarsToCentsInput(a.amount, { allowZero: false });
        if (c === null || c <= 0) {
          setError('All allocation amounts must be positive numbers.');
          return;
        }
        parsedAllocs.push({ expenseId: a.expenseId, cents: c });
        sumAbs += c;
      }
      if (sumAbs > totalCents) {
        setError('Sum of refund allocations cannot exceed refund total.');
        return;
      }

      writeSet.push({
        op: 'insert',
        table: 'payment_transactions',
        pk: { id: paymentId },
        after: {
          id: paymentId,
          payment_date: paymentDate,
          payee: payee.trim() || parent.payee,
          total_paid_cents: -totalCents,
          payment_method: method || null,
          card_last4: cardLast4.trim() || null,
          paid_directly_with_hsa: 0,
          payment_status: 'paid',
          refund_of_payment_id: parent.id,
          import_source: 'manual',
          notes: notes.trim() || null,
          created_at: now,
        },
      });
      for (const pa of parsedAllocs) {
        const allocId = `alloc_${crypto.randomUUID()}`;
        writeSet.push({
          op: 'insert',
          table: 'payment_allocations',
          pk: { id: allocId },
          after: {
            id: allocId,
            payment_id: paymentId,
            expense_id: pa.expenseId,
            allocation_type: 'refund',
            allocated_cents: -pa.cents,
            created_at: now,
          },
        });
      }

      setSaving(true);
      try {
        await session.commit('RecordRefund', writeSet, {
          paymentId,
          refundOfPaymentId: parent.id,
          amountCents: -totalCents,
        });
        onSaved(`Recorded refund of ${formatCents(-totalCents)}.`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
      return;
    }

    if (!payee.trim()) {
      setError('Payee name is required.');
      return;
    }
    const parsedAllocs: Array<{ expenseId: string; cents: number }> = [];
    let allocSum = 0;
    for (const a of allocs) {
      if (!a.expenseId || !a.amount.trim()) continue;
      const c = parseDollarsToCentsInput(a.amount, { allowZero: false });
      if (c === null || c <= 0) {
        setError('All allocation amounts must be positive numbers.');
        return;
      }
      parsedAllocs.push({ expenseId: a.expenseId, cents: c });
      allocSum += c;
    }
    if (allocSum > totalCents) {
      setError('Allocated total cannot exceed payment total.');
      return;
    }

    setSaving(true);
    try {
      writeSet.push({
        op: 'insert',
        table: 'payment_transactions',
        pk: { id: paymentId },
        after: {
          id: paymentId,
          payment_date: paymentDate,
          payee: payee.trim(),
          total_paid_cents: totalCents,
          payment_method: method || null,
          card_last4: cardLast4.trim() || null,
          paid_directly_with_hsa: paidWithHsa ? 1 : 0,
          hsa_account_id: paidWithHsa ? (hsaAccountId || null) : null,
          payment_status: 'paid',
          import_source: 'manual',
          notes: notes.trim() || null,
          created_at: now,
        },
      });
      for (const pa of parsedAllocs) {
        const allocId = `alloc_${crypto.randomUUID()}`;
        writeSet.push({
          op: 'insert',
          table: 'payment_allocations',
          pk: { id: allocId },
          after: {
            id: allocId,
            payment_id: paymentId,
            expense_id: pa.expenseId,
            allocation_type: 'payment',
            allocated_cents: pa.cents,
            created_at: now,
          },
        });
      }
      await session.commit('RecordPayment', writeSet, {
        paymentId,
        payee: payee.trim(),
        amountCents: totalCents,
      });

      if (proofFile) {
        await session.writeBlobAndCommit({
          bytes: proofFile.bytes,
          docType: 'payment_proof',
          filename: proofFile.name,
          mimeType: proofFile.mimeType,
          documentedAmountCents: totalCents,
          linkTarget: { targetType: 'payment', targetId: paymentId },
        });
      }
      onSaved(`Recorded payment of ${formatCents(totalCents)}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(15, 23, 42, 0.5)' }}
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'refund' ? 'Record refund' : 'Record payment'}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[90dvh] w-full max-w-xl flex-col overflow-hidden rounded-xl"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <div className="flex items-center justify-between px-5 py-3.5" style={{ borderBottom: '1px solid var(--border-hairline)' }}>
          <h2 className="text-base font-semibold">
            {mode === 'refund' ? 'Record refund (canonical negative payment)' : 'Record payment'}
          </h2>
          <button type="button" onClick={onClose} aria-label="Close payment modal" className="p-1" style={{ color: 'var(--text-muted)' }}>
            <X size={18} />
          </button>
        </div>

        <div className="space-y-3.5 overflow-auto p-5 text-sm">
          {mode === 'refund' ? (
            <label className="block space-y-1">
              <span>Original payment being refunded</span>
              <select
                value={parentPaymentId}
                onChange={(e) => {
                  const id = e.target.value;
                  setParentPaymentId(id);
                  const found = parentPayments.find((p) => p.id === id);
                  if (found) setPayee(found.payee);
                }}
                className="w-full px-2.5 py-1.5"
              >
                {parentPayments.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.payment_date} {p.payee} ({formatCents(Number(p.total_paid_cents))})
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span>Date</span>
              <input type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} required className="w-full px-2.5 py-1.5" />
            </label>
            <label className="space-y-1">
              <span>{mode === 'refund' ? 'Refund amount ($)' : 'Amount paid ($)'}</span>
              <input type="text" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required className="w-full px-2.5 py-1.5 text-right tabular-nums" />
            </label>
          </div>

          <label className="block space-y-1">
            <span>Payee</span>
            <input type="text" value={payee} onChange={(e) => setPayee(e.target.value)} required className="w-full px-2.5 py-1.5" />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span>Method</span>
              <select value={method} onChange={(e) => setMethod(e.target.value)} className="w-full px-2.5 py-1.5">
                <option value="card">Credit / debit card</option>
                <option value="ach">ACH / bank</option>
                <option value="check">Check</option>
                <option value="cash">Cash</option>
                <option value="hsa_card">HSA debit card</option>
              </select>
            </label>
            <label className="space-y-1">
              <span>Last 4 digits (optional)</span>
              <input type="text" maxLength={4} value={cardLast4} onChange={(e) => setCardLast4(e.target.value)} className="w-full px-2.5 py-1.5 tabular-nums" />
            </label>
          </div>

          {mode === 'payment' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex items-center gap-2 pt-2">
                <input type="checkbox" checked={paidWithHsa} onChange={(e) => setPaidWithHsa(e.target.checked)} />
                <span>Paid directly with HSA card</span>
              </label>
              {paidWithHsa ? (
                <label className="space-y-1">
                  <span>HSA account</span>
                  <select value={hsaAccountId} onChange={(e) => setHsaAccountId(e.target.value)} className="w-full px-2.5 py-1.5">
                    {hsaAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.custodian_name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-2 border-t pt-3" style={{ borderColor: 'var(--border-hairline)' }}>
            <div className="flex items-center justify-between">
              <span className="font-medium">Allocate to expense(s)</span>
              <button
                type="button"
                onClick={() => setAllocs((prev) => [...prev, { expenseId: expenses[0]?.id ?? '', amount: '' }])}
                className="text-sm font-medium underline underline-offset-2"
                style={{ color: 'var(--accent-primary)' }}
              >
                Add allocation
              </button>
            </div>
            {allocs.map((a, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <select
                  value={a.expenseId}
                  onChange={(e) =>
                    setAllocs((prev) =>
                      prev.map((row, i) => (i === idx ? { ...row, expenseId: e.target.value } : row)),
                    )
                  }
                  className="min-w-0 flex-1 px-2 py-1.5"
                >
                  <option value="">Select expense...</option>
                  {expenses.map((exp) => (
                    <option key={exp.id} value={exp.id}>
                      {exp.service_start_date} {exp.payee_or_provider}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="$"
                  value={a.amount}
                  onChange={(e) =>
                    setAllocs((prev) =>
                      prev.map((row, i) => (i === idx ? { ...row, amount: e.target.value } : row)),
                    )
                  }
                  className="w-24 px-2 py-1.5 text-right tabular-nums"
                />
                <button
                  type="button"
                  onClick={() => setAllocs((prev) => prev.filter((_, i) => i !== idx))}
                  className="px-2 py-1"
                  style={{ color: 'var(--status-crimson)' }}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>

          {mode === 'payment' ? (
            <div className="flex items-center justify-between gap-2 border-t pt-3" style={{ borderColor: 'var(--border-hairline)' }}>
              <span className="truncate" style={{ color: 'var(--text-muted)' }}>
                {proofFile ? `Attached: ${proofFile.name}` : 'Optional payment proof file'}
              </span>
              <button
                type="button"
                onClick={() => void handlePickProof()}
                className="hl-transition inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 font-medium"
                style={{ border: '1px solid var(--border-hairline)' }}
              >
                <FilePlus2 size={14} />
                {proofFile ? 'Change file' : 'Attach proof'}
              </button>
            </div>
          ) : null}

          <label className="block space-y-1">
            <span>Notes (optional)</span>
            <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} className="w-full px-2.5 py-1.5" />
          </label>

          {error ? (
            <div
              className="rounded-md px-3 py-2"
              style={{
                backgroundColor: 'var(--status-crimson-bg)',
                border: '1px solid var(--status-crimson-border)',
                color: 'var(--status-crimson)',
              }}
            >
              {error}
            </div>
          ) : null}
        </div>

        <div className="flex justify-end gap-2 px-5 py-3" style={{ borderTop: '1px solid var(--border-hairline)' }}>
          <button type="button" onClick={onClose} className="rounded-md px-3.5 py-1.5 text-sm font-medium" style={{ border: '1px solid var(--border-hairline)' }}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="hl-transition rounded-md px-4 py-1.5 text-sm font-medium disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
          >
            {saving ? 'Saving...' : mode === 'refund' ? 'Save refund' : 'Save payment'}
          </button>
        </div>
      </form>
    </div>
  );
}
