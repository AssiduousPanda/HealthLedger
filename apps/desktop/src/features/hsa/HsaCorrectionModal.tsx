/**
 * Record HSA Distribution / Card Correction modal (`M3b`).
 * Enforces all 3 schema-valid modes: linked line, unlinked balance, and direct HSA card swipe.
 */

import { useState } from 'react';
import { X } from 'lucide-react';
import type { RowMutation } from '../../../../../packages/core/src/index';
import { centsToDollarsInput, formatCents, parseDollarsToCentsInput, todayIsoDate } from '../../lib/money';
import { useVaultSession } from '../../worker/vaultClient';

export interface DistOption {
  distribution_id: string;
  distribution_date: string;
  custodian_name: string;
  total_cents: number;
  unsubstantiated_distribution_cents: number;
}

export interface DistLineOption {
  id: string;
  distribution_id: string;
  expense_id: string;
  payee_or_provider: string;
  amount_cents: number;
}

export interface HsaCardAllocOption {
  payment_id: string;
  expense_id: string;
  payment_date: string;
  payee: string;
  provider: string;
  allocated_cents: number;
}

export interface ReplacementExpenseOption {
  expense_id: string;
  service_start_date: string;
  payee_or_provider: string;
  available_to_reimburse_cents: number;
}

interface HsaCorrectionModalProps {
  distributions: DistOption[];
  distLines: DistLineOption[];
  cardAllocs: HsaCardAllocOption[];
  replacementExpenses: ReplacementExpenseOption[];
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function HsaCorrectionModal({
  distributions,
  distLines,
  cardAllocs,
  replacementExpenses,
  onClose,
  onSaved,
}: HsaCorrectionModalProps) {
  const session = useVaultSession();
  const [targetMode, setTargetMode] = useState<'linked_line' | 'unlinked_balance' | 'hsa_card'>(
    distLines.length > 0 ? 'linked_line' : distributions.length > 0 ? 'unlinked_balance' : 'hsa_card',
  );
  const [correctionType, setCorrectionType] = useState<
    'mistaken_dist_repayment' | 'nonqualified_taxable' | 'reallocate_out'
  >('mistaken_dist_repayment');
  const [custodianStatus, setCustodianStatus] = useState<'pending' | 'accepted_mistaken_return' | 'rejected'>(
    'pending',
  );
  const [selectedDistId, setSelectedDistId] = useState(distributions[0]?.distribution_id ?? '');
  const [selectedLineId, setSelectedLineId] = useState(distLines[0]?.id ?? '');
  const [selectedCardKey, setSelectedCardKey] = useState(
    cardAllocs[0] ? `${cardAllocs[0].payment_id}|${cardAllocs[0].expense_id}` : '',
  );
  const [replacementExpenseId, setReplacementExpenseId] = useState('');
  const [amount, setAmount] = useState(
    distLines[0] ? centsToDollarsInput(distLines[0].amount_cents) : '',
  );
  const [correctionDate, setCorrectionDate] = useState(todayIsoDate());
  const [confirmationNumber, setConfirmationNumber] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveType =
    targetMode === 'linked_line' ? correctionType : correctionType === 'reallocate_out' ? 'mistaken_dist_repayment' : correctionType;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const cents = parseDollarsToCentsInput(amount, { allowZero: false });
    if (cents === null || cents <= 0) {
      setError('Enter a positive correction dollar amount.');
      return;
    }

    const now = new Date().toISOString();
    const corrId = `corr_${crypto.randomUUID()}`;
    const writeSet: RowMutation[] = [];

    if (targetMode === 'linked_line') {
      const line = distLines.find((l) => l.id === selectedLineId);
      if (!line) {
        setError('Select a linked distribution line.');
        return;
      }
      writeSet.push({
        op: 'insert',
        table: 'hsa_distribution_corrections',
        pk: { id: corrId },
        after: {
          id: corrId,
          distribution_id: line.distribution_id,
          hsa_card_payment_id: null,
          expense_id: null,
          applies_to_unlinked_balance: 0,
          correction_type: effectiveType,
          amount_cents: cents,
          correction_date: correctionDate,
          custodian_status: effectiveType === 'nonqualified_taxable' ? 'accepted_mistaken_return' : custodianStatus,
          confirmation_number: confirmationNumber.trim() || null,
          notes: notes.trim() || null,
          created_at: now,
        },
      });
      const caId = `ca_${crypto.randomUUID()}`;
      writeSet.push({
        op: 'insert',
        table: 'hsa_correction_allocations',
        pk: { id: caId },
        after: {
          id: caId,
          correction_id: corrId,
          distribution_line_id: line.id,
          amount_cents: cents,
          created_at: now,
        },
      });
      if (effectiveType === 'reallocate_out' && replacementExpenseId) {
        const repLineId = `line_${crypto.randomUUID()}`;
        writeSet.push({
          op: 'insert',
          table: 'hsa_distribution_lines',
          pk: { id: repLineId },
          after: {
            id: repLineId,
            distribution_id: line.distribution_id,
            expense_id: replacementExpenseId,
            amount_cents: cents,
            created_at: now,
          },
        });
      }
    } else if (targetMode === 'unlinked_balance') {
      if (!selectedDistId) {
        setError('Select a distribution with unlinked balance.');
        return;
      }
      writeSet.push({
        op: 'insert',
        table: 'hsa_distribution_corrections',
        pk: { id: corrId },
        after: {
          id: corrId,
          distribution_id: selectedDistId,
          hsa_card_payment_id: null,
          expense_id: null,
          applies_to_unlinked_balance: 1,
          correction_type: effectiveType,
          amount_cents: cents,
          correction_date: correctionDate,
          custodian_status: effectiveType === 'nonqualified_taxable' ? 'accepted_mistaken_return' : custodianStatus,
          confirmation_number: confirmationNumber.trim() || null,
          notes: notes.trim() || null,
          created_at: now,
        },
      });
    } else {
      const [paymentId, expenseId] = selectedCardKey.split('|');
      if (!paymentId || !expenseId) {
        setError('Select a direct HSA card payment allocation.');
        return;
      }
      writeSet.push({
        op: 'insert',
        table: 'hsa_distribution_corrections',
        pk: { id: corrId },
        after: {
          id: corrId,
          distribution_id: null,
          hsa_card_payment_id: paymentId,
          expense_id: expenseId,
          applies_to_unlinked_balance: 0,
          correction_type: effectiveType,
          amount_cents: cents,
          correction_date: correctionDate,
          custodian_status: effectiveType === 'nonqualified_taxable' ? 'accepted_mistaken_return' : custodianStatus,
          confirmation_number: confirmationNumber.trim() || null,
          notes: notes.trim() || null,
          created_at: now,
        },
      });
    }

    setSaving(true);
    try {
      await session.commit('RecordHsaCorrection', writeSet, {
        correctionId: corrId,
        targetMode,
        correctionType: effectiveType,
        amountCents: cents,
      });
      onSaved(`Recorded ${effectiveType.replaceAll('_', ' ')} of ${formatCents(cents)}.`);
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
      aria-label="Record HSA correction"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[90dvh] w-full max-w-xl flex-col overflow-hidden rounded-xl"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <div className="flex items-center justify-between px-5 py-3.5" style={{ borderBottom: '1px solid var(--border-hairline)' }}>
          <h2 className="text-base font-semibold">Record HSA correction</h2>
          <button type="button" onClick={onClose} aria-label="Close correction modal" className="p-1" style={{ color: 'var(--text-muted)' }}>
            <X size={18} />
          </button>
        </div>

        <div className="space-y-3.5 overflow-auto p-5 text-sm">
          <label className="block space-y-1">
            <span>Correction target</span>
            <select
              value={targetMode}
              onChange={(e) => setTargetMode(e.target.value as typeof targetMode)}
              className="w-full px-2.5 py-1.5"
            >
              <option value="linked_line">Linked distribution line</option>
              <option value="unlinked_balance">Unlinked distribution balance</option>
              <option value="hsa_card">Direct HSA debit card payment</option>
            </select>
          </label>

          {targetMode === 'linked_line' ? (
            <label className="block space-y-1">
              <span>Distribution line</span>
              <select
                value={selectedLineId}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedLineId(id);
                  const found = distLines.find((l) => l.id === id);
                  if (found) setAmount(centsToDollarsInput(found.amount_cents));
                }}
                className="w-full px-2.5 py-1.5"
              >
                <option value="">Select line...</option>
                {distLines.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.payee_or_provider} ({formatCents(Number(l.amount_cents))})
                  </option>
                ))}
              </select>
            </label>
          ) : targetMode === 'unlinked_balance' ? (
            <label className="block space-y-1">
              <span>Distribution</span>
              <select value={selectedDistId} onChange={(e) => setSelectedDistId(e.target.value)} className="w-full px-2.5 py-1.5">
                <option value="">Select distribution...</option>
                {distributions.map((d) => (
                  <option key={d.distribution_id} value={d.distribution_id}>
                    {d.custodian_name} ({d.distribution_date}), unlinked {formatCents(Number(d.unsubstantiated_distribution_cents))}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="block space-y-1">
              <span>HSA card payment allocation</span>
              <select value={selectedCardKey} onChange={(e) => setSelectedCardKey(e.target.value)} className="w-full px-2.5 py-1.5">
                <option value="">Select card payment...</option>
                {cardAllocs.map((c) => (
                  <option key={`${c.payment_id}|${c.expense_id}`} value={`${c.payment_id}|${c.expense_id}`}>
                    {c.payment_date} {c.provider} ({formatCents(Number(c.allocated_cents))})
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span>Correction type</span>
              <select value={effectiveType} onChange={(e) => setCorrectionType(e.target.value as typeof correctionType)} className="w-full px-2.5 py-1.5">
                <option value="mistaken_dist_repayment">Mistaken dist. repayment</option>
                <option value="nonqualified_taxable">Nonqualified taxable</option>
                {targetMode === 'linked_line' ? (
                  <option value="reallocate_out">Reallocate to another expense</option>
                ) : null}
              </select>
            </label>
            <label className="space-y-1">
              <span>Amount ($)</span>
              <input type="text" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required className="w-full px-2.5 py-1.5 text-right tabular-nums" />
            </label>
          </div>

          {targetMode === 'linked_line' && effectiveType === 'reallocate_out' ? (
            <label className="block space-y-1">
              <span>Replacement expense (optional)</span>
              <select value={replacementExpenseId} onChange={(e) => setReplacementExpenseId(e.target.value)} className="w-full px-2.5 py-1.5">
                <option value="">Release to unlinked balance</option>
                {replacementExpenses.map((exp) => (
                  <option key={exp.expense_id} value={exp.expense_id}>
                    {exp.service_start_date} {exp.payee_or_provider} ({formatCents(Number(exp.available_to_reimburse_cents))})
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span>Date</span>
              <input type="date" value={correctionDate} onChange={(e) => setCorrectionDate(e.target.value)} required className="w-full px-2.5 py-1.5" />
            </label>
            <label className="space-y-1">
              <span>Custodian status</span>
              <select value={custodianStatus} onChange={(e) => setCustodianStatus(e.target.value as typeof custodianStatus)} className="w-full px-2.5 py-1.5">
                <option value="pending">Pending</option>
                <option value="accepted_mistaken_return">Accepted</option>
                <option value="rejected">Rejected</option>
              </select>
            </label>
          </div>

          <label className="block space-y-1">
            <span>Confirmation # (optional)</span>
            <input type="text" value={confirmationNumber} onChange={(e) => setConfirmationNumber(e.target.value)} className="w-full px-2.5 py-1.5" />
          </label>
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
            {saving ? 'Saving...' : 'Save correction'}
          </button>
        </div>
      </form>
    </div>
  );
}
