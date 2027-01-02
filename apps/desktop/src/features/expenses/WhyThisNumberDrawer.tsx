/**
 * "Why This Number" integer-cent adjudication & HSA substantiation audit drawer (`M3b`).
 */

import { X } from 'lucide-react';
import { formatCents, formatGradeLabel, formatStatusLabel } from '../../lib/money';
import { useVaultQuery } from '../../worker/vaultClient';

interface WhyThisNumberDrawerProps {
  expenseId: string | null;
  onClose: () => void;
  onOpenDetail?: (expenseId: string) => void;
}

export function WhyThisNumberDrawer({
  expenseId,
  onClose,
  onOpenDetail,
}: WhyThisNumberDrawerProps) {
  const query = useVaultQuery<{
    expense_id: string;
    payee_or_provider: string;
    service_start_date: string;
    expense_incurred_date: string;
    expense_kind: string;
    billed_cents: number | null;
    allowed_cents: number | null;
    base_obligation_cents: number;
    itemized_deducted_cents: number;
    hsa_eligibility: string;
    lmn_required: string;
    patient_name: string;
    effective_obligation_cents: number;
    eligible_obligation_cents: number;
    effective_reimbursed_elsewhere_cents: number;
    net_paid_cents: number;
    paid_with_hsa_cents: number;
    net_hsa_reimbursed_cents: number;
    taxed_nonqualified_cents: number;
    qualified_oop_cents: number;
    available_to_reimburse_cents: number;
    over_reimbursed_cents: number;
    nonqualified_hsa_card_spend_cents: number;
    established_for_any_hsa: number;
    is_tax_qualified_patient: number;
    has_stale_cob_warning: number;
    has_itemized_receipt: number;
    has_eob: number;
    has_payment_proof: number;
    has_lmn: number;
    substantiation_grade: string;
    derived_expense_status: string;
  }>(
    expenseId
      ? `
        SELECT
          v.*,
          e.payee_or_provider,
          e.service_start_date,
          e.billed_cents,
          e.allowed_cents,
          e.base_obligation_cents,
          e.itemized_deducted_cents,
          e.hsa_eligibility,
          e.lmn_required,
          p.display_name AS patient_name
        FROM v_expense_substantiation v
        JOIN expenses e ON e.id = v.expense_id
        JOIN persons p ON p.id = e.person_id
        WHERE v.expense_id = ?
      `
      : 'SELECT 1 WHERE 0',
    expenseId ? [expenseId] : [],
  );

  const adjQuery = useVaultQuery<{ total_adj: number }>(
    expenseId
      ? `SELECT COALESCE(SUM(delta_cents), 0) AS total_adj FROM obligation_adjustments WHERE expense_id = ? AND deleted_at IS NULL`
      : 'SELECT 0 AS total_adj',
    expenseId ? [expenseId] : [],
  );

  const revQuery = useVaultQuery<{
    payer_rank: string;
    revision_number: number;
    patient_responsibility_cents: number;
    is_duplicate_submission: number;
    is_denied: number;
  }>(
    expenseId
      ? `
        SELECT payer_rank, revision_number, patient_responsibility_cents, is_duplicate_submission, is_denied
        FROM claim_revisions
        WHERE expense_id = ? AND deleted_at IS NULL
        ORDER BY payer_rank ASC, revision_number DESC
      `
      : 'SELECT 1 WHERE 0',
    expenseId ? [expenseId] : [],
  );

  if (!expenseId) return null;
  const row = query.rows[0];
  const adjCents = Number(adjQuery.rows[0]?.total_adj ?? 0);

  const steps: Array<{ label: string; value: string; note?: string; highlight?: boolean }> = row
    ? [
        {
          label: 'Billed / allowed charges',
          value: `${row.billed_cents !== null ? formatCents(Number(row.billed_cents)) : 'n/a'} / ${row.allowed_cents !== null ? formatCents(Number(row.allowed_cents)) : 'n/a'}`,
        },
        {
          label: 'Base obligation',
          value: formatCents(Number(row.base_obligation_cents)),
          note:
            revQuery.rows.length > 0
              ? `Resolved across ${revQuery.rows.length} claim revision(s)`
              : undefined,
        },
        {
          label: 'Obligation adjustments',
          value: formatCents(adjCents),
        },
        {
          label: 'Effective patient obligation',
          value: formatCents(Number(row.effective_obligation_cents)),
          highlight: true,
        },
        {
          label: 'HSA eligible obligation',
          value: formatCents(Number(row.eligible_obligation_cents)),
          note:
            Number(row.is_tax_qualified_patient) === 0
              ? 'Patient is not marked tax-qualified for an HSA owner'
              : row.lmn_required === 'yes' && Number(row.has_lmn) === 0
                ? 'Waiting for Letter of Medical Necessity'
                : `Setting: ${row.hsa_eligibility}`,
        },
        {
          label: 'Less other reimbursements and itemized deductions',
          value: formatCents(
            -(Number(row.effective_reimbursed_elsewhere_cents) + Number(row.itemized_deducted_cents)),
          ),
        },
        {
          label: 'Net payments allocated',
          value: formatCents(Number(row.net_paid_cents)),
          note:
            Number(row.paid_with_hsa_cents) > 0
              ? `Includes ${formatCents(Number(row.paid_with_hsa_cents))} paid directly with HSA`
              : undefined,
        },
        {
          label: 'Qualified out-of-pocket cash ceiling',
          value: formatCents(Number(row.qualified_oop_cents)),
          note:
            Number(row.established_for_any_hsa) === 0
              ? 'Expense occurred before earliest HSA establishment date'
              : undefined,
        },
        {
          label: 'Less unresolved HSA draws',
          value: formatCents(-Number(row.net_hsa_reimbursed_cents)),
        },
        {
          label: 'Available to reimburse now',
          value: formatCents(Number(row.available_to_reimburse_cents)),
          highlight: true,
        },
      ]
    : [];

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      style={{ backgroundColor: 'rgba(15, 23, 42, 0.45)' }}
      role="dialog"
      aria-modal="true"
      aria-label="Why this number breakdown"
    >
      <div
        className="flex h-full w-full max-w-lg flex-col overflow-hidden"
        style={{ backgroundColor: 'var(--bg-surface)', borderLeft: '1px solid var(--border-hairline)' }}
      >
        <div
          className="flex items-center justify-between gap-3 px-5 py-4"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <div>
            <h2 className="text-base font-semibold">Why this number</h2>
            {row ? (
              <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                {row.payee_or_provider} ({row.service_start_date}), {row.patient_name}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close breakdown drawer"
            className="hl-transition rounded-md p-1.5"
            style={{ color: 'var(--text-muted)' }}
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-auto p-5 text-sm">
          {!row ? (
            <p style={{ color: 'var(--text-muted)' }}>Loading calculation waterfall...</p>
          ) : (
            <>
              <div
                className="grid grid-cols-2 gap-4 rounded-lg p-4"
                style={{ backgroundColor: 'var(--bg-subtle)' }}
              >
                <div>
                  <div style={{ color: 'var(--text-muted)' }}>Financial status</div>
                  <div className="font-semibold">{formatStatusLabel(row.derived_expense_status)}</div>
                </div>
                <div>
                  <div style={{ color: 'var(--text-muted)' }}>Evidence completeness</div>
                  <div className="font-semibold">{formatGradeLabel(row.substantiation_grade)}</div>
                </div>
              </div>

              {Number(row.over_reimbursed_cents) > 0 ? (
                <div
                  className="rounded-lg px-4 py-2.5"
                  style={{
                    backgroundColor: 'var(--status-crimson-bg)',
                    border: '1px solid var(--status-crimson-border)',
                    color: 'var(--status-crimson)',
                  }}
                >
                  Over-reimbursed by {formatCents(Number(row.over_reimbursed_cents))}. Record a mistaken distribution repayment or reallocation in HSA.
                </div>
              ) : null}

              {Number(row.nonqualified_hsa_card_spend_cents) > 0 ? (
                <div
                  className="rounded-lg px-4 py-2.5"
                  style={{
                    backgroundColor: 'var(--status-crimson-bg)',
                    border: '1px solid var(--status-crimson-border)',
                    color: 'var(--status-crimson)',
                  }}
                >
                  Nonqualified HSA card spend: {formatCents(Number(row.nonqualified_hsa_card_spend_cents))}.
                </div>
              ) : null}

              {Number(row.has_stale_cob_warning) === 1 ? (
                <div
                  className="rounded-lg px-4 py-2.5"
                  style={{
                    backgroundColor: 'var(--status-amber-bg)',
                    border: '1px solid var(--status-amber-border)',
                    color: 'var(--status-amber)',
                  }}
                >
                  Primary claim revision is newer than the secondary COB revision. Add an updated secondary revision to clear this warning.
                </div>
              ) : null}

              <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                {steps.map((step) => (
                  <div key={step.label} className="flex items-start justify-between gap-4 py-2.5">
                    <div>
                      <div className={step.highlight ? 'font-semibold' : ''}>{step.label}</div>
                      {step.note ? (
                        <div style={{ color: 'var(--text-muted)' }}>{step.note}</div>
                      ) : null}
                    </div>
                    <div
                      className={`tabular-nums whitespace-nowrap ${step.highlight ? 'font-bold' : ''}`}
                      style={step.highlight ? { color: 'var(--accent-primary)' } : undefined}
                    >
                      {step.value}
                    </div>
                  </div>
                ))}
              </div>

              <div>
                <h3 className="mb-2 text-sm font-semibold">Evidence checklist (non-legal indicator)</h3>
                <div className="grid grid-cols-2 gap-2" style={{ color: 'var(--text-muted)' }}>
                  <div>EOB: {Number(row.has_eob) === 1 ? 'Attached' : 'Missing'}</div>
                  <div>Itemized receipt: {Number(row.has_itemized_receipt) === 1 ? 'Attached' : 'Missing'}</div>
                  <div>Payment proof: {Number(row.has_payment_proof) === 1 ? 'Attached' : 'Missing'}</div>
                  <div>LMN: {Number(row.has_lmn) === 1 ? 'Attached' : row.lmn_required === 'yes' ? 'Required' : 'Not required'}</div>
                </div>
              </div>

              {onOpenDetail ? (
                <button
                  type="button"
                  onClick={() => onOpenDetail(row.expense_id)}
                  className="hl-transition w-full rounded-md px-4 py-2 font-medium"
                  style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
                >
                  Open full expense record
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
