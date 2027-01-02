/**
 * Needs Attention Home (`M3b`, SPEC-v2 §8).
 * Replaces the M3a Overview snapshot with household HSA KPIs, actionable queues
 * (including 1-click payment proof dollar confirmation `B -> A`), and undo/batch-revert controls.
 */

import { useEffect, useState } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import type { TailCommandSummary } from '../../../../../packages/core/src/index';
import {
  VaultDocumentModal,
  type VaultDocumentPreviewTarget,
} from '../../components/VaultDocumentModal';
import { centsToDollarsInput, formatCents, parseDollarsToCentsInput } from '../../lib/money';
import { loadLastDrillAt } from '../../lib/platformHost';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';

interface NeedsAttentionPanelProps {
  onOpenBackup: () => void;
  onInspectExpense: (expenseId: string, mode: 'detail' | 'why') => void;
  onNavigateTab: (tab: 'expenses' | 'payments' | 'hsa' | 'household') => void;
}

interface UnconfirmedProofRow {
  document_id: string;
  blob_id: string;
  mime_type: string;
  standardized_filename: string;
  target_type: string;
  target_id: string;
  suggested_cents: number;
  label: string;
  [key: string]: string | number | null;
}

export function NeedsAttentionPanel({
  onOpenBackup,
  onInspectExpense,
  onNavigateTab,
}: NeedsAttentionPanelProps) {
  const session = useVaultSession();
  const [nowMs] = useState(() => Date.now());
  const [previewTarget, setPreviewTarget] = useState<VaultDocumentPreviewTarget | null>(null);
  const [proofInputs, setProofInputs] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [tailCommands, setTailCommands] = useState<TailCommandSummary[]>([]);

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
    self_count: number;
    account_count: number;
    doc_count: number;
  }>(`
    SELECT
      (SELECT COUNT(*) FROM expenses WHERE deleted_at IS NULL) AS expense_count,
      (SELECT COUNT(*) FROM persons WHERE deleted_at IS NULL) AS person_count,
      (SELECT COUNT(*) FROM persons WHERE deleted_at IS NULL AND relationship = 'self') AS self_count,
      (SELECT COUNT(*) FROM hsa_accounts WHERE deleted_at IS NULL) AS account_count,
      (SELECT COUNT(*) FROM documents WHERE deleted_at IS NULL) AS doc_count
  `);

  const gradesQuery = useVaultQuery<{ substantiation_grade: string; cnt: number }>(`
    SELECT substantiation_grade, COUNT(*) AS cnt
    FROM v_expense_substantiation
    GROUP BY substantiation_grade
    ORDER BY substantiation_grade ASC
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

  const expenseAlertsQuery = useVaultQuery<{
    expense_id: string;
    service_start_date: string;
    payee_or_provider: string;
    derived_expense_status: string;
    effective_obligation_cents: number;
    net_paid_cents: number;
    over_reimbursed_cents: number;
    nonqualified_hsa_card_spend_cents: number;
    has_stale_cob_warning: number;
  }>(`
    SELECT
      v.expense_id,
      e.service_start_date,
      e.payee_or_provider,
      v.derived_expense_status,
      v.effective_obligation_cents,
      v.net_paid_cents,
      v.over_reimbursed_cents,
      v.nonqualified_hsa_card_spend_cents,
      v.has_stale_cob_warning
    FROM v_expense_substantiation v
    JOIN expenses e ON e.id = v.expense_id
    WHERE v.derived_expense_status IN ('overpaid_credit_due', 'deleted_with_active_hsa_draw')
       OR v.over_reimbursed_cents > 0
       OR v.nonqualified_hsa_card_spend_cents > 0
       OR v.has_stale_cob_warning = 1
    ORDER BY e.service_start_date DESC
    LIMIT 40
  `);

  const unlinkedDistsQuery = useVaultQuery<{
    distribution_id: string;
    distribution_date: string;
    custodian_name: string;
    total_cents: number;
    unsubstantiated_distribution_cents: number;
  }>(`
    SELECT
      a.distribution_id,
      a.distribution_date,
      ha.custodian_name,
      a.total_cents,
      a.unsubstantiated_distribution_cents
    FROM v_hsa_distribution_audit a
    JOIN hsa_accounts ha ON ha.id = a.hsa_account_id
    WHERE a.unsubstantiated_distribution_cents > 0
    ORDER BY a.distribution_date DESC
  `);

  const batchesQuery = useVaultQuery<{
    id: string;
    source_type: string;
    description: string;
    item_count: number;
    created_at: string;
    reverted_at: string | null;
  }>(`
    SELECT id, source_type, description, item_count, created_at, reverted_at
    FROM import_batches
    ORDER BY created_at DESC
    LIMIT 10
  `);

  useEffect(() => {
    let cancelled = false;
    session
      .listTailCommands(12)
      .then((list) => {
        if (!cancelled) setTailCommands(list);
      })
      .catch(() => {
        if (!cancelled) setTailCommands([]);
      });
    return () => {
      cancelled = true;
    };
  }, [session, session.revisionToken]);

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
    self_count: 0,
    account_count: 0,
    doc_count: 0,
  };

  const gradeMap = new Map<string, number>();
  for (const g of gradesQuery.rows) {
    gradeMap.set(String(g.substantiation_grade), Number(g.cnt ?? 0));
  }

  const lastDrillIso = loadLastDrillAt();
  const daysSinceDrill = lastDrillIso
    ? Math.floor((nowMs - Date.parse(lastDrillIso)) / 86_400_000)
    : null;
  const drillOverdue = daysSinceDrill === null || daysSinceDrill > 365;

  async function handleConfirmProofAmount(row: UnconfirmedProofRow) {
    const raw = proofInputs[row.document_id] ?? centsToDollarsInput(Number(row.suggested_cents));
    const cents = parseDollarsToCentsInput(raw, { allowZero: false });
    if (cents === null || cents <= 0) {
      setFeedback({ kind: 'err', text: 'Enter a valid positive dollar amount to confirm proof.' });
      return;
    }
    setBusyKey(row.document_id);
    setFeedback(null);
    try {
      await session.commit(
        'ConfirmDocumentAmount',
        [
          {
            op: 'update',
            table: 'documents',
            pk: { id: row.document_id },
            after: { documented_amount_cents: cents },
          },
        ],
        { documentId: row.document_id, documentedAmountCents: cents },
      );
      setFeedback({
        kind: 'ok',
        text: `Confirmed ${formatCents(cents)} on ${row.standardized_filename}. Evidence grade recalculated.`,
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUndoCommand(commandId: string) {
    setBusyKey(`undo_${commandId}`);
    setFeedback(null);
    try {
      const nextSeq = await session.undo(commandId);
      setFeedback({ kind: 'ok', text: `Command undone cleanly (new seq ${nextSeq}).` });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRevertBatch(batchId: string) {
    setBusyKey(`batch_${batchId}`);
    setFeedback(null);
    try {
      const res = await session.revertImportBatch(batchId);
      setFeedback({
        kind: 'ok',
        text: `Reverted import batch across ${res.partCount} command part(s).`,
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  const totalAlerts =
    expenseAlertsQuery.rows.length +
    unlinkedDistsQuery.rows.length +
    unconfirmedProofsQuery.rows.length;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-xl font-semibold">Needs attention</h1>
        <span className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
          {counts.expense_count} expenses, {counts.person_count} members, {counts.account_count} HSA accounts, {counts.doc_count} files
        </span>
      </div>

      {feedback ? (
        <div
          className="rounded-lg px-4 py-2.5 text-sm"
          style={{
            backgroundColor: feedback.kind === 'ok' ? 'var(--accent-tint)' : 'var(--status-crimson-bg)',
            border: `1px solid ${feedback.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson-border)'}`,
            color: feedback.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson)',
          }}
        >
          {feedback.text}
        </div>
      ) : null}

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
                ? 'Run your first offline backup restore drill to verify recovery access.'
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

      {Number(counts.self_count) > 1 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3 text-sm"
          style={{
            backgroundColor: 'var(--status-amber-bg)',
            border: '1px solid var(--status-amber-border)',
            color: 'var(--status-amber)',
          }}
        >
          <span>
            Detected {counts.self_count} household members marked as self (common after importing legacy backups). Merge duplicates in Household.
          </span>
          <button
            type="button"
            onClick={() => onNavigateTab('household')}
            className="hl-transition font-semibold underline underline-offset-2"
            style={{ color: 'var(--status-amber)' }}
          >
            Merge duplicates
          </button>
        </div>
      ) : null}

      <section
        className="grid grid-cols-1 gap-6 rounded-xl p-5 md:grid-cols-3"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <div>
          <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
            Available to reimburse
          </div>
          <div className="mt-1 text-2xl font-bold tabular-nums" style={{ color: 'var(--accent-primary)' }}>
            {formatCents(Number(summary.total_available_to_reimburse_cents))}
          </div>
        </div>
        <div className="md:border-l md:pl-6" style={{ borderColor: 'var(--border-hairline)' }}>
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
        <div className="md:border-l md:pl-6" style={{ borderColor: 'var(--border-hairline)' }}>
          <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
            Evidence grades (A / B / B auto / C)
          </div>
          <div className="mt-1 text-2xl font-bold tabular-nums">
            {gradeMap.get('A') ?? 0} / {gradeMap.get('B') ?? 0} / {gradeMap.get('B_AUTO') ?? 0} / {gradeMap.get('C') ?? 0}
          </div>
        </div>
      </section>

      {unconfirmedProofsQuery.rows.length > 0 ? (
        <section
          className="rounded-xl"
          style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
        >
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5"
            style={{ borderBottom: '1px solid var(--border-hairline)' }}
          >
            <h2 className="text-sm font-semibold">Confirm payment proof amounts (upgrade B to A)</h2>
            <span className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {unconfirmedProofsQuery.rows.length} awaiting confirmation
            </span>
          </div>
          <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
            {unconfirmedProofsQuery.rows.map((row) => {
              const val = proofInputs[row.document_id] ?? centsToDollarsInput(Number(row.suggested_cents));
              return (
                <div
                  key={row.document_id}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{String(row.label)}</div>
                    <div className="truncate" style={{ color: 'var(--text-muted)' }}>
                      {String(row.standardized_filename)}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setPreviewTarget({
                          blobId: String(row.blob_id),
                          fileName: String(row.standardized_filename),
                          mimeType: String(row.mime_type),
                        })
                      }
                      className="hl-transition rounded-md px-2.5 py-1.5 font-medium"
                      style={{ border: '1px solid var(--border-hairline)', color: 'var(--text-ink)' }}
                    >
                      Preview
                    </button>
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label={`Confirmed amount for ${row.standardized_filename}`}
                      value={val}
                      onChange={(e) =>
                        setProofInputs((prev) => ({ ...prev, [row.document_id]: e.target.value }))
                      }
                      className="w-28 px-2.5 py-1.5 text-right tabular-nums"
                    />
                    <button
                      type="button"
                      disabled={busyKey === row.document_id}
                      onClick={() => void handleConfirmProofAmount(row)}
                      className="hl-transition rounded-md px-3 py-1.5 font-medium disabled:opacity-50"
                      style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
                    >
                      Confirm amount
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      <section
        className="rounded-xl"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <div
          className="flex items-center justify-between px-5 py-3.5"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <h2 className="text-sm font-semibold">Ledger and HSA alerts</h2>
          <span className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
            {totalAlerts} item(s)
          </span>
        </div>

        {expenseAlertsQuery.rows.length === 0 && unlinkedDistsQuery.rows.length === 0 ? (
          <div className="px-5 py-6 text-sm" style={{ color: 'var(--text-muted)' }}>
            No overpayments, stale COB warnings, over-reimbursements, or unlinked HSA distributions detected.
          </div>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
            {unlinkedDistsQuery.rows.map((d) => (
              <div key={d.distribution_id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
                <div>
                  <span className="font-medium" style={{ color: 'var(--status-crimson)' }}>
                    Unlinked HSA draw
                  </span>{' '}
                  <span>
                    {d.custodian_name} ({d.distribution_date}), {formatCents(Number(d.unsubstantiated_distribution_cents))} unlinked of {formatCents(Number(d.total_cents))}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigateTab('hsa')}
                  className="hl-transition font-medium underline underline-offset-2"
                  style={{ color: 'var(--accent-primary)' }}
                >
                  Open HSA planner
                </button>
              </div>
            ))}

            {expenseAlertsQuery.rows.map((row) => {
              const issues: string[] = [];
              if (row.derived_expense_status === 'overpaid_credit_due') {
                issues.push(
                  `Overpaid by ${formatCents(Number(row.net_paid_cents) - Number(row.effective_obligation_cents))}`,
                );
              }
              if (row.derived_expense_status === 'deleted_with_active_hsa_draw') {
                issues.push('Archived expense still has active HSA draw');
              }
              if (Number(row.over_reimbursed_cents) > 0) {
                issues.push(`Over-reimbursed ${formatCents(Number(row.over_reimbursed_cents))}`);
              }
              if (Number(row.nonqualified_hsa_card_spend_cents) > 0) {
                issues.push(
                  `Nonqualified HSA card ${formatCents(Number(row.nonqualified_hsa_card_spend_cents))}`,
                );
              }
              if (Number(row.has_stale_cob_warning) === 1) {
                issues.push('Stale secondary COB revision');
              }
              return (
                <div
                  key={row.expense_id}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm"
                >
                  <div>
                    <div className="font-medium">
                      {row.payee_or_provider} ({row.service_start_date})
                    </div>
                    <div style={{ color: 'var(--status-crimson)' }}>{issues.join(', ')}</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => onInspectExpense(row.expense_id, 'why')}
                      className="hl-transition font-medium underline underline-offset-2"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Why this number
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        row.derived_expense_status === 'overpaid_credit_due'
                          ? onNavigateTab('payments')
                          : onInspectExpense(row.expense_id, 'detail')
                      }
                      className="hl-transition font-medium underline underline-offset-2"
                      style={{ color: 'var(--accent-primary)' }}
                    >
                      {row.derived_expense_status === 'overpaid_credit_due'
                        ? 'Record refund'
                        : 'Review expense'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div
          className="rounded-xl"
          style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
        >
          <div className="px-5 py-3.5" style={{ borderBottom: '1px solid var(--border-hairline)' }}>
            <h2 className="text-sm font-semibold">Recent commands (undo tail log)</h2>
          </div>
          {tailCommands.length === 0 ? (
            <div className="px-5 py-5 text-sm" style={{ color: 'var(--text-muted)' }}>
              No uncheckpointed tail commands since the latest checkpoint.
            </div>
          ) : (
            <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {tailCommands.map((cmd) => (
                <div
                  key={cmd.commandId}
                  className="flex items-center justify-between gap-3 px-5 py-2.5 text-sm"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium">
                      Seq {cmd.seq}: {cmd.commandType}
                    </div>
                    <div className="truncate tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {cmd.createdAt.slice(0, 19).replace('T', ' ')}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busyKey === `undo_${cmd.commandId}` || cmd.commandType === 'UndoCommand'}
                    onClick={() => void handleUndoCommand(cmd.commandId)}
                    className="hl-transition inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium disabled:opacity-40"
                    style={{ border: '1px solid var(--border-hairline)', color: 'var(--text-ink)' }}
                  >
                    <RotateCcw size={13} />
                    Undo
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div
          className="rounded-xl"
          style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
        >
          <div className="px-5 py-3.5" style={{ borderBottom: '1px solid var(--border-hairline)' }}>
            <h2 className="text-sm font-semibold">Import batches</h2>
          </div>
          {batchesQuery.rows.length === 0 ? (
            <div className="px-5 py-5 text-sm" style={{ color: 'var(--text-muted)' }}>
              No import batches recorded yet.
            </div>
          ) : (
            <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {batchesQuery.rows.map((batch) => (
                <div
                  key={batch.id}
                  className="flex items-center justify-between gap-3 px-5 py-2.5 text-sm"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium">{batch.description}</div>
                    <div className="tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {batch.source_type}, {batch.item_count} item(s)
                      {batch.reverted_at ? ' (reverted)' : ''}
                    </div>
                  </div>
                  {batch.reverted_at ? (
                    <span style={{ color: 'var(--text-muted)' }}>Reverted</span>
                  ) : (
                    <button
                      type="button"
                      disabled={busyKey === `batch_${batch.id}`}
                      onClick={() => void handleRevertBatch(batch.id)}
                      className="hl-transition rounded-md px-2.5 py-1 font-medium disabled:opacity-50"
                      style={{ border: '1px solid var(--border-hairline)', color: 'var(--status-crimson)' }}
                    >
                      Revert batch
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <VaultDocumentModal target={previewTarget} onClose={() => setPreviewTarget(null)} />
    </div>
  );
}
