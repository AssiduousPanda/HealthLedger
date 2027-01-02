/**
 * Stitch Dashboard (`screens/dashboard/Dashboard.html`).
 * Consolidated Attention Strip, 3-column elevated KPI grid with deductible progress bar
 * and Pub 969 grade ratio bar, plus Recent Encounters ledger with explicit scope toggle.
 */

import { useMemo, useState } from 'react';
import { ArrowRight, Banknote, Bell, ClipboardCheck, Wallet } from 'lucide-react';
import { SubstantiationBadge } from '../../components/StatusCells';
import {
  VaultDocumentModal,
  type VaultDocumentPreviewTarget,
} from '../../components/VaultDocumentModal';
import { EXPENSE_CATEGORY_LABELS, formatCents, formatShortDate } from '../../lib/money';
import { loadLastDrillAt } from '../../lib/platformHost';
import { useVaultQuery } from '../../worker/vaultClient';
import { AttentionQueuesSection, type UnconfirmedProofRow } from './AttentionQueuesSection';

interface NeedsAttentionPanelProps {
  onOpenBackup: () => void;
  onInspectExpense: (expenseId: string, mode: 'detail' | 'why') => void;
  onOpenNeedsProofLedger: () => void;
  onNavigateTab: (tab: 'expenses' | 'payments' | 'hsa' | 'household') => void;
}

