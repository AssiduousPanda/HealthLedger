/**
 * Create / Edit Expense modal (`M3b`).
 * Keeps `claim_revisions` synchronized on medical claims and validates `base_obligation_cents >= SUM(expense_items)`.
 */

import { useState } from 'react';
import { X } from 'lucide-react';
import type { RowMutation } from '../../../../../packages/core/src/index';
import {
  centsToDollarsInput,
  EXPENSE_CATEGORIES,
  EXPENSE_CATEGORY_LABELS,
  EXPENSE_KIND_LABELS,
  EXPENSE_KINDS,
  parseDollarsToCentsInput,
  todayIsoDate,
} from '../../lib/money';
import { useVaultSession } from '../../worker/vaultClient';

export interface EditableExpenseData {
  id: string;
  episode_id: string | null;
  person_id: string;
  plan_year: number;
  service_start_date: string;
  service_end_date: string;
  expense_incurred_date: string;
  payee_or_provider: string;
  expense_kind: string;
  category: string;
  is_preventive: number;
  description: string;
  canonical_claim_number: string | null;
  billed_cents: number | null;
  allowed_cents: number | null;
  base_obligation_cents: number;
  hsa_eligibility: string;
  lmn_required: string;
  itemized_deducted_cents: number;
  include_in_plan_simulator: number;
}

interface ExpenseFormModalProps {
  existing: EditableExpenseData | null;
  persons: Array<{ id: string; display_name: string }>;
  episodes: Array<{ id: string; primary_provider: string; start_date: string }>;
  onClose: () => void;
  onSaved: (expenseId: string) => void;
}

