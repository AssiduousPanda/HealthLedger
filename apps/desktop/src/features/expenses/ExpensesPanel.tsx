/**
 * Stitch Encounters Ledger (`screens/encounters/Encounters.html`).
 * Rounded-full pill status filters, Service vs Payment Date basis toggle, rich 8-column
 * ledger table, and inline 2-column EncounterDetailView.
 */

import { useMemo, useState } from 'react';
import { ChevronRight, Filter, Plus } from 'lucide-react';
import { SubstantiationBadge } from '../../components/StatusCells';
import { EXPENSE_CATEGORY_LABELS, formatCents, formatShortDate } from '../../lib/money';
import { useVaultQuery } from '../../worker/vaultClient';
import { EncounterDetailView } from './EncounterDetailView';
import { type EditableExpenseData, ExpenseFormModal } from './ExpenseFormModal';
import { WhyThisNumberDrawer } from './WhyThisNumberDrawer';

interface ExpensesPanelProps {
  initialExpenseId?: string | null;
  initialDrawerMode?: 'detail' | 'why' | null;
  initialGradeFilter?: 'all' | 'ready' | 'needs_proof';
  initialSearch?: string;
  onClearInitial?: () => void;
  onDetailOpenChange?: (isOpen: boolean) => void;
  onNavigateTab?: (tab: 'payments' | 'hsa') => void;
}

interface ExpenseListRow extends EditableExpenseData {
  patient_name: string;
  effective_obligation_cents: number;
  net_paid_cents: number;
  paid_with_hsa_cents: number;
  net_hsa_reimbursed_cents: number;
  available_to_reimburse_cents: number;
  over_reimbursed_cents: number;
  nonqualified_hsa_card_spend_cents: number;
  has_stale_cob_warning: number;
  has_eob: number;
  has_itemized_receipt: number;
  has_payment_proof: number;
  substantiation_grade: string;
  derived_expense_status: string;
  latest_payment_date: string | null;
  primary_payment_label: string | null;
  [key: string]: string | number | null;
}