export function NeedsAttentionPanel({
  onOpenBackup,
  onInspectExpense,
  onOpenNeedsProofLedger,
  onNavigateTab,
}: NeedsAttentionPanelProps) {
  const [nowMs] = useState(() => Date.now());
  const [scope, setScope] = useState<'recent' | 'attention'>('recent');
  const [previewTarget, setPreviewTarget] = useState<VaultDocumentPreviewTarget | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const summaryQuery = useVaultQuery<{
    total_available_to_reimburse_cents: number;
    total_expense_over_reimbursed_cents: number;
    total_unlinked_distribution_cents: number;
    total_nonqualified_hsa_card_spend_cents: number;
    total_actionable_hsa_alert_cents: number;
  }>('SELECT * FROM v_household_hsa_summary');

  const metaQuery = useVaultQuery<{
    earliest_hsa_date: string | null;
    self_count: number;
    last_backup_at: string | null;
  }>(`
    SELECT
      (SELECT MIN(effective_established_date) FROM hsa_accounts WHERE deleted_at IS NULL) AS earliest_hsa_date,
      (SELECT COUNT(*) FROM persons WHERE deleted_at IS NULL AND relationship = 'self') AS self_count,
      (SELECT last_backup_at FROM household_config LIMIT 1) AS last_backup_at
  `);

  const gradesQuery = useVaultQuery<{ substantiation_grade: string; cnt: number }>(`
    SELECT substantiation_grade, COUNT(*) AS cnt
    FROM v_expense_substantiation
    GROUP BY substantiation_grade
  `);

  const encountersQuery = useVaultQuery<{
    expense_id: string;
    plan_year: number;
    service_start_date: string;
    payee_or_provider: string;
    category: string;
    patient_name: string;
    billed_cents: number | null;
    allowed_cents: number | null;
    effective_obligation_cents: number;
    net_paid_cents: number;
    paid_with_hsa_cents: number;
    substantiation_grade: string;
    derived_expense_status: string;
    over_reimbursed_cents: number;
    nonqualified_hsa_card_spend_cents: number;
    has_stale_cob_warning: number;
    primary_payment_label: string | null;
  }>(`
    SELECT
      v.expense_id,
      e.plan_year,
      e.service_start_date,
      e.payee_or_provider,
      e.category,
      p.display_name AS patient_name,
      e.billed_cents,
      e.allowed_cents,
      v.effective_obligation_cents,
      v.net_paid_cents,
      v.paid_with_hsa_cents,
      v.substantiation_grade,
      v.derived_expense_status,
      v.over_reimbursed_cents,
      v.nonqualified_hsa_card_spend_cents,
      v.has_stale_cob_warning,
      (
        SELECT pt.payee || CASE WHEN pt.card_last4 IS NOT NULL AND pt.card_last4 <> '' THEN ' ··' || pt.card_last4 ELSE '' END
        FROM payment_allocations pa
        JOIN payment_transactions pt ON pt.id = pa.payment_id
        WHERE pa.expense_id = e.id AND pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid'
        ORDER BY pt.payment_date DESC LIMIT 1
      ) AS primary_payment_label
    FROM v_expense_substantiation v
    JOIN expenses e ON e.id = v.expense_id
    JOIN persons p ON p.id = e.person_id
    WHERE e.deleted_at IS NULL
    ORDER BY e.service_start_date DESC, e.id DESC
  `);

  const unconfirmedProofsQuery = useVaultQuery<UnconfirmedProofRow>(`
    SELECT
      d.id AS document_id,
      d.blob_id,
      d.mime_type,
      d.standardized_filename,
      dl.target_type,
      dl.target_id,
      COALESCE(
        CASE WHEN dl.target_type = 'payment' THEN pt.total_paid_cents ELSE NULL END,
        CASE WHEN dl.target_type = 'expense' THEN MIN(v.net_paid_cents, v.effective_obligation_cents) ELSE NULL END,
        0
      ) AS suggested_cents,
      COALESCE(
        CASE WHEN dl.target_type = 'payment' THEN pt.payee || ' (' || pt.payment_date || ')' ELSE NULL END,
        CASE WHEN dl.target_type = 'expense' THEN e.payee_or_provider || ' (' || e.service_start_date || ')' ELSE NULL END,
        d.standardized_filename
      ) AS label
    FROM documents d
    JOIN document_links dl ON dl.document_id = d.id AND dl.deleted_at IS NULL
    LEFT JOIN payment_transactions pt ON dl.target_type = 'payment' AND pt.id = dl.target_id AND pt.deleted_at IS NULL
    LEFT JOIN expenses e ON dl.target_type = 'expense' AND e.id = dl.target_id AND e.deleted_at IS NULL
    LEFT JOIN v_expense_substantiation v ON dl.target_type = 'expense' AND v.expense_id = dl.target_id
    WHERE d.deleted_at IS NULL
      AND d.doc_type = 'payment_proof'
      AND d.documented_amount_cents IS NULL
    GROUP BY d.id
    ORDER BY d.created_at DESC
    LIMIT 25
  `);

  const plansQuery = useVaultQuery<{
    plan_year: number;
    annual_deductible_ind_cents: number;
    is_active_plan: number;
  }>(`
    SELECT plan_year, annual_deductible_ind_cents, is_active_plan
    FROM insurance_plans
    WHERE deleted_at IS NULL
    ORDER BY is_active_plan DESC, plan_year DESC
    LIMIT 1
  `);

  const unlinkedDistsQuery = useVaultQuery<{ cnt: number }>(
    'SELECT COUNT(*) AS cnt FROM v_hsa_distribution_audit WHERE unsubstantiated_distribution_cents > 0',
  );

  const summary = summaryQuery.rows[0] ?? {
    total_available_to_reimburse_cents: 0,
    total_expense_over_reimbursed_cents: 0,
    total_unlinked_distribution_cents: 0,
    total_nonqualified_hsa_card_spend_cents: 0,
    total_actionable_hsa_alert_cents: 0,
  };
  const meta = metaQuery.rows[0];
  const gradeMap = new Map<string, number>();
  for (const g of gradesQuery.rows) {
    gradeMap.set(String(g.substantiation_grade), Number(g.cnt ?? 0));
  }
  const gradeA = gradeMap.get('A') ?? 0;
  const gradeB = (gradeMap.get('B') ?? 0) + (gradeMap.get('B_AUTO') ?? 0);
  const gradeC = gradeMap.get('C') ?? 0;
  const totalGraded = gradeA + gradeB + gradeC;
  const readyPct = totalGraded > 0 ? Math.round((gradeA / totalGraded) * 100) : 100;
  const pctA = totalGraded > 0 ? Math.round((gradeA / totalGraded) * 100) : 0;
  const pctB = totalGraded > 0 ? Math.round((gradeB / totalGraded) * 100) : 0;
  const pctC = totalGraded > 0 ? Math.max(0, 100 - pctA - pctB) : 0;

  const focusYear = useMemo(() => {
    if (plansQuery.rows[0]?.plan_year) return Number(plansQuery.rows[0].plan_year);
    if (encountersQuery.rows[0]?.plan_year) return Number(encountersQuery.rows[0].plan_year);
    return new Date(nowMs).getUTCFullYear();
  }, [plansQuery.rows, encountersQuery.rows, nowMs]);

  const ytdTotals = useMemo(() => {
    let paidCents = 0;
    let directHsaCents = 0;
    let obligationCents = 0;
    for (const r of encountersQuery.rows) {
      if (Number(r.plan_year) !== focusYear) continue;
      paidCents += Math.max(0, Number(r.net_paid_cents));
      directHsaCents += Math.max(0, Number(r.paid_with_hsa_cents));
      obligationCents += Math.max(0, Number(r.effective_obligation_cents));
    }
    return {
      paidCents,
      directHsaCents,
      cardCents: Math.max(0, paidCents - directHsaCents),
      obligationCents,
    };
  }, [encountersQuery.rows, focusYear]);

  const activePlan = plansQuery.rows[0] ?? null;
  const dedTarget = activePlan ? Math.max(0, Number(activePlan.annual_deductible_ind_cents)) : 0;
  const dedUsed = Math.min(dedTarget, ytdTotals.obligationCents);
  const dedPct = dedTarget > 0 ? Math.round((dedUsed / dedTarget) * 100) : 0;

  const cutoff90Iso = new Date(nowMs - 90 * 86_400_000).toISOString().slice(0, 10);
  const attentionRows = useMemo(
    () =>
      encountersQuery.rows.filter(
        (r) =>
          r.substantiation_grade !== 'A' ||
          r.derived_expense_status === 'overpaid_credit_due' ||
          Number(r.over_reimbursed_cents) > 0 ||
          Number(r.nonqualified_hsa_card_spend_cents) > 0 ||
          Number(r.has_stale_cob_warning) === 1,
      ),
    [encountersQuery.rows],
  );
  const recentRows = useMemo(() => {
    const within90 = encountersQuery.rows.filter((r) => r.service_start_date >= cutoff90Iso);
    return within90.length > 0 ? within90.slice(0, 8) : encountersQuery.rows.slice(0, 8);
  }, [encountersQuery.rows, cutoff90Iso]);

  const displayedRows = scope === 'recent' ? recentRows : attentionRows.slice(0, 20);
  const scopeLabel =
    scope === 'recent'
      ? `Last 90 days · Showing ${displayedRows.length} of ${encountersQuery.rows.length}`
      : `Needs attention · Showing ${displayedRows.length} of ${encountersQuery.rows.length}`;

  const lastDrillIso = loadLastDrillAt();
  const daysSinceDrill = lastDrillIso
    ? Math.floor((nowMs - Date.parse(lastDrillIso)) / 86_400_000)
    : null;
  const daysSinceBackup = meta?.last_backup_at
    ? Math.max(0, Math.floor((nowMs - Date.parse(meta.last_backup_at)) / 86_400_000))
    : null;
  const unlinkedCount = Number(unlinkedDistsQuery.rows[0]?.cnt ?? 0);
  const duplicateSelfCount = Number(meta?.self_count ?? 0);

  const attentionSummaryParts: string[] = [];
  if (attentionRows.length > 0) {
    attentionSummaryParts.push(`${attentionRows.length} encounter(s) need substantiation`);
  }
  if (unconfirmedProofsQuery.rows.length > 0) {
    attentionSummaryParts.push(
      `${unconfirmedProofsQuery.rows.length} payment proof(s) await confirmation`,
    );
  }
  if (unlinkedCount > 0) {
    attentionSummaryParts.push(`${unlinkedCount} unlinked HSA draw(s)`);
  }
  if (duplicateSelfCount > 1) {
    attentionSummaryParts.push(`${duplicateSelfCount} duplicate self profiles`);
  }
  if (daysSinceBackup === null) {
    attentionSummaryParts.push('Encrypted backup not yet exported');
  } else if (daysSinceBackup > 14) {
    attentionSummaryParts.push(`Encrypted backup is ${daysSinceBackup} days old`);
  } else if (daysSinceDrill === null || daysSinceDrill > 365) {
    attentionSummaryParts.push('Annual recovery drill recommended');
  }

  return (
    <div className="flex flex-col gap-6">
      {feedback ? (
        <div
          className="rounded-lg px-4 py-2.5 text-sm"
          style={{
            backgroundColor:
              feedback.kind === 'ok' ? 'var(--success-container)' : 'var(--error-container)',
            color:
              feedback.kind === 'ok' ? 'var(--on-success-container)' : 'var(--on-error-container)',
          }}
        >
          {feedback.text}
        </div>
      ) : null}

      {attentionSummaryParts.length > 0 ? (
        <section
          aria-label="Vault attention"
          className="flex flex-wrap items-center justify-between gap-4 rounded-lg px-4 py-3"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div className="flex flex-wrap items-center gap-3">
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 hl-label-sm"
              style={{
                backgroundColor: 'var(--warning-container)',
                color: 'var(--on-warning-container)',
              }}
            >
              <Bell size={13} aria-hidden="true" />
              Attention
            </span>
            <p className="text-sm tabular-nums">{attentionSummaryParts.join(' · ')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {duplicateSelfCount > 1 ? (
              <button
                type="button"
                onClick={() => onNavigateTab('household')}
                className="hl-transition rounded px-3 py-1.5 hl-label-sm"
                style={{
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--outline)',
                  color: 'var(--on-surface)',
                }}
              >
                Merge Duplicates
              </button>
            ) : null}
            {daysSinceBackup === null || daysSinceBackup > 14 ? (
              <button
                type="button"
                onClick={onOpenBackup}
                className="hl-transition rounded px-3 py-1.5 hl-label-sm"
                style={{
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--outline)',
                  color: 'var(--on-surface)',
                }}
              >
                Export Backup
              </button>
            ) : null}
            {attentionRows.length > 0 ? (
              <button
                type="button"
                onClick={onOpenNeedsProofLedger}
                className="hl-transition rounded px-3 py-1.5 hl-label-sm"
                style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
              >
                Fix Grade B/C
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      <section
        aria-label="Household financial summary"
        className="grid grid-cols-1 items-stretch gap-4 md:grid-cols-3"
      >
        <article
          className="flex h-full flex-col justify-between gap-4 rounded-lg p-4"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--primary)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="uppercase tracking-wide hl-label-sm" style={{ color: 'var(--primary)' }}>
              HSA Reimbursable Remaining
            </h2>
            <Wallet size={17} style={{ color: 'var(--primary)' }} aria-hidden="true" />
          </div>
          <div>
            <p className="tabular-nums hl-display-lg">
              {formatCents(Number(summary.total_available_to_reimburse_cents))}
            </p>
            <p className="mt-1 tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              {meta?.earliest_hsa_date
                ? `Unreimbursed since ${formatShortDate(meta.earliest_hsa_date)}`
                : 'Add an HSA account to track eligibility'}
            </p>
          </div>
        </article>

        <article
          className="flex h-full flex-col justify-between gap-3 rounded-lg p-4"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2
              className="uppercase tracking-wide hl-label-sm"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              Out-of-Pocket Paid ({focusYear})
            </h2>
            <Banknote size={17} style={{ color: 'var(--on-surface-variant)' }} aria-hidden="true" />
          </div>
          <div>
            <p className="tabular-nums hl-display-lg">{formatCents(ytdTotals.paidCents)}</p>
            <p className="mt-1 tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              {formatCents(ytdTotals.cardCents)} Card · {formatCents(ytdTotals.directHsaCents)} Direct HSA
            </p>
          </div>
          {dedTarget > 0 ? (
            <div className="mt-1 flex flex-col gap-1.5 pt-2.5" style={{ borderTop: '1px solid var(--outline)' }}>
              <div className="flex items-baseline justify-between gap-2 hl-label-sm">
                <span style={{ color: 'var(--on-surface-variant)' }}>{focusYear} Deductible</span>
                <span className="tabular-nums">{formatCents(Math.max(0, dedTarget - dedUsed))} left</span>
              </div>
              <div
                className="h-2 w-full overflow-hidden rounded-full"
                style={{ backgroundColor: 'var(--surface-container)' }}
              >
                <div
                  className="h-full rounded-full"
                  style={{ width: `${Math.min(100, dedPct)}%`, backgroundColor: 'var(--primary)' }}
                />
              </div>
              <p className="tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                {formatCents(dedUsed)} / {formatCents(dedTarget)} met ({dedPct}%)
              </p>
            </div>
          ) : Number(summary.total_actionable_hsa_alert_cents) > 0 ? (
            <p
              className="pt-2.5 tabular-nums hl-body-sm font-medium"
              style={{ borderTop: '1px solid var(--outline)', color: 'var(--error)' }}
            >
              Actionable HSA alerts: {formatCents(Number(summary.total_actionable_hsa_alert_cents))}
            </p>
          ) : null}
        </article>

        <article
          className="flex h-full flex-col justify-between gap-4 rounded-lg p-4"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2
              className="uppercase tracking-wide hl-label-sm"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              Pub 969 Audit-Ready
            </h2>
            <ClipboardCheck
              size={17}
              style={{ color: 'var(--on-surface-variant)' }}
              aria-hidden="true"
            />
          </div>
          <div className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="tabular-nums hl-headline-md">{readyPct}% Ready</span>
              <span className="tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                {totalGraded} total
              </span>
            </div>
            <div
              className="flex h-2.5 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--surface-container)' }}
            >
              <div style={{ width: `${pctA}%`, backgroundColor: 'var(--success)' }} title={`Grade A: ${gradeA}`} />
              <div style={{ width: `${pctB}%`, backgroundColor: 'var(--warning)' }} title={`Grade B: ${gradeB}`} />
              <div style={{ width: `${pctC}%`, backgroundColor: 'var(--error)' }} title={`Grade C: ${gradeC}`} />
            </div>
            <div className="flex items-center justify-between pt-1 tabular-nums hl-label-sm">
              <span style={{ color: 'var(--on-success-container)' }}>A: {gradeA}</span>
              <span style={{ color: 'var(--on-warning-container)' }}>B: {gradeB}</span>
              <span style={{ color: 'var(--on-error-container)' }}>C: {gradeC}</span>
            </div>
          </div>
        </article>
      </section>

      <section aria-label="Recent encounters" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="hl-headline-md">Recent Encounters</h2>
              <span
                className="rounded-full px-2.5 py-0.5 tabular-nums hl-label-sm"
                style={{
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--outline)',
                  color: 'var(--on-surface-variant)',
                }}
              >
                {scopeLabel}
              </span>
            </div>
            <p className="mt-0.5 hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              Click any row to inspect proof documents and substantiate.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div
              role="tablist"
              aria-label="Encounter scope"
              className="inline-flex items-center rounded-full p-0.5"
              style={{
                backgroundColor: 'var(--surface-container)',
                border: '1px solid var(--outline)',
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'recent'}
                onClick={() => setScope('recent')}
                className="hl-transition rounded-full px-3 py-1 whitespace-nowrap hl-label-sm"
                style={{
                  backgroundColor: scope === 'recent' ? 'var(--surface)' : 'transparent',
                  border: scope === 'recent' ? '1px solid var(--outline)' : '1px solid transparent',
                  color: scope === 'recent' ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                }}
              >
                Last 90 days
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'attention'}
                onClick={() => setScope('attention')}
                className="hl-transition rounded-full px-3 py-1 whitespace-nowrap tabular-nums hl-label-sm"
                style={{
                  backgroundColor: scope === 'attention' ? 'var(--surface)' : 'transparent',
                  border: scope === 'attention' ? '1px solid var(--outline)' : '1px solid transparent',
                  color: scope === 'attention' ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                }}
              >
                Needs attention ({attentionRows.length})
              </button>
            </div>

            <button
              type="button"
              onClick={() => onNavigateTab('expenses')}
              className="hl-transition inline-flex items-center gap-1 whitespace-nowrap text-sm font-medium hover:underline"
              style={{ color: 'var(--primary)' }}
            >
              View all encounters
              <ArrowRight size={15} />
            </button>
          </div>
        </div>

        <div
          className="overflow-hidden rounded-lg"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          {displayedRows.length === 0 ? (
            <div className="px-5 py-8 text-sm" style={{ color: 'var(--on-surface-variant)' }}>
              {scope === 'attention'
                ? 'Every encounter is currently substantiated and reconciled.'
                : 'No encounters yet. Add one in Encounters or migrate a v1 backup archive.'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead
                  style={{
                    backgroundColor: 'var(--surface-container-low)',
                    borderBottom: '1px solid var(--outline)',
                  }}
                >
                  <tr style={{ color: 'var(--on-surface-variant)' }}>
                    <th className="px-4 py-3 uppercase tracking-wide whitespace-nowrap hl-label-sm">
                      Service Date
                    </th>
                    <th className="px-4 py-3 uppercase tracking-wide hl-label-sm">
                      Provider & Category
                    </th>
                    <th className="px-4 py-3 text-right uppercase tracking-wide whitespace-nowrap hl-label-sm">
                      Patient Resp.
                    </th>
                    <th className="px-4 py-3 uppercase tracking-wide hl-label-sm">Payment Source</th>
                    <th className="px-4 py-3 uppercase tracking-wide hl-label-sm">Substantiation</th>
                  </tr>
                </thead>
                <tbody className="divide-y" style={{ borderColor: 'var(--outline)' }}>
                  {displayedRows.map((row) => (
                    <tr
                      key={row.expense_id}
                      onClick={() => onInspectExpense(row.expense_id, 'detail')}
                      className="hl-transition cursor-pointer"
                      style={{ backgroundColor: 'var(--surface)' }}
                    >
                      <td className="px-4 py-3.5 tabular-nums whitespace-nowrap text-sm">
                        {formatShortDate(row.service_start_date)}
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="hl-title-md">{row.payee_or_provider}</div>
                        <div className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                          {EXPENSE_CATEGORY_LABELS[row.category] ?? row.category} · {row.patient_name}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-right tabular-nums whitespace-nowrap">
                        <div className="hl-title-md">
                          {formatCents(Number(row.effective_obligation_cents))}
                        </div>
                        {row.billed_cents !== null ? (
                          <div className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                            {formatCents(Number(row.billed_cents))} billed
                            {row.allowed_cents !== null ? ` → ${formatCents(Number(row.allowed_cents))} allowed` : ''}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-4 py-3.5 hl-body-sm">
                        {row.primary_payment_label ? (
                          <span>{row.primary_payment_label}</span>
                        ) : Number(row.net_paid_cents) < Number(row.effective_obligation_cents) ? (
                          <span style={{ color: 'var(--on-warning-container)' }}>
                            Unmatched balance ({formatCents(Math.max(0, Number(row.effective_obligation_cents) - Number(row.net_paid_cents)))})
                          </span>
                        ) : (
                          <span style={{ color: 'var(--on-surface-variant)' }}>No payment linked</span>
                        )}
                      </td>
                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <SubstantiationBadge
                          grade={row.substantiation_grade}
                          onClick={() => onInspectExpense(row.expense_id, 'why')}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <AttentionQueuesSection
        proofs={unconfirmedProofsQuery.rows}
        onPreviewDoc={setPreviewTarget}
        onFeedback={setFeedback}
      />

      <VaultDocumentModal target={previewTarget} onClose={() => setPreviewTarget(null)} />
    </div>
  );
}
