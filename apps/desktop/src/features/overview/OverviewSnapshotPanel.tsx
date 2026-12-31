import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { loadLastDrillAt } from '../../lib/platformHost';
import { useVaultQuery } from '../../worker/vaultClient';

interface OverviewSnapshotPanelProps {
  onOpenBackup: () => void;
}

function formatCents(cents: number): string {
  const dollars = cents / 100;
  return dollars.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

export function OverviewSnapshotPanel({ onOpenBackup }: OverviewSnapshotPanelProps) {
  const summaryQuery = useVaultQuery<{
    total_available_to_reimburse_cents: number;
    total_expense_over_reimbursed_cents: number;
    total_unlinked_distribution_cents: number;
    total_nonqualified_hsa_card_spend_cents: number;
    total_actionable_hsa_alert_cents: number;
  }>('SELECT * FROM v_household_hsa_summary');

  const countsQuery = useVaultQuery<{
    expense_count: number;
    person_count: number;
    account_count: number;
    doc_count: number;
  }>(`
    SELECT
      (SELECT COUNT(*) FROM expenses WHERE deleted_at IS NULL) AS expense_count,
      (SELECT COUNT(*) FROM persons WHERE deleted_at IS NULL) AS person_count,
      (SELECT COUNT(*) FROM hsa_accounts WHERE deleted_at IS NULL) AS account_count,
      (SELECT COUNT(*) FROM documents WHERE deleted_at IS NULL) AS doc_count
  `);

  const gradesQuery = useVaultQuery<{ substantiation_grade: string; cnt: number }>(`
    SELECT substantiation_grade, COUNT(*) AS cnt
    FROM v_expense_substantiation
    GROUP BY substantiation_grade
    ORDER BY substantiation_grade ASC
  `);

  const recentQuery = useVaultQuery<{
    expense_id: string;
    service_start_date: string;
    payee_or_provider: string;
    effective_obligation_cents: number;
    available_to_reimburse_cents: number;
    substantiation_grade: string;
    derived_expense_status: string;
  }>(`
    SELECT
      e.id AS expense_id,
      e.service_start_date,
      e.payee_or_provider,
      v.effective_obligation_cents,
      v.available_to_reimburse_cents,
      v.substantiation_grade,
      v.derived_expense_status
    FROM v_expense_substantiation v
    JOIN expenses e ON e.id = v.expense_id
    ORDER BY e.service_start_date DESC
    LIMIT 12
  `);

  const summary = summaryQuery.rows[0] ?? {
    total_available_to_reimburse_cents: 0,
    total_expense_over_reimbursed_cents: 0,
    total_unlinked_distribution_cents: 0,
    total_nonqualified_hsa_card_spend_cents: 0,
    total_actionable_hsa_alert_cents: 0,
  };
  const counts = countsQuery.rows[0] ?? {
    expense_count: 0,
    person_count: 0,
    account_count: 0,
    doc_count: 0,
  };

  const gradeMap = new Map<string, number>();
  for (const g of gradesQuery.rows) {
    gradeMap.set(String(g.substantiation_grade), Number(g.cnt ?? 0));
  }

  const [nowMs] = useState(() => Date.now());
  const lastDrillIso = loadLastDrillAt();
  const daysSinceDrill = lastDrillIso
    ? Math.floor((nowMs - Date.parse(lastDrillIso)) / 86_400_000)
    : null;
  const drillOverdue = daysSinceDrill === null || daysSinceDrill > 365;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-xl font-semibold">Vault overview</h1>
        <span className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
          {counts.person_count} household members, {counts.account_count} HSA accounts, {counts.doc_count} encrypted files
        </span>
      </div>

      {drillOverdue ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3 text-sm"
          style={{
            backgroundColor: 'var(--status-amber-bg)',
            border: '1px solid var(--status-amber-border)',
            color: 'var(--status-amber)',
          }}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} />
            <span>
              {daysSinceDrill === null
                ? 'Run your first offline backup restore drill to confirm recovery access.'
                : `Last recovery drill was ${daysSinceDrill} days ago. Annual verification is recommended.`}
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenBackup}
            className="hl-transition font-semibold underline underline-offset-2"
            style={{ color: 'var(--status-amber)' }}
          >
            Open backup and drill
          </button>
        </div>
      ) : null}

      <section
        className="grid grid-cols-1 gap-6 rounded-xl p-5 md:grid-cols-3"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div>
          <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
            Available to reimburse
          </div>
          <div className="mt-1 text-2xl font-bold tabular-nums" style={{ color: 'var(--accent-primary)' }}>
            {formatCents(Number(summary.total_available_to_reimburse_cents))}
          </div>
        </div>
        <div
          className="md:pl-6"
          style={{ borderLeft: '1px solid var(--border-hairline)' }}
        >
          <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
            Actionable HSA alerts
          </div>
          <div
            className="mt-1 text-2xl font-bold tabular-nums"
            style={{
              color:
                Number(summary.total_actionable_hsa_alert_cents) > 0
                  ? 'var(--status-crimson)'
                  : 'var(--text-ink)',
            }}
          >
            {formatCents(Number(summary.total_actionable_hsa_alert_cents))}
          </div>
        </div>
        <div
          className="md:pl-6"
          style={{ borderLeft: '1px solid var(--border-hairline)' }}
        >
          <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
            Evidence grades (A / B / B auto / C)
          </div>
          <div className="mt-1 text-2xl font-bold tabular-nums">
            {gradeMap.get('A') ?? 0} / {gradeMap.get('B') ?? 0} / {gradeMap.get('B_AUTO') ?? 0} /{' '}
            {gradeMap.get('C') ?? 0}
          </div>
        </div>
      </section>

      <section
        className="rounded-xl"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div
          className="flex items-center justify-between px-5 py-3.5"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <h2 className="text-sm font-semibold">Recent ledger entries</h2>
          <span className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
            {counts.expense_count} total expenses
          </span>
        </div>

        {recentQuery.rows.length === 0 ? (
          <div className="px-5 py-8 text-sm" style={{ color: 'var(--text-muted)' }}>
            No medical expenses yet. Import documents in the upcoming M3b workspace or migrate a v1 backup archive.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr
                  style={{
                    color: 'var(--text-muted)',
                    borderBottom: '1px solid var(--border-hairline)',
                  }}
                >
                  <th className="px-5 py-2.5 font-medium">Service date</th>
                  <th className="px-5 py-2.5 font-medium">Provider</th>
                  <th className="px-5 py-2.5 text-right font-medium">Obligation</th>
                  <th className="px-5 py-2.5 text-right font-medium">Available HSA</th>
                  <th className="px-5 py-2.5 font-medium">Evidence</th>
                  <th className="px-5 py-2.5 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {recentQuery.rows.map((row) => (
                  <tr
                    key={String(row.expense_id)}
                    style={{ borderBottom: '1px solid var(--border-hairline)' }}
                  >
                    <td className="px-5 py-2.5 tabular-nums">{String(row.service_start_date)}</td>
                    <td className="px-5 py-2.5">{String(row.payee_or_provider)}</td>
                    <td className="px-5 py-2.5 text-right tabular-nums">
                      {formatCents(Number(row.effective_obligation_cents))}
                    </td>
                    <td className="px-5 py-2.5 text-right tabular-nums">
                      {formatCents(Number(row.available_to_reimburse_cents))}
                    </td>
                    <td className="px-5 py-2.5">{String(row.substantiation_grade)}</td>
                    <td className="px-5 py-2.5" style={{ color: 'var(--text-muted)' }}>
                      {String(row.derived_expense_status).replaceAll('_', ' ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