export function ExpensesPanel({
  initialExpenseId = null,
  initialDrawerMode = null,
  initialGradeFilter = 'all',
  initialSearch = '',
  onClearInitial,
  onDetailOpenChange,
  onNavigateTab,
}: ExpensesPanelProps) {
  const [statusTab, setStatusTab] = useState<'all' | 'ready' | 'needs_proof' | 'episodes'>(
    initialGradeFilter === 'needs_proof'
      ? 'needs_proof'
      : initialGradeFilter === 'ready'
        ? 'ready'
        : 'all',
  );
  const [dateBasis, setDateBasis] = useState<'service' | 'payment'>('service');
  const [search, setSearch] = useState(initialSearch);
  const [yearFilter, setYearFilter] = useState('all');
  const [personFilter, setPersonFilter] = useState('all');
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<EditableExpenseData | null>(null);
  const [detailId, setDetailId] = useState<string | null>(
    initialDrawerMode === 'detail' ? initialExpenseId : null,
  );
  const [whyId, setWhyId] = useState<string | null>(
    initialDrawerMode === 'why' ? initialExpenseId : null,
  );

  function setDetail(id: string | null) {
    setDetailId(id);
    onDetailOpenChange?.(Boolean(id));
  }

  const personsQuery = useVaultQuery<{ id: string; display_name: string }>(
    'SELECT id, display_name FROM persons WHERE deleted_at IS NULL ORDER BY display_name ASC',
  );

  const episodesQuery = useVaultQuery<{
    id: string;
    person_id: string;
    patient_name: string;
    start_date: string;
    end_date: string;
    primary_provider: string;
    category: string;
    expense_count: number;
    total_obligation_cents: number;
  }>(`
    SELECT ep.id, ep.person_id, p.display_name AS patient_name, ep.start_date, ep.end_date,
           ep.primary_provider, ep.category,
           COUNT(e.id) AS expense_count,
           COALESCE(SUM(v.effective_obligation_cents), 0) AS total_obligation_cents
    FROM care_episodes ep
    JOIN persons p ON p.id = ep.person_id
    LEFT JOIN expenses e ON e.episode_id = ep.id AND e.deleted_at IS NULL
    LEFT JOIN v_expense_substantiation v ON v.expense_id = e.id
    WHERE ep.deleted_at IS NULL
    GROUP BY ep.id
    ORDER BY ep.start_date DESC
  `);

  const expensesQuery = useVaultQuery<ExpenseListRow>(`
    SELECT
      e.id, e.episode_id, e.person_id, e.plan_year, e.service_start_date, e.service_end_date,
      e.expense_incurred_date, e.payee_or_provider, e.expense_kind, e.category, e.is_preventive,
      e.description, e.canonical_claim_number, e.billed_cents, e.allowed_cents,
      e.base_obligation_cents, e.hsa_eligibility, e.lmn_required, e.itemized_deducted_cents,
      e.include_in_plan_simulator, p.display_name AS patient_name,
      v.effective_obligation_cents, v.net_paid_cents, v.paid_with_hsa_cents,
      v.net_hsa_reimbursed_cents, v.available_to_reimburse_cents, v.over_reimbursed_cents,
      v.nonqualified_hsa_card_spend_cents, v.has_stale_cob_warning,
      v.has_eob, v.has_itemized_receipt, v.has_payment_proof,
      v.substantiation_grade, v.derived_expense_status,
      (SELECT MAX(pt.payment_date) FROM payment_allocations pa
       JOIN payment_transactions pt ON pt.id = pa.payment_id
       WHERE pa.expense_id = e.id AND pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid'
      ) AS latest_payment_date,
      (SELECT pt.payee || CASE WHEN pt.card_last4 IS NOT NULL AND pt.card_last4 <> '' THEN ' ··' || pt.card_last4 ELSE '' END
       FROM payment_allocations pa JOIN payment_transactions pt ON pt.id = pa.payment_id
       WHERE pa.expense_id = e.id AND pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid'
       ORDER BY pt.payment_date DESC LIMIT 1
      ) AS primary_payment_label
    FROM expenses e
    JOIN persons p ON p.id = e.person_id
    JOIN v_expense_substantiation v ON v.expense_id = e.id
    WHERE e.deleted_at IS NULL
    ORDER BY e.service_start_date DESC, e.id DESC
  `);

  const counts = useMemo(() => {
    let ready = 0;
    let needsProof = 0;
    for (const r of expensesQuery.rows) {
      if (r.substantiation_grade === 'A') ready += 1;
      else needsProof += 1;
    }
    return { total: expensesQuery.rows.length, ready, needsProof };
  }, [expensesQuery.rows]);

  const years = useMemo(() => {
    const set = new Set<number>();
    for (const r of expensesQuery.rows) set.add(Number(r.plan_year));
    return [...set].sort((a, b) => b - a);
  }, [expensesQuery.rows]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = expensesQuery.rows.filter((r) => {
      if (statusTab === 'ready' && r.substantiation_grade !== 'A') return false;
      if (statusTab === 'needs_proof' && r.substantiation_grade === 'A') return false;
      if (yearFilter !== 'all' && String(r.plan_year) !== yearFilter) return false;
      if (personFilter !== 'all' && r.person_id !== personFilter) return false;
      if (q) {
        const hay = `${r.payee_or_provider} ${r.description} ${r.patient_name} ${r.canonical_claim_number ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (dateBasis === 'payment') {
      return [...list].sort((a, b) =>
        (b.latest_payment_date ?? '0000-00-00').localeCompare(a.latest_payment_date ?? '0000-00-00'),
      );
    }
    return list;
  }, [expensesQuery.rows, statusTab, yearFilter, personFilter, search, dateBasis]);

  if (detailId) {
    return (
      <>
        <EncounterDetailView
          key={detailId}
          expenseId={detailId}
          onBack={() => {
            setDetail(null);
            onClearInitial?.();
          }}
          onEdit={() => {
            const found = expensesQuery.rows.find((r) => r.id === detailId) ?? null;
            setEditing(found);
            setShowForm(true);
          }}
          onOpenWhy={(id) => setWhyId(id)}
          onOpenPayments={() => onNavigateTab?.('payments')}
          onOpenHsa={() => onNavigateTab?.('hsa')}
        />
        {showForm ? (
          <ExpenseFormModal
            key={editing?.id ?? 'new'}
            existing={editing}
            persons={personsQuery.rows}
            episodes={episodesQuery.rows}
            onClose={() => setShowForm(false)}
            onSaved={(savedId) => {
              setShowForm(false);
              setEditing(null);
              setDetail(savedId);
            }}
          />
        ) : null}
        <WhyThisNumberDrawer expenseId={whyId} onClose={() => setWhyId(null)} />
      </>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <section
        aria-label="Encounter filters"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex items-center gap-1.5 rounded px-2.5 py-1"
            style={{ backgroundColor: 'var(--surface-container-low)', border: '1px solid var(--outline)' }}
          >
            <Filter size={14} style={{ color: 'var(--on-surface-variant)' }} />
            <input
              type="search"
              placeholder="Filter by provider, claim, member..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-52 border-0 bg-transparent text-sm focus-visible:outline-none"
            />
          </div>

          <div
            role="tablist"
            aria-label="Status filter"
            className="inline-flex items-center rounded-full p-0.5"
            style={{ backgroundColor: 'var(--surface-container)', border: '1px solid var(--outline)' }}
          >
            {(
              [
                ['all', `All (${counts.total})`],
                ['ready', `Audit-Ready (${counts.ready})`],
                ['needs_proof', `Needs Proof (${counts.needsProof})`],
                ['episodes', 'Episodes'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={statusTab === id}
                onClick={() => setStatusTab(id)}
                className="hl-transition rounded-full px-3 py-1 tabular-nums whitespace-nowrap hl-label-sm"
                style={{
                  backgroundColor: statusTab === id ? 'var(--surface)' : 'transparent',
                  border: statusTab === id ? '1px solid var(--outline)' : '1px solid transparent',
                  color: statusTab === id ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <select
            value={yearFilter}
            onChange={(e) => setYearFilter(e.target.value)}
            className="px-2.5 py-1.5 hl-label-sm"
          >
            <option value="all">All years</option>
            {years.map((y) => (
              <option key={y} value={String(y)}>
                {y}
              </option>
            ))}
          </select>
          <select
            value={personFilter}
            onChange={(e) => setPersonFilter(e.target.value)}
            className="px-2.5 py-1.5 hl-label-sm"
          >
            <option value="all">All members</option>
            {personsQuery.rows.map((p) => (
              <option key={p.id} value={p.id}>
                {p.display_name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <div
            role="group"
            aria-label="Date basis"
            className="inline-flex items-center rounded-full p-0.5"
            style={{ backgroundColor: 'var(--surface-container)', border: '1px solid var(--outline)' }}
          >
            <button
              type="button"
              onClick={() => setDateBasis('service')}
              className="hl-transition rounded-full px-2.5 py-1 whitespace-nowrap hl-label-sm"
              style={{
                backgroundColor: dateBasis === 'service' ? 'var(--surface)' : 'transparent',
                border: dateBasis === 'service' ? '1px solid var(--outline)' : '1px solid transparent',
                color: dateBasis === 'service' ? 'var(--on-surface)' : 'var(--on-surface-variant)',
              }}
            >
              Service Date
            </button>
            <button
              type="button"
              onClick={() => setDateBasis('payment')}
              className="hl-transition rounded-full px-2.5 py-1 whitespace-nowrap hl-label-sm"
              style={{
                backgroundColor: dateBasis === 'payment' ? 'var(--surface)' : 'transparent',
                border: dateBasis === 'payment' ? '1px solid var(--outline)' : '1px solid transparent',
                color: dateBasis === 'payment' ? 'var(--on-surface)' : 'var(--on-surface-variant)',
              }}
            >
              Payment Date
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              setEditing(null);
              setShowForm(true);
            }}
            className="hl-transition inline-flex shrink-0 items-center gap-1.5 rounded px-3.5 py-1.5 whitespace-nowrap text-sm font-medium"
            style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
          >
            <Plus size={15} />
            Add Encounter
          </button>
        </div>
      </section>

      {statusTab !== 'episodes' ? (
        <section
          aria-label="Encounters ledger"
          className="overflow-hidden rounded-lg"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
            style={{
              backgroundColor: 'var(--surface-container-low)',
              borderBottom: '1px solid var(--outline)',
              color: 'var(--on-surface-variant)',
            }}
          >
            <span className="uppercase tracking-wide hl-label-sm">
              {dateBasis === 'service'
                ? 'Ledger · Sorted by Service Date (IRS Pub 969)'
                : 'Ledger · Sorted by Payment Date (Cashflow)'}
            </span>
            <span className="tabular-nums hl-label-sm">
              Showing {filtered.length} of {counts.total}
            </span>
          </div>

          {filtered.length === 0 ? (
            <div className="px-5 py-8 text-sm" style={{ color: 'var(--on-surface-variant)' }}>
              No encounters match your current filters.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead
                  style={{
                    backgroundColor: 'var(--surface-container-low)',
                    borderBottom: '1px solid var(--outline)',
                    color: 'var(--on-surface-variant)',
                  }}
                >
                  <tr>
                    <th className="px-3 py-3 uppercase tracking-wide whitespace-nowrap hl-label-sm">
                      {dateBasis === 'service' ? 'Service Date' : 'Payment Date'}
                    </th>
                    <th className="px-3 py-3 uppercase tracking-wide hl-label-sm">
                      Provider & Service
                    </th>
                    <th className="px-3 py-3 uppercase tracking-wide whitespace-nowrap hl-label-sm">
                      Member
                    </th>
                    <th className="px-3 py-3 text-right uppercase tracking-wide whitespace-nowrap hl-label-sm">
                      Patient Resp.
                    </th>
                    <th className="px-3 py-3 uppercase tracking-wide whitespace-nowrap hl-label-sm">
                      Payment & HSA
                    </th>
                    <th className="px-3 py-3 uppercase tracking-wide whitespace-nowrap hl-label-sm">
                      Proof
                    </th>
                    <th className="px-3 py-3 uppercase tracking-wide whitespace-nowrap hl-label-sm">
                      Substantiation
                    </th>
                    <th className="w-8 px-2 py-3" />
                  </tr>
                </thead>
                <tbody className="divide-y" style={{ borderColor: 'var(--outline)' }}>
                  {filtered.map((row) => {
                    const proofParts: string[] = [];
                    if (Number(row.has_eob) === 1) proofParts.push('EOB');
                    if (Number(row.has_itemized_receipt) === 1) proofParts.push('Receipt');
                    if (Number(row.has_payment_proof) === 1) proofParts.push('Pay proof');
                    const dateStr =
                      dateBasis === 'payment'
                        ? row.latest_payment_date
                          ? formatShortDate(row.latest_payment_date)
                          : 'Unpaid'
                        : formatShortDate(row.service_start_date);
                    return (
                      <tr
                        key={row.id}
                        onClick={() => setDetail(row.id)}
                        className="hl-transition cursor-pointer"
                      >
                        <td className="px-3 py-3.5 tabular-nums whitespace-nowrap text-sm">
                          {dateStr}
                        </td>
                        <td className="px-3 py-3.5">
                          <div className="hl-title-md">{row.payee_or_provider}</div>
                          <div className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                            {EXPENSE_CATEGORY_LABELS[row.category] ?? row.category}
                            {row.canonical_claim_number ? ` · Claim #${row.canonical_claim_number}` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-3.5 whitespace-nowrap text-sm">{row.patient_name}</td>
                        <td className="px-3 py-3.5 text-right tabular-nums whitespace-nowrap">
                          <div className="hl-title-md">
                            {formatCents(Number(row.effective_obligation_cents))}
                          </div>
                          {row.billed_cents !== null ? (
                            <div className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                              {formatCents(Number(row.billed_cents))} billed
                              {row.allowed_cents !== null ? ` · ${formatCents(Number(row.allowed_cents))} allowed` : ''}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-3 py-3.5 whitespace-nowrap">
                          <div className="text-sm">{row.primary_payment_label ?? 'Unlinked'}</div>
                          <div
                            className="hl-body-sm"
                            style={{
                              color:
                                Number(row.available_to_reimburse_cents) > 0
                                  ? 'var(--primary)'
                                  : Number(row.over_reimbursed_cents) > 0
                                    ? 'var(--error)'
                                    : 'var(--on-surface-variant)',
                            }}
                          >
                            {Number(row.over_reimbursed_cents) > 0
                              ? `Over-reimb. ${formatCents(Number(row.over_reimbursed_cents))}`
                              : Number(row.available_to_reimburse_cents) > 0
                                ? 'Held in HSA Bank'
                                : Number(row.net_hsa_reimbursed_cents) + Number(row.paid_with_hsa_cents) > 0
                                  ? 'HSA Paid'
                                  : row.derived_expense_status.replaceAll('_', ' ')}
                          </div>
                        </td>
                        <td className="px-3 py-3.5 whitespace-nowrap hl-body-sm">
                          <span
                            style={{
                              color:
                                proofParts.length === 0
                                  ? 'var(--error)'
                                  : Number(row.has_eob) === 0 && Number(row.has_itemized_receipt) === 0
                                    ? 'var(--warning)'
                                    : 'var(--on-surface-variant)',
                            }}
                          >
                            {proofParts.length > 0 ? proofParts.join(' + ') : 'Missing proof'}
                          </span>
                        </td>
                        <td
                          className="px-3 py-3.5 whitespace-nowrap"
                          onClick={(e) => {
                            e.stopPropagation();
                            setWhyId(row.id);
                          }}
                        >
                          <SubstantiationBadge grade={row.substantiation_grade} onClick={() => setWhyId(row.id)} />
                        </td>
                        <td className="px-2 py-3.5 text-right" style={{ color: 'var(--on-surface-variant)' }}>
                          <ChevronRight size={16} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        <section
          aria-label="Care episodes"
          className="overflow-hidden rounded-lg"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          {episodesQuery.rows.length === 0 ? (
            <div className="px-5 py-8 text-sm" style={{ color: 'var(--on-surface-variant)' }}>
              No care episodes grouped yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead
                  style={{
                    backgroundColor: 'var(--surface-container-low)',
                    borderBottom: '1px solid var(--outline)',
                    color: 'var(--on-surface-variant)',
                  }}
                >
                  <tr>
                    <th className="px-4 py-3 uppercase tracking-wide hl-label-sm">Dates</th>
                    <th className="px-4 py-3 uppercase tracking-wide hl-label-sm">Primary provider</th>
                    <th className="px-4 py-3 uppercase tracking-wide hl-label-sm">Member</th>
                    <th className="px-4 py-3 uppercase tracking-wide hl-label-sm">Category</th>
                    <th className="px-4 py-3 text-right uppercase tracking-wide hl-label-sm">Claims</th>
                    <th className="px-4 py-3 text-right uppercase tracking-wide hl-label-sm">Total obligation</th>
                  </tr>
                </thead>
                <tbody className="divide-y" style={{ borderColor: 'var(--outline)' }}>
                  {episodesQuery.rows.map((ep) => (
                    <tr key={ep.id}>
                      <td className="px-4 py-3 tabular-nums whitespace-nowrap">
                        {ep.start_date === ep.end_date
                          ? formatShortDate(ep.start_date)
                          : `${formatShortDate(ep.start_date)} to ${formatShortDate(ep.end_date)}`}
                      </td>
                      <td className="px-4 py-3 font-medium">{ep.primary_provider}</td>
                      <td className="px-4 py-3">{ep.patient_name}</td>
                      <td className="px-4 py-3">{EXPENSE_CATEGORY_LABELS[ep.category] ?? ep.category}</td>
                      <td className="px-4 py-3 text-right tabular-nums">{ep.expense_count}</td>
                      <td className="px-4 py-3 text-right tabular-nums font-medium">
                        {formatCents(Number(ep.total_obligation_cents))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {showForm ? (
        <ExpenseFormModal
          key={editing?.id ?? 'new'}
          existing={editing}
          persons={personsQuery.rows}
          episodes={episodesQuery.rows}
          onClose={() => setShowForm(false)}
          onSaved={(savedId) => {
            setShowForm(false);
            setEditing(null);
            setDetail(savedId);
          }}
        />
      ) : null}

      <WhyThisNumberDrawer
        expenseId={whyId}
        onClose={() => {
          setWhyId(null);
          onClearInitial?.();
        }}
        onOpenDetail={(id) => {
          setWhyId(null);
          setDetail(id);
        }}
      />
    </div>
  );
}
