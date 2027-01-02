/**
 * Document-first Expenses & Care Episodes workspace (`M3b`, SPEC-v2 §8).
 * Displays 3-dimension status cells and opens Detail + "Why This Number" drawers.
 */

import { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { EvidenceGradeCell, FinancialStatusCell, HsaStatusCell } from '../../components/StatusCells';
import { EXPENSE_CATEGORY_LABELS, formatCents } from '../../lib/money';
import { useVaultQuery } from '../../worker/vaultClient';
import { ExpenseDetailDrawer } from './ExpenseDetailDrawer';
import { type EditableExpenseData, ExpenseFormModal } from './ExpenseFormModal';
import { WhyThisNumberDrawer } from './WhyThisNumberDrawer';

interface ExpensesPanelProps {
  initialExpenseId?: string | null;
  initialDrawerMode?: 'detail' | 'why' | null;
  onClearInitial?: () => void;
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
  substantiation_grade: string;
  derived_expense_status: string;
  [key: string]: string | number | null;
}

export function ExpensesPanel({
  initialExpenseId = null,
  initialDrawerMode = null,
  onClearInitial,
}: ExpensesPanelProps) {
  const [viewMode, setViewMode] = useState<'expenses' | 'episodes'>('expenses');
  const [search, setSearch] = useState('');
  const [yearFilter, setYearFilter] = useState('all');
  const [personFilter, setPersonFilter] = useState('all');
  const [gradeFilter, setGradeFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<EditableExpenseData | null>(null);
  const [detailId, setDetailId] = useState<string | null>(
    initialDrawerMode === 'detail' ? initialExpenseId : null,
  );
  const [whyId, setWhyId] = useState<string | null>(
    initialDrawerMode === 'why' ? initialExpenseId : null,
  );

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
    visit_summary: string | null;
    expense_count: number;
    total_obligation_cents: number;
  }>(`
    SELECT
      ep.id, ep.person_id, p.display_name AS patient_name, ep.start_date, ep.end_date,
      ep.primary_provider, ep.category, ep.visit_summary,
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
      v.substantiation_grade, v.derived_expense_status
    FROM expenses e
    JOIN persons p ON p.id = e.person_id
    JOIN v_expense_substantiation v ON v.expense_id = e.id
    WHERE e.deleted_at IS NULL
    ORDER BY e.service_start_date DESC, e.id DESC
  `);

  const years = useMemo(() => {
    const set = new Set<number>();
    for (const r of expensesQuery.rows) set.add(Number(r.plan_year));
    return [...set].sort((a, b) => b - a);
  }, [expensesQuery.rows]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return expensesQuery.rows.filter((r) => {
      if (yearFilter !== 'all' && String(r.plan_year) !== yearFilter) return false;
      if (personFilter !== 'all' && r.person_id !== personFilter) return false;
      if (gradeFilter !== 'all' && r.substantiation_grade !== gradeFilter) return false;
      if (statusFilter !== 'all' && r.derived_expense_status !== statusFilter) return false;
      if (q) {
        const hay = `${r.payee_or_provider} ${r.description} ${r.patient_name} ${r.canonical_claim_number ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [expensesQuery.rows, yearFilter, personFilter, gradeFilter, statusFilter, search]);

  const editingRow = detailId
    ? (expensesQuery.rows.find((r) => r.id === detailId) ?? null)
    : editing;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-xl font-semibold">Expenses</h1>
          <div
            role="tablist"
            aria-label="Expense view"
            className="inline-flex rounded-md p-0.5 text-sm"
            style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'expenses'}
              onClick={() => setViewMode('expenses')}
              className="hl-transition rounded px-3 py-1 font-medium"
              style={{
                backgroundColor: viewMode === 'expenses' ? 'var(--bg-surface)' : 'transparent',
                color: viewMode === 'expenses' ? 'var(--text-ink)' : 'var(--text-muted)',
              }}
            >
              Ledger
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'episodes'}
              onClick={() => setViewMode('episodes')}
              className="hl-transition rounded px-3 py-1 font-medium"
              style={{
                backgroundColor: viewMode === 'episodes' ? 'var(--bg-surface)' : 'transparent',
                color: viewMode === 'episodes' ? 'var(--text-ink)' : 'var(--text-muted)',
              }}
            >
              Care episodes
            </button>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            setEditing(null);
            setShowForm(true);
          }}
          className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-sm font-medium"
          style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
        >
          <Plus size={15} />
          Add expense
        </button>
      </div>

      {viewMode === 'expenses' ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <input
              type="search"
              placeholder="Search provider, description, claim..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="min-w-[220px] flex-1 px-3 py-1.5"
            />
            <select value={yearFilter} onChange={(e) => setYearFilter(e.target.value)} className="px-2.5 py-1.5">
              <option value="all">All years</option>
              {years.map((y) => (
                <option key={y} value={String(y)}>
                  {y}
                </option>
              ))}
            </select>
            <select value={personFilter} onChange={(e) => setPersonFilter(e.target.value)} className="px-2.5 py-1.5">
              <option value="all">All members</option>
              {personsQuery.rows.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.display_name}
                </option>
              ))}
            </select>
            <select value={gradeFilter} onChange={(e) => setGradeFilter(e.target.value)} className="px-2.5 py-1.5">
              <option value="all">All grades</option>
              <option value="A">Grade A</option>
              <option value="B">Grade B</option>
              <option value="B_AUTO">Grade B auto</option>
              <option value="C">Grade C</option>
            </select>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="px-2.5 py-1.5">
              <option value="all">All statuses</option>
              <option value="paid_in_full">Paid in full</option>
              <option value="balance_due">Balance due</option>
              <option value="awaiting_eob">Awaiting EOB</option>
              <option value="overpaid_credit_due">Overpaid</option>
            </select>
          </div>

          <section
            className="overflow-hidden rounded-xl"
            style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
          >
            {filtered.length === 0 ? (
              <div className="px-5 py-8 text-sm" style={{ color: 'var(--text-muted)' }}>
                No expenses match your current filters.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-hairline)' }}>
                      <th className="px-4 py-2.5 font-medium">Service date</th>
                      <th className="px-4 py-2.5 font-medium">Provider</th>
                      <th className="px-4 py-2.5 font-medium">Member</th>
                      <th className="px-4 py-2.5 text-right font-medium">Obligation</th>
                      <th className="px-4 py-2.5 font-medium">Financial status</th>
                      <th className="px-4 py-2.5 font-medium">Evidence</th>
                      <th className="px-4 py-2.5 text-right font-medium">HSA status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((row) => (
                      <tr
                        key={row.id}
                        style={{ borderBottom: '1px solid var(--border-hairline)' }}
                      >
                        <td className="px-4 py-2.5 tabular-nums whitespace-nowrap">
                          {row.service_start_date}
                        </td>
                        <td className="px-4 py-2.5">
                          <button
                            type="button"
                            onClick={() => setDetailId(row.id)}
                            className="hl-transition text-left font-medium hover:underline"
                          >
                            {row.payee_or_provider}
                          </button>
                          <div className="truncate text-xs" style={{ color: 'var(--text-muted)' }}>
                            {EXPENSE_CATEGORY_LABELS[row.category] ?? row.category}
                          </div>
                        </td>
                        <td className="px-4 py-2.5">{row.patient_name}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums">
                          {formatCents(Number(row.effective_obligation_cents))}
                        </td>
                        <td className="px-4 py-2.5">
                          <FinancialStatusCell
                            status={row.derived_expense_status}
                            hasStaleCob={Number(row.has_stale_cob_warning)}
                            onClick={() => setWhyId(row.id)}
                          />
                        </td>
                        <td className="px-4 py-2.5">
                          <EvidenceGradeCell
                            grade={row.substantiation_grade}
                            onClick={() => setWhyId(row.id)}
                          />
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <HsaStatusCell
                            availableCents={Number(row.available_to_reimburse_cents)}
                            overReimbursedCents={Number(row.over_reimbursed_cents)}
                            nonqualifiedCardCents={Number(row.nonqualified_hsa_card_spend_cents)}
                            netHsaReimbursedCents={Number(row.net_hsa_reimbursed_cents)}
                            paidWithHsaCents={Number(row.paid_with_hsa_cents)}
                            onClick={() => setWhyId(row.id)}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : (
        <section
          className="overflow-hidden rounded-xl"
          style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
        >
          {episodesQuery.rows.length === 0 ? (
            <div className="px-5 py-8 text-sm" style={{ color: 'var(--text-muted)' }}>
              No care episodes grouped yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-hairline)' }}>
                    <th className="px-4 py-2.5 font-medium">Dates</th>
                    <th className="px-4 py-2.5 font-medium">Primary provider</th>
                    <th className="px-4 py-2.5 font-medium">Member</th>
                    <th className="px-4 py-2.5 font-medium">Category</th>
                    <th className="px-4 py-2.5 text-right font-medium">Claims</th>
                    <th className="px-4 py-2.5 text-right font-medium">Total obligation</th>
                  </tr>
                </thead>
                <tbody>
                  {episodesQuery.rows.map((ep) => (
                    <tr key={ep.id} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                      <td className="px-4 py-2.5 tabular-nums whitespace-nowrap">
                        {ep.start_date === ep.end_date ? ep.start_date : `${ep.start_date} to ${ep.end_date}`}
                      </td>
                      <td className="px-4 py-2.5 font-medium">{ep.primary_provider}</td>
                      <td className="px-4 py-2.5">{ep.patient_name}</td>
                      <td className="px-4 py-2.5">{EXPENSE_CATEGORY_LABELS[ep.category] ?? ep.category}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums">{ep.expense_count}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums">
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
          key={editingRow?.id ?? 'new'}
          existing={editing}
          persons={personsQuery.rows}
          episodes={episodesQuery.rows}
          onClose={() => setShowForm(false)}
          onSaved={(savedId) => {
            setShowForm(false);
            setEditing(null);
            setDetailId(savedId);
          }}
        />
      ) : null}

      <ExpenseDetailDrawer
        key={detailId ?? 'none'}
        expenseId={detailId}
        onClose={() => {
          setDetailId(null);
          onClearInitial?.();
        }}
        onEdit={() => {
          const found = expensesQuery.rows.find((r) => r.id === detailId) ?? null;
          setEditing(found);
          setShowForm(true);
        }}
        onOpenWhy={(id) => {
          setDetailId(null);
          setWhyId(id);
        }}
      />

      <WhyThisNumberDrawer
        expenseId={whyId}
        onClose={() => {
          setWhyId(null);
          onClearInitial?.();
        }}
        onOpenDetail={(id) => {
          setWhyId(null);
          setDetailId(id);
        }}
      />
    </div>
  );
}