export function ExpenseFormModal({
  existing,
  persons,
  episodes,
  onClose,
  onSaved,
}: ExpenseFormModalProps) {
  const session = useVaultSession();
  const [personId, setPersonId] = useState(existing?.person_id ?? persons[0]?.id ?? '');
  const [episodeId, setEpisodeId] = useState(existing?.episode_id ?? '');
  const [provider, setProvider] = useState(existing?.payee_or_provider ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [serviceDate, setServiceDate] = useState(existing?.service_start_date ?? todayIsoDate());
  const [incurredDate, setIncurredDate] = useState(existing?.expense_incurred_date ?? todayIsoDate());
  const [planYear, setPlanYear] = useState(
    String(existing?.plan_year ?? Number(todayIsoDate().slice(0, 4))),
  );
  const [expenseKind, setExpenseKind] = useState(existing?.expense_kind ?? 'medical_claim');
  const [category, setCategory] = useState(existing?.category ?? 'doctor_clinic');
  const [claimNumber, setClaimNumber] = useState(existing?.canonical_claim_number ?? '');
  const [billed, setBilled] = useState(centsToDollarsInput(existing?.billed_cents));
  const [allowed, setAllowed] = useState(centsToDollarsInput(existing?.allowed_cents));
  const [obligation, setObligation] = useState(
    existing ? centsToDollarsInput(existing.base_obligation_cents) : '0.00',
  );
  const [hsaEligibility, setHsaEligibility] = useState(existing?.hsa_eligibility ?? 'eligible');
  const [lmnRequired, setLmnRequired] = useState(existing?.lmn_required ?? 'no');
  const [itemizedDeducted, setItemizedDeducted] = useState(
    centsToDollarsInput(existing?.itemized_deducted_cents ?? 0),
  );
  const [isPreventive, setIsPreventive] = useState(Boolean(existing?.is_preventive));
  const [includeSim, setIncludeSim] = useState(
    existing ? Boolean(existing.include_in_plan_simulator) : true,
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!personId) {
      setError('Create a household member before adding an expense.');
      return;
    }
    if (!provider.trim()) {
      setError('Provider or payee name is required.');
      return;
    }
    const baseObligationCents = parseDollarsToCentsInput(obligation, { allowZero: true });
    if (baseObligationCents === null || baseObligationCents < 0) {
      setError('Enter a valid nonnegative patient obligation amount.');
      return;
    }
    const billedCents = billed.trim() ? parseDollarsToCentsInput(billed, { allowZero: true }) : null;
    if (billed.trim() && billedCents === null) {
      setError('Invalid billed amount.');
      return;
    }
    const allowedCents = allowed.trim() ? parseDollarsToCentsInput(allowed, { allowZero: true }) : null;
    if (allowed.trim() && allowedCents === null) {
      setError('Invalid allowed amount.');
      return;
    }
    const itemizedCents = itemizedDeducted.trim()
      ? parseDollarsToCentsInput(itemizedDeducted, { allowZero: true })
      : 0;
    if (itemizedCents === null || itemizedCents < 0) {
      setError('Invalid itemized deduction amount.');
      return;
    }
    const parsedYear = Number(planYear);
    if (!Number.isInteger(parsedYear) || parsedYear < 1990 || parsedYear > 2100) {
      setError('Enter a valid 4-digit plan year.');
      return;
    }

    setSaving(true);
    try {
      const now = new Date().toISOString();
      const expenseId = existing?.id ?? `exp_${crypto.randomUUID()}`;
      const writeSet: RowMutation[] = [];

      if (!existing) {
        writeSet.push({
          op: 'insert',
          table: 'expenses',
          pk: { id: expenseId },
          after: {
            id: expenseId,
            episode_id: episodeId || null,
            person_id: personId,
            plan_year: parsedYear,
            service_start_date: serviceDate,
            service_end_date: serviceDate,
            expense_incurred_date: incurredDate,
            payee_or_provider: provider.trim(),
            expense_kind: expenseKind,
            category,
            is_preventive: isPreventive ? 1 : 0,
            description: description.trim() || provider.trim(),
            canonical_claim_number: claimNumber.trim() || null,
            billed_cents: billedCents,
            allowed_cents: allowedCents,
            base_obligation_cents: baseObligationCents,
            hsa_eligibility: hsaEligibility,
            itemized_deducted_cents: itemizedCents,
            lmn_required: lmnRequired,
            include_in_plan_simulator: includeSim ? 1 : 0,
            created_at: now,
            updated_at: now,
          },
        });
        if (
          expenseKind === 'medical_claim' &&
          (allowedCents !== null || billedCents !== null || claimNumber.trim().length > 0)
        ) {
          writeSet.push({
            op: 'insert',
            table: 'claim_revisions',
            pk: { id: `rev0_${expenseId}` },
            after: {
              id: `rev0_${expenseId}`,
              expense_id: expenseId,
              payer_rank: 'primary',
              revision_number: 0,
              raw_claim_id: claimNumber.trim() || null,
              billed_cents: billedCents,
              allowed_cents: allowedCents,
              insurance_paid_cents:
                allowedCents !== null ? Math.max(0, allowedCents - baseObligationCents) : null,
              patient_responsibility_cents: baseObligationCents,
              recorded_at: now,
            },
          });
        }
        await session.commit('CreateExpense', writeSet, {
          expenseId,
          provider: provider.trim(),
          baseObligationCents,
        });
      } else {
        const itemSumRows = await session.querySql<{ total: number }>(
          'SELECT COALESCE(SUM(amount_cents), 0) AS total FROM expense_items WHERE expense_id = ? AND deleted_at IS NULL',
          [expenseId],
        );
        const itemSum = Number(itemSumRows[0]?.total ?? 0);
        if (baseObligationCents < itemSum) {
          throw new Error(
            `Base obligation cannot be lower than active itemized lines (${(itemSum / 100).toFixed(2)}).`,
          );
        }
        writeSet.push({
          op: 'update',
          table: 'expenses',
          pk: { id: expenseId },
          after: {
            episode_id: episodeId || null,
            person_id: personId,
            plan_year: parsedYear,
            service_start_date: serviceDate,
            service_end_date: serviceDate,
            expense_incurred_date: incurredDate,
            payee_or_provider: provider.trim(),
            expense_kind: expenseKind,
            category,
            is_preventive: isPreventive ? 1 : 0,
            description: description.trim() || provider.trim(),
            canonical_claim_number: claimNumber.trim() || null,
            billed_cents: billedCents,
            allowed_cents: allowedCents,
            base_obligation_cents: baseObligationCents,
            hsa_eligibility: hsaEligibility,
            itemized_deducted_cents: itemizedCents,
            lmn_required: lmnRequired,
            include_in_plan_simulator: includeSim ? 1 : 0,
            updated_at: now,
          },
        });
        const latestRev = await session.querySql<{ id: string }>(
          `SELECT id FROM claim_revisions
           WHERE expense_id = ? AND payer_rank = 'primary' AND deleted_at IS NULL
             AND superseded_by_revision_id IS NULL
           ORDER BY revision_number DESC LIMIT 1`,
          [expenseId],
        );
        if (latestRev[0]?.id) {
          writeSet.push({
            op: 'update',
            table: 'claim_revisions',
            pk: { id: latestRev[0].id },
            after: {
              billed_cents: billedCents,
              allowed_cents: allowedCents,
              patient_responsibility_cents: baseObligationCents,
            },
          });
        }
        await session.commit('UpdateExpense', writeSet, {
          expenseId,
          provider: provider.trim(),
          baseObligationCents,
        });
      }

      onSaved(expenseId);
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
      aria-label={existing ? 'Edit expense' : 'Add expense'}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-xl"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <div
          className="flex items-center justify-between px-5 py-3.5"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <h2 className="text-base font-semibold">{existing ? 'Edit expense' : 'Add expense'}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close expense form"
            className="hl-transition rounded p-1"
            style={{ color: 'var(--text-muted)' }}
          >
            <X size={18} />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3.5 overflow-auto p-5 text-sm sm:grid-cols-2">
          <label className="space-y-1">
            <span>Household member</span>
            <select value={personId} onChange={(e) => setPersonId(e.target.value)} className="w-full px-2.5 py-1.5">
              {persons.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.display_name}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span>Care episode (optional)</span>
            <select value={episodeId} onChange={(e) => setEpisodeId(e.target.value)} className="w-full px-2.5 py-1.5">
              <option value="">None</option>
              {episodes.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.start_date} {ep.primary_provider}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 sm:col-span-2">
            <span>Provider or payee</span>
            <input type="text" value={provider} onChange={(e) => setProvider(e.target.value)} required className="w-full px-2.5 py-1.5" />
          </label>

          <label className="space-y-1 sm:col-span-2">
            <span>Description</span>
            <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} className="w-full px-2.5 py-1.5" />
          </label>

          <label className="space-y-1">
            <span>Service date</span>
            <input type="date" value={serviceDate} onChange={(e) => setServiceDate(e.target.value)} required className="w-full px-2.5 py-1.5" />
          </label>
          <label className="space-y-1">
            <span>Incurred date</span>
            <input type="date" value={incurredDate} onChange={(e) => setIncurredDate(e.target.value)} required className="w-full px-2.5 py-1.5" />
          </label>

          <label className="space-y-1">
            <span>Expense kind</span>
            <select value={expenseKind} onChange={(e) => setExpenseKind(e.target.value)} className="w-full px-2.5 py-1.5">
              {EXPENSE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {EXPENSE_KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span>Category</span>
            <select value={category} onChange={(e) => setCategory(e.target.value)} className="w-full px-2.5 py-1.5">
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {EXPENSE_CATEGORY_LABELS[c]}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1">
            <span>Plan year</span>
            <input type="number" value={planYear} onChange={(e) => setPlanYear(e.target.value)} className="w-full px-2.5 py-1.5 tabular-nums" />
          </label>
          <label className="space-y-1">
            <span>Claim number (optional)</span>
            <input type="text" value={claimNumber} onChange={(e) => setClaimNumber(e.target.value)} className="w-full px-2.5 py-1.5" />
          </label>

          <label className="space-y-1">
            <span>Billed ($)</span>
            <input type="text" inputMode="decimal" value={billed} onChange={(e) => setBilled(e.target.value)} placeholder="Optional" className="w-full px-2.5 py-1.5 text-right tabular-nums" />
          </label>
          <label className="space-y-1">
            <span>Allowed ($)</span>
            <input type="text" inputMode="decimal" value={allowed} onChange={(e) => setAllowed(e.target.value)} placeholder="Optional" className="w-full px-2.5 py-1.5 text-right tabular-nums" />
          </label>

          <label className="space-y-1">
            <span>Patient obligation ($)</span>
            <input type="text" inputMode="decimal" value={obligation} onChange={(e) => setObligation(e.target.value)} required className="w-full px-2.5 py-1.5 text-right tabular-nums" />
          </label>
          <label className="space-y-1">
            <span>Itemized tax deduction ($)</span>
            <input type="text" inputMode="decimal" value={itemizedDeducted} onChange={(e) => setItemizedDeducted(e.target.value)} className="w-full px-2.5 py-1.5 text-right tabular-nums" />
          </label>

          <label className="space-y-1">
            <span>HSA eligibility</span>
            <select value={hsaEligibility} onChange={(e) => setHsaEligibility(e.target.value)} className="w-full px-2.5 py-1.5">
              <option value="eligible">Eligible</option>
              <option value="conditional_lmn">Conditional (needs LMN)</option>
              <option value="ineligible">Ineligible</option>
              <option value="unknown">Unknown</option>
            </select>
          </label>
          <label className="space-y-1">
            <span>LMN required</span>
            <select value={lmnRequired} onChange={(e) => setLmnRequired(e.target.value)} className="w-full px-2.5 py-1.5">
              <option value="no">No</option>
              <option value="yes">Yes</option>
              <option value="unknown">Unknown</option>
            </select>
          </label>

          <label className="flex items-center gap-2">
            <input type="checkbox" checked={isPreventive} onChange={(e) => setIsPreventive(e.target.checked)} />
            <span>Preventive care (ACA $0 in simulator)</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={includeSim} onChange={(e) => setIncludeSim(e.target.checked)} />
            <span>Include in plan simulator</span>
          </label>

          {error ? (
            <div
              className="rounded-md px-3 py-2 sm:col-span-2"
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

        <div
          className="flex justify-end gap-2 px-5 py-3"
          style={{ borderTop: '1px solid var(--border-hairline)' }}
        >
          <button
            type="button"
            onClick={onClose}
            className="hl-transition rounded-md px-3.5 py-1.5 text-sm font-medium"
            style={{ border: '1px solid var(--border-hairline)', color: 'var(--text-ink)' }}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="hl-transition rounded-md px-4 py-1.5 text-sm font-medium disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
          >
            {saving ? 'Saving...' : existing ? 'Save changes' : 'Create expense'}
          </button>
        </div>
      </form>
    </div>
  );
}
